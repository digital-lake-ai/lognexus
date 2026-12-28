import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main as cliMain } from "../src/cli.js";
import * as gitSafe from "../src/git/git-safe.js";
import {
  clearTelemetry,
  declineTelemetry,
  enableTelemetry,
  getSubscriptionWindowReport,
  getTelemetryPath,
  resolveBillingMode,
  syncSessionUsage,
  syncTelemetryFromGitNotes,
} from "../src/telemetry/collector.js";
import { classifyFileCategory, inferTierFromAuthor } from "../src/telemetry/detector.js";
import {
  BillingModeSchema,
  DiffCategorySchema,
  MeasurementSourceSchema,
  ModelStatSchema,
  ProviderWindowUsageSchema,
  SubscriptionTelemetryBlockSchema,
  SubscriptionWindowsBatchReportSchema,
  TelemetryStoreSchema,
  TokenUsageBucketsSchema,
} from "../src/telemetry/schema.js";
import {
  buildCursorFileKey,
  buildProviderWindowUsages,
  buildTokenUsageBuckets,
  collectRepoAttributionPaths,
  computeEffectiveQuotaUnits,
  createEmptyUsageCursorStore,
  encodeClaudeProjectDirName,
  eventMatchesAttribution,
  getUsageCursorsPath,
  loadUsageCursors,
  normalizeAttributionPath,
  saveUsageCursors,
  scanAllSessionSources,
  scanClaudeSessionFile,
  scanCodexSessionFile,
} from "../src/telemetry/session-adapters.js";

const dirs: string[] = [];
const tmpDir = (p: string): string => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
const git = (cwd: string, a: string[]) =>
  execFileSync("git", a, { cwd, shell: false, stdio: "pipe" });

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init"]);
  git(dir, ["config", "user.name", "Test Dev"]);
  git(dir, ["config", "user.email", "dev@example.com"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  writeFileSync(join(dir, "README.md"), "# Sample\n");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", "chore: init"]);
}

const mkC = (
  cwd: string,
  rid: string,
  model: string,
  u: number[],
  ts = "2026-12-28T10:00:01Z",
  c: unknown = [],
) =>
  JSON.stringify({
    type: "assistant",
    timestamp: ts,
    cwd,
    gitBranch: "issue/177-test",
    requestId: rid,
    message: {
      id: `m_${rid}`,
      model,
      content: c,
      usage: {
        input_tokens: u[0],
        cache_creation_input_tokens: u[1],
        cache_read_input_tokens: u[2],
        output_tokens: u[3],
      },
    },
  });

const mkX = (ts: string, u: number[]) =>
  JSON.stringify({
    timestamp: ts,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        total_token_usage: {
          input_tokens: u[0],
          cached_input_tokens: u[1],
          output_tokens: u[2],
          reasoning_output_tokens: u[3],
        },
      },
    },
  });

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() ?? "", { recursive: true, force: true });
});

