import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execGitSafe } from "../src/git/git-safe.js";
import { setSubtask } from "../src/state/manager.js";
import {
  activateScopeTask,
  advanceActiveTaskAfterFinish,
  assertCanCommitCode,
  bindWorktreeToScope,
  branchToScopeKey,
  checkActiveScopeOverlaps,
  checkActiveScopeOverlapsSync,
  compareTaskIdsNatural,
  computeBranchRatifiableBlobs,
  detectBranchRangeDrift,
  detectWorkingTreeDrift,
  doScopePatternsOverlap,
  findTamperedLocalGuardFiles,
  gcOrphanScopes,
  initializeScopeState,
  inspectScopeContract,
  inspectScopeContractSync,
  isScopeMergedIntoBase,
  listActiveScopeKeysSync,
  matchesAnyGlob,
  mutateScopeState,
  mutateScopeStateSync,
  resetScope,
  resolveScope,
  resolveScopeSync,
  setOrQueueScopeTask,
  withScopeLockSync,
} from "../src/state/split-scope.js";
import {
  fromUpstreamLognexusState,
  type ScopeStateV2,
  toUpstreamLognexusState,
  type UpstreamLognexusState,
} from "../src/state/upstream-adapter.js";
import { SplitScopeError, sleep, withScopeLock } from "../src/utils/ntfs-io.js";

const tempRoots: string[] = [];

function git(cwd: string, args: string[]): string {
  return execGitSafe(args, { cwd }).stdout;
}

