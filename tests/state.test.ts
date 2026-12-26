import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main as runCliMain } from "../src/cli.js";
import { attachCurrentStateToCommit } from "../src/notes/attach.js";
import {
  clearState,
  createEmptyState,
  finishSubtask,
  isValidAssigneeIdentity,
  loadState,
  parseSetTaskArgs,
  readTaskSetStdinJson,
  readVerifyFileCommand,
  saveState,
  setSubtask,
  type TaskSetStdinPayload,
} from "../src/state/manager.js";
import { LognexusStateSchema } from "../src/state/schema.js";
import { initializeScopeState, resolveScopeSync } from "../src/state/split-scope.js";
import { inferActiveIssueFromBranch, syncStateFromGit } from "../src/state/sync.js";
import { SplitScopeError } from "../src/utils/ntfs-io.js";

describe("State Manager & Schema", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "lognexus-state-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("createEmptyState produces a valid LognexusState schema", () => {
    const empty = createEmptyState();
    const parsed = LognexusStateSchema.safeParse(empty);
    expect(parsed.success).toBe(true);
    expect(empty.schemaVersion).toBe("1.0.0");
    expect(empty.activeIssue).toBeNull();
    expect(empty.currentSubtask).toBeNull();
    expect(empty.completedSubtasks).toEqual([]);
  });

  it("loads empty state when state.json does not exist", () => {
    const state = loadState(tempDir);
    expect(state.activeIssue).toBeNull();
    expect(state.completedSubtasks).toHaveLength(0);
  });

  it("saves and reloads state successfully", () => {
    const state = createEmptyState();
    state.activeIssue = {
      id: 42,
      title: "Test Feature",
      branch: "issue/42-test-feature",
      phase: "commit",
      tier: "tier-3",
      readiness: "ready",
    };

    saveState(state, tempDir);

    const statePath = join(tempDir, ".lognexus", "state.json");
    expect(existsSync(statePath)).toBe(true);

    const reloaded = loadState(tempDir);
    expect(reloaded.activeIssue).not.toBeNull();
    expect(reloaded.activeIssue?.id).toBe(42);
    expect(reloaded.activeIssue?.title).toBe("Test Feature");
  });

  it("setSubtask updates active subtask and persists contract", () => {
    setSubtask(
      "T1",
      "Scaffold types",
      {
        allowedFiles: ["src/types.ts"],
        forbiddenFiles: ["package.json"],
        decisionBudget: "none",
        verificationCmd: "npm test",
      },
      tempDir,
    );

    const state = loadState(tempDir);
    expect(state.currentSubtask).not.toBeNull();
    expect(state.currentSubtask?.id).toBe("T1");
    expect(state.currentSubtask?.title).toBe("Scaffold types");
    expect(state.currentSubtask?.status).toBe("in-progress");
    expect(state.currentSubtask?.contract?.decisionBudget).toBe("none");
    expect(state.currentSubtask?.contract?.allowedFiles).toEqual(["src/types.ts"]);
  });

  it("finishSubtask moves subtask to completed list and marks currentSubtask status as completed", () => {
    setSubtask("T1", "Task 1", undefined, tempDir);
    finishSubtask("T1", tempDir);

    const state = loadState(tempDir);
    expect(state.currentSubtask).not.toBeNull();
    expect(state.currentSubtask?.id).toBe("T1");
    expect(state.currentSubtask?.status).toBe("completed");
    expect(state.completedSubtasks).toContain("T1");
  });

  it("clearState resets state to empty", () => {
    setSubtask("T1", "Task 1", undefined, tempDir);
    clearState(tempDir);

    const state = loadState(tempDir);
    expect(state.activeIssue).toBeNull();
    expect(state.currentSubtask).toBeNull();
    expect(state.completedSubtasks).toHaveLength(0);
  });

  it("accepts the 'execute' phase in the active issue schema", () => {
    const state = createEmptyState();
    state.activeIssue = {
      id: 24,
      title: "Field telemetry",
      branch: "issue/24-field-telemetry-and-state-hardening",
      phase: "execute",
      tier: "tier-3",
      readiness: "ready",
    };

    saveState(state, tempDir);
    expect(loadState(tempDir).activeIssue?.phase).toBe("execute");
  });

  it("hoists contract fields declared at the subtask root into contract", () => {
    mkdirSync(join(tempDir, ".lognexus"), { recursive: true });
    writeFileSync(
      join(tempDir, ".lognexus", "state.json"),
      JSON.stringify({
        schemaVersion: "1.0.0",
        activeIssue: null,
        currentSubtask: {
          id: "T1",
          title: "Root-level contract",
          status: "in-progress",
          allowedFiles: ["src/a.ts"],
          forbiddenFiles: ["package.json"],
          decisionBudget: "narrow",
          verificationCmd: "npm test",
        },
        completedSubtasks: [],
      }),
      "utf8",
    );

    const state = loadState(tempDir);
    expect(state.currentSubtask?.contract?.allowedFiles).toEqual(["src/a.ts"]);
    expect(state.currentSubtask?.contract?.forbiddenFiles).toEqual(["package.json"]);
    expect(state.currentSubtask?.contract?.decisionBudget).toBe("narrow");
    expect(state.currentSubtask?.contract?.verificationCmd).toBe("npm test");
    expect((state.currentSubtask as Record<string, unknown>).allowedFiles).toBeUndefined();
  });

  it("hoists assignee and isolation declared at the subtask root", () => {
    mkdirSync(join(tempDir, ".lognexus"), { recursive: true });
    writeFileSync(
      join(tempDir, ".lognexus", "state.json"),
      JSON.stringify({
        schemaVersion: "1.0.0",
        activeIssue: null,
        currentSubtask: {
          id: "T4",
          title: "Subagent contract",
          status: "in-progress",
          allowedFiles: ["src/state/schema.ts"],
          assignee: "claude/sonnet",
          isolation: "subagent",
        },
        completedSubtasks: [],
      }),
      "utf8",
    );

    const state = loadState(tempDir);
    expect(state.currentSubtask?.contract?.assignee).toBe("claude/sonnet");
    expect(state.currentSubtask?.contract?.isolation).toBe("subagent");
    expect((state.currentSubtask as Record<string, unknown>).assignee).toBeUndefined();
  });

  it("hoists swarmWorkers and swarmPosts declared at the subtask root", () => {
    mkdirSync(join(tempDir, ".lognexus"), { recursive: true });
    writeFileSync(
      join(tempDir, ".lognexus", "state.json"),
      JSON.stringify({
        schemaVersion: "1.0.0",
        activeIssue: null,
        currentSubtask: {
          id: "T1",
          title: "Swarm contract",
          status: "in-progress",
          allowedFiles: ["src/state/schema.ts"],
          isolation: "swarm",
          swarmWorkers: 2,
          swarmPosts: 9,
        },
        completedSubtasks: [],
      }),
      "utf8",
    );

    const state = loadState(tempDir);
    expect(state.currentSubtask?.contract?.isolation).toBe("swarm");
    expect(state.currentSubtask?.contract?.swarmWorkers).toBe(2);
    expect(state.currentSubtask?.contract?.swarmPosts).toBe(9);
    expect((state.currentSubtask as Record<string, unknown>).swarmWorkers).toBeUndefined();
  });

  it("loadState rescues valid blocks, warns on stderr and writes a backup on schema errors", () => {
    mkdirSync(join(tempDir, ".lognexus"), { recursive: true });
    const badPayload = JSON.stringify({
      schemaVersion: "1.0.0",
      activeIssue: {
        id: 24,
        title: "Field telemetry",
        branch: "issue/24-field-telemetry-and-state-hardening",
        phase: "not-a-phase",
        tier: "tier-3",
        readiness: "ready",
      },
      currentSubtask: { id: "T2", title: "Second", status: "in-progress" },
      completedSubtasks: ["T1", 42],
    });
    writeFileSync(join(tempDir, ".lognexus", "state.json"), badPayload, "utf8");

    const warnings: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      warnings.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    let state: ReturnType<typeof loadState>;
    try {
      state = loadState(tempDir);
    } finally {
      process.stderr.write = originalWrite;
    }

    expect(warnings.some((w) => w.includes("[WARN] .lognexus/state.json schema error at"))).toBe(
      true,
    );
    expect(existsSync(join(tempDir, ".lognexus", "state.json.bak"))).toBe(true);

    expect(state.activeIssue).toBeNull();
    expect(state.currentSubtask?.id).toBe("T2");
    expect(state.completedSubtasks).toEqual(["T1"]);
  });

  it("loadState reports invalid JSON and preserves history through the backup", () => {
    mkdirSync(join(tempDir, ".lognexus"), { recursive: true });
    writeFileSync(join(tempDir, ".lognexus", "state.json"), "{ not json", "utf8");

    const warnings: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      warnings.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    let state: ReturnType<typeof loadState>;
    try {
      state = loadState(tempDir);
    } finally {
      process.stderr.write = originalWrite;
    }

    expect(warnings.join("")).toContain(
      "[WARN] .lognexus/state.json schema error at <root>: Invalid JSON",
    );
    expect(existsSync(join(tempDir, ".lognexus", "state.json.bak"))).toBe(true);
    expect(state.completedSubtasks).toEqual([]);
  });

  it("setSubtask infers the active issue from the current branch and applies the tier", () => {
    execSync("git init", { cwd: tempDir, stdio: "ignore" });
    execSync('git config user.email "test@example.com"', { cwd: tempDir, stdio: "ignore" });
    execSync('git config user.name "Test Runner"', { cwd: tempDir, stdio: "ignore" });
    execSync("git checkout -b issue/24-field-telemetry-and-state-hardening", {
      cwd: tempDir,
      stdio: "ignore",
    });

    setSubtask("T1", "Hardening", undefined, tempDir, { tier: "tier-2" });

    const state = loadState(tempDir);
    expect(state.activeIssue).not.toBeNull();
    expect(state.activeIssue?.id).toBe(24);
    expect(state.activeIssue?.branch).toBe("issue/24-field-telemetry-and-state-hardening");
    expect(state.activeIssue?.title).toBe("field telemetry and state hardening");
    expect(state.activeIssue?.phase).toBe("execute");
    expect(state.activeIssue?.tier).toBe("tier-2");
  });
});

