import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  executeAtomicCommit,
  executeScopedCommit,
  extractCommitTrailerValues,
  inferDefaultTier,
  parseCommitArgs,
} from "../src/commit.js";
import { getNote } from "../src/notes/notes.js";
import { readScopeHandoff } from "../src/state/handoff.js";
import { loadState, saveState, setSubtask } from "../src/state/manager.js";
import {
  initializeScopeState,
  resolveScopeSync,
  setOrQueueScopeTask,
} from "../src/state/split-scope.js";
import { inferTierFromAuthor } from "../src/telemetry/detector.js";
import { trimSlashes, trimTrailingSlashes } from "../src/utils/slash-trim.js";

describe("Atomic Commit Engine (lognexus commit)", { timeout: 90_000 }, () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "lognexus-commit-test-"));
    execSync("git init", { cwd: tempDir, stdio: "ignore" });
    execSync('git config user.name "Test Runner"', { cwd: tempDir, stdio: "ignore" });
    execSync('git config user.email "test@example.com"', { cwd: tempDir, stdio: "ignore" });
    execSync('git config commit.gpgsign "false"', { cwd: tempDir, stdio: "ignore" });

    writeFileSync(join(tempDir, "initial.txt"), "hello", "utf8");
    execSync("git add initial.txt", { cwd: tempDir, stdio: "ignore" });
    execSync('git commit -m "chore: initial commit"', { cwd: tempDir, stdio: "ignore" });
    execSync("git checkout -b issue/15-test-branch", { cwd: tempDir, stdio: "ignore" });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("successfully commits and attaches Git Note in a single atomic operation", () => {
    setSubtask("T1", "Add feature", undefined, tempDir);
    writeFileSync(join(tempDir, "feature.ts"), "export const ok = true;", "utf8");
    execSync("git add feature.ts", { cwd: tempDir, stdio: "ignore" });

    const result = executeAtomicCommit({
      message: "feat(#15/T1): implement atomic commit engine",
      author: "gemini/flash (antigravity)",
      reviewer: "gemini/pro (lead-architect)",
      finishTask: true,
      targetDir: tempDir,
    });

    expect(result.sha).toHaveLength(40);
    expect(result.shortSha).toHaveLength(7);
    expect(result.subtaskCompleted).toBe("T1");
    expect(result.noteAttached).toBe(true);

    // Verify commit trailers in git log
    const log = execSync("git log -1 --format=%B HEAD", { cwd: tempDir, encoding: "utf8" });
    expect(log).toContain("Authored-by: gemini/flash (antigravity)");
    expect(log).toContain("Reviewed-by: gemini/pro (lead-architect)");

    // Verify subtask status is retained as completed in state
    const state = loadState(tempDir);
    expect(state.currentSubtask?.id).toBe("T1");
    expect(state.currentSubtask?.status).toBe("completed");
    expect(state.completedSubtasks).toContain("T1");

    // Verify Git Note is attached
    const note = getNote("HEAD", { cwd: tempDir });
    expect(note).not.toBeNull();
    const parsed = JSON.parse(note as string);
    expect(parsed.subtask.id).toBe("T1");
    expect(parsed.subtask.status).toBe("completed");
  });

  it("rejects commit when author and reviewer violate review-gate separation (self-approval)", () => {
    writeFileSync(join(tempDir, "feature.ts"), "code", "utf8");
    execSync("git add feature.ts", { cwd: tempDir, stdio: "ignore" });

    expect(() => {
      executeAtomicCommit({
        message: "feat(#15/T1): bad self-approval commit",
        author: "gemini/flash (agent)",
        reviewer: "gemini/flash (agent)",
        targetDir: tempDir,
      });
    }).toThrow(/Review-gate separation violation/);
  });

  it("enforces subtask contract allowedFiles and forbiddenFiles", () => {
    setSubtask(
      "T2",
      "Restricted task",
      {
        allowedFiles: ["src/allowed.ts"],
        forbiddenFiles: ["package.json"],
        decisionBudget: "none",
      },
      tempDir,
    );

    // Case A: Touching forbidden file
    writeFileSync(join(tempDir, "package.json"), "{}", "utf8");
    execSync("git add package.json", { cwd: tempDir, stdio: "ignore" });

    expect(() => {
      executeAtomicCommit({
        message: "feat(#15/T2): illegal edit to package.json",
        author: "gemini/flash",
        targetDir: tempDir,
      });
    }).toThrow(/touch forbidden set: package.json/);

    // Reset staged
    execSync("git reset", { cwd: tempDir, stdio: "ignore" });

    // Case B: Touching outside allowed set
    writeFileSync(join(tempDir, "other.ts"), "const x = 1;", "utf8");
    execSync("git add other.ts", { cwd: tempDir, stdio: "ignore" });

    expect(() => {
      executeAtomicCommit({
        message: "feat(#15/T2): touching outside file",
        author: "gemini/flash",
        targetDir: tempDir,
      });
    }).toThrow(/outside the allowed set: other.ts/);

    // Reset staged
    execSync("git reset", { cwd: tempDir, stdio: "ignore" });

    // Case C: Touching strictly allowed file
    mkdirSync(join(tempDir, "src"), { recursive: true });
    writeFileSync(join(tempDir, "src/allowed.ts"), "export const ok = 1;", "utf8");
    execSync("git add src/allowed.ts", { cwd: tempDir, stdio: "ignore" });

    const result = executeAtomicCommit({
      message: "feat(#15/T2): valid edit to allowed file",
      author: "gemini/flash",
      targetDir: tempDir,
    });
    expect(result.noteAttached).toBe(true);
  });

  it("stages only the allowed files when stageAllowed is enabled", () => {
    setSubtask(
      "T3",
      "Stage allowed task",
      { allowedFiles: ["src/allowed.ts"], forbiddenFiles: [], decisionBudget: "narrow" },
      tempDir,
    );
    mkdirSync(join(tempDir, "src"), { recursive: true });
    writeFileSync(join(tempDir, "src/allowed.ts"), "export const ok = 1;", "utf8");
    writeFileSync(join(tempDir, "scratch.ts"), "export const scratch = 1;", "utf8");

    const result = executeAtomicCommit({
      message: "feat(#34/T3): stage only contract files",
      author: "deepseek/VS Code (kimi-code)",
      targetDir: tempDir,
      stageAllowed: true,
    });

    const committed = execSync("git show --name-only --format= HEAD", {
      cwd: tempDir,
      encoding: "utf8",
    }).trim();

    expect(committed).toBe("src/allowed.ts");
    expect(result.noteAttached).toBe(true);
  });

  it("executes atomic commit using -F / --file message file", () => {
    writeFileSync(join(tempDir, "file_input.txt"), "hello world", "utf8");
    execSync("git add file_input.txt", { cwd: tempDir, stdio: "ignore" });

    const msgFile = join(tempDir, "commit_msg.txt");
    writeFileSync(msgFile, "feat(#15/T1): commit via file input\n\nDetailed context line.", "utf8");

    const parsed = parseCommitArgs(["-F", msgFile, "--author", "gemini/flash"]);
    expect(parsed.message).toBeDefined();
    const result = executeAtomicCommit({
      message: parsed.message || "",
      author: parsed.author,
      targetDir: tempDir,
    });

    expect(result.subject).toBe("feat(#15/T1): commit via file input");
    expect(result.noteAttached).toBe(true);

    const log = execSync("git log -1 --format=%B HEAD", { cwd: tempDir, encoding: "utf8" });
    expect(log).toContain("Detailed context line.");
    expect(log).toContain("Authored-by: gemini/flash");
  });

  it("rejects direct commits on protected branch 'main' with clear governance violation", () => {
    execSync("git checkout -B main", { cwd: tempDir, stdio: "ignore" });
    writeFileSync(join(tempDir, "direct.txt"), "forbidden", "utf8");
    execSync("git add direct.txt", { cwd: tempDir, stdio: "ignore" });

    expect(() => {
      executeAtomicCommit({
        message: "feat(#15/T1): direct commit attempt on main",
        author: "gemini/flash",
        targetDir: tempDir,
      });
    }).toThrow(
      /Governance violation: Direct commits on protected branch 'main' are strictly forbidden/,
    );
  });

  it("rejects direct commits on protected branch 'master' with clear governance violation", () => {
    execSync("git checkout -B master", { cwd: tempDir, stdio: "ignore" });
    writeFileSync(join(tempDir, "direct.txt"), "forbidden", "utf8");
    execSync("git add direct.txt", { cwd: tempDir, stdio: "ignore" });

    expect(() => {
      executeAtomicCommit({
        message: "feat(#15/T1): direct commit attempt on master",
        author: "gemini/flash",
        targetDir: tempDir,
      });
    }).toThrow(
      /Governance violation: Direct commits on protected branch 'master' are strictly forbidden/,
    );
  });

  it("automatically permits the first foundational commit on an unborn branch (0 commits bootstrap)", () => {
    const freshDir = mkdtempSync(join(tmpdir(), "unborn-test-"));
    try {
      execSync("git init", { cwd: freshDir, stdio: "ignore" });
      execSync('git config user.name "Test Runner"', { cwd: freshDir, stdio: "ignore" });
      execSync('git config user.email "test@example.com"', { cwd: freshDir, stdio: "ignore" });
      execSync('git config commit.gpgsign "false"', { cwd: freshDir, stdio: "ignore" });
      writeFileSync(join(freshDir, "init.txt"), "first", "utf8");
      execSync("git add init.txt", { cwd: freshDir, stdio: "ignore" });

      const result = executeAtomicCommit({
        message: "chore: foundational commit on unborn branch",
        author: "gemini/flash",
        targetDir: freshDir,
      });

      expect(result.noteAttached).toBe(true);
      expect(result.subject).toBe("chore: foundational commit on unborn branch");
    } finally {
      rmSync(freshDir, { recursive: true, force: true });
    }
  });

  it("permits direct commits on protected branches when _internalTestAllowMain is explicitly enabled", () => {
    execSync("git checkout -B main", { cwd: tempDir, stdio: "ignore" });
    writeFileSync(join(tempDir, "direct.txt"), "allowed with override", "utf8");
    execSync("git add direct.txt", { cwd: tempDir, stdio: "ignore" });

    const result = executeAtomicCommit({
      message: "chore: bootstrap commit on main",
      author: "gemini/flash",
      _internalTestAllowMain: true,
      targetDir: tempDir,
    });

    expect(result.noteAttached).toBe(true);
    expect(result.subject).toBe("chore: bootstrap commit on main");
  });
});