describe("Subscription Usage Engine — T1", () => {
  it("parses v3 schemas, serialized-asset detector, openai/terra Tier-2, and EQTU math", () => {
    expect(BillingModeSchema.parse(undefined)).toBe("subscription");
    expect(MeasurementSourceSchema.parse("measured-local-log")).toBe("measured-local-log");
    expect(DiffCategorySchema.parse("serialized-asset")).toBe("serialized-asset");
    const b = TokenUsageBucketsSchema.parse({
      uncachedInputTokens: 1000,
      cacheWriteTokens: 400,
      cacheReadTokens: 2000,
      outputTokens: 250,
      effectiveQuotaUnits: 2700,
      measuredTurns: 2,
    });
    const w = ProviderWindowUsageSchema.parse({
      provider: "anthropic",
      rolling5h: b,
      rolling7d: b,
      tier1EffectiveQuotaUnits7d: 700,
      offloadedEffectiveQuotaUnits7d: 2000,
    });
    const blk = SubscriptionTelemetryBlockSchema.parse({
      repoUsage: b,
      tier1QuotaPreservedPct: 74.07,
      handoffCacheSavedTokens: 2000,
      providerWindowsRepo: [w],
    });
    const batch = SubscriptionWindowsBatchReportSchema.parse({
      schemaVersion: "3.0.0",
      generatedAt: "2026-12-28T12:00:00Z",
      elapsedMs: 5,
      repos: { "/sample/repo": blk },
    });
    expect(batch.schemaVersion).toBe("3.0.0");
    expect(batch.machineWindows).toEqual([]);
    expect(batch.repos["/sample/repo"]?.repoUsage.effectiveQuotaUnits).toBe(2700);
    const legacy = TelemetryStoreSchema.parse({
      anonymousProjectId: "p1",
      consent: { accepted: true, policyVersion: "2.0.0", acceptedAt: null, declinedAt: null },
    });
    expect(legacy.subscription).toBeUndefined();
    expect(ModelStatSchema.parse({ family: "claude/sonnet" }).usageBuckets).toBeUndefined();

    const exts =
      ".uasset,.umap,.uproject,.uplugin,.po,.pot,.locres,.upk,.unity,.prefab,.tscn,.tres,.csv";
    for (const ext of exts.split(","))
      expect(classifyFileCategory(`a/f${ext}`)).toBe("serialized-asset");
    expect(classifyFileCategory("src/app.ts")).toBe("source");
    expect(inferTierFromAuthor("openai/terra")).toBe("tier-2");
    expect(inferTierFromAuthor("terra")).toBe("tier-2");
    const eq = computeEffectiveQuotaUnits({
      uncachedInputTokens: 1000,
      cacheWriteTokens: 400,
      cacheReadTokens: 2000,
      outputTokens: 300,
    });
    expect(eq).toBe(2900);
  });

  it("deduplicates Claude requestId blocks as 1 turn and enforces Zero-PII", () => {
    const base = tmpDir("lognexus-claude-");
    const repo = join(base, "repo");
    const dir = join(base, "claude", encodeClaudeProjectDirName(repo));
    mkdirSync(dir, { recursive: true });
    const secret = "SECRET_PROMPT_NEVER_STORE_99123";
    const toolArg = "SECRET_TOOL_ARG_88412";
    const file = join(dir, "s1.jsonl");
    const lines = [
      JSON.stringify({ type: "user", cwd: repo, message: { content: secret } }),
      mkC(repo, "req_1", "claude-sonnet-4-6", [200, 1000, 5000, 50], "2026-12-28T10:00:01Z", [
        { thinking: secret },
      ]),
      mkC(repo, "req_1", "claude-sonnet-4-6", [200, 1000, 5000, 180], "2026-12-28T10:00:02Z", [
        { input: toolArg },
      ]),
      mkC(repo, "req_1", "claude-sonnet-4-6", [200, 1000, 5000, 300], "2026-12-28T10:00:03Z"),
    ];
    writeFileSync(file, `${lines.join("\n")}\n`);
    const store = createEmptyUsageCursorStore();
    const res = scanClaudeSessionFile(file, store, encodeClaudeProjectDirName(repo));
    const b = buildTokenUsageBuckets(res.events);
    expect(b.measuredTurns).toBe(1);
    expect(b.outputTokens).toBe(300);
    expect(b.effectiveQuotaUnits).toBe(3150);
    expect(JSON.stringify(res.events)).not.toContain(secret);
    expect(JSON.stringify(store)).not.toContain(toolArg);
  });

  it("extracts Codex token_count deltas and rolling windows", () => {
    const base = tmpDir("lognexus-codex-");
    const dir = join(base, "codex", "2026");
    mkdirSync(dir, { recursive: true });
    const repo = join(base, "repo");
    const file = join(dir, "r1.jsonl");
    const secret = "CODEX_SECRET_PROMPT_7712";
    const lines = [
      JSON.stringify({
        timestamp: "2026-12-28T09:00:00Z",
        type: "session_meta",
        payload: { cwd: repo, model: "gpt-5.4" },
      }),
      JSON.stringify({
        timestamp: "2026-12-28T09:00:01Z",
        type: "response_item",
        payload: { content: secret },
      }),
      mkX("2026-12-28T09:05:00Z", [1000, 600, 200, 80]),
      mkX("2026-12-28T09:05:01Z", [1000, 600, 200, 80]),
      mkX("2026-12-28T11:30:00Z", [2500, 1800, 500, 180]),
    ];
    writeFileSync(file, `${lines.join("\n")}\n`);
    const store = createEmptyUsageCursorStore();
    const res = scanCodexSessionFile(file, store);
    const b = buildTokenUsageBuckets(res.events);
    expect(b.measuredTurns).toBe(2);
    expect(b.uncachedInputTokens).toBe(700);
    expect(b.cacheReadTokens).toBe(1800);
    expect(b.reasoningTokens).toBe(180);
    expect(
      buildProviderWindowUsages(res.events, Date.parse("2026-12-28T12:00:00Z"))[0]?.rolling5h
        .measuredTurns,
    ).toBe(2);
    expect(
      buildProviderWindowUsages(res.events, Date.parse("2026-12-28T15:00:00Z"))[0]?.rolling5h
        .measuredTurns,
    ).toBe(1);
    expect(JSON.stringify(store)).not.toContain(secret);
  });

  it("attributes linked/archived worktrees and persists incremental cursors with 0 readonly writes", () => {
    const base = tmpDir("lognexus-wt-cur-");
    const main = join(base, "main");
    const wt = join(base, "wt-live");
    const gone = join(base, "wt-gone");
    const claudeDir = join(base, "claude");
    const codexDir = join(base, "codex");
    initRepo(main);
    git(main, ["worktree", "add", "-b", "issue/10-wt", wt]);

    const arch = join(main, ".git", "lognexus", "archive", "issue__9__1");
    mkdirSync(arch, { recursive: true });
    writeFileSync(join(arch, "state.json"), JSON.stringify({ lastWorktreePath: gone }));

    const wtDir = join(claudeDir, encodeClaudeProjectDirName(wt));
    mkdirSync(wtDir, { recursive: true });
    const l1 = `${mkC(wt, "r1", "claude-sonnet-4-6", [100, 0, 400, 50])}\n`;
    const wtFile = join(wtDir, "a.jsonl");
    writeFileSync(wtFile, l1);
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "b.jsonl"),
      `${[
        JSON.stringify({
          timestamp: "2026-12-28T11:10:00Z",
          type: "session_meta",
          payload: { cwd: gone, model: "openai/terra" },
        }),
        mkX("2026-12-28T11:11:00Z", [500, 200, 100, 0]),
      ].join("\n")}\n`,
    );

    const attr = collectRepoAttributionPaths(main);
    if (!attr.gitCommonDir) throw new Error("expected gitCommonDir");
    const cursorPath = getUsageCursorsPath(attr.gitCommonDir);
    const opts = { claudeProjectsDir: claudeDir, codexSessionsDir: codexDir };

    const ro = scanAllSessionSources({ ...opts, readonly: true });
    expect(saveUsageCursors(attr.gitCommonDir, ro.cursorStore, true)).toBe(false);
    expect(existsSync(cursorPath)).toBe(false);
    const matched = ro.events.filter((e) => eventMatchesAttribution(e, attr));
    expect(buildTokenUsageBuckets(matched).measuredTurns).toBe(2);
    expect(buildTokenUsageBuckets(matched).uncachedInputTokens).toBe(400);

    const s1 = scanAllSessionSources({ ...opts, cursorStore: loadUsageCursors(attr.gitCommonDir) });
    expect(saveUsageCursors(attr.gitCommonDir, s1.cursorStore, false)).toBe(true);
    expect(existsSync(cursorPath)).toBe(true);
    expect(
      scanAllSessionSources({ ...opts, cursorStore: loadUsageCursors(attr.gitCommonDir) })
        .bytesRead,
    ).toBe(0);

    const l2 = `${mkC(wt, "r2", "claude-sonnet-4-6", [250, 0, 500, 100], "2026-12-28T10:05:00Z")}\n`;
    appendFileSync(wtFile, l2);
    const s2 = scanAllSessionSources({ ...opts, cursorStore: loadUsageCursors(attr.gitCommonDir) });
    expect(s2.bytesRead).toBe(Buffer.byteLength(l2));
    expect(
      buildTokenUsageBuckets(s2.events.filter((e) => eventMatchesAttribution(e, attr)))
        .measuredTurns,
    ).toBe(3);
    saveUsageCursors(attr.gitCommonDir, s2.cursorStore, false);
    const saved = JSON.parse(readFileSync(cursorPath, "utf8")) as {
      files: Record<string, { seenRequestIds: string[] }>;
    };
    const claudeEntry = Object.entries(saved.files).find(([k]) => k.startsWith("claude:"))?.[1];
    expect(claudeEntry?.seenRequestIds).toEqual(["r1", "r2"]);
  });
});

