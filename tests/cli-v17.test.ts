import { execFileSync, execSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleStatus, hasStandaloneHelpFlag, main } from "../src/cli.js";
import { handleTaskCli } from "../src/cli-v17.js";
import type { EnforcedReviewGateMode, ReviewGateMode } from "../src/index.js";
import { LOGNEXUS_NOTES_REF, readCommitNotes } from "../src/notes/ndjson-notes.js";
import { attachNote } from "../src/notes/notes.js";
import { resolveScopeSync } from "../src/state/split-scope.js";

let activeGhViewPayload: string | null = null;

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: ((
      file: string,
      args?: readonly string[],
      options?: import("node:child_process").ExecFileSyncOptions,
    ) => {
      if (
        file === "gh" &&
        activeGhViewPayload !== null &&
        Array.isArray(args) &&
        args[0] === "pr" &&
        args[1] === "view"
      ) {
        if (options && "encoding" in options && options.encoding) {
          return activeGhViewPayload;
        }
        return Buffer.from(activeGhViewPayload, "utf8");
      }
      return actual.execFileSync(file, args, options);
    }) as typeof actual.execFileSync,
  };
});

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
  }).trim();
}

afterEach(() => {
  activeGhViewPayload = null;
  vi.restoreAllMocks();
});

afterEach(async () => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function setupCliV17Repo() {
  const root = await makeTempDir("lognexus-cli-v17-");
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  git(["init", "--bare", origin], root);
  await fsp.mkdir(path.join(repo, ".lognexus"), { recursive: true });
  git(["init", "-b", "main"], repo);
  git(["config", "user.name", "Cli Tester"], repo);
  git(["config", "user.email", "tester@example.com"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  git(["remote", "add", "origin", origin], repo);
  await fsp.writeFile(
    path.join(repo, ".lognexus", "routing.md"),
    "routing: auto\nreview_gate: intra-fleet\n",
    "utf8",
  );
  await fsp.writeFile(path.join(repo, "README.md"), "# Seed\n", "utf8");
  git(["add", "-A"], repo);
  git(["commit", "-m", "chore(#0/T0): seed base"], repo);
  git(["push", "-u", "origin", "main"], repo);
  const baseSha = git(["rev-parse", "HEAD"], repo);

  const branch = "issue/127-cli-test";
  git(["checkout", "-b", branch, baseSha], repo);
  return { root, repo, baseSha, branch };
}

describe("LogNexus v1.7.0 CLI surface (src/cli.ts + src/cli-v17.ts)", () => {
  it("supports scope init/list/status, handoff --focus/--show/--scope, handleStatus(targetDir), and ReviewGateMode exports", async () => {
    const { root, repo, branch } = await setupCliV17Repo();
    const prevCwd = process.cwd();
    const logs: string[] = [];
    const errs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errs.push(parts.map(String).join(" "));
    });

    try {
      process.chdir(repo);
      expect(
        await main([
          "scope",
          "init",
          "--branch",
          branch,
          "--linked-issue",
          "127",
          "--planned-by",
          "google/gemini-4-carbon-high (antigravity)",
        ]),
      ).toBe(0);

      expect(
        await main([
          "state",
          "set-task",
          "T1",
          "Add CLI test target",
          "--allowed",
          "src/target.ts",
          "--tier",
          "tier-2",
        ]),
      ).toBe(0);
      await fsp.mkdir(path.join(repo, "src"), { recursive: true });
      await fsp.writeFile(path.join(repo, "src", "target.ts"), "export const x = 1;\n", "utf8");
      execSync(
        'git add src/target.ts && git commit -m "feat(#127/T1): add target" -m "Planned-by: google/gemini-4-carbon-high (antigravity)" -m "Authored-by: google/gemini-4-hydrogen-high (antigravity)"',
        { cwd: repo, stdio: "ignore" },
      );
      git(["push", "-u", "origin", branch], repo);
      const tipSha = git(["rev-parse", "HEAD"], repo);

      logs.length = 0;
      expect(await main(["scope", "list", "--json"])).toBe(0);
      expect(logs.join("\n")).toContain(branch);

      logs.length = 0;
      expect(await main(["status", "--json"])).toBe(0);
      expect(logs.join("\n")).toContain('"scopeKey": "issue__127-cli-test"');

      logs.length = 0;
      expect(await main(["handoff", "--focus", "Verify PR4 CLI focus"])).toBe(0);
      expect(logs.join("\n")).toContain("Verify PR4 CLI focus");
      logs.length = 0;
      expect(await main(["handoff", "--show", "--json"])).toBe(0);
      expect(logs.join("\n")).toContain("Verify PR4 CLI focus");

      // Scoped --prompt / --review from main must target the requested scope without creating .lognexus/handoff.md on main
      git(["checkout", "main"], repo);
      logs.length = 0;
      expect(await main(["handoff", "--scope", "issue__127-cli-test", "--prompt"])).toBe(0);
      expect(logs.join("\n")).toContain("#127");
      expect(logs.join("\n")).toContain(branch);
      logs.length = 0;
      expect(
        await main(["handoff", "--scope", "issue__127-cli-test", "--review", "--pr", "127"]),
      ).toBe(0);
      expect(logs.join("\n")).toContain(tipSha);
      expect(logs.join("\n")).toContain("gh pr merge 127");
      await expect(fsp.access(path.join(repo, ".lognexus", "handoff.md"))).rejects.toThrow();

      // handleStatus(repo, ["--json"]) works even when process.cwd() is outside repo
      process.chdir(root);
      logs.length = 0;
      expect(await handleStatus(repo, ["--json"])).toBe(0);
      expect(JSON.parse(logs.join("\n")).kind).toBe("UNSCOPED");

      // Exported ReviewGateMode keeps "auto" while EnforcedReviewGateMode narrows enforced modes
      const configuredGateMode: ReviewGateMode = "auto";
      const enforcedGateMode: EnforcedReviewGateMode = "intra-fleet";
      expect(configuredGateMode).toBe("auto");
      expect(enforcedGateMode).toBe("intra-fleet");
    } finally {
      process.chdir(prevCwd);
    }
  }, 180_000);

  it("supports review prepare/show/status, seal --dry-run, audit ^1/^2, check-protected ^1/^2, gc, and detached HEAD exit 2", async () => {
    const { repo, baseSha, branch } = await setupCliV17Repo();
    const prevCwd = process.cwd();
    const savedEnv = { ...process.env };
    const prevTty = process.stdin.isTTY;

    const logs: string[] = [];
    const errs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errs.push(parts.map(String).join(" "));
    });

    try {
      process.chdir(repo);
      expect(
        await main([
          "scope",
          "init",
          "--branch",
          branch,
          "--linked-issue",
          "127",
          "--planned-by",
          "google/gemini-4-carbon-high (antigravity)",
        ]),
      ).toBe(0);
      expect(
        await main([
          "state",
          "set-task",
          "T1",
          "Add CLI test target",
          "--allowed",
          "src/target.ts",
          "--tier",
          "tier-2",
        ]),
      ).toBe(0);
      await fsp.mkdir(path.join(repo, "src"), { recursive: true });
      await fsp.writeFile(path.join(repo, "src", "target.ts"), "export const x = 1;\n", "utf8");
      execSync(
        'git add src/target.ts && git commit -m "feat(#127/T1): add target" -m "Planned-by: google/gemini-4-carbon-high (antigravity)" -m "Authored-by: google/gemini-4-hydrogen-high (antigravity)"',
        { cwd: repo, stdio: "ignore" },
      );
      git(["push", "-u", "origin", branch], repo);
      const tipSha = git(["rev-parse", "HEAD"], repo);

      logs.length = 0;
      expect(
        await main([
          "review",
          "prepare",
          "T1",
          "--verdict",
          "APPROVED",
          "--summary",
          "Verified cleanly",
          "--reviewer",
          "google/gemini-4-neon-high (antigravity)",
        ]),
      ).toBe(0);
      logs.length = 0;
      expect(await main(["review", "show", "T1"])).toBe(0);
      expect(logs.join("\n")).toContain("google/gemini-4-neon-high (antigravity)");

      // #146: review show with optional taskId and --markdown
      logs.length = 0;
      expect(await main(["review", "show", "--markdown"])).toBe(0);
      expect(logs.join("\n")).toContain("# Pending Review: T1 [APPROVED]");
      expect(logs.join("\n")).toContain("Verified cleanly");
      logs.length = 0;
      expect(await main(["review", "show"])).toBe(0);
      expect(JSON.parse(logs.join("\n")).task).toBe("T1");

      // #146: scope show, scope tasks, task list (allowed under builder), and scope check-overlap / task set --strict-disjoint
      logs.length = 0;
      expect(await main(["scope", "show", "--json"])).toBe(0);
      expect(JSON.parse(logs.join("\n")).tasks.T1.allowedFiles).toContain("src/target.ts");

      process.env.LOGNEXUS_ROLE = "builder";
      logs.length = 0;
      expect(await main(["scope", "tasks", "--json"])).toBe(0);
      expect(JSON.parse(logs.join("\n")).tasks[0]?.id).toBe("T1");
      logs.length = 0;
      expect(await main(["task", "list", "--json"])).toBe(0);
      expect(JSON.parse(logs.join("\n")).tasks[0]?.id).toBe("T1");
      await expect(
        handleTaskCli(["set", "T2", "Next", "--allowed", "src/other.ts"], repo),
      ).rejects.toThrow(/REVIEW_ROLE_FORBIDDEN|cannot mutate/);
      delete process.env.LOGNEXUS_ROLE;

      // Clean scope check-overlap + task set with sibling overlap (warn default vs --strict-disjoint / strictDisjoint)
      git(["checkout", "-b", "issue/199-sibling-overlap", baseSha], repo);
      expect(
        await main(["scope", "init", "--branch", "issue/199-sibling-overlap", "--base", baseSha]),
      ).toBe(0);
      errs.length = 0;
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation((chunk: string | Uint8Array) => {
          errs.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
          return true;
        });
      expect(
        await main([
          "task",
          "set",
          "T1",
          "Overlapping default warn",
          "--allowed",
          "src/target.ts",
          "--budget",
          "narrow",
        ]),
      ).toBe(0);
      stderrSpy.mockRestore();
      expect(errs.join("\n")).toContain("WARNING");
      expect(
        await main([
          "task",
          "set",
          "T2",
          "Overlapping strict flag",
          "--queue",
          "--allowed",
          "src/target.ts",
          "--budget",
          "narrow",
          "--strict-disjoint",
        ]),
      ).toBe(1);
      expect(errs.join("\n")).toContain("SCOPE_OVERLAP_CONFLICT");
      await expect(
        handleTaskCli(["set", "T2", "--stdin-json"], repo, {
          readStdinSync: () =>
            JSON.stringify({
              title: "Strict stdin overlap",
              allowed: ["src/target.ts"],
              budget: "narrow",
              queue: true,
              strictDisjoint: true,
            }),
        }),
      ).rejects.toThrow(/overlap/i);

      logs.length = 0;
      expect(
        await main(["scope", "check-overlap", "--allowed", "src/target.ts", "--strict", "--json"]),
      ).toBe(1);
      const overlapJson = JSON.parse(logs.join("\n")) as { clean: boolean; overlaps: unknown[] };
      expect(overlapJson.clean).toBe(false);
      expect(overlapJson.overlaps.length).toBeGreaterThan(0);

      git(["checkout", branch], repo);
      expect(await main(["scope", "reset", "--scope", "issue__199-sibling-overlap"])).toBe(0);
      git(["branch", "-D", "issue/199-sibling-overlap"], repo);
      logs.length = 0;
      expect(await main(["review", "status", "--json"])).toBe(0);
      expect(JSON.parse(logs.join("\n"))[0]?.approvedReviewTask).toBe("T1");

      // seal --dry-run and seal --dry-run --json BEFORE branch is merged into main
      activeGhViewPayload = JSON.stringify({
        number: 127,
        state: "OPEN",
        headRefOid: tipSha,
        headRefName: branch,
        baseRefName: "main",
      });
      delete process.env.CI;
      delete process.env.LOGNEXUS_NONINTERACTIVE;
      delete process.env.CLAUDECODE;
      delete process.env.CLAUDE_CODE_ENTRYPOINT;
      for (const key of Object.keys(process.env)) {
        if (key.startsWith("ANTIGRAVITY_")) {
          delete process.env[key];
        }
      }
      Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });

      logs.length = 0;
      expect(await main(["seal", "--dry-run", "--no-color"])).toBe(0);
      expect(logs.join("\n")).toContain("SEAL DRY-RUN PREVIEW // DETERMINISTIC MERGE GATE");
      expect(logs.join("\n")).toContain("READY TO SEAL -> ejecuta: npx lognexus seal");

      logs.length = 0;
      expect(await main(["seal", "--dry-run", "--json"])).toBe(0);
      expect(JSON.parse(logs.join("\n")).prRef).toBe("127");

      // Synthetic merge commit to verify ^1/^2 parent-traversal flags used by CI template and gc
      git(["checkout", "main"], repo);
      git(["merge", "--no-ff", "-m", "Merge test branch", branch], repo);
      const mergeSha = git(["rev-parse", "HEAD"], repo);
      git(["checkout", branch], repo);

      logs.length = 0;
      expect(
        await main([
          "audit",
          "--base",
          `${mergeSha}^1`,
          "--head",
          `${mergeSha}^2`,
          "--ci",
          "--json",
        ]),
      ).toBe(0);
      expect(JSON.parse(logs.join("\n")).valid).toBe(true);

      logs.length = 0;
      expect(
        await main([
          "check-protected",
          "--base",
          `${mergeSha}^1`,
          "--head",
          `${mergeSha}^2`,
          "--signers-from",
          `${mergeSha}^1`,
        ]),
      ).toBe(0);
      expect(JSON.parse(logs.join("\n")).clean).toBe(true);

      // Unknown v1 audit flag fails closed with exit code 1
      expect(await main(["audit", "--unknown-flag"])).toBe(1);

      // Unsigned check-protected bypass flags MUST fail with exit code 1
      expect(await main(["check-protected", "--allow-system-paths"])).toBe(1);

      // gc JSON output
      logs.length = 0;
      expect(await main(["scope", "gc", "--json"])).toBe(0);
      expect(JSON.parse(logs.join("\n"))).toHaveProperty("kept");

      // Detached HEAD on a non-base commit contained by 2 scopes -> AMBIGUOUS_DETACHED_SCOPE exit code 2
      git(["checkout", "-b", "issue/128-second-scope", baseSha], repo);
      await fsp.writeFile(path.join(repo, "shared.txt"), "shared\n", "utf8");
      git(["add", "shared.txt"], repo);
      git(["commit", "-m", "chore(#128/T0): shared commit"], repo);
      const sharedSha = git(["rev-parse", "HEAD"], repo);
      expect(
        await main(["scope", "init", "--branch", "issue/128-second-scope", "--base", baseSha]),
      ).toBe(0);
      git(["checkout", "-b", "issue/129-third-scope", sharedSha], repo);
      expect(
        await main(["scope", "init", "--branch", "issue/129-third-scope", "--base", baseSha]),
      ).toBe(0);
      git(["checkout", "--detach", sharedSha], repo);
      expect(await main(["scope", "status"])).toBe(2);
      expect(await main(["status", "--json"])).toBe(2);
    } finally {
      activeGhViewPayload = null;
      Object.defineProperty(process.stdin, "isTTY", { value: prevTty, configurable: true });
      for (const key of Object.keys(process.env)) {
        if (!(key in savedEnv)) {
          delete process.env[key];
        }
      }
      for (const [key, val] of Object.entries(savedEnv)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
      process.chdir(prevCwd);
    }
  }, 180_000);

  it("enforces R2-m1 NOTES_LEGACY_MULTILINE on note sync and normalizes with --normalize", async () => {
    const repo = await makeTempDir("lognexus-note-sync-cli-");
    git(["init", "-b", "main"], repo);
    git(["config", "user.name", "Sync Tester"], repo);
    git(["config", "user.email", "sync@example.com"], repo);
    await fsp.writeFile(path.join(repo, "seed.txt"), "seed\n", "utf8");
    git(["add", "seed.txt"], repo);
    git(["commit", "-m", "chore(#0/T0): seed"], repo);

    const legacy = JSON.stringify({ issue: { id: 127 }, subtask: { id: "T2" } }, null, 2);
    attachNote(legacy, "HEAD", { cwd: repo });

    const prevCwd = process.cwd();
    const logs: string[] = [];
    const errs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errs.push(parts.map(String).join(" "));
    });

    try {
      process.chdir(repo);
      // Negative check: note sync without --normalize fails closed with exit 1
      expect(await main(["note", "sync", "--no-push"])).toBe(1);
      expect(errs.join("\n")).toContain("NOTES_LEGACY_MULTILINE");

      // With --normalize: succeeds (exit 0) and converts note to canonical 1-line NDJSON
      logs.length = 0;
      expect(await main(["note", "sync", "--no-push", "--normalize", "--json"])).toBe(0);
      expect(JSON.parse(logs.join("\n")).normalizedCount).toBe(1);
      const after = readCommitNotes(repo, "HEAD", LOGNEXUS_NOTES_REF);
      expect(after.isLegacyMultiline).toBe(false);
      expect(after.records).toHaveLength(1);
    } finally {
      process.chdir(prevCwd);
    }
  }, 180_000);

  it("T2 (#148): supports task set --scope and state set-task --scope from primary main while keeping role guards, strictDisjoint, and linked-worktree SCOPE_UNSCOPED", async () => {
    const root = await makeTempDir("lognexus-cli-main-scope-");
    const repo = path.join(root, "repo");
    const wtBeta = path.join(root, "wt-beta");
    await fsp.mkdir(path.join(repo, ".lognexus"), { recursive: true });
    git(["init", "-b", "main"], repo);
    git(["config", "user.name", "Cli Tester"], repo);
    git(["config", "user.email", "tester@example.com"], repo);
    git(["config", "commit.gpgsign", "false"], repo);
    await fsp.writeFile(
      path.join(repo, ".lognexus", "routing.md"),
      "routing: auto\nreview_gate: intra-fleet\n",
      "utf8",
    );
    await fsp.writeFile(path.join(repo, "README.md"), "# Seed\n", "utf8");
    git(["add", "-A"], repo);
    git(["commit", "-m", "chore(#0/T0): seed base"], repo);
    git(["branch", "issue/148-main-scope"], repo);
    git(["worktree", "add", "-b", "issue/149-linked-beta", wtBeta, "main"], repo);

    const prevCwd = process.cwd();
    const prevRole = process.env.LOGNEXUS_ROLE;
    const prevEnvScope = process.env.LOGNEXUS_SCOPE;
    delete process.env.LOGNEXUS_ROLE;
    delete process.env.LOGNEXUS_SCOPE;

    const logs: string[] = [];
    const errs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errs.push(parts.map(String).join(" "));
    });

    try {
      // Seed active beta task in linked worktree so disjoint conflict checks can run against it
      process.chdir(wtBeta);
      expect(
        await main(["scope", "init", "--branch", "issue/149-linked-beta", "--linked-issue", "149"]),
      ).toBe(0);
      expect(
        await main([
          "task",
          "set",
          "T1",
          "Beta active",
          "--allowed",
          "src/beta.ts",
          "--budget",
          "narrow",
        ]),
      ).toBe(0);

      // Return to primary checkout on main
      process.chdir(repo);

      // Role guards block builder even when --scope is passed from main, while reviewer and orchestrator are allowed
      process.env.LOGNEXUS_ROLE = "builder";
      await expect(
        handleTaskCli(["set", "T1", "Blocked", "--scope", "issue__148-main-scope"], repo),
      ).rejects.toMatchObject({ code: "REVIEW_ROLE_FORBIDDEN" });
      process.env.LOGNEXUS_ROLE = "reviewer";
      expect(
        await handleTaskCli(
          ["set", "T1", "Reviewer allowed", "--scope", "issue__148-main-scope"],
          repo,
        ),
      ).toBe(0);
      delete process.env.LOGNEXUS_ROLE;

      // task set --scope and --queue from main
      logs.length = 0;
      expect(
        await main([
          "task",
          "set",
          "T1",
          "Primary task set",
          "--scope",
          "issue__148-main-scope",
          "--allowed",
          "src/alpha.ts",
          "--budget",
          "narrow",
          "--planned-by",
          "google/gemini-4-carbon-high (antigravity)",
        ]),
      ).toBe(0);
      expect(logs.join("\n")).toContain("Active subtask set: T1");

      logs.length = 0;
      expect(
        await main([
          "task",
          "set",
          "T2",
          "Queued task set",
          "--scope",
          "issue__148-main-scope",
          "--queue",
          "--allowed",
          "tests/alpha.test.ts",
          "--planned-by",
          "google/gemini-4-carbon-high (antigravity)",
        ]),
      ).toBe(0);
      expect(logs.join("\n")).toContain("Queued subtask set: T2");

      // state set-task --scope --queue from main
      expect(
        await main([
          "state",
          "set-task",
          "T3",
          "Queued via state set-task",
          "--scope",
          "issue__148-main-scope",
          "--queue",
          "--allowed",
          "tests/beta.test.ts",
        ]),
      ).toBe(0);

      // --strict-disjoint and --stdin-json strictDisjoint enforce overlap conflict from main
      errs.length = 0;
      expect(
        await main([
          "task",
          "set",
          "T4",
          "Overlap strict CLI",
          "--scope",
          "issue__148-main-scope",
          "--queue",
          "--allowed",
          "src/beta.ts",
          "--strict-disjoint",
        ]),
      ).toBe(1);
      expect(errs.join("\n")).toContain("SCOPE_OVERLAP_CONFLICT");

      await expect(
        handleTaskCli(["set", "T4", "--scope", "issue__148-main-scope", "--stdin-json"], repo, {
          readStdinSync: () =>
            JSON.stringify({
              title: "Overlap strict stdin",
              allowed: ["src/beta.ts"],
              queue: true,
              strictDisjoint: true,
            }),
        }),
      ).rejects.toMatchObject({ code: "SCOPE_OVERLAP_CONFLICT" });

      const resolved = resolveScopeSync({ cwd: repo, explicitScope: "issue__148-main-scope" });
      expect(resolved.kind).toBe("SCOPED");
      if (resolved.kind !== "SCOPED") throw new Error("Expected SCOPED resolution");
      expect(resolved.state?.linkedIssueId).toBe(148);
      expect(resolved.state?.activeTask).toBe("T1");
      expect(resolved.state?.tasks.T2?.startedAt).toBeUndefined();
      expect(resolved.state?.tasks.T3?.allowedFiles).toEqual(["tests/beta.test.ts"]);
      expect(resolved.state?.tasks.T4).toBeUndefined();
      await expect(fsp.access(path.join(repo, ".lognexus", "handoff.md"))).rejects.toThrow();

      // LOGNEXUS_SCOPE alone on main MUST fail with SCOPE_UNSCOPED
      process.env.LOGNEXUS_SCOPE = "issue__148-main-scope";
      errs.length = 0;
      expect(await main(["task", "set", "T9", "Env on main"])).toBe(1);
      expect(errs.join("\n")).toContain("SCOPE_UNSCOPED");
      errs.length = 0;
      expect(await main(["state", "set-task", "T9", "Env state on main"])).toBe(1);
      expect(errs.join("\n")).toContain("SCOPE_UNSCOPED");

      // Secondary linked worktree MUST reject both LOGNEXUS_SCOPE and explicit --scope
      process.chdir(wtBeta);
      errs.length = 0;
      expect(await main(["task", "set", "T9", "Env on linked wt"])).toBe(1);
      expect(errs.join("\n")).toContain("SCOPE_UNSCOPED");

      delete process.env.LOGNEXUS_SCOPE;
      errs.length = 0;
      expect(
        await main(["task", "set", "T9", "Flag on linked wt", "--scope", "issue__148-main-scope"]),
      ).toBe(1);
      expect(errs.join("\n")).toContain("SCOPE_UNSCOPED");

      errs.length = 0;
      expect(
        await main([
          "state",
          "set-task",
          "T9",
          "State flag on linked wt",
          "--scope",
          "issue__148-main-scope",
        ]),
      ).toBe(1);
      expect(errs.join("\n")).toContain("SCOPE_UNSCOPED");

      const finalScope = resolveScopeSync({ cwd: repo, explicitScope: "issue__148-main-scope" });
      if (finalScope.kind === "SCOPED") {
        expect(finalScope.state?.tasks.T9).toBeUndefined();
      }
    } finally {
      if (prevRole === undefined) delete process.env.LOGNEXUS_ROLE;
      else process.env.LOGNEXUS_ROLE = prevRole;
      if (prevEnvScope === undefined) delete process.env.LOGNEXUS_SCOPE;
      else process.env.LOGNEXUS_SCOPE = prevEnvScope;
      process.chdir(prevCwd);
    }
  }, 180_000);

  it("enforces --role guards, contradiction checks with LOGNEXUS_ROLE, boolean help flags, and review sign --ratify-protected TTY gate", async () => {
    const repo = await makeTempDir("lognexus-cli-role-");
    await fsp.mkdir(path.join(repo, ".lognexus"), { recursive: true });
    git(["init", "-b", "main"], repo);
    git(["config", "user.name", "Cli Tester"], repo);
    git(["config", "user.email", "tester@example.com"], repo);
    git(["config", "commit.gpgsign", "false"], repo);
    await fsp.writeFile(path.join(repo, "README.md"), "# Seed\n", "utf8");
    git(["add", "-A"], repo);
    git(["commit", "-m", "chore(#0/T0): seed base"], repo);
    git(["branch", "issue/163-role-scope"], repo);

    const prevCwd = process.cwd();
    const prevRole = process.env.LOGNEXUS_ROLE;
    delete process.env.LOGNEXUS_ROLE;
    const errs: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errs.push(parts.map(String).join(" "));
    });

    try {
      process.chdir(repo);

      // Value-taking vs boolean flags in hasStandaloneHelpFlag
      expect(hasStandaloneHelpFlag(["seal", "--role", "--help"])).toBe(false);
      expect(hasStandaloneHelpFlag(["seal", "--ratify-protected", "--help"])).toBe(true);
      expect(hasStandaloneHelpFlag(["state", "sync", "--legacy", "--help"])).toBe(true);

      // Contradiction with LOGNEXUS_ROLE throws REVIEW_ROLE_FORBIDDEN
      process.env.LOGNEXUS_ROLE = "builder";
      errs.length = 0;
      expect(await main(["task", "set", "T1", "Mismatch", "--role", "reviewer"])).toBe(1);
      expect(errs.join("\n")).toContain("REVIEW_ROLE_FORBIDDEN");
      delete process.env.LOGNEXUS_ROLE;

      // Reviewer blocked on commit and handoff
      for (const argv of [
        ["commit", "--role", "reviewer", "-m", "feat(#163/T1): blocked"],
        ["handoff", "--role", "reviewer"],
      ]) {
        errs.length = 0;
        expect(await main(argv)).toBe(1);
        expect(errs.join("\n")).toContain("REVIEW_ROLE_FORBIDDEN");
      }

      // Builder blocked on review prepare/sign, seal, task set, and state set-task
      for (const argv of [
        [
          "review",
          "prepare",
          "T1",
          "--role",
          "builder",
          "--verdict",
          "APPROVED",
          "--summary",
          "nope",
          "--reviewer",
          "anthropic/claude-opus-4-6 (claude-code)",
        ],
        [
          "review",
          "sign",
          "T1",
          "--role",
          "builder",
          "--key",
          "fake.key",
          "--signer",
          "reviewer@example.com",
        ],
        ["seal", "--role", "builder", "--dry-run"],
        ["task", "set", "T1", "Nope", "--role", "builder", "--scope", "issue__163-role-scope"],
        [
          "state",
          "set-task",
          "T1",
          "Nope",
          "--role",
          "builder",
          "--scope",
          "issue__163-role-scope",
        ],
      ]) {
        errs.length = 0;
        expect(await main(argv)).toBe(1);
        expect(errs.join("\n")).toContain("REVIEW_ROLE_FORBIDDEN");
      }

      // Orchestrator and reviewer are allowed on task set / state set-task
      expect(
        await main([
          "task",
          "set",
          "T1",
          "Orchestrator set",
          "--role",
          "orchestrator",
          "--scope",
          "issue__163-role-scope",
        ]),
      ).toBe(0);
      expect(
        await main([
          "state",
          "set-task",
          "T2",
          "Reviewer queued",
          "--role",
          "reviewer",
          "--queue",
          "--scope",
          "issue__163-role-scope",
        ]),
      ).toBe(0);

      // review sign --ratify-protected fails closed in non-TTY / agent environment
      errs.length = 0;
      expect(
        await main([
          "review",
          "sign",
          "T1",
          "--scope",
          "issue__163-role-scope",
          "--key",
          "fake.key",
          "--signer",
          "reviewer@example.com",
          "--ratify-protected",
        ]),
      ).toBe(1);
      expect(errs.join("\n")).toContain("REVIEW_NONINTERACTIVE_FORBIDDEN");
    } finally {
      if (prevRole === undefined) delete process.env.LOGNEXUS_ROLE;
      else process.env.LOGNEXUS_ROLE = prevRole;
      process.chdir(prevCwd);
    }
  }, 120_000);
});