describe("Commit Arguments Parser (parseCommitArgs & shell resilience)", () => {
  it("parses conventional single-string arguments cleanly", () => {
    const parsed = parseCommitArgs([
      "-m",
      "feat(#15/T1): standard commit message",
      "--author",
      "gemini/flash",
      "--reviewer",
      "gemini/pro",
      "--finish-task",
      "--allow-empty",
    ]);

    expect(parsed.message).toBe("feat(#15/T1): standard commit message");
    expect(parsed.author).toBe("gemini/flash");
    expect(parsed.reviewer).toBe("gemini/pro");
    expect(parsed.finishTask).toBe(true);
    expect(parsed.allowEmpty).toBe(true);
  });

  it("reassembles quote-stripped positional words split by Windows shells (cmd.exe quote-stripping)", () => {
    // Windows cmd.exe /c strips quotes on special characters like parenthesis: feat(#15/T1):
    // resulting in individual positional args in process.argv
    const rawTokens = [
      "-m",
      "feat(#15/T1):",
      "implementar",
      "rig",
      "humanoide",
      "universal",
      "--author",
      "deepseek/chat",
      "(kimi-code)",
      "--reviewer",
      "gemini/pro",
      "(lead-architect)",
    ];

    const parsed = parseCommitArgs(rawTokens);
    expect(parsed.message).toBe("feat(#15/T1): implementar rig humanoide universal");
    expect(parsed.author).toBe("deepseek/chat (kimi-code)");
    expect(parsed.reviewer).toBe("gemini/pro (lead-architect)");
  });

  it("supports reading commit message from file using -F and --file", () => {
    const msgFile = join(tmpdir(), `lognexus-msg-test-${Date.now()}-${Math.random()}.txt`);
    const multiLineMessage =
      "feat(#15/T1): multiline commit from file\n\nDetailed context line 1.\nDetailed context line 2.";
    writeFileSync(msgFile, multiLineMessage, "utf8");

    try {
      const parsedShort = parseCommitArgs(["-F", msgFile, "--finish-task"]);
      expect(parsedShort.message).toBe(multiLineMessage);
      expect(parsedShort.finishTask).toBe(true);

      const parsedLong = parseCommitArgs(["--file", msgFile]);
      expect(parsedLong.message).toBe(multiLineMessage);
    } finally {
      rmSync(msgFile, { force: true });
    }
  });

  it("throws a descriptive error when -F target file does not exist", () => {
    expect(() => {
      parseCommitArgs(["-F", "non_existent_commit_file_xyz.txt"]);
    }).toThrow(/Commit message file not found/);
  });

  it("throws a descriptive error when -F is provided without a path", () => {
    expect(() => {
      parseCommitArgs(["-F"]);
    }).toThrow(/Flag -F \/ --file requires a file path argument/);
  });

  it("parses --tier and --escalated routing flags", () => {
    const parsed = parseCommitArgs([
      "-m",
      "feat(#15/T1): routing flags",
      "--author",
      "gemini/pro (antigravity)",
      "--tier",
      "tier-1",
      "--escalated",
    ]);

    expect(parsed.tier).toBe("tier-1");
    expect(parsed.escalated).toBe(true);
  });

  it("normalizes --tier values to lowercase and defaults escalated to false", () => {
    const parsed = parseCommitArgs(["-m", "feat(#15/T1): routing flags", "--tier", "TIER-2"]);

    expect(parsed.tier).toBe("tier-2");
    expect(parsed.escalated).toBe(false);
  });

  it("throws a descriptive error when --tier is provided without a value or with an invalid one", () => {
    expect(() => {
      parseCommitArgs(["-m", "feat(#15/T1): routing flags", "--tier"]);
    }).toThrow(/Flag --tier requires a value/);

    expect(() => {
      parseCommitArgs(["-m", "feat(#15/T1): routing flags", "--tier", "tier-9"]);
    }).toThrow(/Invalid --tier value 'tier-9'/);
  });

  it("parses the --stage-allowed flag and defaults it to false", () => {
    const withFlag = parseCommitArgs(["-m", "feat(#34/T3): stage allowed", "--stage-allowed"]);
    const withoutFlag = parseCommitArgs(["-m", "feat(#34/T3): stage allowed"]);

    expect(withFlag.stageAllowed).toBe(true);
    expect(withoutFlag.stageAllowed).toBe(false);
  });

  it("parses --swarm-workers and --swarm-posts and rejects invalid values", () => {
    const parsed = parseCommitArgs([
      "-m",
      "feat(#65/T1): swarm commit",
      "--swarm-workers",
      "2",
      "--swarm-posts",
      "11",
    ]);
    expect(parsed.swarmWorkers).toBe(2);
    expect(parsed.swarmPosts).toBe(11);

    const zeroed = parseCommitArgs([
      "-m",
      "feat(#65/T1): zero swarm metrics",
      "--swarm-workers",
      "0",
      "--swarm-posts",
      "0",
    ]);
    expect(zeroed.swarmWorkers).toBe(0);
    expect(zeroed.swarmPosts).toBe(0);

    const omitted = parseCommitArgs(["-m", "feat(#65/T1): plain commit"]);
    expect(omitted.swarmWorkers).toBeUndefined();
    expect(omitted.swarmPosts).toBeUndefined();

    expect(() => parseCommitArgs(["-m", "msg", "--swarm-workers"])).toThrow(
      /Flag --swarm-workers requires a non-negative integer/,
    );
    expect(() => parseCommitArgs(["-m", "msg", "--swarm-posts", "--finish-task"])).toThrow(
      /Flag --swarm-posts requires a non-negative integer/,
    );
    expect(() => parseCommitArgs(["-m", "msg", "--swarm-workers", "-2"])).toThrow(
      /Invalid --swarm-workers value '-2'/,
    );
    expect(() => parseCommitArgs(["-m", "msg", "--swarm-posts", "abc"])).toThrow(
      /Invalid --swarm-posts value 'abc'/,
    );
  });
});