describe("inferActiveIssueFromBranch", () => {
  let repoDir: string;

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), "lognexus-infer-test-"));
    execSync("git init", { cwd: repoDir, stdio: "ignore" });
    execSync('git config user.email "test@example.com"', { cwd: repoDir, stdio: "ignore" });
    execSync('git config user.name "Test Runner"', { cwd: repoDir, stdio: "ignore" });
    writeFileSync(join(repoDir, "a.txt"), "a", "utf8");
    execSync("git add a.txt", { cwd: repoDir, stdio: "ignore" });
    execSync('git commit -m "init"', { cwd: repoDir, stdio: "ignore" });
  });

  afterEach(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

  it("infers the active issue from a scoped branch", () => {
    execSync("git checkout -b issue/24-field-telemetry-and-state-hardening", {
      cwd: repoDir,
      stdio: "ignore",
    });

    expect(inferActiveIssueFromBranch(repoDir)).toEqual({
      id: 24,
      title: "field telemetry and state hardening",
      branch: "issue/24-field-telemetry-and-state-hardening",
      phase: "execute",
      tier: "tier-3",
      readiness: "ready",
    });
  });

  it("infers the security lane too", () => {
    execSync("git checkout -b security/7-supply-chain-hardening", {
      cwd: repoDir,
      stdio: "ignore",
    });

    const issue = inferActiveIssueFromBranch(repoDir);
    expect(issue?.id).toBe(7);
    expect(issue?.title).toBe("supply chain hardening");
  });

  it("returns null on main, master or an unscoped branch", () => {
    execSync("git checkout -B master", { cwd: repoDir, stdio: "ignore" });
    expect(inferActiveIssueFromBranch(repoDir)).toBeNull();

    execSync("git checkout -B main", { cwd: repoDir, stdio: "ignore" });
    expect(inferActiveIssueFromBranch(repoDir)).toBeNull();

    execSync("git checkout -b feature/loose-work", { cwd: repoDir, stdio: "ignore" });
    expect(inferActiveIssueFromBranch(repoDir)).toBeNull();
  });
});