function createTempRepo(): { repoDir: string; mainSha: string } {
  const repoDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "lognexus-ss-")));
  tempRoots.push(repoDir);
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Test User"]);
  git(repoDir, ["config", "user.email", "test@example.com"]);
  git(repoDir, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# test\n", "utf8");
  git(repoDir, ["add", "README.md"]);
  git(repoDir, ["commit", "-m", "init"]);
  const mainSha = git(repoDir, ["rev-parse", "HEAD"]);
  return { repoDir, mainSha };
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe("ScopeStateV2 <-> Upstream 1.0.0 Adapter (src/state/upstream-adapter.ts)", () => {
  it("projects and hydrates ScopeStateV2 with custom branch prefixes and rejects unsafe branches", () => {
    const scopeState: ScopeStateV2 = {
      schemaVersion: 2,
      scopeKey: "custom__fix-worktree-sync",
      branch: "custom/fix-worktree-sync",
      baseSha: "a".repeat(40),
      linkedIssueId: 77,
      status: "ACTIVE",
      activeTask: "T2",
      tasks: {
        T1: {
          id: "T1",
          title: "Initial prep",
          allowedFiles: ["src/a.ts"],
          forbiddenFiles: [],
          decisionBudget: "narrow",
          decisionsUsed: 0,
          completed: true,
        },
        T2: {
          id: "T2",
          title: "Parser",
          allowedFiles: ["src/**"],
          forbiddenFiles: ["src/mcp/tools.ts"],
          decisionBudget: "narrow",
          decisionsUsed: 1,
          startedAt: "2026-12-10T10:00:00.000Z",
          durationSec: 42,
          verificationCmd: "npm test",
          assignee: "google/gemini-4-hydrogen-high (antigravity)",
          isolation: "swarm",
          swarmWorkers: 2,
          swarmPosts: 4,
        },
      },
      createdAt: "2026-12-10T10:00:00.000Z",
      updatedAt: "2026-12-10T10:05:00.000Z",
    };

    const projected = toUpstreamLognexusState(scopeState, {
      extraBranchPrefixes: ["custom"],
    });
    expect(projected.schemaVersion).toBe("1.0.0");
    expect(projected.activeIssue?.id).toBe(77);
    expect(projected.activeIssue?.title).toBe("fix worktree sync");
    expect(projected.completedSubtasks).toEqual(["T1"]);
    expect(projected.currentSubtask?.startedAt).toBe("2026-12-10T10:00:00.000Z");
    expect(projected.currentSubtask?.durationSec).toBe(42);
    expect(projected.currentSubtask?.contract?.swarmPosts).toBe(4);

    const hydrated = fromUpstreamLognexusState(projected, "b".repeat(40), {
      extraBranchPrefixes: ["custom"],
    });
    expect(hydrated.scopeKey).toBe("custom__fix-worktree-sync");
    expect(hydrated.linkedIssueId).toBe(77);
    expect(hydrated.tasks.T1?.completed).toBe(true);
    expect(hydrated.tasks.T2?.startedAt).toBe("2026-12-10T10:00:00.000Z");
    expect(hydrated.tasks.T2?.durationSec).toBe(42);
    expect(hydrated.tasks.T2?.swarmPosts).toBe(4);

    const unsafeUpstream: UpstreamLognexusState = {
      ...projected,
      activeIssue: {
        ...(projected.activeIssue as NonNullable<UpstreamLognexusState["activeIssue"]>),
        branch: "../escape",
      },
    };
    expect(() => fromUpstreamLognexusState(unsafeUpstream, "b".repeat(40))).toThrowError(
      SplitScopeError,
    );
  });
});

describe("Split-Scope v0.2 invariants (src/state/split-scope.ts)", () => {
  it("D3: enforces lowercase naming, Jira/Linear keys, and <= 64 char limit", () => {
    expect(branchToScopeKey("issue/42-parser")).toBe("issue__42-parser");
    expect(branchToScopeKey("issue/slm-201-parser")).toBe("issue__slm-201-parser");
    expect(branchToScopeKey("security/7-fix-hooks")).toBe("security__7-fix-hooks");

    expect(() => branchToScopeKey("Issue/42-foo")).toThrowError(SplitScopeError);
    expect(() => branchToScopeKey("issue/42--foo")).toThrowError(SplitScopeError);
    expect(() => branchToScopeKey("issue/42-foo-")).toThrowError(SplitScopeError);
    const over64 = `issue/42-${"a".repeat(60)}`;
    expect(over64.length).toBeGreaterThan(64);
    expect(() => branchToScopeKey(over64)).toThrowError(SplitScopeError);
  });

  it("isolates shared scopes from worktree-local bindings across main and linked worktrees", async () => {
    const { repoDir, mainSha } = createTempRepo();
    git(repoDir, ["checkout", "-b", "issue/42-parser"]);
    await initializeScopeState({ cwd: repoDir, branch: "issue/42-parser", baseRefOrSha: mainSha });

    const wtDir = path.join(repoDir, "..", `wt-${path.basename(repoDir)}`);
    tempRoots.push(wtDir);
    git(repoDir, ["worktree", "add", "--detach", wtDir, mainSha]);

    await bindWorktreeToScope({ cwd: wtDir, scope: "issue/42-parser", reason: "audit" });
    const wtResolved = resolveScopeSync({ cwd: wtDir });
    expect(wtResolved.kind).toBe("SCOPED");
    if (wtResolved.kind === "SCOPED") {
      expect(wtResolved.source).toBe("worktree-binding");
      expect(wtResolved.accessMode).toBe("READ_ONLY");
      expect(wtResolved.bindingFilePath).toContain("lognexus-wt");
      expect(wtResolved.stateFilePath).toContain(
        path.join("lognexus", "scopes", "issue__42-parser"),
      );
    }
  });

  it("D1: ignores ancient detached commits on main and resolves only commits in (baseSha..tip]", async () => {
    const { repoDir, mainSha } = createTempRepo();
    git(repoDir, ["checkout", "-b", "issue/10-alpha"]);
    await initializeScopeState({ cwd: repoDir, branch: "issue/10-alpha", baseRefOrSha: mainSha });
    fs.writeFileSync(path.join(repoDir, "alpha.ts"), "export const a = 1;\n", "utf8");
    git(repoDir, ["add", "alpha.ts"]);
    git(repoDir, ["commit", "-m", "feat(#10/T1): alpha"]);
    const alphaTip = git(repoDir, ["rev-parse", "HEAD"]);

    git(repoDir, ["checkout", "--detach", mainSha]);
    const onMainDetached = await resolveScope({ cwd: repoDir });
    expect(onMainDetached.kind).toBe("UNSCOPED");

    git(repoDir, ["checkout", "--detach", alphaTip]);
    const onAlphaDetached = await resolveScope({ cwd: repoDir });
    expect(onAlphaDetached.kind).toBe("SCOPED");
    if (onAlphaDetached.kind === "SCOPED") {
      expect(onAlphaDetached.source).toBe("detached-contains");
      expect(onAlphaDetached.accessMode).toBe("READ_ONLY");
      expect(onAlphaDetached.scopeKey).toBe("issue__10-alpha");
    }

    git(repoDir, ["checkout", "-b", "issue/11-beta", alphaTip]);
    await initializeScopeState({ cwd: repoDir, branch: "issue/11-beta", baseRefOrSha: mainSha });
    git(repoDir, ["checkout", "--detach", alphaTip]);
    await expect(resolveScope({ cwd: repoDir })).rejects.toMatchObject({
      code: "AMBIGUOUS_DETACHED_SCOPE",
    });
  });

  it("D2: invalidates stale worktree binding when switching to a different contract branch", async () => {
    const { repoDir, mainSha } = createTempRepo();
    git(repoDir, ["checkout", "-b", "issue/42-old"]);
    git(repoDir, ["checkout", "-b", "issue/43-new", mainSha]);
    git(repoDir, ["checkout", "main"]);

    await bindWorktreeToScope({ cwd: repoDir, scope: "issue/42-old" });
    git(repoDir, ["checkout", "issue/43-new"]);
    const onNew = await resolveScope({ cwd: repoDir });
    expect(onNew.kind).toBe("SCOPED");
    if (onNew.kind === "SCOPED") {
      expect(onNew.scopeKey).toBe("issue__43-new");
      expect(onNew.source).toBe("active-branch");
      expect(fs.existsSync(onNew.bindingFilePath)).toBe(false);
    }

    git(repoDir, ["checkout", "main"]);
    const backOnMain = await resolveScope({ cwd: repoDir });
    expect(backOnMain.kind).toBe("UNSCOPED");
  });

  it("D4 + MAJOR-3a: checks {a,b} braces, renames, working tree, and committed branch history with ratifiedBlobs", async () => {
    const { repoDir } = createTempRepo();
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src", "old.ts"), "export const x = 1;\n", "utf8");
    git(repoDir, ["add", "src/old.ts"]);
    git(repoDir, ["commit", "-m", "add old"]);
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);

    git(repoDir, ["checkout", "-b", "issue/50-drift", baseSha]);
    const res = await initializeScopeState({
      cwd: repoDir,
      branch: "issue/50-drift",
      baseRefOrSha: baseSha,
    });
    if (res.kind !== "SCOPED") throw new Error("expected SCOPED");

    fs.mkdirSync(path.join(repoDir, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src", "ok.tsx"), "export {};\n", "utf8");
    git(repoDir, ["mv", "src/old.ts", "outside.ts"]);
    fs.writeFileSync(path.join(repoDir, ".claude", "settings.json"), "{}\n", "utf8");

    const strictDrift = detectWorkingTreeDrift(
      res.workspace,
      { allowedFiles: ["src/**/*.{ts,tsx}"], forbiddenFiles: [] },
      { protectedPatterns: [".claude/**"] },
    );
    expect(strictDrift.clean).toBe(false);
    expect(strictDrift.allowedModified).toContain("src/ok.tsx");
    expect(strictDrift.outOfScopeFiles).toContain("outside.ts");
    expect(strictDrift.forbiddenTouched).toContain(".claude/settings.json");

    fs.mkdirSync(path.join(repoDir, ".lognexus"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".lognexus", "policy.json"),
      '{"profile":"default"}\n',
      "utf8",
    );
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "chore(#50/T1): touch protected policy"]);

    const historyBlocked = detectBranchRangeDrift(
      res.workspace,
      baseSha,
      "HEAD",
      { allowedFiles: ["**/*"], forbiddenFiles: [] },
      { protectedPatterns: [".claude/**"] },
    );
    expect(historyBlocked.clean).toBe(false);
    expect(historyBlocked.forbiddenTouched).toContain(".lognexus/policy.json");
    expect(historyBlocked.forbiddenTouched).toContain(".claude/settings.json");

    const policyOid = git(repoDir, ["hash-object", ".lognexus/policy.json"]);
    const claudeOid = git(repoDir, ["hash-object", ".claude/settings.json"]);
    const historyRatified = detectBranchRangeDrift(
      res.workspace,
      baseSha,
      "HEAD",
      { allowedFiles: ["**/*"], forbiddenFiles: [] },
      {
        protectedPatterns: [".claude/**"],
        ratifiedBlobs: { ".lognexus/policy.json": policyOid, ".claude/settings.json": claudeOid },
      },
    );
    expect(historyRatified.clean).toBe(true);
  });

  it("D5 + MAJOR-1: enforces mutual exclusion across 4 concurrent waiters and sync lock eviction", async () => {
    const tmpDir = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "lognexus-ss-lock-")),
    );
    tempRoots.push(tmpDir);
    const lockPath = path.join(tmpDir, "state.lock");

    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        token: "dead-token",
        pid: 999999,
        hostname: os.hostname(),
        createdAtMs: Date.now() - 60_000,
        scopeKey: "issue__1-race",
        operation: "crashed",
      }),
      "utf8",
    );

    let activeInside = 0;
    let maxActiveInside = 0;
    const completed: number[] = [];

    await Promise.all(
      [1, 2, 3, 4].map((id) =>
        withScopeLock(lockPath, "issue__1-race", `worker-${id}`, async () => {
          activeInside += 1;
          maxActiveInside = Math.max(maxActiveInside, activeInside);
          await sleep(30);
          completed.push(id);
          activeInside -= 1;
        }),
      ),
    );

    expect(maxActiveInside).toBe(1);
    expect(completed).toHaveLength(4);
    expect(fs.existsSync(lockPath)).toBe(false);

    const syncResult = withScopeLockSync(lockPath, "issue__1-race", "sync-op", () => "sync-ok");
    expect(syncResult).toBe("sync-ok");
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("D5 + NTFS: evicts dead stale locks, blocks STALE rewritten branches, resets and collects GC scopes", async () => {
    const { repoDir, mainSha } = createTempRepo();
    git(repoDir, ["checkout", "-b", "issue/60-lock", mainSha]);
    const scoped = await initializeScopeState({
      cwd: repoDir,
      branch: "issue/60-lock",
      baseRefOrSha: mainSha,
    });
    if (scoped.kind !== "SCOPED") throw new Error("expected SCOPED");

    fs.writeFileSync(
      scoped.lockFilePath,
      JSON.stringify({
        token: "old",
        pid: 999999,
        hostname: os.hostname(),
        createdAtMs: Date.now() - 60_000,
        scopeKey: scoped.scopeKey,
        operation: "dead",
      }),
      "utf8",
    );
    const updated = await mutateScopeState(scoped, "add-t1", (s) => {
      s.activeTask = "T1";
      s.tasks.T1 = {
        id: "T1",
        title: "Task 1",
        allowedFiles: ["src/**"],
        forbiddenFiles: [],
        decisionBudget: "narrow",
        decisionsUsed: 0,
      };
      return s;
    });
    expect(updated.activeTask).toBe("T1");

    const updatedSync = mutateScopeStateSync(scoped, "update-title", (s) => {
      if (s.tasks.T1) s.tasks.T1.title = "Task 1 Sync";
      return s;
    });
    expect(updatedSync.tasks.T1?.title).toBe("Task 1 Sync");

    const refreshed = await resolveScope({ cwd: repoDir });
    expect(assertCanCommitCode(refreshed).task.id).toBe("T1");

    git(repoDir, ["checkout", "--orphan", "temp-orphan"]);
    fs.writeFileSync(path.join(repoDir, "orphan.txt"), "x\n", "utf8");
    git(repoDir, ["add", "orphan.txt"]);
    git(repoDir, ["commit", "-m", "orphan"]);
    git(repoDir, ["branch", "-f", "issue/60-lock", "HEAD"]);
    git(repoDir, ["checkout", "issue/60-lock"]);

    const staleRes = await resolveScope({ cwd: repoDir });
    expect(staleRes.kind).toBe("SCOPED");
    if (staleRes.kind === "SCOPED") {
      expect(staleRes.isStale).toBe(true);
      expect(staleRes.accessMode).toBe("READ_ONLY");
    }

    const archivedPath = await resetScope({ cwd: repoDir, scope: "issue/60-lock" });
    expect(archivedPath).not.toBeNull();
    expect(archivedPath && fs.existsSync(archivedPath)).toBe(true);

    git(repoDir, ["checkout", "-b", "issue/61-gc", mainSha]);
    await initializeScopeState({ cwd: repoDir, branch: "issue/61-gc", baseRefOrSha: mainSha });
    git(repoDir, ["checkout", "main"]);
    git(repoDir, ["branch", "-D", "issue/61-gc"]);
    const gcRes = await gcOrphanScopes({ cwd: repoDir });
    expect(gcRes.archived).toContain("issue__61-gc");
  }, 60_000);

  it("supports policy-anchored extraBranchPrefixes (custom/*) with linkedIssueId and custom protectedPatterns", async () => {
    expect(() => branchToScopeKey("Custom/Uppercase", ["custom"])).toThrowError(SplitScopeError);
    expect(() => branchToScopeKey("custom/bad--slug", ["custom"])).toThrowError(SplitScopeError);
    expect(() => branchToScopeKey("custom/fix-worktree-sync")).toThrowError(SplitScopeError);
    expect(branchToScopeKey("custom/fix-worktree-sync", ["custom"])).toBe(
      "custom__fix-worktree-sync",
    );

    const { repoDir } = createTempRepo();
    fs.mkdirSync(path.join(repoDir, ".lognexus"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".lognexus", "policy.json"),
      JSON.stringify({
        extraBranchPrefixes: ["custom"],
        protectedPatterns: ["config/protected.json"],
      }),
      "utf8",
    );
    git(repoDir, ["add", ".lognexus/policy.json"]);
    git(repoDir, ["commit", "-m", "chore: commit base policy"]);
    const policySha = git(repoDir, ["rev-parse", "HEAD"]);

    git(repoDir, ["checkout", "-b", "custom/fix-worktree-sync", policySha]);
    const rw = await initializeScopeState({
      cwd: repoDir,
      branch: "custom/fix-worktree-sync",
      baseRefOrSha: policySha,
      linkedIssueId: 77,
    });
    expect(rw.kind).toBe("SCOPED");
    if (rw.kind === "SCOPED") {
      expect(rw.accessMode).toBe("READ_WRITE");
      expect(rw.scopeKey).toBe("custom__fix-worktree-sync");
      expect(rw.state?.linkedIssueId).toBe(77);
    }

    fs.mkdirSync(path.join(repoDir, "config"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "config", "protected.json"), "{}\n", "utf8");
    const drift = detectWorkingTreeDrift(rw.workspace, {
      allowedFiles: ["**/*"],
      forbiddenFiles: [],
    });
    expect(drift.clean).toBe(false);
    expect(drift.forbiddenTouched).toContain("config/protected.json");

    git(repoDir, ["add", "config/protected.json"]);
    git(repoDir, ["commit", "-m", "chore(#77/T1): sync"]);
    const tipSha = git(repoDir, ["rev-parse", "HEAD"]);
    git(repoDir, ["checkout", "--detach", tipSha]);

    const ro = await resolveScope({ cwd: repoDir });
    expect(ro.kind).toBe("SCOPED");
    if (ro.kind === "SCOPED") {
      expect(ro.source).toBe("detached-contains");
      expect(ro.accessMode).toBe("READ_ONLY");
      expect(ro.scopeKey).toBe("custom__fix-worktree-sync");
    }
  });

  it("MINOR-R1 + MINOR-R2 + MINOR-R3: uses merge-base, validates full OIDs, and enforces linked-worktree guardHashes", async () => {
    const { repoDir } = createTempRepo();
    fs.mkdirSync(path.join(repoDir, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".claude", "settings.local.json"), '{"guard":1}\n', "utf8");
    fs.writeFileSync(path.join(repoDir, ".gitignore"), ".claude/settings.local.json\n", "utf8");
    fs.mkdirSync(path.join(repoDir, ".lognexus"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".lognexus", "policy.json"),
      JSON.stringify({ protectedPatterns: ["config/protected.json"] }),
      "utf8",
    );
    git(repoDir, ["add", ".gitignore", ".lognexus/policy.json"]);
    git(repoDir, ["commit", "-m", "chore: seed base with policy"]);
    const mainSha = git(repoDir, ["rev-parse", "HEAD"]);

    const wtLinked = path.join(repoDir, "..", `wt-guard-${path.basename(repoDir)}`);
    tempRoots.push(wtLinked);
    git(repoDir, ["worktree", "add", "-b", "issue/90-res", wtLinked, mainSha]);

    // Initialize scope on main checkout so guardHashes records the real SHA-256 of settings.local.json.
    const scoped = await initializeScopeState({
      cwd: repoDir,
      branch: "issue/90-res",
      baseRefOrSha: mainSha,
    });
    if (scoped.kind !== "SCOPED" || !scoped.state?.guardHashes) {
      throw new Error("expected guardHashes");
    }

    // In linked worktree, gitignored .claude/settings.local.json is ABSENT; allowed iff main matches SHA-256 (MINOR-R3).
    const linkedWs = resolveScopeSync({ cwd: wtLinked });
    if (linkedWs.kind !== "SCOPED") throw new Error("expected SCOPED in linked worktree");
    expect(findTamperedLocalGuardFiles(linkedWs.workspace, scoped.state.guardHashes)).toEqual([]);

    // Tampering main checkout triggers detection even from linked worktree.
    fs.writeFileSync(
      path.join(repoDir, ".claude", "settings.local.json"),
      '{"tampered":true}\n',
      "utf8",
    );
    expect(findTamperedLocalGuardFiles(linkedWs.workspace, scoped.state.guardHashes)).toEqual([
      ".claude/settings.local.json",
    ]);
    fs.writeFileSync(path.join(repoDir, ".claude", "settings.local.json"), '{"guard":1}\n', "utf8");

    // Advance main after branching: merge-base prevents false positives (MINOR-R1).
    fs.writeFileSync(
      path.join(repoDir, ".lognexus", "policy.json"),
      JSON.stringify({ profile: "strict", protectedPatterns: ["config/protected.json"] }),
      "utf8",
    );
    git(repoDir, ["add", ".lognexus/policy.json"]);
    git(repoDir, ["commit", "-m", "chore(#0/T0): advance main"]);

    fs.writeFileSync(path.join(wtLinked, "src.ts"), "export const v = 1;\n", "utf8");
    git(wtLinked, ["add", "src.ts"]);
    git(wtLinked, ["commit", "-m", "feat(#90/T1): code"]);
    expect(
      detectBranchRangeDrift(linkedWs.workspace, "main", "HEAD", {
        allowedFiles: ["**/*"],
        forbiddenFiles: [],
      }).clean,
    ).toBe(true);

    // MINOR-R2: reject short 7-hex prefix and unratified trailer; require exact 40-hex OID.
    fs.mkdirSync(path.join(wtLinked, "config"), { recursive: true });
    fs.writeFileSync(
      path.join(wtLinked, "config", "protected.json"),
      '{"mode":"strict"}\n',
      "utf8",
    );
    git(wtLinked, ["add", "config/protected.json"]);
    const fullBlobSha = git(wtLinked, ["hash-object", "config/protected.json"]);
    git(wtLinked, [
      "commit",
      "-m",
      `chore(#90/T2): add protected config\n\nRatified-by: claude/opus (config/protected.json blob ${fullBlobSha})`,
    ]);

    expect(
      detectBranchRangeDrift(linkedWs.workspace, "main", "HEAD", {
        allowedFiles: ["**/*"],
        forbiddenFiles: [],
      }).forbiddenTouched,
    ).toContain("config/protected.json");

    expect(
      detectBranchRangeDrift(
        linkedWs.workspace,
        "main",
        "HEAD",
        { allowedFiles: ["**/*"], forbiddenFiles: [] },
        { ratifiedBlobs: { "config/protected.json": fullBlobSha.slice(0, 7) } },
      ).clean,
    ).toBe(false);

    const ratified = detectBranchRangeDrift(
      linkedWs.workspace,
      "main",
      "HEAD",
      { allowedFiles: ["**/*"], forbiddenFiles: [] },
      { ratifiedBlobs: { "config/protected.json": fullBlobSha } },
    );
    expect(ratified.clean).toBe(true);
    expect(ratified.allowedModified).toContain("config/protected.json");
  }, 60_000);

  it("F-3 + NIT-1: validates plannedBy, queues tasks preserving activeTask/startedAt, and advances in natural order", async () => {
    expect(["T10", "T2", "T1", "T3", "T1-fix"].sort(compareTaskIdsNatural)).toEqual([
      "T1",
      "T1-fix",
      "T2",
      "T3",
      "T10",
    ]);

    const { repoDir, mainSha } = createTempRepo();
    git(repoDir, ["checkout", "-b", "issue/93-queue-order", mainSha]);

    await expect(
      initializeScopeState({
        cwd: repoDir,
        branch: "issue/93-queue-order",
        baseRefOrSha: mainSha,
        plannedBy: "lead/orchestrator",
      }),
    ).rejects.toMatchObject({ code: "REVIEW_GATE_VIOLATION" });

    await initializeScopeState({
      cwd: repoDir,
      branch: "issue/93-queue-order",
      baseRefOrSha: mainSha,
      plannedBy: "gemini/neon",
    });

    setOrQueueScopeTask({
      cwd: repoDir,
      taskId: "T1",
      title: "First",
      allowedFiles: ["src/t1.ts"],
      decisionBudget: "narrow",
    });
    setOrQueueScopeTask({
      cwd: repoDir,
      taskId: "T10",
      title: "Tenth",
      allowedFiles: ["src/t10.ts"],
      decisionBudget: "narrow",
      queue: true,
    });
    setOrQueueScopeTask({
      cwd: repoDir,
      taskId: "T3",
      title: "Third",
      allowedFiles: ["src/t3.ts"],
      decisionBudget: "narrow",
      queue: true,
    });
    const afterQueue = setOrQueueScopeTask({
      cwd: repoDir,
      taskId: "T2",
      title: "Second",
      allowedFiles: ["src/t2.ts"],
      decisionBudget: "narrow",
      queue: true,
    });

    const t1InitialStartedAt = afterQueue.tasks.T1?.startedAt;
    expect(afterQueue.activeTask).toBe("T1");
    expect(t1InitialStartedAt).toBeDefined();
    expect(afterQueue.tasks.T2?.startedAt).toBeUndefined();
    expect(afterQueue.tasks.T3?.startedAt).toBeUndefined();
    expect(afterQueue.tasks.T10?.startedAt).toBeUndefined();

    await sleep(20);
    const afterRequeue = setOrQueueScopeTask({
      cwd: repoDir,
      taskId: "T1",
      title: "First updated",
      allowedFiles: ["src/t1.ts"],
      decisionBudget: "narrow",
      queue: true,
    });
    expect(afterRequeue.tasks.T1?.startedAt).toBe(t1InitialStartedAt);
    expect(afterRequeue.tasks.T1?.title).toBe("First updated");

    expect(() => activateScopeTask({ cwd: repoDir, taskId: "T99" })).toThrowError(SplitScopeError);
    const activatedT3 = activateScopeTask({ cwd: repoDir, taskId: "T3" });
    expect(activatedT3.activeTask).toBe("T3");
    expect(activatedT3.tasks.T3?.startedAt).toBeDefined();
    activateScopeTask({ cwd: repoDir, taskId: "T1" });

    const res = resolveScopeSync({ cwd: repoDir });
    if (res.kind !== "SCOPED") throw new Error("expected SCOPED");
    const order: string[] = [];
    for (const expectedNext of ["T2", "T3", "T10", null]) {
      const current = resolveScopeSync({ cwd: repoDir });
      if (current.kind !== "SCOPED" || !current.state?.activeTask)
        throw new Error("expected active");
      const currentId = current.state.activeTask;
      order.push(currentId);
      const next = mutateScopeStateSync(current, `finish:${currentId}`, (s) => {
        const task = s.tasks[currentId];
        if (task) task.completed = true;
        advanceActiveTaskAfterFinish(s, currentId);
        return s;
      });
      expect(next.activeTask).toBe(expectedNext);
    }
    expect(order).toEqual(["T1", "T2", "T3", "T10"]);
    expect(() => activateScopeTask({ cwd: repoDir, taskId: "T1" })).toThrowError(SplitScopeError);
  }, 60_000);

  it("F-1: gcOrphanScopes archives already-merged scopes held by a worktree while preserving unstarted 0-commit scopes", async () => {
    const { repoDir, mainSha } = createTempRepo();

    git(repoDir, ["branch", "issue/95-unstarted", mainSha]);
    await initializeScopeState({
      cwd: repoDir,
      branch: "issue/95-unstarted",
      baseRefOrSha: mainSha,
    });

    const wtHeld = path.join(repoDir, "..", `wt-held-${path.basename(repoDir)}`);
    tempRoots.push(wtHeld);
    git(repoDir, ["worktree", "add", "-b", "issue/96-merged-held", wtHeld, mainSha]);
    const mergedScope = await initializeScopeState({
      cwd: wtHeld,
      branch: "issue/96-merged-held",
      baseRefOrSha: mainSha,
    });
    if (mergedScope.kind !== "SCOPED") throw new Error("expected SCOPED");

    fs.writeFileSync(path.join(wtHeld, "feature.ts"), "export const merged = true;\n", "utf8");
    git(wtHeld, ["add", "feature.ts"]);
    git(wtHeld, ["commit", "-m", "feat(#96/T1): sealed work"]);
    const mergedTip = git(wtHeld, ["rev-parse", "HEAD"]);

    git(repoDir, ["merge", "--no-ff", "-m", "Merge pull request #96", "issue/96-merged-held"]);
    expect(isScopeMergedIntoBase(mergedScope.workspace, mergedScope.state, mergedTip, "main")).toBe(
      true,
    );

    const gcRes = await gcOrphanScopes({ cwd: repoDir, baseBranch: "main" });
    expect(gcRes.archived).toContain("issue__96-merged-held");
    expect(gcRes.kept).toContain("issue__95-unstarted");
    expect(fs.existsSync(wtHeld)).toBe(true);
    expect(git(repoDir, ["branch", "--list", "issue/96-merged-held"])).toContain(
      "issue/96-merged-held",
    );
  });

  it("B1 + #4: resolves fork-point merge-base even after main advances and rejects non-hex baseSha", async () => {
    const { repoDir, mainSha: forkSha } = createTempRepo();
    const wt50 = path.join(repoDir, "..", `wt50-${path.basename(repoDir)}`);
    const wt51 = path.join(repoDir, "..", `wt51-${path.basename(repoDir)}`);
    tempRoots.push(wt50, wt51);

    git(repoDir, ["worktree", "add", "-b", "issue/50-advance-main", wt50, forkSha]);
    git(repoDir, ["worktree", "add", "-b", "issue/51-lazy-init", wt51, forkSha]);

    // Advance main ahead of both feature branches
    fs.writeFileSync(path.join(repoDir, "main-advance.txt"), "ahead\n", "utf8");
    git(repoDir, ["add", "main-advance.txt"]);
    git(repoDir, ["commit", "-m", "chore: advance main"]);
    const advancedMainSha = git(repoDir, ["rev-parse", "HEAD"]);
    expect(advancedMainSha).not.toBe(forkSha);

    const init50 = await initializeScopeState({
      cwd: wt50,
      branch: "issue/50-advance-main",
      baseRefOrSha: "main",
    });
    expect(init50.kind).toBe("SCOPED");
    if (init50.kind === "SCOPED") {
      expect(init50.isStale).toBe(false);
      expect(init50.state?.baseSha).toBe(forkSha);
    }

    // Lazy initialization via setSubtask in wt51 after Split-Scope layout became active
    const lazyState = setSubtask(
      "T1",
      "Lazy task with advanced main",
      { allowedFiles: ["lazy.ts"], forbiddenFiles: [], decisionBudget: "none" },
      wt51,
    );
    expect(lazyState.currentSubtask?.id).toBe("T1");

    const resolved51 = resolveScopeSync({ cwd: wt51 });
    expect(resolved51.kind).toBe("SCOPED");
    if (resolved51.kind === "SCOPED") {
      expect(resolved51.isStale).toBe(false);
      expect(resolved51.state?.baseSha).toBe(forkSha);
    }

    // Non-blocking #4 + sha256 #1: invalid baseSha rejects before merge-base, while 64-hex OID passes format check
    if (init50.kind === "SCOPED" && init50.state) {
      const corrupted = { ...init50.state, baseSha: "--invalid-flag" };
      fs.writeFileSync(init50.stateFilePath, JSON.stringify(corrupted, null, 2), "utf8");
      const corruptRes = resolveScopeSync({ cwd: wt50 });
      expect(corruptRes.kind).toBe("SCOPED");
      if (corruptRes.kind === "SCOPED") {
        expect(corruptRes.isStale).toBe(true);
        expect(corruptRes.staleReason).toContain("Invalid baseSha");
      }

      const tooShort = { ...init50.state, baseSha: "a".repeat(39) };
      fs.writeFileSync(init50.stateFilePath, JSON.stringify(tooShort, null, 2), "utf8");
      const shortRes = resolveScopeSync({ cwd: wt50 });
      if (shortRes.kind === "SCOPED") {
        expect(shortRes.isStale).toBe(true);
        expect(shortRes.staleReason).toContain("Invalid baseSha");
      }

      const validSha256Format = { ...init50.state, baseSha: "a".repeat(64) };
      fs.writeFileSync(init50.stateFilePath, JSON.stringify(validSha256Format, null, 2), "utf8");
      const sha256Res = resolveScopeSync({ cwd: wt50 });
      if (sha256Res.kind === "SCOPED") {
        expect(sha256Res.isStale).toBe(true);
        expect(sha256Res.staleReason).toContain("is not an ancestor");
      }
    }
  }, 120_000);

  it("B3 + NB3 + NB4: validates plannedBy before lazy write, protects 0-commit FF branches in GC, and enforces bounded linear globbing", async () => {
    // B3: invalid / unresolved plannedBy rejects BEFORE writing state.json on lazy setSubtask, init, and queue
    const { repoDir, mainSha } = createTempRepo();
    const wtA = path.join(repoDir, "..", `wt-b3a-${path.basename(repoDir)}`);
    const wtB = path.join(repoDir, "..", `wt-b3b-${path.basename(repoDir)}`);
    tempRoots.push(wtA, wtB);
    git(repoDir, ["worktree", "add", "-b", "issue/98-b3-seed", wtA, mainSha]);
    git(repoDir, ["worktree", "add", "-b", "issue/99-b3-lazy", wtB, mainSha]);

    await expect(
      initializeScopeState({
        cwd: wtA,
        branch: "issue/98-b3-seed",
        baseRefOrSha: mainSha,
        plannedBy: "google/gemini (antigravity)",
      }),
    ).rejects.toMatchObject({ code: "REVIEW_GATE_VIOLATION" });

    await initializeScopeState({
      cwd: wtA,
      branch: "issue/98-b3-seed",
      baseRefOrSha: mainSha,
    });
    expect(() =>
      setOrQueueScopeTask({
        cwd: wtA,
        taskId: "T1",
        title: "Reject unresolved plannedBy",
        plannedBy: "google/gemini (antigravity)",
      }),
    ).toThrowError(/REVIEW_GATE_VIOLATION|Invalid Planned-by/);

    // Lazy init via setSubtask in wtB must reject BOTH placeholder and unresolved gemini WITHOUT leaving state.json
    expect(() =>
      setSubtask("T1", "Bad placeholder plannedBy", undefined, wtB, { plannedBy: "auto" }),
    ).toThrowError(/Invalid Planned-by/);
    expect(() =>
      setSubtask("T1", "Bad unresolved plannedBy", undefined, wtB, {
        plannedBy: "google/gemini (antigravity)",
      }),
    ).toThrowError(/Invalid Planned-by/);
    const lazyCheck = resolveScopeSync({ cwd: wtB });
    expect(lazyCheck.kind).toBe("SCOPED");
    if (lazyCheck.kind === "SCOPED") {
      expect(fs.existsSync(lazyCheck.stateFilePath)).toBe(false);
    }

    // NB3: fast-forwarding a 0-own-commit branch onto advanced main must NOT archive it as merged
    const wtFF = path.join(repoDir, "..", `wt-ff-${path.basename(repoDir)}`);
    tempRoots.push(wtFF);
    git(repoDir, ["worktree", "add", "-b", "issue/97-ff-only", wtFF, mainSha]);
    const ffScope = await initializeScopeState({
      cwd: wtFF,
      branch: "issue/97-ff-only",
      baseRefOrSha: mainSha,
    });
    fs.writeFileSync(path.join(repoDir, "main-only.txt"), "main\n", "utf8");
    git(repoDir, ["add", "main-only.txt"]);
    git(repoDir, ["commit", "-m", "chore: main moves forward"]);
    git(wtFF, ["merge", "main"]);
    const ffTip = git(wtFF, ["rev-parse", "HEAD"]);
    if (ffScope.kind !== "SCOPED") throw new Error("expected SCOPED");
    expect(isScopeMergedIntoBase(ffScope.workspace, ffScope.state, ffTip, "main")).toBe(false);
    const gcAfterFF = await gcOrphanScopes({ cwd: repoDir, baseBranch: "main" });
    expect(gcAfterFF.kept).toContain("issue__97-ff-only");
    expect(gcAfterFF.archived).not.toContain("issue__97-ff-only");

    // NB4: trailing slash dir matching, deep ** linear matching, and bounded brace expansion limit (64)
    expect(matchesAnyGlob("src/nested/deep/file.ts", ["src/"])).toBe(true);
    expect(matchesAnyGlob("src-other/file.ts", ["src/"])).toBe(false);
    expect(matchesAnyGlob("a/b/c/d/file.ts", ["a/**/d/*.ts"])).toBe(true);
    expect(() =>
      matchesAnyGlob("a/b.ts", ["{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}/*.ts"]),
    ).toThrowError(/brace expansion limit/);
  }, 120_000);

  it("inspects scope contract and throws SCOPE_UNSCOPED when unscoped or uninitialized", async () => {
    const { repoDir, mainSha } = createTempRepo();
    expect(() => inspectScopeContractSync({ cwd: repoDir })).toThrowError(SplitScopeError);
    try {
      inspectScopeContractSync({ cwd: repoDir });
    } catch (err) {
      expect((err as SplitScopeError).code).toBe("SCOPE_UNSCOPED");
    }

    git(repoDir, ["checkout", "-b", "issue/140-inspect", mainSha]);
    await expect(inspectScopeContract({ cwd: repoDir })).rejects.toMatchObject({
      code: "SCOPE_UNSCOPED",
    });

    await initializeScopeState({
      cwd: repoDir,
      branch: "issue/140-inspect",
      baseRefOrSha: mainSha,
      linkedIssueId: 140,
    });
    setOrQueueScopeTask({
      cwd: repoDir,
      taskId: "T1",
      title: "Inspectable task",
      allowedFiles: ["src/a.ts"],
      decisionBudget: "narrow",
    });

    const contractSync = inspectScopeContractSync({ cwd: repoDir });
    const contractAsync = await inspectScopeContract({ cwd: repoDir });
    expect(contractSync.scopeKey).toBe("issue__140-inspect");
    expect(contractSync.linkedIssueId).toBe(140);
    expect(contractSync.activeTask).toBe("T1");
    expect(contractAsync).toEqual(contractSync);
  });

  it("detects glob overlaps and disjoint patterns accurately via doScopePatternsOverlap", () => {
    // Normalization and exact/case-insensitive matches
    expect(doScopePatternsOverlap("src\\utils\\ntfs-io.ts", "./src/utils/ntfs-io.ts")).toBe(true);
    expect(doScopePatternsOverlap("src/Foo.ts", "src/foo.ts")).toBe(true);
    expect(doScopePatternsOverlap("src/a.ts", "src/b.ts")).toBe(false);

    // Non-nested brace expansion (up to 16) and safe fallback above 16
    expect(doScopePatternsOverlap("src/{a,b}.ts", "src/b.ts")).toBe(true);
    expect(doScopePatternsOverlap("src/{a,b}.ts", "src/c.ts")).toBe(false);
    expect(doScopePatternsOverlap("src/{a,b}/*.{ts,tsx}", "src/b/widget.tsx")).toBe(true);
    expect(doScopePatternsOverlap("src/{a,b}/*.{ts,tsx}", "src/b/widget.css")).toBe(false);
    const largeBrace = `src/{${Array.from({ length: 20 }, (_, i) => `f${i}`).join(",")}}.ts`;
    expect(doScopePatternsOverlap(largeBrace, "src/f18.ts")).toBe(true);
    expect(doScopePatternsOverlap(largeBrace, "src/f18.md")).toBe(false);

    // Glob-vs-glob static prefix, depth, and extension intersections
    expect(doScopePatternsOverlap("src/**/*.ts", "src/utils/**")).toBe(true);
    expect(doScopePatternsOverlap("src/**/*.ts", "src/**/*.md")).toBe(false);
    expect(doScopePatternsOverlap("src/*.ts", "src/sub/*.ts")).toBe(false);
    expect(doScopePatternsOverlap("src/state/*.ts", "src/pr/*.ts")).toBe(false);
    expect(doScopePatternsOverlap("src/**/a/*.ts", "src/**/b/*.ts")).toBe(false);
    expect(doScopePatternsOverlap("src/**/a/*.ts", "src/b/*.ts")).toBe(false);
    expect(doScopePatternsOverlap("src/utils/", "src/utils/ntfs-io.ts")).toBe(true);
    expect(doScopePatternsOverlap("src/utils/", "src/other/ntfs-io.ts")).toBe(false);
  });

  it("checks active scope overlaps, skips unstarted/merged/excluded scopes, and enforces disjointMode", async () => {
    const { repoDir, mainSha } = createTempRepo();
    const wtA = path.join(repoDir, "..", `wt-ov-a-${path.basename(repoDir)}`);
    const wtB = path.join(repoDir, "..", `wt-ov-b-${path.basename(repoDir)}`);
    const wtMerged = path.join(repoDir, "..", `wt-ov-m-${path.basename(repoDir)}`);
    const wtUnstarted = path.join(repoDir, "..", `wt-ov-u-${path.basename(repoDir)}`);
    tempRoots.push(wtA, wtB, wtMerged, wtUnstarted);

    // Unscoped without allowedFiles throws SCOPE_UNSCOPED
    expect(() => checkActiveScopeOverlapsSync({ cwd: repoDir })).toThrowError(SplitScopeError);
    try {
      checkActiveScopeOverlapsSync({ cwd: repoDir });
    } catch (err) {
      expect((err as SplitScopeError).code).toBe("SCOPE_UNSCOPED");
    }

    // Scope A: active on src/state/*.ts
    git(repoDir, ["worktree", "add", "-b", "issue/141-alpha", wtA, mainSha]);
    await initializeScopeState({ cwd: wtA, branch: "issue/141-alpha", baseRefOrSha: mainSha });
    setOrQueueScopeTask({
      cwd: wtA,
      taskId: "T1",
      title: "Alpha",
      allowedFiles: ["src/state/*.ts"],
      decisionBudget: "narrow",
    });

    // Scope Merged: touches src/pr/*.ts, already merged into main -> must be skipped
    git(repoDir, ["worktree", "add", "-b", "issue/142-merged", wtMerged, mainSha]);
    await initializeScopeState({
      cwd: wtMerged,
      branch: "issue/142-merged",
      baseRefOrSha: mainSha,
    });
    setOrQueueScopeTask({
      cwd: wtMerged,
      taskId: "T1",
      title: "Merged",
      allowedFiles: ["src/pr/*.ts"],
      decisionBudget: "narrow",
    });
    fs.mkdirSync(path.join(wtMerged, "src", "pr"), { recursive: true });
    fs.writeFileSync(path.join(wtMerged, "src", "pr", "old.ts"), "export const old = 1;\n", "utf8");
    git(wtMerged, ["add", "src/pr/old.ts"]);
    git(wtMerged, ["commit", "-m", "feat(#142/T1): merged pr file"]);
    git(repoDir, ["merge", "--no-ff", "-m", "Merge pull request #142", "issue/142-merged"]);

    // Scope Unstarted: queued only (no activeTask, no startedAt) -> must be skipped
    git(repoDir, ["worktree", "add", "-b", "issue/143-unstarted", wtUnstarted, mainSha]);
    await initializeScopeState({
      cwd: wtUnstarted,
      branch: "issue/143-unstarted",
      baseRefOrSha: mainSha,
    });
    setOrQueueScopeTask({
      cwd: wtUnstarted,
      taskId: "T1",
      title: "Queued only",
      allowedFiles: ["src/pr/*.ts"],
      decisionBudget: "narrow",
      queue: true,
    });

    // Unscoped with explicit allowedFiles checks all live started unmerged scopes
    const unscopedHit = await checkActiveScopeOverlaps({
      cwd: repoDir,
      allowedFiles: ["src/state/split-scope.ts"],
    });
    expect(unscopedHit.checkedScopeKey).toBeNull();
    expect(unscopedHit.overlaps).toEqual([
      {
        otherScopeKey: "issue__141-alpha",
        otherBranch: "issue/141-alpha",
        otherTaskId: "T1",
        checkedPattern: "src/state/split-scope.ts",
        otherPattern: "src/state/*.ts",
      },
    ]);

    // Merged and unstarted scopes touching src/pr/*.ts are skipped
    const unscopedClean = checkActiveScopeOverlapsSync({
      cwd: repoDir,
      allowedFiles: ["src/pr/seal.ts"],
    });
    expect(unscopedClean.overlaps).toEqual([]);

    // excludeScopeKey skips the specified scope
    const excluded = checkActiveScopeOverlapsSync({
      cwd: repoDir,
      allowedFiles: ["src/state/split-scope.ts"],
      excludeScopeKey: "issue__141-alpha",
    });
    expect(excluded.overlaps).toEqual([]);

    // Scope B: disjoint succeeds even under strict mode
    git(repoDir, ["worktree", "add", "-b", "issue/144-beta", wtB, mainSha]);
    await initializeScopeState({ cwd: wtB, branch: "issue/144-beta", baseRefOrSha: mainSha });
    const disjointState = setOrQueueScopeTask({
      cwd: wtB,
      taskId: "T1",
      title: "Beta disjoint",
      allowedFiles: ["src/pr/merge.ts"],
      decisionBudget: "narrow",
      disjointMode: "strict",
    });
    expect(disjointState.activeTask).toBe("T1");

    // Overlapping task in Scope B under strict mode throws SCOPE_OVERLAP_CONFLICT without mutating state
    expect(() =>
      setOrQueueScopeTask({
        cwd: wtB,
        taskId: "T2",
        title: "Beta conflict",
        allowedFiles: ["src/state/manager.ts"],
        decisionBudget: "narrow",
        disjointMode: "strict",
      }),
    ).toThrowError(SplitScopeError);
    try {
      setOrQueueScopeTask({
        cwd: wtB,
        taskId: "T2",
        title: "Beta conflict",
        allowedFiles: ["src/state/manager.ts"],
        decisionBudget: "narrow",
        disjointMode: "strict",
      });
    } catch (err) {
      expect((err as SplitScopeError).code).toBe("SCOPE_OVERLAP_CONFLICT");
    }
    expect(inspectScopeContractSync({ cwd: wtB }).tasks.T2).toBeUndefined();

    // Overlapping task in Scope B under warn mode emits stderr warning and saves task
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const warned = setOrQueueScopeTask({
        cwd: wtB,
        taskId: "T2",
        title: "Beta warn",
        allowedFiles: ["src/state/manager.ts"],
        decisionBudget: "narrow",
        disjointMode: "warn",
      });
      expect(warned.activeTask).toBe("T2");
      expect(stderrSpy).toHaveBeenCalled();
      expect(String(stderrSpy.mock.calls[0]?.[0] ?? "")).toContain("issue__141-alpha");
    } finally {
      stderrSpy.mockRestore();
    }

    // Scoped checkActiveScopeOverlaps without explicit allowedFiles uses active task and skips self
    const selfCheck = checkActiveScopeOverlapsSync({ cwd: wtA });
    expect(selfCheck.checkedScopeKey).toBe("issue__141-alpha");
    expect(selfCheck.overlaps.map((o) => o.otherScopeKey)).toEqual(["issue__144-beta"]);
  }, 120_000);

  it("gcOrphanScopes prunes stale worktrees and safely deletes only merged 0-ahead scratch/custom branches satisfying all 5 conditions", async () => {
    const { repoDir } = createTempRepo();
    fs.mkdirSync(path.join(repoDir, ".lognexus"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".lognexus", "policy.json"),
      JSON.stringify({ extraBranchPrefixes: ["custom"] }, null, 2),
      "utf8",
    );
    git(repoDir, ["add", ".lognexus/policy.json"]);
    git(repoDir, ["commit", "-m", "chore(#0/T0): configure custom prefix"]);
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);

    // Fresh repo with NO scopes directory still prunes eligible merged scratch branches
    git(repoDir, ["branch", "lognexus/scratch-no-scopes", baseSha]);
    const noScopesGc = await gcOrphanScopes({ cwd: repoDir, baseBranch: "main" });
    expect(noScopesGc).toEqual({
      archived: [],
      kept: [],
      failed: [],
      prunedBranches: ["lognexus/scratch-no-scopes"],
    });
    expect(git(repoDir, ["branch", "--list", "lognexus/scratch-no-scopes"])).toBe("");

    // Branches eligible under all 5 conditions (merged, 0-ahead, no live worktree, no active scope, no remote ref)
    git(repoDir, ["branch", "lognexus/scratch-free", baseSha]);
    git(repoDir, ["branch", "lognexus/nested/sub_1.0", baseSha]);
    git(repoDir, ["branch", "custom/merged-free", baseSha]);

    // Stale missing worktree holding a merged scratch branch: git worktree prune clears it before branch -d
    const wtStale = path.join(repoDir, "..", `wt-stale-${path.basename(repoDir)}`);
    tempRoots.push(wtStale);
    git(repoDir, ["worktree", "add", "-b", "lognexus/scratch-stale-wt", wtStale, baseSha]);
    fs.rmSync(wtStale, { recursive: true, force: true });

    // Merged scope whose branch is free after worktree removal: archive scope + prune branch
    const wtMerged = path.join(repoDir, "..", `wt-merged-${path.basename(repoDir)}`);
    tempRoots.push(wtMerged);
    git(repoDir, ["worktree", "add", "-b", "issue/201-merged-scope", wtMerged, baseSha]);
    await initializeScopeState({
      cwd: wtMerged,
      branch: "issue/201-merged-scope",
      baseRefOrSha: baseSha,
      linkedIssueId: 201,
    });
    fs.writeFileSync(path.join(wtMerged, "done.ts"), "export const done = true;\n", "utf8");
    git(wtMerged, ["add", "done.ts"]);
    git(wtMerged, ["commit", "-m", "feat(#201/T1): complete scope"]);
    git(repoDir, ["merge", "--no-ff", "-m", "Merge PR #201", "issue/201-merged-scope"]);
    git(repoDir, ["worktree", "remove", wtMerged]);
    const postMergeBase = git(repoDir, ["rev-parse", "HEAD"]);

    // Condition (a)/(b): unmerged branch ahead of main -> PRESERVED
    git(repoDir, ["checkout", "-b", "lognexus/scratch-unmerged", postMergeBase]);
    fs.writeFileSync(path.join(repoDir, "wip.ts"), "export const wip = 1;\n", "utf8");
    git(repoDir, ["add", "wip.ts"]);
    git(repoDir, ["commit", "-m", "wip: unmerged scratch commit"]);
    git(repoDir, ["checkout", "main"]);

    // Condition (c): live active worktree holding merged branch -> PRESERVED
    const wtLive = path.join(repoDir, "..", `wt-live-${path.basename(repoDir)}`);
    tempRoots.push(wtLive);
    git(repoDir, ["worktree", "add", "-b", "lognexus/scratch-live-wt", wtLive, postMergeBase]);

    // Condition (d): freshly initialized 0-commit scopes (issue/* and custom/*) -> PRESERVED
    git(repoDir, ["branch", "issue/202-zero-scope", postMergeBase]);
    await initializeScopeState({
      cwd: repoDir,
      branch: "issue/202-zero-scope",
      baseRefOrSha: postMergeBase,
      linkedIssueId: 202,
    });
    git(repoDir, ["branch", "custom/zero-scope", postMergeBase]);
    await initializeScopeState({
      cwd: repoDir,
      branch: "custom/zero-scope",
      baseRefOrSha: postMergeBase,
      extraBranchPrefixes: ["custom"],
    });

    // Condition (e): local scratch branch with remote tracking ref -> PRESERVED
    git(repoDir, ["branch", "lognexus/scratch-remote", postMergeBase]);
    git(repoDir, ["update-ref", "refs/remotes/origin/lognexus/scratch-remote", postMergeBase]);

    // Unrelated non-residual prefixes -> PRESERVED
    git(repoDir, ["branch", "feature/keep-me", postMergeBase]);
    git(repoDir, ["branch", "other/keep-me", postMergeBase]);

    const gcRes = await gcOrphanScopes({ cwd: repoDir, baseBranch: "main" });

    expect(gcRes.archived).toContain("issue__201-merged-scope");
    expect(gcRes.kept).toEqual(
      expect.arrayContaining(["issue__202-zero-scope", "custom__zero-scope"]),
    );
    expect(gcRes.prunedBranches).toEqual(
      expect.arrayContaining([
        "custom/merged-free",
        "issue/201-merged-scope",
        "lognexus/nested/sub_1.0",
        "lognexus/scratch-free",
        "lognexus/scratch-stale-wt",
      ]),
    );
    expect(gcRes.prunedBranches).not.toContain("lognexus/scratch-unmerged");
    expect(gcRes.prunedBranches).not.toContain("lognexus/scratch-live-wt");
    expect(gcRes.prunedBranches).not.toContain("issue/202-zero-scope");
    expect(gcRes.prunedBranches).not.toContain("custom/zero-scope");
    expect(gcRes.prunedBranches).not.toContain("lognexus/scratch-remote");
    expect(gcRes.prunedBranches).not.toContain("feature/keep-me");
    expect(gcRes.prunedBranches).not.toContain("other/keep-me");

    for (const deleted of [
      "custom/merged-free",
      "issue/201-merged-scope",
      "lognexus/nested/sub_1.0",
      "lognexus/scratch-free",
      "lognexus/scratch-stale-wt",
    ]) {
      expect(git(repoDir, ["branch", "--list", deleted])).toBe("");
    }
    for (const preserved of [
      "lognexus/scratch-unmerged",
      "lognexus/scratch-live-wt",
      "issue/202-zero-scope",
      "custom/zero-scope",
      "lognexus/scratch-remote",
      "feature/keep-me",
      "other/keep-me",
    ]) {
      expect(git(repoDir, ["branch", "--list", preserved])).toContain(preserved);
    }
  }, 120_000);

  it("listActiveScopeKeysSync returns sorted ACTIVE keys and skips STALE, ARCHIVED, symlinks, and *.removing-* dirs", async () => {
    const { repoDir } = createTempRepo();
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);
    const scopesRoot = path.join(repoDir, ".git", "lognexus", "scopes");
    const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), "lognexus-ext-scope-"));
    tempRoots.push(externalDir);

    git(repoDir, ["branch", "issue/10-beta", baseSha]);
    git(repoDir, ["branch", "issue/11-alpha", baseSha]);
    await initializeScopeState({ cwd: repoDir, branch: "issue/10-beta", baseRefOrSha: baseSha });
    await initializeScopeState({ cwd: repoDir, branch: "issue/11-alpha", baseRefOrSha: baseSha });

    // STALE and ARCHIVED scopes must be excluded
    const staleDir = path.join(scopesRoot, "issue__12-stale");
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(
      path.join(staleDir, "state.json"),
      JSON.stringify({ schemaVersion: 2, scopeKey: "issue__12-stale", status: "STALE" }),
      "utf8",
    );
    const archivedDir = path.join(scopesRoot, "issue__13-archived");
    fs.mkdirSync(archivedDir, { recursive: true });
    fs.writeFileSync(
      path.join(archivedDir, "state.json"),
      JSON.stringify({ schemaVersion: 2, scopeKey: "issue__13-archived", status: "ARCHIVED" }),
      "utf8",
    );

    // Interrupted *.removing-* directory and symlink must be excluded
    const removingDir = path.join(scopesRoot, "issue__14-old.removing-1234");
    fs.mkdirSync(removingDir, { recursive: true });
    fs.writeFileSync(
      path.join(removingDir, "state.json"),
      JSON.stringify({
        schemaVersion: 2,
        scopeKey: "issue__14-old",
        status: "ACTIVE",
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(externalDir, "state.json"),
      JSON.stringify({ schemaVersion: 2, scopeKey: "issue__15-sym", status: "ACTIVE" }),
      "utf8",
    );
    fs.symlinkSync(externalDir, path.join(scopesRoot, "issue__15-sym"), "dir");

    expect(listActiveScopeKeysSync(repoDir)).toEqual(["issue__10-beta", "issue__11-alpha"]);
  });

  it("gcOrphanScopes sweeps safe *.removing-* dirs and refuses symlinks and live worktree paths", async () => {
    const { repoDir } = createTempRepo();
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);
    const scopesRoot = path.join(repoDir, ".git", "lognexus", "scopes");
    fs.mkdirSync(scopesRoot, { recursive: true });

    const orphanRemoving = path.join(scopesRoot, "issue__99-orphan.removing-1700000000");
    fs.mkdirSync(orphanRemoving, { recursive: true });
    fs.writeFileSync(path.join(orphanRemoving, "state.json"), "{}\n", "utf8");

    const externalTarget = fs.mkdtempSync(path.join(os.tmpdir(), "lognexus-removing-ext-"));
    tempRoots.push(externalTarget);
    const keepMarker = path.join(externalTarget, "keep.txt");
    fs.writeFileSync(keepMarker, "do-not-delete\n", "utf8");
    const symlinkRemoving = path.join(scopesRoot, "issue__98-evil.removing-1700000001");
    fs.symlinkSync(externalTarget, symlinkRemoving, "dir");

    // A live git worktree located at a *.removing-* path inside scopesRoot must never be removed
    const liveRemovingWt = path.join(scopesRoot, "issue__97-live.removing-1700000002");
    git(repoDir, ["worktree", "add", "-b", "feature/live-removing", liveRemovingWt, baseSha]);

    const gcRes = await gcOrphanScopes({ cwd: repoDir, baseBranch: "main", pruneBranches: false });

    expect(gcRes.archived).toContain("issue__99-orphan.removing-1700000000");
    expect(fs.existsSync(orphanRemoving)).toBe(false);

    expect(gcRes.failed).toContain("issue__98-evil.removing-1700000001");
    expect(fs.existsSync(keepMarker)).toBe(true);
    expect(fs.lstatSync(symlinkRemoving).isSymbolicLink()).toBe(true);

    expect(gcRes.failed).toContain("issue__97-live.removing-1700000002");
    expect(fs.existsSync(liveRemovingWt)).toBe(true);

    git(repoDir, ["worktree", "remove", "--force", liveRemovingWt]);
  });

  it("computeBranchRatifiableBlobs returns canonical A/M/D protected entries and omits custom case variants", () => {
    const { repoDir } = createTempRepo();
    fs.mkdirSync(path.join(repoDir, ".lognexus"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".lognexus", "policy.json"),
      JSON.stringify({ protectedPatterns: ["config/Secret.json"] }, null, 2),
      "utf8",
    );
    fs.mkdirSync(path.join(repoDir, "config"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "config", "Secret.json"), '{"v":1}\n', "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "chore(#0/T0): seed protected files"]);
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);

    git(repoDir, ["checkout", "-b", "issue/163-ratify-blobs"]);
    fs.writeFileSync(path.join(repoDir, "config", "Secret.json"), '{"v":2}\n', "utf8");
    fs.writeFileSync(path.join(repoDir, "config", "secret.json"), '{"variant":true}\n', "utf8");
    fs.writeFileSync(path.join(repoDir, ".lognexus", "new-guard.json"), "{}\n", "utf8");
    git(repoDir, ["rm", "-q", ".lognexus/policy.json"]);
    git(repoDir, ["add", "config/Secret.json", "config/secret.json", ".lognexus/new-guard.json"]);
    git(repoDir, ["commit", "-m", "chore(#163/T1): update protected fixtures"]);
    const tipSha = git(repoDir, ["rev-parse", "HEAD"]);

    const expectedModifiedOid = git(repoDir, ["rev-parse", `${tipSha}:config/Secret.json`]);
    const expectedAddedOid = git(repoDir, ["rev-parse", `${tipSha}:.lognexus/new-guard.json`]);
    const res = computeBranchRatifiableBlobs(
      {
        worktreeRoot: repoDir,
        gitDir: path.join(repoDir, ".git"),
        gitCommonDir: path.join(repoDir, ".git"),
        isLinkedWorktree: false,
        currentBranch: "issue/163-ratify-blobs",
        headSha: tipSha,
      },
      baseSha,
      tipSha,
    );

    expect(res.ratifiedBlobs).toEqual({
      ".lognexus/new-guard.json": expectedAddedOid.toLowerCase(),
      ".lognexus/policy.json": "DELETED",
      "config/Secret.json": expectedModifiedOid.toLowerCase(),
    });
    expect(res.entries).toEqual([
      {
        path: ".lognexus/new-guard.json",
        oid: expectedAddedOid.toLowerCase(),
        change: "A",
      },
      { path: ".lognexus/policy.json", oid: "DELETED", change: "D" },
      {
        path: "config/Secret.json",
        oid: expectedModifiedOid.toLowerCase(),
        change: "M",
      },
    ]);
    expect(res.omittedCaseVariants).toEqual(["config/secret.json"]);
  });
});