describe("Subscription Usage Engine — T2 collector & batch windows", () => {
  it("resolves billing_mode from .lognexus/routing.md and excludes serialized-asset from source LOC", () => {
    const repo = tmpDir("lognexus-billing-loc-");
    initRepo(repo);
    expect(resolveBillingMode(repo)).toBe("subscription");

    mkdirSync(join(repo, ".lognexus"), { recursive: true });
    writeFileSync(join(repo, ".lognexus", "routing.md"), "routing: confirm\nbilling_mode: api\n");
    expect(resolveBillingMode(repo)).toBe("api");
    writeFileSync(join(repo, ".lognexus", "routing.md"), "# comment\nbilling_mode: hybrid\n");
    expect(resolveBillingMode(repo)).toBe("hybrid");
    writeFileSync(join(repo, ".lognexus", "routing.md"), "billing_mode: invalid\n");
    expect(resolveBillingMode(repo)).toBe("subscription");

    const csv = Array.from({ length: 300 }, (_, i) => `r${i},v${i}`).join("\n");
    writeFileSync(join(repo, "catalog.csv"), `${csv}\n`);
    git(repo, ["add", "catalog.csv"]);
    git(repo, ["commit", "-m", "chore(#177/T2): add bulk csv asset"]);
    const store = syncTelemetryFromGitNotes(repo, { persist: false });
    expect(store.summary.sourceLinesAdded).toBe(0);
    expect(store.extensions[".csv"]?.category).toBe("serialized-asset");
  });

  it("syncSessionUsage respects readonly: true and computes subscription quota metrics", () => {
    const base = tmpDir("lognexus-sync-usage-");
    const repo = join(base, "repo");
    const claudeDir = join(base, "claude");
    const codexDir = join(base, "codex");
    initRepo(repo);
    const pDir = join(claudeDir, encodeClaudeProjectDirName(repo));
    mkdirSync(pDir, { recursive: true });
    writeFileSync(
      join(pDir, "mix.jsonl"),
      `${[
        mkC(repo, "r1", "claude-opus-4-6", [100, 0, 1000, 50], "2026-12-28T11:00:00Z"),
        mkC(repo, "r2", "claude-sonnet-4-6", [200, 0, 4000, 150], "2026-12-28T11:10:00Z"),
      ].join("\n")}\n`,
    );

    const nowMs = Date.parse("2026-12-28T12:00:00Z");
    const attr = collectRepoAttributionPaths(repo);
    if (!attr.gitCommonDir) throw new Error("expected gitCommonDir");
    const cursorPath = getUsageCursorsPath(attr.gitCommonDir);
    const ro = syncSessionUsage(repo, {
      readonly: true,
      claudeProjectsDir: claudeDir,
      codexSessionsDir: codexDir,
      nowMs,
    });
    expect(existsSync(cursorPath)).toBe(false);
    expect(existsSync(getTelemetryPath(repo))).toBe(false);
    expect(ro.billingMode).toBe("subscription");
    expect(ro.referenceOnlyUsd).toBe(true);
    expect(ro.handoffCacheSavedTokens).toBe(5000);
    expect(ro.tier1QuotaPreservedPct).toBeGreaterThan(0);
    expect(ro.providerWindowsMachine).toBeUndefined();

    const rwUnconsented = syncSessionUsage(repo, {
      readonly: false,
      claudeProjectsDir: claudeDir,
      codexSessionsDir: codexDir,
      nowMs,
    });
    expect(existsSync(cursorPath)).toBe(false);
    expect(rwUnconsented.repoUsage.effectiveQuotaUnits).toBe(ro.repoUsage.effectiveQuotaUnits);

    enableTelemetry({ cwd: repo, acceptTerms: true });
    const rw = syncSessionUsage(repo, {
      readonly: false,
      claudeProjectsDir: claudeDir,
      codexSessionsDir: codexDir,
      nowMs,
    });
    expect(existsSync(cursorPath)).toBe(true);
    expect(rw.repoUsage.effectiveQuotaUnits).toBe(ro.repoUsage.effectiveQuotaUnits);
  });

  it("getSubscriptionWindowReport does single-pass reposRoot scan, ignores symlinks, and does 0 readonly writes", () => {
    const base = tmpDir("lognexus-batch-");
    const root = join(base, "repos");
    const alpha = join(root, "alpha");
    const beta = join(root, "beta");
    const extRepo = join(base, "ext-repo");
    const claudeDir = join(base, "claude");
    const codexDir = join(base, "codex");
    initRepo(alpha);
    initRepo(beta);
    initRepo(extRepo);
    symlinkSync(extRepo, join(root, "linked-ext"), "dir");

    mkdirSync(join(beta, ".lognexus"), { recursive: true });
    writeFileSync(join(beta, ".lognexus", "routing.md"), "billing_mode: api\n");

    const alphaDir = join(claudeDir, encodeClaudeProjectDirName(alpha));
    mkdirSync(alphaDir, { recursive: true });
    writeFileSync(
      join(alphaDir, "a.jsonl"),
      `${mkC(alpha, "a1", "claude-sonnet-4-6", [300, 200, 1000, 100], "2026-12-28T10:30:00Z")}\n`,
    );

    mkdirSync(codexDir, { recursive: true });
    const metaBeta = JSON.stringify({
      timestamp: "2026-12-28T11:00:00Z",
      type: "session_meta",
      payload: { cwd: beta, model: "openai/terra" },
    });
    const metaExt = JSON.stringify({
      timestamp: "2026-12-28T11:15:00Z",
      type: "session_meta",
      payload: { cwd: extRepo, model: "gpt-5.4" },
    });
    writeFileSync(
      join(codexDir, "b.jsonl"),
      `${[metaBeta, mkX("2026-12-28T11:05:00Z", [800, 300, 120, 20])].join("\n")}\n`,
    );
    writeFileSync(
      join(codexDir, "ext.jsonl"),
      `${[metaExt, mkX("2026-12-28T11:20:00Z", [1000, 0, 200, 50])].join("\n")}\n`,
    );

    const nowMs = Date.parse("2026-12-28T12:00:00Z");
    const rep = getSubscriptionWindowReport({
      reposRoot: root,
      readonly: true,
      claudeProjectsDir: claudeDir,
      codexSessionsDir: codexDir,
      nowMs,
    });
    const parsed = SubscriptionWindowsBatchReportSchema.parse(rep);
    expect(parsed.schemaVersion).toBe("3.0.0");
    expect(parsed.machineWindows).toEqual([]);
    const repoKeys = Object.keys(parsed.repos);
    expect(repoKeys).toHaveLength(2);
    const alphaKey = repoKeys.find((k) => k.endsWith("/alpha"));
    const betaKey = repoKeys.find((k) => k.endsWith("/beta"));
    expect(alphaKey).toBeDefined();
    expect(betaKey).toBeDefined();
    expect(parsed.repos[alphaKey ?? ""]?.billingMode).toBe("subscription");
    expect(parsed.repos[betaKey ?? ""]?.billingMode).toBe("api");
    expect(existsSync(join(alpha, ".git", "lognexus", "usage-cursors.json"))).toBe(false);
    expect(existsSync(join(beta, ".git", "lognexus", "usage-cursors.json"))).toBe(false);

    const machine = getSubscriptionWindowReport({
      reposRoot: root,
      includeMachineWide: true,
      readonly: true,
      claudeProjectsDir: claudeDir,
      codexSessionsDir: codexDir,
      nowMs,
    });
    expect(machine.machineWindows).toHaveLength(2);
    expect(
      machine.machineWindows.find((w) => w.provider === "openai")?.rolling5h.measuredTurns,
    ).toBe(2);
  });

  it("normalizeAttributionPath trims long slash runs in linear O(N) time (< 50ms)", () => {
    const start = performance.now();
    const withTail = normalizeAttributionPath(`x${"/".repeat(50_000)}y`);
    const trailingOnly = normalizeAttributionPath(`x${"/".repeat(50_000)}`);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(50);
    expect(withTail.endsWith("/x/y")).toBe(true);
    expect(trailingOnly.endsWith("/x")).toBe(true);
    expect(trailingOnly.endsWith("/")).toBe(false);
    expect(normalizeAttributionPath("/".repeat(50_000))).toBe("/");
  });

  it("streams multi-megabyte JSONL lines in linear O(N) time without quadratic copying", () => {
    const base = tmpDir("lognexus-long-jsonl-");
    const repo = join(base, "repo");
    const dir = join(base, "claude", encodeClaudeProjectDirName(repo));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "long-lines.jsonl");

    // 2.5 MB user line (> 40x the 64 KB stream chunk size) + large multi-chunk assistant line.
    const hugeBlob = "A".repeat(2_500_000);
    const largeAssistant = mkC(
      repo,
      "req_huge_1",
      "claude-sonnet-4-6",
      [150, 200, 3000, 90],
      "2026-12-28T11:30:00Z",
      [{ type: "text", text: "B".repeat(200_000) }],
    );
    const content = `${JSON.stringify({ type: "user", cwd: repo, message: { content: hugeBlob } })}\n${largeAssistant}\n`;
    writeFileSync(file, content, "utf8");

    const store = createEmptyUsageCursorStore();
    const start = performance.now();
    const res = scanClaudeSessionFile(file, store, encodeClaudeProjectDirName(repo));
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(500);
    expect(res.bytesRead).toBe(Buffer.byteLength(content, "utf8"));
    const b = buildTokenUsageBuckets(res.events);
    expect(b.measuredTurns).toBe(1);
    expect(b.uncachedInputTokens).toBe(150);
    expect(b.cacheWriteTokens).toBe(200);
    expect(b.cacheReadTokens).toBe(3000);
    expect(b.outputTokens).toBe(90);
    expect(JSON.stringify(store)).not.toContain("AAAAAAAAAAAA");
    expect(JSON.stringify(store)).not.toContain("BBBBBBBBBBBB");
  });

  it("deduplicates requestId across multiple session files without mutating cursor cache", () => {
    const base = tmpDir("lognexus-cross-file-dedup-");
    const repo = join(base, "repo");
    const claudeDir = join(base, "claude");
    const codexDir = join(base, "codex");
    const projDir = join(claudeDir, encodeClaudeProjectDirName(repo));
    mkdirSync(projDir, { recursive: true });
    mkdirSync(codexDir, { recursive: true });

    const f1 = join(projDir, "session-a.jsonl");
    const f2 = join(projDir, "session-b.jsonl");
    writeFileSync(
      f1,
      `${mkC(repo, "req_shared_1", "claude-sonnet-4-6", [200, 1000, 4000, 120], "2026-12-28T10:00:01Z")}\n`,
    );
    writeFileSync(
      f2,
      `${mkC(repo, "req_shared_1", "claude-sonnet-4-6", [200, 1000, 5000, 340], "2026-12-28T10:00:05Z")}\n`,
    );

    const cursorStore = createEmptyUsageCursorStore();
    const first = scanAllSessionSources({
      claudeProjectsDir: claudeDir,
      codexSessionsDir: codexDir,
      cursorStore,
    });
    expect(first.events).toHaveLength(1);
    const merged = first.events[0];
    expect(merged?.requestId).toBe("req_shared_1");
    expect(merged?.cacheReadTokens).toBe(5000);
    expect(merged?.outputTokens).toBe(340);
    expect(merged?.effectiveQuotaUnits).toBe(
      computeEffectiveQuotaUnits({
        uncachedInputTokens: 200,
        cacheWriteTokens: 1000,
        cacheReadTokens: 5000,
        outputTokens: 340,
      }),
    );

    // Cursor-cached entry.events for session-a.jsonl must remain untouched (not mutated in place).
    const cachedA = cursorStore.files[buildCursorFileKey("claude", f1)];
    expect(cachedA?.events[0]?.outputTokens).toBe(120);
    expect(cachedA?.events[0]?.cacheReadTokens).toBe(4000);

    // Re-scanning from cursor cache hits must preserve cross-file deduplication with 0 bytes read.
    const second = scanAllSessionSources({
      claudeProjectsDir: claudeDir,
      codexSessionsDir: codexDir,
      cursorStore,
    });
    expect(second.bytesRead).toBe(0);
    expect(second.events).toHaveLength(1);
    expect(second.events[0]?.outputTokens).toBe(340);
    expect(second.events[0]?.cacheReadTokens).toBe(5000);
  });

  it("supports CLI telemetry windows --json and telemetry sync --sessions", async () => {
    const base = tmpDir("lognexus-cli-windows-sync-");
    const repo = join(base, "repo");
    initRepo(repo);
    const fakeHome = join(base, "home");
    const claudeDir = join(fakeHome, ".claude", "projects", encodeClaudeProjectDirName(repo));
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, "s1.jsonl"),
      `${mkC(repo, "req_cli_1", "claude-sonnet-4-6", [150, 0, 1000, 80], new Date().toISOString())}\n`,
    );

    const savedCwd = process.cwd();
    const savedHome = process.env.HOME;
    const savedUserProfile = process.env.USERPROFILE;
    const savedCodexHome = process.env.CODEX_HOME;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    process.env.CODEX_HOME = join(fakeHome, ".codex");
    process.chdir(repo);

    const logs: string[] = [];
    const errors: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code ?? 0}`);
    }) as never);

    try {
      const winCode = await cliMain([
        "telemetry",
        "windows",
        "--dir",
        repo,
        "--readonly",
        "--json",
      ]);
      expect(winCode).toBe(0);
      expect(errors).toEqual([]);
      const parsed = SubscriptionWindowsBatchReportSchema.parse(JSON.parse(logs.join("\n")));
      const parsedEntries = Object.entries(parsed.repos);
      expect(parsedEntries).toHaveLength(1);
      expect(parsedEntries[0]?.[1].repoUsage.measuredTurns).toBe(1);
      expect(parsedEntries[0]?.[1].repoUsage.outputTokens).toBe(80);
      expect(existsSync(join(repo, ".git", "lognexus", "usage-cursors.json"))).toBe(false);

      logs.length = 0;
      const syncOffCode = await cliMain(["telemetry", "sync", "--sessions"]);
      expect(syncOffCode).toBe(0);
      expect(errors).toEqual([]);
      expect(logs.join("\n")).toContain("Local telemetry is off");
      expect(existsSync(join(repo, ".git", "lognexus", "usage-cursors.json"))).toBe(false);

      enableTelemetry({ cwd: repo, acceptTerms: true });
      logs.length = 0;
      const syncCode = await cliMain(["telemetry", "sync", "--sessions"]);
      expect(syncCode).toBe(0);
      expect(errors).toEqual([]);
      const syncOutput = logs.join("\n");
      expect(syncOutput).toContain("[OK] Telemetry synced from Git Notes.");
      expect(syncOutput).toContain("Measured Turns:          1");
      expect(existsSync(join(repo, ".git", "lognexus", "usage-cursors.json"))).toBe(true);

      await expect(cliMain(["telemetry", "windows", "--bogus"])).rejects.toThrow("EXIT:1");
      await expect(cliMain(["telemetry", "sync", "--bogus"])).rejects.toThrow("EXIT:1");
      expect(exitSpy).toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
      exitSpy.mockRestore();
      process.chdir(savedCwd);
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedUserProfile;
      if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = savedCodexHome;
    }
  });

  it("resolves linked worktree .git file with gitdir + commondir without git subprocesses", () => {
    const base = tmpDir("lognexus-fast-gitdir-");
    const mainRepo = join(base, "main-repo");
    const mainGitDir = join(mainRepo, ".git");
    const wtMetaDir = join(mainGitDir, "worktrees", "wt-1");
    const linkedWt = join(base, "linked-wt");

    mkdirSync(wtMetaDir, { recursive: true });
    mkdirSync(linkedWt, { recursive: true });
    writeFileSync(join(linkedWt, ".git"), `gitdir: ../main-repo/.git/worktrees/wt-1\n`, "utf8");
    writeFileSync(join(wtMetaDir, "commondir"), "../..\n", "utf8");
    writeFileSync(join(wtMetaDir, "gitdir"), `${join(linkedWt, ".git")}\n`, "utf8");

    const wsSpy = vi.spyOn(gitSafe, "resolveGitWorkspace");
    try {
      const mainAttr = collectRepoAttributionPaths(mainRepo);
      const wtAttr = collectRepoAttributionPaths(linkedWt);
      expect(wsSpy).not.toHaveBeenCalled();
      expect(mainAttr.gitCommonDir).toBe(mainGitDir);
      expect(mainAttr.mainRepoRoot).toBe(normalizeAttributionPath(mainRepo));
      expect(wtAttr.gitCommonDir).toBe(mainGitDir);
      expect(wtAttr.mainRepoRoot).toBe(normalizeAttributionPath(mainRepo));
      expect(wtAttr.normalizedPaths).toContain(normalizeAttributionPath(mainRepo));
      expect(wtAttr.normalizedPaths).toContain(normalizeAttributionPath(linkedWt));
    } finally {
      wsSpy.mockRestore();
    }
  });

  it("enforces kill-switches, consent gate, Zero-PII repo-scoped usage cursors, incremental Codex attribution, and clearTelemetry cleanup", async () => {
    const base = tmpDir("lognexus-t7-zero-pii-");
    const repoA = join(base, "repo-alpha");
    const repoB = join(base, "repo-beta");
    const fakeHome = join(base, "fake-home");
    const claudeDir = join(fakeHome, ".claude", "projects");
    const codexDir = join(fakeHome, ".codex", "sessions");
    initRepo(repoA);
    initRepo(repoB);

    const claudeDirA = join(claudeDir, encodeClaudeProjectDirName(repoA));
    const claudeDirB = join(claudeDir, encodeClaudeProjectDirName(repoB));
    mkdirSync(claudeDirA, { recursive: true });
    mkdirSync(claudeDirB, { recursive: true });
    mkdirSync(codexDir, { recursive: true });

    writeFileSync(
      join(claudeDirA, "a1.jsonl"),
      `${mkC(repoA, "req_a1", "claude-sonnet-4-6", [100, 200, 1000, 50], "2026-12-28T11:00:00Z")}\n`,
    );
    const repoBClaudeLine = JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-28T11:05:00Z",
      cwd: repoB,
      gitBranch: "feature/private-b",
      requestId: "req_b1",
      message: {
        id: "m_req_b1",
        model: "claude-opus-4-6",
        content: [],
        usage: {
          input_tokens: 900,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 2000,
          output_tokens: 400,
        },
      },
    });
    writeFileSync(join(claudeDirB, "b1.jsonl"), `${repoBClaudeLine}\n`);

    const codexFileA = join(codexDir, "codex-a.jsonl");
    writeFileSync(
      codexFileA,
      `${[
        JSON.stringify({
          timestamp: "2026-12-28T11:10:00Z",
          type: "session_meta",
          payload: { cwd: repoA, model: "gpt-5.4" },
        }),
        mkX("2026-12-28T11:11:00Z", [500, 200, 100, 20]),
      ].join("\n")}\n`,
    );
    writeFileSync(
      join(codexDir, "codex-b.jsonl"),
      `${[
        JSON.stringify({
          timestamp: "2026-12-28T11:12:00Z",
          type: "session_meta",
          payload: { cwd: repoB, model: "gpt-5.4" },
        }),
        mkX("2026-12-28T11:13:00Z", [700, 100, 250, 30]),
      ].join("\n")}\n`,
    );

    const nowMs = Date.parse("2026-12-28T12:00:00Z");
    const cursorPathA = join(repoA, ".git", "lognexus", "usage-cursors.json");

    const savedCwd = process.cwd();
    const savedHome = process.env.HOME;
    const savedUserProfile = process.env.USERPROFILE;
    const savedCodexHome = process.env.CODEX_HOME;
    const savedDnt = process.env.DO_NOT_TRACK;
    const savedDisabled = process.env.LOGNEXUS_TELEMETRY_DISABLED;

    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    process.env.CODEX_HOME = join(fakeHome, ".codex");
    delete process.env.DO_NOT_TRACK;
    delete process.env.LOGNEXUS_TELEMETRY_DISABLED;
    process.chdir(repoA);

    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });

    try {
      // 1a. Unanswered consent: 0 cursor writes via API or CLI
      syncSessionUsage(repoA, {
        readonly: false,
        claudeProjectsDir: claudeDir,
        codexSessionsDir: codexDir,
        nowMs,
      });
      expect(existsSync(cursorPathA)).toBe(false);
      await cliMain(["telemetry", "sync", "--sessions"]);
      expect(existsSync(cursorPathA)).toBe(false);

      // 1b. Declined consent: 0 cursor writes
      declineTelemetry(repoA);
      syncSessionUsage(repoA, {
        readonly: false,
        claudeProjectsDir: claudeDir,
        codexSessionsDir: codexDir,
        nowMs,
      });
      expect(existsSync(cursorPathA)).toBe(false);
      await cliMain(["telemetry", "sync", "--sessions"]);
      expect(existsSync(cursorPathA)).toBe(false);

      // 1c & 1d. Kill-switches override active consent (DO_NOT_TRACK=1 & LOGNEXUS_TELEMETRY_DISABLED=1)
      enableTelemetry({ cwd: repoA, acceptTerms: true });
      for (const envKey of ["DO_NOT_TRACK", "LOGNEXUS_TELEMETRY_DISABLED"] as const) {
        process.env[envKey] = "1";
        const killedBlock = syncSessionUsage(repoA, {
          readonly: false,
          claudeProjectsDir: claudeDir,
          codexSessionsDir: codexDir,
          nowMs,
        });
        expect(killedBlock.repoUsage.measuredTurns).toBe(0);
        expect(existsSync(cursorPathA)).toBe(false);

        logs.length = 0;
        await cliMain(["telemetry", "sync", "--sessions"]);
        expect(logs.join("\n")).toContain("disabled by environment flag");
        expect(existsSync(cursorPathA)).toBe(false);

        logs.length = 0;
        await cliMain(["telemetry", "windows", "--dir", repoA, "--machine", "--json"]);
        const killedWin = SubscriptionWindowsBatchReportSchema.parse(JSON.parse(logs.join("\n")));
        expect(killedWin.repos).toEqual({});
        expect(killedWin.machineWindows).toEqual([]);
        expect(existsSync(cursorPathA)).toBe(false);
        delete process.env[envKey];
      }

      // 2. Consented repoA writes Zero-PII, repo-scoped usage-cursors.json
      const synced1 = syncSessionUsage(repoA, {
        readonly: false,
        claudeProjectsDir: claudeDir,
        codexSessionsDir: codexDir,
        nowMs,
      });
      expect(synced1.repoUsage.measuredTurns).toBe(2);
      expect(existsSync(cursorPathA)).toBe(true);

      const rawCursorJson = readFileSync(cursorPathA, "utf8");
      expect(rawCursorJson).not.toContain(repoA);
      expect(rawCursorJson).not.toContain(repoB);
      expect(rawCursorJson).not.toContain("repo-alpha");
      expect(rawCursorJson).not.toContain("repo-beta");
      expect(rawCursorJson).not.toContain(fakeHome);
      expect(rawCursorJson).not.toContain("fake-home");
      expect(rawCursorJson).not.toContain("private-b");
      expect(rawCursorJson).not.toContain('"gitBranch"');
      expect(rawCursorJson).not.toContain('"encodedProjectDir"');

      const parsedCursors = JSON.parse(rawCursorJson) as {
        files: Record<string, { events: Array<{ requestId?: string; outputTokens: number }> }>;
      };
      expect(Object.keys(parsedCursors.files)).toHaveLength(2);
      expect(rawCursorJson).not.toContain("req_b1");
      expect(Object.values(parsedCursors.files).flatMap((f) => f.events)).toHaveLength(2);

      // Incremental append to Codex session (no new session_meta) still attributes to repoA
      appendFileSync(codexFileA, `${mkX("2026-12-28T11:20:00Z", [900, 400, 220, 40])}\n`);
      const synced2 = syncSessionUsage(repoA, {
        readonly: false,
        claudeProjectsDir: claudeDir,
        codexSessionsDir: codexDir,
        nowMs,
      });
      expect(synced2.repoUsage.measuredTurns).toBe(3);
      expect(synced2.repoUsage.outputTokens).toBe(50 + 100 + 120);

      // 3. clearTelemetry removes usage-cursors.json
      clearTelemetry(repoA);
      expect(existsSync(cursorPathA)).toBe(false);
    } finally {
      logSpy.mockRestore();
      process.chdir(savedCwd);
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedUserProfile;
      if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = savedCodexHome;
      if (savedDnt === undefined) delete process.env.DO_NOT_TRACK;
      else process.env.DO_NOT_TRACK = savedDnt;
      if (savedDisabled === undefined) delete process.env.LOGNEXUS_TELEMETRY_DISABLED;
      else process.env.LOGNEXUS_TELEMETRY_DISABLED = savedDisabled;
    }
  });
});