describe("parseSetTaskArgs", () => {
  it("parses the task id and a plain title", () => {
    expect(parseSetTaskArgs(["T1", "Add", "schema"])).toEqual({
      taskId: "T1",
      title: "Add schema",
      contract: undefined,
      tier: undefined,
    });
  });

  it("parses contract flags and the tier", () => {
    const parsed = parseSetTaskArgs([
      "T0-v2",
      "Hardening",
      "work",
      "--tier",
      "tier-2",
      "--allowed",
      "src/a.ts, src/b.ts",
      "--forbidden",
      "package.json",
      "--budget",
      "narrow",
      "--verify",
      "npm test",
    ]);

    expect(parsed.taskId).toBe("T0-v2");
    expect(parsed.title).toBe("Hardening work");
    expect(parsed.tier).toBe("tier-2");
    expect(parsed.contract).toEqual({
      allowedFiles: ["src/a.ts", "src/b.ts"],
      forbiddenFiles: ["package.json"],
      decisionBudget: "narrow",
      verificationCmd: "npm test",
    });
  });

  it("leaves the contract undefined when no contract flags are given", () => {
    expect(parseSetTaskArgs(["T3"]).contract).toBeUndefined();
    expect(parseSetTaskArgs(["T3"]).title).toBe("");
  });

  it("rejects an invalid subtask id", () => {
    expect(() => parseSetTaskArgs(["X1"])).toThrow(/Invalid subtask ID/);
  });

  it("rejects invalid tier and budget values", () => {
    expect(() => parseSetTaskArgs(["T1", "--tier", "tier-9"])).toThrow(/Invalid tier/);
    expect(() => parseSetTaskArgs(["T1", "--budget", "unbounded"])).toThrow(
      /Invalid decision budget/,
    );
  });

  it("parses --assignee and --isolation and rejects invalid values", () => {
    const parsed = parseSetTaskArgs([
      "T4",
      "Dispatch",
      "--assignee",
      "google/gemini-4-hydrogen-high (antigravity)",
      "--isolation",
      "subagent",
    ]);
    expect(parsed.contract?.assignee).toBe("google/gemini-4-hydrogen-high (antigravity)");
    expect(parsed.contract?.isolation).toBe("subagent");

    expect(() => parseSetTaskArgs(["T4", "--assignee", "no-slash"])).toThrow(/Invalid assignee/);
    expect(() => parseSetTaskArgs(["T4", "--assignee", "claude/sonnet\nReviewed-by: x"])).toThrow(
      /Invalid assignee/,
    );
    expect(() => parseSetTaskArgs(["T4", "--isolation", "docker"])).toThrow(
      /Invalid isolation mode/,
    );
  });

  it("parses --isolation swarm with --swarm-workers and --swarm-posts and rejects invalid counts", () => {
    const parsed = parseSetTaskArgs([
      "T1",
      "Swarm",
      "task",
      "--isolation",
      "swarm",
      "--swarm-workers",
      "3",
      "--swarm-posts",
      "12",
    ]);
    expect(parsed.contract?.isolation).toBe("swarm");
    expect(parsed.contract?.swarmWorkers).toBe(3);
    expect(parsed.contract?.swarmPosts).toBe(12);

    const zeroParsed = parseSetTaskArgs([
      "T2",
      "--isolation",
      "swarm",
      "--swarm-workers",
      "0",
      "--swarm-posts",
      "0",
    ]);
    expect(zeroParsed.contract?.swarmWorkers).toBe(0);
    expect(zeroParsed.contract?.swarmPosts).toBe(0);

    expect(() => parseSetTaskArgs(["T1", "--swarm-workers", "-1"])).toThrow(
      /Invalid --swarm-workers/,
    );
    expect(() => parseSetTaskArgs(["T1", "--swarm-posts", "1.5"])).toThrow(/Invalid --swarm-posts/);
    expect(() => parseSetTaskArgs(["T1", "--swarm-workers", "abc"])).toThrow(
      /Invalid --swarm-workers/,
    );
    expect(() => parseSetTaskArgs(["T1", "--swarm-posts"])).toThrow(/Missing value/);
  });

  it("accepts --id and --title flag aliases (space and =) in parseSetTaskArgs (L4a)", () => {
    const spaceForm = parseSetTaskArgs([
      "--id",
      "T4",
      "--title",
      "Sync release manifests",
      "--tier",
      "tier-2",
      "--budget",
      "none",
    ]);
    expect(spaceForm.taskId).toBe("T4");
    expect(spaceForm.title).toBe("Sync release manifests");
    expect(spaceForm.tier).toBe("tier-2");
    expect(spaceForm.contract?.decisionBudget).toBe("none");

    const eqForm = parseSetTaskArgs(["--id=T5", "--title=Verify seed"]);
    expect(eqForm.taskId).toBe("T5");
    expect(eqForm.title).toBe("Verify seed");

    expect(() => parseSetTaskArgs(["--id", "T4", "Title word", "--title", "Other"])).toThrow(
      /Unexpected positional/,
    );
    expect(() => parseSetTaskArgs(["T4", "Word", "--title", "Other"])).toThrow(/Cannot combine/);
  });

  it("validates assignee identities in O(N) linear time including 60,000-space adversarial input", () => {
    expect(isValidAssigneeIdentity("google/gemini-4-hydrogen-high (antigravity)")).toBe(true);
    expect(isValidAssigneeIdentity("claude/sonnet")).toBe(true);
    expect(isValidAssigneeIdentity("provider/model name (client/v1)")).toBe(true);

    expect(isValidAssigneeIdentity("")).toBe(false);
    expect(isValidAssigneeIdentity("no-slash")).toBe(false);
    expect(isValidAssigneeIdentity("/model")).toBe(false);
    expect(isValidAssigneeIdentity("provider/")).toBe(false);
    expect(isValidAssigneeIdentity("provider/   (client)")).toBe(false);
    expect(isValidAssigneeIdentity("provider/model ()")).toBe(false);
    expect(isValidAssigneeIdentity("provider/model (   )")).toBe(false);
    expect(isValidAssigneeIdentity("provider/model ((nested))")).toBe(false);
    expect(isValidAssigneeIdentity("provider/model (unclosed")).toBe(false);
    expect(isValidAssigneeIdentity("provider/model closed)")).toBe(false);
    expect(isValidAssigneeIdentity("provider/model (ok) extra")).toBe(false);
    expect(isValidAssigneeIdentity("provider/model\nReviewed-by: x")).toBe(false);
    expect(isValidAssigneeIdentity("provider/model\r")).toBe(false);

    const adversarial = `google/gemini-4-hydrogen-high${" ".repeat(60_000)}!`;
    const t0 = performance.now();
    expect(isValidAssigneeIdentity(adversarial)).toBe(false);
    expect(() => parseSetTaskArgs(["T1", "--assignee", adversarial])).toThrow(/Invalid assignee/);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(200);
  });

  it("reads single-line --verify-file commands and rejects invalid contents with INVALID_CLI_ARGS", () => {
    const verifyDir = mkdtempSync(join(tmpdir(), "lognexus-verify-file-"));
    try {
      const okFile = join(verifyDir, "verify-ok.txt");
      writeFileSync(okFile, "npm run lint && npm test\r\n", "utf8");
      expect(readVerifyFileCommand(okFile)).toBe("npm run lint && npm test");

      const parsed = parseSetTaskArgs(["T1", "Check", "--verify-file", okFile]);
      expect(parsed.contract?.verificationCmd).toBe("npm run lint && npm test");

      const multilineFile = join(verifyDir, "verify-multi.txt");
      writeFileSync(multilineFile, "npm run lint\nnpm test\n", "utf8");
      expect(() => readVerifyFileCommand(multilineFile)).toThrow(SplitScopeError);
      try {
        readVerifyFileCommand(multilineFile);
      } catch (err) {
        expect((err as SplitScopeError).code).toBe("INVALID_CLI_ARGS");
      }

      const nulFile = join(verifyDir, "verify-nul.txt");
      writeFileSync(nulFile, "npm test\0echo", "utf8");
      expect(() => readVerifyFileCommand(nulFile)).toThrow(/NUL or newline/);

      const emptyFile = join(verifyDir, "verify-empty.txt");
      writeFileSync(emptyFile, "\r\n\n", "utf8");
      expect(() => readVerifyFileCommand(emptyFile)).toThrow(/cannot be empty/);

      expect(() =>
        parseSetTaskArgs(["T1", "--verify", "npm test", "--verify-file", okFile]),
      ).toThrow(/Cannot combine --verify and --verify-file/);
    } finally {
      rmSync(verifyDir, { recursive: true, force: true });
    }
  });

  it("parses --scope, --queue, --planned-by, --disjoint, and --stdin-json aliases", () => {
    const verifyDir = mkdtempSync(join(tmpdir(), "lognexus-stdin-verify-"));
    try {
      const verifyFile = join(verifyDir, "cmd.txt");
      writeFileSync(verifyFile, "npx vitest run tests/state.test.ts\n", "utf8");

      const payload: TaskSetStdinPayload = {
        id: "T2",
        title: "Implement linear scanners",
        tier: "tier-2",
        allowed: ["src/commit.ts", "tests/commit.test.ts"],
        forbidden: ["src/index.ts"],
        budget: "narrow",
        verifyFile,
        assignee: "google/gemini-4-hydrogen-high (antigravity)",
        isolation: "worktree",
        swarmWorkers: 2,
        swarmPosts: 4,
        scope: "security__142-test",
        noActivate: true,
        plannedBy: "google/gemini-4-carbon-high (antigravity)",
        disjoint: "strict",
      };

      const parsed = parseSetTaskArgs(["--stdin-json"], {
        readStdinSync: () => JSON.stringify(payload),
      });

      expect(parsed).toEqual({
        taskId: "T2",
        title: "Implement linear scanners",
        tier: "tier-2",
        scope: "security__142-test",
        queue: true,
        plannedBy: "google/gemini-4-carbon-high (antigravity)",
        disjoint: "strict",
        contract: {
          allowedFiles: ["src/commit.ts", "tests/commit.test.ts"],
          forbiddenFiles: ["src/index.ts"],
          decisionBudget: "narrow",
          verificationCmd: "npx vitest run tests/state.test.ts",
          assignee: "google/gemini-4-hydrogen-high (antigravity)",
          isolation: "worktree",
          swarmWorkers: 2,
          swarmPosts: 4,
        },
      });

      const canonicalPayload: TaskSetStdinPayload = {
        taskId: "T3",
        title: "Canonical keys",
        allowedFiles: ["src/a.ts"],
        forbiddenFiles: ["src/b.ts"],
        decisionBudget: "full",
        verificationCmd: "npm test",
        queue: false,
      };
      const parsedCanonical = parseSetTaskArgs(["T3", "--stdin-json"], {
        readStdinSync: () => JSON.stringify(canonicalPayload),
      });
      expect(parsedCanonical.taskId).toBe("T3");
      expect(parsedCanonical.queue).toBe(false);
      expect(parsedCanonical.contract?.allowedFiles).toEqual(["src/a.ts"]);
      expect(parsedCanonical.contract?.verificationCmd).toBe("npm test");

      // CLI flags --scope, --queue, --planned-by, --disjoint without stdin
      const cliFlags = parseSetTaskArgs([
        "T4",
        "CLI",
        "flags",
        "--scope=my__scope",
        "--queue",
        "--planned-by",
        "google/gemini-4-carbon-high (antigravity)",
        "--disjoint",
        "warn",
      ]);
      expect(cliFlags.scope).toBe("my__scope");
      expect(cliFlags.queue).toBe(true);
      expect(cliFlags.plannedBy).toBe("google/gemini-4-carbon-high (antigravity)");
      expect(cliFlags.disjoint).toBe("warn");

      // Rejects conflicting CLI vs stdin task IDs
      expect(() =>
        parseSetTaskArgs(["T1", "--stdin-json"], {
          readStdinSync: () => JSON.stringify({ id: "T2" }),
        }),
      ).toThrow(/Conflicting subtask ID/);

      // Rejects CLI --verify combined with stdin verifyFile
      expect(() =>
        parseSetTaskArgs(["T1", "--verify", "npm test", "--stdin-json"], {
          readStdinSync: () => JSON.stringify({ verifyFile }),
        }),
      ).toThrow(/Cannot combine --verify and --verify-file/);

      // Rejects invalid --disjoint
      expect(() => parseSetTaskArgs(["T1", "--disjoint", "always"])).toThrow(
        /Invalid disjoint mode/,
      );

      // Supports --strict-disjoint, strictDisjoint in --stdin-json, defaultDisjoint, and rejects conflicts
      const cliStrictTrue = parseSetTaskArgs(["T5", "--strict-disjoint"]);
      expect(cliStrictTrue.disjoint).toBe("strict");
      expect(cliStrictTrue.strictDisjoint).toBe(true);
      const cliStrictFalse = parseSetTaskArgs(["T5", "--strict-disjoint=false"]);
      expect(cliStrictFalse.disjoint).toBe("off");
      expect(cliStrictFalse.strictDisjoint).toBe(false);
      const stdinStrictTrue = parseSetTaskArgs(["T5", "--stdin-json"], {
        readStdinSync: () => JSON.stringify({ strictDisjoint: true }),
      });
      expect(stdinStrictTrue.disjoint).toBe("strict");
      expect(stdinStrictTrue.strictDisjoint).toBe(true);
      const stdinStrictFalse = parseSetTaskArgs(["T5", "--stdin-json"], {
        readStdinSync: () => JSON.stringify({ strictDisjoint: false }),
      });
      expect(stdinStrictFalse.disjoint).toBe("off");
      expect(stdinStrictFalse.strictDisjoint).toBe(false);
      const cliDisjointOnly = parseSetTaskArgs(["T5", "--disjoint", "strict"]);
      expect(cliDisjointOnly.disjoint).toBe("strict");
      expect("strictDisjoint" in cliDisjointOnly).toBe(false);
      expect(parseSetTaskArgs(["T5"], { defaultDisjoint: "warn" }).disjoint).toBe("warn");
      expect(() => parseSetTaskArgs(["T5", "--strict-disjoint", "--disjoint", "warn"])).toThrow(
        /Conflicting --strict-disjoint and --disjoint/,
      );
      expect(() =>
        parseSetTaskArgs(["T5", "--stdin-json"], {
          readStdinSync: () => JSON.stringify({ strictDisjoint: true, disjoint: "off" }),
        }),
      ).toThrow(/Conflicting --stdin-json fields 'strictDisjoint' and 'disjoint'/);

      // Rejects malformed or non-object stdin JSON
      expect(() => readTaskSetStdinJson(() => "")).toThrow(/Empty --stdin-json/);
      expect(() => readTaskSetStdinJson(() => "[1, 2]")).toThrow(/Expected a JSON object/);
      expect(() => readTaskSetStdinJson(() => "{bad")).toThrow(/Invalid JSON/);
    } finally {
      rmSync(verifyDir, { recursive: true, force: true });
    }
  });

  it("forwards scope, queue, and plannedBy safely in setSubtask", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "lognexus-setsubtask-opts-"));
    try {
      const git = (args: string[]) =>
        execFileSync("git", args, { cwd: repoDir, stdio: "ignore", shell: false });
      git(["init", "-q", "-b", "main"]);
      git(["config", "user.name", "Test Runner"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "commit.gpgsign", "false"]);
      writeFileSync(join(repoDir, "README.md"), "# fixture\n", "utf8");
      git(["add", "README.md"]);
      git(["commit", "-qm", "docs: init"]);
      git(["checkout", "-q", "-b", "security/142-test"]);

      const initRes = await initializeScopeState({
        cwd: repoDir,
        branch: "security/142-test",
        baseRefOrSha: "main",
        linkedIssueId: 142,
      });
      expect(initRes.kind).toBe("SCOPED");
      const scopeKey = initRes.scopeKey;

      setSubtask(
        "T1",
        "First active task",
        { allowedFiles: ["src/a.ts"], forbiddenFiles: [], decisionBudget: "narrow" },
        repoDir,
        { scope: scopeKey, plannedBy: "google/gemini-4-carbon-high (antigravity)" },
      );

      setSubtask(
        "T2",
        "Queued follow-up task",
        { allowedFiles: ["src/b.ts"], forbiddenFiles: [], decisionBudget: "narrow" },
        repoDir,
        {
          scope: scopeKey,
          queue: true,
          plannedBy: "google/gemini-4-carbon-high (antigravity)",
        },
      );

      const resolved = resolveScopeSync({ cwd: repoDir, explicitScope: scopeKey });
      expect(resolved.kind).toBe("SCOPED");
      if (resolved.kind !== "SCOPED") {
        throw new Error("Expected scoped resolution");
      }
      expect(resolved.state?.activeTask).toBe("T1");
      expect(resolved.state?.tasks.T1?.plannedBy).toBe("google/gemini-4-carbon-high (antigravity)");
      expect(resolved.state?.tasks.T2?.startedAt).toBeUndefined();
      expect(resolved.state?.tasks.T2?.plannedBy).toBe("google/gemini-4-carbon-high (antigravity)");

      expect(() => setSubtask("T3", "Bad scope", undefined, repoDir, { scope: "   " })).toThrow(
        /Scope key cannot be empty/,
      );
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("allows primary checkout explicit --scope in setSubtask while blocking secondary linked worktree cross-scope and LOGNEXUS_SCOPE mutations (#148)", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "lognexus-main-scope-set-"));
    const repoDir = join(rootDir, "repo");
    const wtBeta = join(rootDir, "wt-beta");
    const prevEnvScope = process.env.LOGNEXUS_SCOPE;
    delete process.env.LOGNEXUS_SCOPE;

    try {
      mkdirSync(repoDir, { recursive: true });
      const git = (args: string[], cwd = repoDir) =>
        execFileSync("git", args, { cwd, stdio: "ignore", shell: false });

      git(["init", "-q", "-b", "main"]);
      git(["config", "user.name", "Test Runner"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "commit.gpgsign", "false"]);
      writeFileSync(join(repoDir, "README.md"), "# fixture\n", "utf8");
      git(["add", "README.md"]);
      git(["commit", "-qm", "docs: init"]);
      git(["branch", "issue/148-primary-scope"]);
      git(["worktree", "add", "-q", "-b", "issue/149-beta-scope", wtBeta, "main"]);

      // Seed active beta scope with src/shared.ts so strict disjoint conflict can be verified from main
      await initializeScopeState({
        cwd: wtBeta,
        branch: "issue/149-beta-scope",
        baseRefOrSha: "main",
        linkedIssueId: 149,
      });
      setSubtask(
        "T1",
        "Beta active task",
        { allowedFiles: ["src/shared.ts"], forbiddenFiles: [], decisionBudget: "narrow" },
        wtBeta,
      );

      // Primary checkout on main with explicit scope lazily initializes scope with linkedIssueId inferred from resolution.branch
      const activeState = setSubtask(
        "T1",
        "Primary explicit task",
        { allowedFiles: ["src/alpha.ts"], forbiddenFiles: [], decisionBudget: "narrow" },
        repoDir,
        {
          scope: "issue__148-primary-scope",
          plannedBy: "google/gemini-4-carbon-high (antigravity)",
        },
      );
      expect(activeState.activeIssue?.id).toBe(148);
      expect(activeState.currentSubtask?.id).toBe("T1");

      const queuedState = setSubtask(
        "T2",
        "Queued from main",
        { allowedFiles: ["tests/alpha.test.ts"], forbiddenFiles: [], decisionBudget: "none" },
        repoDir,
        {
          scope: "issue__148-primary-scope",
          queue: true,
          plannedBy: "google/gemini-4-carbon-high (antigravity)",
        },
      );
      expect(queuedState.currentSubtask?.id).toBe("T1");

      const resolvedAlpha = resolveScopeSync({
        cwd: repoDir,
        explicitScope: "issue__148-primary-scope",
      });
      expect(resolvedAlpha.kind).toBe("SCOPED");
      if (resolvedAlpha.kind !== "SCOPED") throw new Error("Expected SCOPED resolution");
      expect(resolvedAlpha.state?.linkedIssueId).toBe(148);
      expect(resolvedAlpha.state?.activeTask).toBe("T1");
      expect(resolvedAlpha.state?.tasks.T2?.startedAt).toBeUndefined();
      expect(resolvedAlpha.state?.tasks.T2?.plannedBy).toBe(
        "google/gemini-4-carbon-high (antigravity)",
      );
      expect(existsSync(join(repoDir, ".lognexus", "handoff.md"))).toBe(false);

      // Disjoint strict conflict enforced from primary checkout
      expect(() =>
        setSubtask(
          "T3",
          "Strict overlap from main",
          { allowedFiles: ["src/shared.ts"], forbiddenFiles: [], decisionBudget: "narrow" },
          repoDir,
          {
            scope: "issue__148-primary-scope",
            queue: true,
            disjoint: "strict",
          },
        ),
      ).toThrow(/SCOPE_OVERLAP_CONFLICT|overlaps active scopes/);

      // LOGNEXUS_SCOPE alone on main MUST still fail closed with SCOPE_UNSCOPED
      process.env.LOGNEXUS_SCOPE = "issue__148-primary-scope";
      expect(() => setSubtask("T9", "Env only from main", undefined, repoDir)).toThrow(
        /SCOPE_UNSCOPED/,
      );

      // Secondary linked worktree MUST still fail closed with SCOPE_UNSCOPED (both LOGNEXUS_SCOPE and explicit --scope)
      expect(() => setSubtask("T9", "Env from linked wt", undefined, wtBeta)).toThrow(
        /SCOPE_UNSCOPED/,
      );
      delete process.env.LOGNEXUS_SCOPE;
      expect(() =>
        setSubtask("T9", "Explicit scope from linked wt", undefined, wtBeta, {
          scope: "issue__148-primary-scope",
        }),
      ).toThrow(/SCOPE_UNSCOPED/);

      const afterReject = resolveScopeSync({
        cwd: repoDir,
        explicitScope: "issue__148-primary-scope",
      });
      if (afterReject.kind === "SCOPED") {
        expect(afterReject.state?.tasks.T9).toBeUndefined();
      }
    } finally {
      if (prevEnvScope === undefined) {
        delete process.env.LOGNEXUS_SCOPE;
      } else {
        process.env.LOGNEXUS_SCOPE = prevEnvScope;
      }
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe("syncStateFromGit — cross-issue reset", () => {
  let tempDir: string;

  function git(args: string[]): void {
    execFileSync("git", args, { cwd: tempDir, stdio: "ignore", shell: false });
  }

  function seedState(issueId: number, branch: string): void {
    const state = createEmptyState();
    state.activeIssue = {
      id: issueId,
      title: `Issue #${issueId}`,
      branch,
      phase: "commit",
      tier: "tier-3",
      readiness: "ready",
    };
    state.currentSubtask = {
      id: "T1",
      title: "Old subtask",
      status: "in-progress",
      contract: {
        allowedFiles: ["src/old.ts"],
        forbiddenFiles: [],
        decisionBudget: "narrow",
      },
    };
    state.completedSubtasks = ["T0"];
    saveState(state, tempDir);
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "lognexus-sync-reset-"));
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.name", "Test Runner"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "commit.gpgsign", "false"]);
    writeFileSync(join(tempDir, "README.md"), "# fixture\n", "utf8");
    git(["add", "README.md"]);
    git(["commit", "-qm", "docs: init"]);
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("clears the subtask cursor and history when switching to another issue", () => {
    seedState(28, "issue/28-frontier-models-badges-and-governance");
    git(["checkout", "-q", "-b", "issue/30-v1-3-0-handoff-drift-recall-and-update-gate"]);

    const state = syncStateFromGit(tempDir);

    expect(state.activeIssue?.id).toBe(30);
    expect(state.currentSubtask).toBeNull();
    expect(state.completedSubtasks).toEqual([]);
  });

  it("keeps the cursor when the branch still belongs to the same issue", () => {
    seedState(30, "issue/30-v1-3-0-handoff-drift-recall-and-update-gate");
    git(["checkout", "-q", "-b", "issue/30-follow-up-branch"]);

    const state = syncStateFromGit(tempDir);

    expect(state.activeIssue?.id).toBe(30);
    expect(state.currentSubtask?.id).toBe("T1");
    expect(state.completedSubtasks).toHaveLength(1);
  });

  it("clears everything on a protected base branch", () => {
    seedState(28, "issue/28-frontier-models-badges-and-governance");

    const state = syncStateFromGit(tempDir);

    expect(state.activeIssue).toBeNull();
    expect(state.currentSubtask).toBeNull();
    expect(state.completedSubtasks).toEqual([]);
  });

  it("clears everything on an unrecognised branch", () => {
    seedState(28, "issue/28-frontier-models-badges-and-governance");
    git(["checkout", "-q", "-b", "experiment/scratch"]);

    const state = syncStateFromGit(tempDir);

    expect(state.activeIssue).toBeNull();
    expect(state.currentSubtask).toBeNull();
    expect(state.completedSubtasks).toEqual([]);
  });

  it("syncs remote tags from a reachable origin and ignores bad/unreachable origins", () => {
    const bareRemote = mkdtempSync(join(tmpdir(), "lognexus-remote-"));
    try {
      execFileSync("git", ["init", "--bare", "-q"], {
        cwd: bareRemote,
        stdio: "ignore",
        shell: false,
      });
      git(["remote", "add", "origin", bareRemote]);
      git(["push", "-q", "origin", "main"]);
      git(["tag", "-a", "v9.9.9", "-m", "v9.9.9"]);
      git(["push", "-q", "origin", "v9.9.9"]);
      git(["tag", "-d", "v9.9.9"]);

      const state = syncStateFromGit(tempDir);
      expect(state.activeIssue).toBeNull();

      const tags = execFileSync("git", ["tag", "-l", "v9.9.9"], {
        cwd: tempDir,
        encoding: "utf8",
        shell: false,
      }).trim();
      expect(tags).toBe("v9.9.9");

      git(["remote", "set-url", "origin", join(tempDir, "does-not-exist-remote")]);
      expect(() => syncStateFromGit(tempDir)).not.toThrow();
    } finally {
      rmSync(bareRemote, { recursive: true, force: true });
    }
  });
});

describe("SPLIT_SCOPE_ACTIVE legacy guard (--scope / --legacy)", () => {
  let repoDir: string;

  const git = (args: string[], cwd: string = repoDir) => {
    execFileSync("git", args, { cwd, stdio: "ignore", shell: false });
  };

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), "lognexus-split-guard-"));
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.name", "Test Runner"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "commit.gpgsign", "false"]);
    writeFileSync(join(repoDir, "README.md"), "# guard\n", "utf8");
    git(["add", "README.md"]);
    git(["commit", "-qm", "chore(#0/T0): init"]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(repoDir, { recursive: true, force: true });
  });

  it("blocks ambiguous hybrid legacy API calls with SPLIT_SCOPE_ACTIVE while honoring legacy and scope overrides", async () => {
    git(["branch", "issue/163-guard"]);
    await initializeScopeState({
      cwd: repoDir,
      branch: "issue/163-guard",
      baseRefOrSha: "main",
      linkedIssueId: 163,
    });
    setSubtask("T1", "Scoped task", undefined, repoDir, { scope: "issue__163-guard" });

    // Seed legacy .lognexus/state.json alongside the ACTIVE Split-Scope
    saveState(
      {
        schemaVersion: "1.0.0",
        activeIssue: {
          id: 99,
          title: "legacy",
          branch: "issue/99-legacy",
          phase: "execute",
          tier: "tier-3",
          readiness: "ready",
        },
        currentSubtask: { id: "T1", title: "Legacy task", status: "in-progress" },
        completedSubtasks: [],
        lastSync: new Date().toISOString(),
      },
      repoDir,
      { legacy: true },
    );

    expect(() => syncStateFromGit(repoDir)).toThrow(/SPLIT_SCOPE_ACTIVE/);
    expect(() => finishSubtask("T1", repoDir)).toThrow(/SPLIT_SCOPE_ACTIVE/);
    expect(() => clearState(repoDir)).toThrow(/SPLIT_SCOPE_ACTIVE/);
    expect(() => attachCurrentStateToCommit("HEAD", { cwd: repoDir })).toThrow(
      /SPLIT_SCOPE_ACTIVE/,
    );

    // Combining scope and legacy fails closed with INVALID_CLI_ARGS
    expect(() => syncStateFromGit(repoDir, { scope: "issue__163-guard", legacy: true })).toThrow(
      /Cannot combine --scope and --legacy/,
    );
    expect(() => finishSubtask("T1", repoDir, { scope: "issue__163-guard", legacy: true })).toThrow(
      /Cannot combine --scope and --legacy/,
    );
    expect(() => clearState(repoDir, { scope: "issue__163-guard", legacy: true })).toThrow(
      /Cannot combine --scope and --legacy/,
    );
    expect(() =>
      attachCurrentStateToCommit("HEAD", {
        cwd: repoDir,
        scope: "issue__163-guard",
        legacy: true,
      }),
    ).toThrow(/Cannot combine --scope and --legacy/);

    // Explicit --scope reads the Split-Scope cleanly without overwriting legacy state
    const scopedSync = syncStateFromGit(repoDir, { scope: "issue__163-guard" });
    expect(scopedSync.activeIssue?.id).toBe(163);

    // Explicit stateSnapshot bypasses SPLIT_SCOPE_ACTIVE for internal executeAtomicCommit path
    const snapPayload = attachCurrentStateToCommit("HEAD", {
      cwd: repoDir,
      stateSnapshot: createEmptyState(),
    });
    expect(snapPayload.tier).toBe("tier-3");

    // Explicit legacy: true operates strictly on .lognexus/state.json
    const finishedLegacy = finishSubtask("T1", repoDir, { legacy: true });
    expect(finishedLegacy.completedSubtasks).toContain("T1");
    expect(loadState(repoDir, { scope: "issue__163-guard" }).completedSubtasks).toEqual([]);

    const noteLegacy = attachCurrentStateToCommit("HEAD", {
      cwd: repoDir,
      legacy: true,
      force: true,
    });
    expect(noteLegacy.issue?.id).toBe(99);

    const clearedLegacy = clearState(repoDir, { legacy: true });
    expect(clearedLegacy.activeIssue).toBeNull();
    expect(loadState(repoDir, { scope: "issue__163-guard" }).activeIssue?.id).toBe(163);

    const syncedLegacy = syncStateFromGit(repoDir, { legacy: true });
    expect(syncedLegacy.activeIssue).toBeNull();
  });

  it("blocks ambiguous CLI state sync/finish-task/clear and note attach with SPLIT_SCOPE_ACTIVE even without state.json", async () => {
    git(["branch", "issue/163-cli-guard"]);
    await initializeScopeState({
      cwd: repoDir,
      branch: "issue/163-cli-guard",
      baseRefOrSha: "main",
      linkedIssueId: 163,
    });
    setSubtask("T1", "CLI scoped task", undefined, repoDir, { scope: "issue__163-cli-guard" });

    const prevCwd = process.cwd();
    const errs: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errs.push(parts.map(String).join(" "));
    });

    try {
      process.chdir(repoDir);

      for (const argv of [
        ["state", "sync"],
        ["state", "finish-task", "T1"],
        ["state", "clear"],
        ["note", "attach", "HEAD"],
      ]) {
        errs.length = 0;
        expect(await runCliMain(argv)).toBe(1);
        expect(errs.join("\n")).toContain("SPLIT_SCOPE_ACTIVE");
      }

      // --scope works on read-only CLI routes from main and --legacy bypasses cleanly
      expect(await runCliMain(["state", "sync", "--scope", "issue__163-cli-guard"])).toBe(0);
      expect(await runCliMain(["note", "attach", "HEAD", "--scope", "issue__163-cli-guard"])).toBe(
        0,
      );
      expect(await runCliMain(["state", "sync", "--legacy"])).toBe(0);
      expect(await runCliMain(["state", "finish-task", "T1", "--legacy"])).toBe(0);
      expect(await runCliMain(["state", "clear", "--legacy"])).toBe(0);
      expect(await runCliMain(["note", "attach", "HEAD", "--legacy"])).toBe(0);
      expect(existsSync(join(repoDir, ".lognexus", "state.json"))).toBe(true);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("allows implicit note attach, state sync, state finish-task, and state clear when cwd resolves to one live scope (worktree, scope bind, LOGNEXUS_SCOPE, and hybrid repo)", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "lognexus-split-live-"));
    const mainDir = join(rootDir, "main");
    const wtAlpha = join(rootDir, "wt-alpha");
    const wtBeta = join(rootDir, "wt-beta");
    const wtBound = join(rootDir, "wt-bound");
    const prevCwd = process.cwd();
    const prevEnvScope = process.env.LOGNEXUS_SCOPE;
    delete process.env.LOGNEXUS_SCOPE;
    const errs: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errs.push(parts.map(String).join(" "));
    });

    try {
      mkdirSync(mainDir, { recursive: true });
      git(["init", "-q", "-b", "main"], mainDir);
      git(["config", "user.name", "Test Runner"], mainDir);
      git(["config", "user.email", "test@example.com"], mainDir);
      git(["config", "commit.gpgsign", "false"], mainDir);
      writeFileSync(join(mainDir, "README.md"), "# live\n", "utf8");
      git(["add", "README.md"], mainDir);
      git(["commit", "-qm", "chore(#0/T0): init"], mainDir);

      git(["worktree", "add", "-q", "-b", "issue/42-alpha", wtAlpha, "main"], mainDir);
      git(["worktree", "add", "-q", "-b", "issue/43-beta", wtBeta, "main"], mainDir);
      git(["worktree", "add", "-q", "--detach", wtBound, "main"], mainDir);

      await initializeScopeState({
        cwd: wtAlpha,
        branch: "issue/42-alpha",
        baseRefOrSha: "main",
        linkedIssueId: 42,
      });
      await initializeScopeState({
        cwd: wtBeta,
        branch: "issue/43-beta",
        baseRefOrSha: "main",
        linkedIssueId: 43,
      });
      setSubtask("T1", "Alpha task", undefined, wtAlpha);
      setSubtask("T2", "Beta task", undefined, wtBeta);

      // Inside wtAlpha (active-branch resolves to one live scope), all implicit commands work even though beta is also active
      process.chdir(wtAlpha);
      expect(await runCliMain(["note", "attach", "HEAD"])).toBe(0);
      expect(await runCliMain(["state", "sync"])).toBe(0);
      expect(await runCliMain(["state", "finish-task", "T1"])).toBe(0);
      expect(loadState(wtAlpha).completedSubtasks).toContain("T1");

      // LOGNEXUS_SCOPE pointing to the owning worktree succeeds
      process.env.LOGNEXUS_SCOPE = "issue__42-alpha";
      expect(await runCliMain(["note", "attach", "HEAD"])).toBe(0);
      expect(await runCliMain(["state", "sync"])).toBe(0);
      expect(await runCliMain(["state", "clear"])).toBe(0);
      expect(loadState(wtAlpha).currentSubtask).toBeNull();

      // Mismatched LOGNEXUS_SCOPE from wtBeta fails with SCOPE_UNSCOPED, not SPLIT_SCOPE_ACTIVE
      process.chdir(wtBeta);
      errs.length = 0;
      expect(await runCliMain(["note", "attach", "HEAD"])).toBe(1);
      expect(errs.join("\n")).toContain("SCOPE_UNSCOPED");
      expect(errs.join("\n")).not.toContain("SPLIT_SCOPE_ACTIVE");
      delete process.env.LOGNEXUS_SCOPE;

      // Bound detached worktree resolves to one live scope: read-only note attach & state sync succeed
      process.chdir(wtBound);
      expect(await runCliMain(["scope", "bind", "issue__43-beta"])).toBe(0);
      expect(await runCliMain(["note", "attach", "HEAD"])).toBe(0);
      expect(await runCliMain(["state", "sync"])).toBe(0);

      // Hybrid repo inside wtBeta routes implicit sync/attach/finish to issue__43-beta without mutating .lognexus/state.json
      const hybridLegacyState = JSON.stringify(
        {
          schemaVersion: "1.0.0",
          activeIssue: {
            id: 99,
            title: "legacy",
            branch: "issue/99-legacy",
            phase: "execute",
            tier: "tier-3",
            readiness: "ready",
          },
          currentSubtask: { id: "T9", title: "Legacy task", status: "in-progress" },
          completedSubtasks: [],
          lastSync: new Date().toISOString(),
        },
        null,
        2,
      );
      mkdirSync(join(wtBeta, ".lognexus"), { recursive: true });
      writeFileSync(join(wtBeta, ".lognexus", "state.json"), hybridLegacyState, "utf8");

      process.chdir(wtBeta);
      const hybridSync = syncStateFromGit(wtBeta);
      expect(hybridSync.activeIssue?.id).toBe(43);
      const hybridNote = attachCurrentStateToCommit("HEAD", { cwd: wtBeta });
      expect(hybridNote.issue?.id).toBe(43);
      expect(await runCliMain(["state", "finish-task", "T2"])).toBe(0);
      expect(loadState(wtBeta, { scope: "issue__43-beta" }).completedSubtasks).toContain("T2");
      expect(loadState(wtBeta, { legacy: true }).activeIssue?.id).toBe(99);

      // Direct finishSubtask / clearState API calls (as used by MCP) also route to the live scope in a hybrid worktree
      finishSubtask("T2", wtBeta);
      expect(loadState(wtBeta, { scope: "issue__43-beta" }).completedSubtasks).toContain("T2");
      expect(loadState(wtBeta, { legacy: true }).activeIssue?.id).toBe(99);
      clearState(wtBeta);
      expect(loadState(wtBeta, { scope: "issue__43-beta" }).currentSubtask).toBeNull();
      expect(loadState(wtBeta, { legacy: true }).activeIssue?.id).toBe(99);
    } finally {
      process.chdir(prevCwd);
      if (prevEnvScope === undefined) delete process.env.LOGNEXUS_SCOPE;
      else process.env.LOGNEXUS_SCOPE = prevEnvScope;
      try {
        git(["worktree", "remove", "--force", wtAlpha], mainDir);
      } catch {
        // best-effort cleanup
      }
      try {
        git(["worktree", "remove", "--force", wtBeta], mainDir);
      } catch {
        // best-effort cleanup
      }
      try {
        git(["worktree", "remove", "--force", wtBound], mainDir);
      } catch {
        // best-effort cleanup
      }
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