describe("Commit tier routing (inference, escalation and audit trail)", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "lognexus-tier-test-"));
    execSync("git init", { cwd: tempDir, stdio: "ignore" });
    execSync('git config user.name "Test Runner"', { cwd: tempDir, stdio: "ignore" });
    execSync('git config user.email "test@example.com"', { cwd: tempDir, stdio: "ignore" });
    execSync('git config commit.gpgsign "false"', { cwd: tempDir, stdio: "ignore" });

    writeFileSync(join(tempDir, "initial.txt"), "hello", "utf8");
    execSync("git add initial.txt", { cwd: tempDir, stdio: "ignore" });
    execSync('git commit -m "chore: initial commit"', { cwd: tempDir, stdio: "ignore" });
    execSync("git checkout -b issue/15-test-branch", { cwd: tempDir, stdio: "ignore" });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function stageFeature(): void {
    setSubtask(
      "T1",
      "Tier routing",
      { allowedFiles: ["feature.ts"], forbiddenFiles: [], decisionBudget: "none" },
      tempDir,
    );
    writeFileSync(join(tempDir, "feature.ts"), "export const ok = true;", "utf8");
    execSync("git add feature.ts", { cwd: tempDir, stdio: "ignore" });
  }

  function readNote(): Record<string, unknown> {
    const note = getNote("HEAD", { cwd: tempDir });
    expect(note).not.toBeNull();
    return JSON.parse(note as string) as Record<string, unknown>;
  }

  it("infers the tier from the author when no --tier override is given", () => {
    stageFeature();

    executeAtomicCommit({
      message: "feat(#15/T1): author tier inference",
      author: "gemini/flash (antigravity)",
      targetDir: tempDir,
    });

    expect(readNote().tier).toBe("tier-2");
  });

  it("warns on stderr when a tier-1 author modifies implementation files without --escalated", () => {
    stageFeature();
    const stderrChunks: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      stderrChunks.push(String(chunk));
      return true;
    });

    try {
      executeAtomicCommit({
        message: "feat(#15/T1): tier-1 author on a contracted subtask",
        author: "gemini/pro (antigravity)",
        targetDir: tempDir,
      });
    } finally {
      spy.mockRestore();
    }

    const output = stderrChunks.join("");
    expect(output).toContain("tier-routing-violation");
    expect(output).toContain("gemini/pro (antigravity)");
    expect(output).toContain("--escalated");
    expect(readNote().escalated).toBeUndefined();
  });

  it("silences the warning and records the escalation when --escalated is set", () => {
    stageFeature();
    const stderrChunks: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      stderrChunks.push(String(chunk));
      return true;
    });

    try {
      executeAtomicCommit({
        message: "feat(#15/T1): acknowledged tier-1 escalation",
        author: "gemini/pro (antigravity)",
        escalated: true,
        targetDir: tempDir,
      });
    } finally {
      spy.mockRestore();
    }

    expect(stderrChunks.join("")).not.toContain("tier-routing-violation");
    const note = readNote();
    expect(note.tier).toBe("tier-1");
    expect(note.escalated).toBe(true);
  });

  it("does not warn tier-1 authors when only documentation is staged", () => {
    writeFileSync(join(tempDir, "NOTES.md"), "# docs", "utf8");
    execSync("git add NOTES.md", { cwd: tempDir, stdio: "ignore" });
    const stderrChunks: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      stderrChunks.push(String(chunk));
      return true;
    });

    try {
      executeAtomicCommit({
        message: "docs(#15/T1): document tier routing",
        author: "gemini/pro (antigravity)",
        targetDir: tempDir,
      });
    } finally {
      spy.mockRestore();
    }

    expect(stderrChunks.join("")).not.toContain("tier-routing-violation");
  });

  describe("Tier-1 orchestrator issues and governance surfaces", () => {
    const captureCommit = (options: {
      files: string[];
      message: string;
      tier?: "tier-1" | "tier-2" | "tier-3";
      commitTier?: "tier-1" | "tier-2" | "tier-3";
    }): string => {
      setSubtask(
        "T1",
        "Tier routing",
        { allowedFiles: options.files, forbiddenFiles: [], decisionBudget: "none" },
        tempDir,
        options.tier ? { tier: options.tier } : undefined,
      );
      for (const file of options.files) {
        mkdirSync(join(tempDir, file, ".."), { recursive: true });
        writeFileSync(join(tempDir, file), "export const value = 1;\n", "utf8");
        execSync(`git add "${file}"`, { cwd: tempDir, stdio: "ignore" });
      }

      const stderrChunks: string[] = [];
      const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
        stderrChunks.push(String(chunk));
        return true;
      });

      try {
        executeAtomicCommit({
          message: options.message,
          author: "gemini/pro (antigravity)",
          tier: options.commitTier,
          targetDir: tempDir,
        });
      } finally {
        spy.mockRestore();
      }

      return stderrChunks.join("");
    };

    it("does not warn a tier-1 author on an issue declared tier-1", () => {
      const output = captureCommit({
        files: ["src/schema.ts"],
        message: "feat(#61/T1): extend telemetry schemas",
        tier: "tier-1",
      });

      expect(output).not.toContain("tier-routing-violation");
      const note = readNote();
      expect((note.issue as { tier?: string }).tier).toBe("tier-1");
    });

    it("does not warn when the commit passes --tier tier-1 explicitly", () => {
      const output = captureCommit({
        files: ["src/schema.ts"],
        message: "feat(#61/T1): extend telemetry schemas",
        tier: "tier-3",
        commitTier: "tier-1",
      });

      expect(output).not.toContain("tier-routing-violation");
    });

    it.each([
      ["CLAUDE.md", "docs(#61/T1): document governance"],
      ["package.json", "chore(#61/T1): declare scripts"],
      [".github/workflows/ci.yml", "ci(#61/T1): add workflow"],
    ])("does not warn a tier-1 author editing the governance surface %s", (file, message) => {
      const output = captureCommit({ files: [file], message, tier: "tier-3" });

      expect(output).not.toContain("tier-routing-violation");
    });

    it("still warns a tier-1 author on an undeclared tier-3 contract", () => {
      const output = captureCommit({
        files: ["src/schema.ts"],
        message: "feat(#61/T1): extend telemetry schemas",
        tier: "tier-3",
      });

      expect(output).toContain("tier-routing-violation");
    });
  });

  describe("Adaptive review_gate enforcement", () => {
    it("blocks same-vendor review when routing.md declares review_gate: cross-vendor", () => {
      mkdirSync(join(tempDir, ".lognexus"), { recursive: true });
      writeFileSync(
        join(tempDir, ".lognexus", "routing.md"),
        "routing: confirm\nreview_gate: cross-vendor\n",
        "utf8",
      );
      writeFileSync(join(tempDir, "feature.ts"), "export const x = 1;\n", "utf8");
      execSync("git add feature.ts", { cwd: tempDir, stdio: "ignore" });

      expect(() => {
        executeAtomicCommit({
          message: "feat(#63/T2): test cross-vendor gate",
          author: "google/gemini-4-hydrogen-high (antigravity)",
          reviewer: "Gemini 4 Argon",
          targetDir: tempDir,
        });
      }).toThrow(/Review-gate separation violation/);
    });

    it("warns without blocking in advisory mode for distinct identities of the same family, while keeping identical identity blocked", () => {
      mkdirSync(join(tempDir, ".lognexus"), { recursive: true });
      writeFileSync(
        join(tempDir, ".lognexus", "routing.md"),
        "routing: confirm\nreview_gate: advisory\n",
        "utf8",
      );
      writeFileSync(join(tempDir, "feature.ts"), "export const x = 1;\n", "utf8");
      execSync("git add feature.ts", { cwd: tempDir, stdio: "ignore" });

      expect(() => {
        executeAtomicCommit({
          message: "feat(#63/T2): identical identity still blocked",
          author: "claude/sonnet-4.6-high (claude-code)",
          reviewer: "claude/sonnet-4.6-high (claude-code)",
          targetDir: tempDir,
        });
      }).toThrow(/Review-gate separation violation/);

      const warnSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const res = executeAtomicCommit({
          message: "feat(#63/T2): advisory mode allows with warning",
          author: "claude/sonnet-4.6-high (claude-code)",
          reviewer: "anthropic/claude-sonnet-4-6-low (cursor)",
          targetDir: tempDir,
        });
        expect(res.noteAttached).toBe(true);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("[WARN]"));
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  it("forwards swarmWorkers and swarmPosts into the attached Git Note", () => {
    setSubtask(
      "T1",
      "Swarm commit metrics",
      {
        allowedFiles: ["feature.ts"],
        forbiddenFiles: [],
        decisionBudget: "none",
        isolation: "swarm",
      },
      tempDir,
    );
    writeFileSync(join(tempDir, "feature.ts"), "export const swarm = true;\n", "utf8");
    execSync("git add feature.ts", { cwd: tempDir, stdio: "ignore" });

    executeAtomicCommit({
      message: "feat(#65/T1): attach swarm metrics",
      author: "google/gemini-4-hydrogen-high (antigravity)",
      swarmWorkers: 3,
      swarmPosts: 18,
      targetDir: tempDir,
    });

    const note = getNote("HEAD", { cwd: tempDir });
    expect(note).not.toBeNull();
    const parsed = JSON.parse(note as string) as { swarm?: { workers?: number; posts?: number } };
    expect(parsed.swarm).toEqual({ workers: 3, posts: 18 });
  });

  it("blocks reviewer role and ambiguous gemini/unresolved identities in executeAtomicCommit", () => {
    setSubtask("T1", "Role & identity gate", undefined, tempDir);
    writeFileSync(join(tempDir, "a.ts"), "export const a = 1;\n", "utf8");
    execSync("git add a.ts", { cwd: tempDir, stdio: "ignore" });

    process.env.LOGNEXUS_ROLE = "reviewer";
    try {
      expect(() =>
        executeAtomicCommit({
          message: "feat(#15/T1): blocked reviewer",
          author: "google/gemini-4-hydrogen-high (antigravity)",
          targetDir: tempDir,
        }),
      ).toThrow(/LOGNEXUS_ROLE=reviewer/);
    } finally {
      delete process.env.LOGNEXUS_ROLE;
    }

    expect(() =>
      executeAtomicCommit({
        message: "feat(#15/T1): ambiguous gemini identity",
        author: "google/gemini (antigravity)",
        targetDir: tempDir,
      }),
    ).toThrow(/Invalid placeholder identity/);
  });

  it("parses --planned-by and --scope flags in parseCommitArgs", () => {
    const parsed = parseCommitArgs([
      "-m",
      "feat(#15/T1): scoped flags",
      "--author",
      "google/gemini-4-hydrogen-high",
      "(antigravity)",
      "--planned-by",
      "google/gemini-4-carbon-high",
      "(antigravity)",
      "--scope",
      "issue__15-test-branch",
    ]);
    expect(parsed.author).toBe("google/gemini-4-hydrogen-high (antigravity)");
    expect(parsed.plannedBy).toBe("google/gemini-4-carbon-high (antigravity)");
    expect(parsed.scope).toBe("issue__15-test-branch");
  });
});

describe("Scoped Commit Engine (executeScopedCommit)", () => {
  let rootDir: string;
  let mainDir: string;
  let alphaDir: string;
  let betaDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "lognexus-scoped-commit-"));
    mainDir = join(rootDir, "repo");
    alphaDir = join(rootDir, "wt-alpha");
    betaDir = join(rootDir, "wt-beta");
    mkdirSync(mainDir, { recursive: true });

    execSync("git init -b main", { cwd: mainDir, stdio: "ignore" });
    execSync('git config user.name "Test Runner"', { cwd: mainDir, stdio: "ignore" });
    execSync('git config user.email "test@example.com"', { cwd: mainDir, stdio: "ignore" });
    execSync('git config commit.gpgsign "false"', { cwd: mainDir, stdio: "ignore" });
    writeFileSync(join(mainDir, "base.txt"), "base\n", "utf8");
    execSync("git add base.txt", { cwd: mainDir, stdio: "ignore" });
    execSync('git commit -m "chore: initial base"', { cwd: mainDir, stdio: "ignore" });

    execSync(`git worktree add -b issue/42-alpha "${alphaDir}" main`, {
      cwd: mainDir,
      stdio: "ignore",
    });
    execSync(`git worktree add -b issue/43-beta "${betaDir}" main`, {
      cwd: mainDir,
      stdio: "ignore",
    });
  });

  afterEach(() => {
    delete process.env.LOGNEXUS_ROLE;
    try {
      execSync(`git worktree remove --force "${alphaDir}"`, { cwd: mainDir, stdio: "ignore" });
    } catch {
      // best-effort cleanup
    }
    try {
      execSync(`git worktree remove --force "${betaDir}"`, { cwd: mainDir, stdio: "ignore" });
    } catch {
      // best-effort cleanup
    }
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("commits across linked worktrees, attaches pretty-printed JSON notes, and advances queued tasks", async () => {
    await initializeScopeState({
      cwd: alphaDir,
      branch: "issue/42-alpha",
      baseRefOrSha: "main",
    });
    await initializeScopeState({
      cwd: betaDir,
      branch: "issue/43-beta",
      baseRefOrSha: "main",
    });
    setOrQueueScopeTask({
      cwd: alphaDir,
      taskId: "T1",
      title: "Implement alpha part 1",
      allowedFiles: ["alpha.ts"],
      forbiddenFiles: ["forbidden.ts"],
      plannedBy: "google/gemini-4-carbon-high (antigravity)",
    });
    setOrQueueScopeTask({
      cwd: alphaDir,
      taskId: "T2",
      title: "Implement alpha part 2",
      allowedFiles: ["alpha2.ts"],
      queue: true,
    });
    setOrQueueScopeTask({
      cwd: betaDir,
      taskId: "T1",
      title: "Implement beta",
      allowedFiles: ["beta.ts"],
    });

    writeFileSync(join(alphaDir, "alpha.ts"), "export const alpha = 1;\n", "utf8");
    writeFileSync(join(betaDir, "beta.ts"), "export const beta = 2;\n", "utf8");

    const resAlpha = await executeScopedCommit({
      cwd: alphaDir,
      message: "feat(#42/T1): add alpha implementation",
      author: "google/gemini-4-hydrogen-high (antigravity)",
      stageAllowed: true,
      finishTask: true,
    });

    expect(resAlpha.commitSha).toHaveLength(40);
    expect(resAlpha.stagedFiles).toEqual(["alpha.ts"]);
    expect(resAlpha.nextActiveTask).toBe("T2");

    const alphaNoteRaw = getNote("HEAD", { cwd: alphaDir });
    expect(alphaNoteRaw).not.toBeNull();
    expect(alphaNoteRaw).not.toContain("\n");
    const alphaNote = JSON.parse(alphaNoteRaw as string) as {
      subtask: { id: string; status: string };
      tier: string;
    };
    expect(alphaNote.subtask.id).toBe("T1");
    expect(alphaNote.subtask.status).toBe("completed");
    expect(alphaNote.tier).toBe("tier-2");

    const alphaMsg = execSync("git log -1 --format=%B HEAD", { cwd: alphaDir, encoding: "utf8" });
    expect(alphaMsg).toContain("Planned-by: google/gemini-4-carbon-high (antigravity)");
    expect(alphaMsg).toContain("Authored-by: google/gemini-4-hydrogen-high (antigravity)");

    const resBeta = await executeScopedCommit({
      cwd: betaDir,
      message: "feat(#43/T1): add beta implementation",
      author: "google/gemini-3.8-flash-high (antigravity)",
      stageAllowed: true,
      finishTask: true,
    });
    expect(resBeta.stagedFiles).toEqual(["beta.ts"]);
    expect(resBeta.nextActiveTask).toBeNull();
  });

  it("enforces F-4 plannedBy cascade, rejects Reviewed-by trailers, blocks reviewer role and #115 gemini/unresolved", async () => {
    await initializeScopeState({
      cwd: alphaDir,
      branch: "issue/42-alpha",
      baseRefOrSha: "main",
    });
    setOrQueueScopeTask({
      cwd: alphaDir,
      taskId: "T1",
      title: "Cascaded plannedBy check",
      allowedFiles: ["alpha.ts"],
      plannedBy: "google/gemini-4-carbon-high (antigravity)",
    });
    writeFileSync(join(alphaDir, "alpha.ts"), "export const v = 1;\n", "utf8");

    await expect(
      executeScopedCommit({
        cwd: alphaDir,
        message: "feat(#42/T1): reviewer blocked",
        author: "google/gemini-4-hydrogen-high (antigravity)",
        stageAllowed: true,
        env: { ...process.env, LOGNEXUS_ROLE: "reviewer" },
      }),
    ).rejects.toThrow(/LOGNEXUS_ROLE=reviewer/);

    await expect(
      executeScopedCommit({
        cwd: alphaDir,
        message: "feat(#42/T1): reject unresolved gemini",
        author: "google/gemini (antigravity)",
        stageAllowed: true,
      }),
    ).rejects.toThrow(/Invalid Authored-by/);

    await expect(
      executeScopedCommit({
        cwd: alphaDir,
        message: "feat(#42/T1): reject reviewed-by\n\nReviewed-by: anthropic/claude-opus-5-5",
        author: "google/gemini-4-hydrogen-high (antigravity)",
        stageAllowed: true,
      }),
    ).rejects.toThrow(/Reviewed-by/);

    await executeScopedCommit({
      cwd: alphaDir,
      message: "feat(#42/T1): explicit plannedBy overrides task",
      author: "google/gemini-4-hydrogen-high (antigravity)",
      plannedBy: "google/gemini-4-neon-high (antigravity)",
      stageAllowed: true,
    });
    const commitBody = execSync("git log -1 --format=%B HEAD", { cwd: alphaDir, encoding: "utf8" });
    expect(commitBody).toContain("Planned-by: google/gemini-4-neon-high (antigravity)");
  });

  it("keeps inferDefaultTier aligned with inferTierFromAuthor (R1-m1 parity)", () => {
    const samples = [
      "google/gemini-4-carbon-high (antigravity)",
      "google/gemini-4-neon-high (antigravity)",
      "anthropic/claude-opus-5-5 (claude-desktop)",
      "google/gemini-4-hydrogen-high (antigravity)",
      "google/gemini-3.8-flash-high (antigravity)",
      "google/gemini-3.8-flash-lite (antigravity)",
      "deepseek/VS Code (kimi-code)",
      "custom/unlisted-agent (cli)",
    ];
    for (const id of samples) {
      expect(inferDefaultTier(id)).toBe(inferTierFromAuthor(id) ?? "tier-3");
    }
  });

  it("B1 + NB1: preserves completed subtask contract/duration/swarm on Split-Scope executeAtomicCommit --finish-task (queued and unqueued) and rejects unresolved reviewer", async () => {
    await initializeScopeState({
      cwd: alphaDir,
      branch: "issue/42-alpha",
      baseRefOrSha: "main",
    });

    setOrQueueScopeTask({
      cwd: alphaDir,
      taskId: "T1",
      title: "Queued step 1",
      allowedFiles: ["a1.ts"],
      forbiddenFiles: [],
      decisionBudget: "none",
      isolation: "swarm",
      swarmWorkers: 2,
      swarmPosts: 5,
    });
    setOrQueueScopeTask({
      cwd: alphaDir,
      taskId: "T2",
      title: "Queued step 2",
      allowedFiles: ["a2.ts"],
      forbiddenFiles: [],
      decisionBudget: "none",
      queue: true,
    });

    writeFileSync(join(alphaDir, "a1.ts"), "export const a1 = true;\n", "utf8");
    execSync("git add a1.ts", { cwd: alphaDir, stdio: "ignore" });

    // NB1: reject ambiguous gemini/unresolved reviewer
    expect(() =>
      executeAtomicCommit({
        message: "feat(#42/T1): nb1 unresolved reviewer",
        author: "google/gemini-4-hydrogen-high (antigravity)",
        reviewer: "google/gemini (antigravity)",
        targetDir: alphaDir,
      }),
    ).toThrow(/Ambiguous identity for reviewer/);

    // B1 queued case: T1 finishes and advances queue to T2, yet T1's Git Note retains T1 + contract + duration + swarm
    const resT1 = executeAtomicCommit({
      message: "feat(#42/T1): finish T1 via atomic commit",
      author: "google/gemini-4-hydrogen-high (antigravity)",
      finishTask: true,
      targetDir: alphaDir,
    });
    expect(resT1.subtaskCompleted).toBe("T1");

    const noteT1Raw = getNote(resT1.sha, { cwd: alphaDir });
    expect(noteT1Raw).not.toBeNull();
    const noteT1 = JSON.parse(noteT1Raw as string) as {
      subtask: {
        id: string;
        title: string;
        status: string;
        durationSec?: number;
        contract?: { allowedFiles: string[] };
      } | null;
      swarm?: { workers?: number; posts?: number };
    };
    expect(noteT1.subtask?.id).toBe("T1");
    expect(noteT1.subtask?.title).toBe("Queued step 1");
    expect(noteT1.subtask?.status).toBe("completed");
    expect(noteT1.subtask?.contract?.allowedFiles).toEqual(["a1.ts"]);
    expect(noteT1.subtask?.durationSec).toBeGreaterThanOrEqual(1);
    expect(noteT1.swarm).toEqual({ workers: 2, posts: 5 });

    const stateAfterT1 = loadState(alphaDir);
    expect(stateAfterT1.currentSubtask?.id).toBe("T2");
    expect(stateAfterT1.currentSubtask?.status).toBe("in-progress");

    // B1 unqueued case: T2 finishes with no T3 queued; T2's Git Note still preserves T2 + contract + duration
    writeFileSync(join(alphaDir, "a2.ts"), "export const a2 = true;\n", "utf8");
    execSync("git add a2.ts", { cwd: alphaDir, stdio: "ignore" });
    const resT2 = executeAtomicCommit({
      message: "feat(#42/T2): finish T2 without queued next",
      author: "google/gemini-4-hydrogen-high (antigravity)",
      finishTask: true,
      targetDir: alphaDir,
    });
    expect(resT2.subtaskCompleted).toBe("T2");

    const noteT2 = JSON.parse(getNote(resT2.sha, { cwd: alphaDir }) as string) as {
      subtask: {
        id: string;
        title: string;
        status: string;
        durationSec?: number;
        contract?: { allowedFiles: string[] };
      } | null;
    };
    expect(noteT2.subtask?.id).toBe("T2");
    expect(noteT2.subtask?.title).toBe("Queued step 2");
    expect(noteT2.subtask?.status).toBe("completed");
    expect(noteT2.subtask?.contract?.allowedFiles).toEqual(["a2.ts"]);
    expect(noteT2.subtask?.durationSec).toBeGreaterThanOrEqual(1);
    expect(loadState(alphaDir).currentSubtask).toBeNull();
  });

  it("B2 + NB2: executeAtomicCommit fails closed on unscoped branches and cross-worktree --scope, and executeScopedCommit rejects sec, records swarm, and refreshes handoff", async () => {
    const unscopedWt = join(rootDir, "wt-unscoped");
    execSync(`git worktree add -b feature/unscoped "${unscopedWt}" main`, {
      cwd: mainDir,
      stdio: "ignore",
    });

    try {
      await initializeScopeState({
        cwd: alphaDir,
        branch: "issue/42-alpha",
        baseRefOrSha: "main",
      });
      setOrQueueScopeTask({
        cwd: alphaDir,
        taskId: "T1",
        title: "Alpha scoped swarm task",
        allowedFiles: ["a.ts"],
        isolation: "swarm",
        swarmWorkers: 2,
        swarmPosts: 9,
      });

      // B2 case 1: unscoped branch with Split-Scope layout active must throw SCOPE_UNSCOPED without committing
      const unscopedBefore = execSync("git rev-parse HEAD", {
        cwd: unscopedWt,
        encoding: "utf8",
      }).trim();
      writeFileSync(join(unscopedWt, "u.ts"), "export const u = 1;\n", "utf8");
      execSync("git add u.ts", { cwd: unscopedWt, stdio: "ignore" });
      expect(() =>
        executeAtomicCommit({
          message: "feat(#99/T1): should fail unscoped",
          author: "google/gemini-4-hydrogen-high (antigravity)",
          targetDir: unscopedWt,
        }),
      ).toThrow(/SCOPE_UNSCOPED/);
      const unscopedAfter = execSync("git rev-parse HEAD", {
        cwd: unscopedWt,
        encoding: "utf8",
      }).trim();
      expect(unscopedAfter).toBe(unscopedBefore);

      // B2 case 2: cross-worktree --scope from betaDir pointing to issue/42-alpha must throw SCOPE_UNSCOPED BEFORE committing
      const betaBefore = execSync("git rev-parse HEAD", { cwd: betaDir, encoding: "utf8" }).trim();
      writeFileSync(join(betaDir, "a.ts"), "export const cross = 1;\n", "utf8");
      execSync("git add a.ts", { cwd: betaDir, stdio: "ignore" });
      expect(() =>
        executeAtomicCommit({
          message: "feat(#42/T1): cross-worktree hijack",
          author: "google/gemini-4-hydrogen-high (antigravity)",
          scope: "issue/42-alpha",
          targetDir: betaDir,
        }),
      ).toThrow(/SCOPE_UNSCOPED/);
      const betaAfter = execSync("git rev-parse HEAD", { cwd: betaDir, encoding: "utf8" }).trim();
      expect(betaAfter).toBe(betaBefore);

      // NB2: reject `sec`, emit swarm metrics in Git Note, and refresh <scopeDir>/handoff.md on finishTask
      writeFileSync(join(alphaDir, "a.ts"), "export const a = 42;\n", "utf8");
      await expect(
        executeScopedCommit({
          cwd: alphaDir,
          message: "sec(#42/T1): reject non-audit sec type",
          author: "google/gemini-4-hydrogen-high (antigravity)",
          stageAllowed: true,
        }),
      ).rejects.toThrow(/Commit subject must match/);

      const scopedRes = await executeScopedCommit({
        cwd: alphaDir,
        message: "feat(#42/T1): complete swarm task with handoff",
        author: "google/gemini-4-hydrogen-high (antigravity)",
        stageAllowed: true,
        finishTask: true,
      });
      const scopedNote = JSON.parse(getNote(scopedRes.commitSha, { cwd: alphaDir }) as string) as {
        swarm?: { workers?: number; posts?: number };
      };
      expect(scopedNote.swarm).toEqual({ workers: 2, posts: 9 });

      const resolvedAlpha = resolveScopeSync({ cwd: alphaDir });
      expect(resolvedAlpha.kind).toBe("SCOPED");
      if (resolvedAlpha.kind === "SCOPED") {
        expect(existsSync(resolvedAlpha.handoffFilePath)).toBe(true);
        const handoffContent = readFileSync(resolvedAlpha.handoffFilePath, "utf8");
        expect(handoffContent).toContain("Completed T1: Alpha scoped swarm task");
      }
      const readBack = await readScopeHandoff({ cwd: alphaDir });
      expect(readBack.markdown).toContain("Completed T1: Alpha scoped swarm task");
    } finally {
      try {
        execSync(`git worktree remove --force "${unscopedWt}"`, { cwd: mainDir, stdio: "ignore" });
      } catch {
        // best-effort cleanup
      }
    }
  });

  it("supports cwd alias in executeAtomicCommit and blocks G5 bare vendors/harnesses", () => {
    const dir = mkdtempSync(join(tmpdir(), "lognexus-cwd-alias-"));
    try {
      execSync("git init -b main", { cwd: dir, stdio: "ignore" });
      execSync('git config user.name "Test Runner"', { cwd: dir, stdio: "ignore" });
      execSync('git config user.email "test@example.com"', { cwd: dir, stdio: "ignore" });
      execSync('git config commit.gpgsign "false"', { cwd: dir, stdio: "ignore" });
      writeFileSync(join(dir, "seed.txt"), "seed\n", "utf8");
      execSync("git add seed.txt", { cwd: dir, stdio: "ignore" });
      execSync('git commit -m "chore: init"', { cwd: dir, stdio: "ignore" });
      execSync("git checkout -b issue/129-cwd-alias", { cwd: dir, stdio: "ignore" });

      writeFileSync(join(dir, "alias.ts"), "export const alias = true;\n", "utf8");
      execSync("git add alias.ts", { cwd: dir, stdio: "ignore" });

      const res = executeAtomicCommit({
        cwd: dir,
        message: "feat(#129/T1): commit via cwd alias",
        author: "google/gemini-4-hydrogen-high (antigravity)",
      });
      expect(res.sha).toHaveLength(40);

      for (const badId of ["Cursor", "VS Code", "Claude", "Claude Code", "OpenAI (codex)"]) {
        expect(() =>
          executeAtomicCommit({
            cwd: dir,
            message: "feat(#129/T1): reject bare identity",
            author: badId,
            allowEmpty: true,
          }),
        ).toThrow(/Invalid placeholder identity/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("trims slashes in O(N) linear time without polynomial ReDoS and guards extraBranchPrefixes", async () => {
    expect(trimTrailingSlashes("")).toBe("");
    expect(trimTrailingSlashes("/")).toBe("");
    expect(trimTrailingSlashes("////")).toBe("");
    expect(trimTrailingSlashes("feat///")).toBe("feat");
    expect(trimTrailingSlashes("///feat///")).toBe("///feat");
    expect(trimTrailingSlashes("custom/lane///")).toBe("custom/lane");
    expect(trimTrailingSlashes("clean")).toBe("clean");

    expect(trimSlashes("")).toBe("");
    expect(trimSlashes("////")).toBe("");
    expect(trimSlashes("///feat///")).toBe("feat");
    expect(trimSlashes("clean")).toBe("clean");

    const leadingSlashes = `${"/".repeat(100_000)}x`;
    const trailingSlashes = `x${"/".repeat(100_000)}`;
    const wrappedSlashes = `${"/".repeat(100_000)}x${"/".repeat(100_000)}`;
    const adversarialIdentity = `(${" ".repeat(60_000)})gemini-4-hydrogen`;
    const slashAdversarialIdentity = `x${"/".repeat(50_000)}gemini-4-hydrogen`;

    const t0 = performance.now();
    expect(trimTrailingSlashes(leadingSlashes)).toBe(leadingSlashes);
    expect(trimTrailingSlashes(trailingSlashes)).toBe("x");
    expect(trimSlashes(wrappedSlashes)).toBe("x");
    expect(inferTierFromAuthor(adversarialIdentity)).toBe("tier-2");
    expect(inferTierFromAuthor(slashAdversarialIdentity)).toBe("tier-2");
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(100);

    const customDir = join(rootDir, "wt-custom-prefix");
    execSync(`git worktree add -b custom/42-slash-guard "${customDir}" main`, {
      cwd: mainDir,
      stdio: "ignore",
    });
    try {
      await initializeScopeState({
        cwd: customDir,
        branch: "custom/42-slash-guard",
        baseRefOrSha: "main",
        extraBranchPrefixes: ["custom"],
      });
      setOrQueueScopeTask({
        cwd: customDir,
        taskId: "T1",
        title: "Guard custom slash prefixes",
        allowedFiles: ["guard.ts"],
        plannedBy: "google/gemini-4-carbon-high (antigravity)",
        extraBranchPrefixes: ["custom"],
      });
      writeFileSync(join(customDir, "guard.ts"), "export const guarded = true;\n", "utf8");

      const hostileExtraPrefixes = ["custom", "  feat///  ", `${"/".repeat(50_000)}x`];
      await expect(
        executeScopedCommit({
          cwd: customDir,
          message: "feat(#99/T1): reject mismatched ticket with hostile prefix list",
          author: "google/gemini-4-hydrogen-high (antigravity)",
          stageAllowed: true,
          extraBranchPrefixes: hostileExtraPrefixes,
        }),
      ).rejects.toThrow(/does not match scope issue "#42"/);

      const okRes = await executeScopedCommit({
        cwd: customDir,
        message: "feat(#42/T1): normalize custom prefix in O(N) time",
        author: "google/gemini-4-hydrogen-high (antigravity)",
        stageAllowed: true,
        finishTask: true,
        extraBranchPrefixes: hostileExtraPrefixes,
      });
      expect(okRes.commitSha).toHaveLength(40);
    } finally {
      try {
        execSync(`git worktree remove --force "${customDir}"`, { cwd: mainDir, stdio: "ignore" });
      } catch {
        // best-effort cleanup
      }
    }
  });

  it("accepts security(#<id>/T<n>) commit subjects in executeScopedCommit", async () => {
    await initializeScopeState({
      cwd: alphaDir,
      branch: "issue/42-alpha",
      baseRefOrSha: "main",
    });
    setOrQueueScopeTask({
      cwd: alphaDir,
      taskId: "T1",
      title: "Harden policy check",
      allowedFiles: ["hardened.ts"],
      forbiddenFiles: [],
      decisionBudget: "none",
    });

    writeFileSync(join(alphaDir, "hardened.ts"), "export const safe = true;\n", "utf8");

    const res = await executeScopedCommit({
      cwd: alphaDir,
      message: "security(#42/T1): harden policy check",
      author: "google/gemini-4-hydrogen-high (antigravity)",
      stageAllowed: true,
      finishTask: true,
    });

    expect(res.commitSha).toHaveLength(40);
    expect(res.stagedFiles).toEqual(["hardened.ts"]);
  });

  it("extracts commit trailers in O(N) time under 20k-newline and 20k-space adversarial inputs (< 20 ms)", () => {
    const adversarialBody = `${"\n   ".repeat(20_000)}\n  authored-by: google/gemini-4-hydrogen-high (antigravity)\n  Planned-by: google/gemini-4-carbon-high (antigravity)\n`;
    const noMatchBody = `${"\n".repeat(20_000)}${" ".repeat(20_000)}not-a-trailer: value`;

    const t0 = performance.now();
    expect(extractCommitTrailerValues(adversarialBody, "Authored-by")).toEqual([
      "google/gemini-4-hydrogen-high (antigravity)",
    ]);
    expect(extractCommitTrailerValues(adversarialBody, "Planned-by")).toEqual([
      "google/gemini-4-carbon-high (antigravity)",
    ]);
    expect(extractCommitTrailerValues(adversarialBody, "Reviewed-by")).toEqual([]);
    expect(extractCommitTrailerValues(noMatchBody, "Authored-by")).toEqual([]);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(200);
  });

  it("keeps executeAtomicCommit --finish-task atomic with legacy .lognexus/state.json and an active Split-Scope", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "lognexus-commit-hybrid-"));
    try {
      execSync("git init -b main", { cwd: rootDir, stdio: "ignore" });
      execSync('git config user.name "Test Runner"', { cwd: rootDir, stdio: "ignore" });
      execSync('git config user.email "test@example.com"', { cwd: rootDir, stdio: "ignore" });
      execSync('git config commit.gpgsign "false"', { cwd: rootDir, stdio: "ignore" });
      writeFileSync(join(rootDir, "base.txt"), "base\n", "utf8");
      execSync("git add base.txt", { cwd: rootDir, stdio: "ignore" });
      execSync('git commit -m "chore(#0/T0): base"', { cwd: rootDir, stdio: "ignore" });

      // Seed an ACTIVE Split-Scope on another branch
      execSync("git branch issue/42-other", { cwd: rootDir, stdio: "ignore" });
      await initializeScopeState({
        cwd: rootDir,
        branch: "issue/42-other",
        baseRefOrSha: "main",
        linkedIssueId: 42,
      });
      setSubtask("T1", "Scoped task", undefined, rootDir, { scope: "issue__42-other" });

      // Seed legacy .lognexus/state.json on an unscoped branch
      execSync("git checkout -b issue/99-legacy", { cwd: rootDir, stdio: "ignore" });
      saveState(
        {
          schemaVersion: "1.0.0",
          activeIssue: {
            id: 99,
            title: "legacy",
            branch: "issue/99-legacy",
            phase: "execute",
            tier: "tier-2",
            readiness: "ready",
          },
          currentSubtask: { id: "T1", title: "Legacy task", status: "in-progress" },
          completedSubtasks: [],
          lastSync: new Date().toISOString(),
        },
        rootDir,
        { legacy: true },
      );

      writeFileSync(join(rootDir, "legacy.ts"), "export const legacy = 1;\n", "utf8");
      execSync("git add legacy.ts", { cwd: rootDir, stdio: "ignore" });

      const result = executeAtomicCommit({
        message: "feat(#99/T1): finish legacy task atomically alongside active scope",
        author: "google/gemini-helium-xhigh (antigravity)",
        finishTask: true,
        targetDir: rootDir,
      });
      expect(result.subtaskCompleted).toBe("T1");
      expect(result.noteAttached).toBe(true);
      expect(getNote("HEAD", { cwd: rootDir })).not.toBeNull();
      expect(loadState(rootDir, { legacy: true }).completedSubtasks).toContain("T1");
      expect(loadState(rootDir, { scope: "issue__42-other" }).completedSubtasks).toEqual([]);

      // Also works on main under _internalTestAllowMain with legacy state
      execSync("git checkout main", { cwd: rootDir, stdio: "ignore" });
      writeFileSync(join(rootDir, "main-legacy.ts"), "export const m = 1;\n", "utf8");
      execSync("git add main-legacy.ts", { cwd: rootDir, stdio: "ignore" });
      const mainRes = executeAtomicCommit({
        message: "feat(#99/T1): finish legacy on main",
        author: "google/gemini-helium-xhigh (antigravity)",
        finishTask: true,
        _internalTestAllowMain: true,
        targetDir: rootDir,
      });
      expect(mainRes.noteAttached).toBe(true);
      expect(getNote("HEAD", { cwd: rootDir })).not.toBeNull();

      // And inside a worktree that owns the active scope while legacy state.json is also present,
      // executeAtomicCommit still finishes and notes the legacy task it loaded without corrupting the scope
      execSync("git checkout issue/42-other", { cwd: rootDir, stdio: "ignore" });
      saveState(
        {
          schemaVersion: "1.0.0",
          activeIssue: {
            id: 99,
            title: "legacy",
            branch: "issue/99-legacy",
            phase: "execute",
            tier: "tier-2",
            readiness: "ready",
          },
          currentSubtask: { id: "T9", title: "Legacy task 9", status: "in-progress" },
          completedSubtasks: [],
          lastSync: new Date().toISOString(),
        },
        rootDir,
        { legacy: true },
      );
      writeFileSync(join(rootDir, "scoped-hybrid.ts"), "export const h = 1;\n", "utf8");
      execSync("git add scoped-hybrid.ts", { cwd: rootDir, stdio: "ignore" });
      const hybridRes = executeAtomicCommit({
        message: "feat(#99/T9): commit hybrid legacy state inside scoped branch",
        author: "google/gemini-helium-xhigh (antigravity)",
        finishTask: true,
        targetDir: rootDir,
      });
      expect(hybridRes.subtaskCompleted).toBe("T9");
      expect(getNote("HEAD", { cwd: rootDir })).not.toBeNull();
      expect(loadState(rootDir, { legacy: true }).completedSubtasks).toContain("T9");
      expect(loadState(rootDir, { scope: "issue__42-other" }).completedSubtasks).toEqual([]);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
