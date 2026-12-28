import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasStandaloneHelpFlag, main } from "../src/cli.js";
import { attachNote } from "../src/notes/notes.js";
import { CLAUDE_NODE_MODULES_TYPES_RULES } from "../src/scaffold.js";

describe("Universal CLI --help handling", () => {
  let tempDir: string;
  let originalCwd: string;
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    originalCwd = process.cwd();
    originalExitCode = process.exitCode;
    tempDir = mkdtempSync(join(tmpdir(), "lognexus-cli-help-"));
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("detects standalone --help/-h while skipping values of value-taking flags and stopping at --", () => {
    expect(hasStandaloneHelpFlag(["init", "--help"])).toBe(true);
    expect(hasStandaloneHelpFlag(["commit", "-h"])).toBe(true);
    expect(hasStandaloneHelpFlag(["telemetry", "--help"])).toBe(true);
    expect(hasStandaloneHelpFlag(["state", "--help"])).toBe(true);
    expect(hasStandaloneHelpFlag(["note", "--help"])).toBe(true);
    expect(hasStandaloneHelpFlag(["commit", "-m", "fix --help", "--help"])).toBe(true);
    expect(hasStandaloneHelpFlag(["state", "set-task", "T1", "--title", "Add --help", "-h"])).toBe(
      true,
    );

    expect(hasStandaloneHelpFlag(["commit", "-m", "fix --help"])).toBe(false);
    expect(hasStandaloneHelpFlag(["commit", "-m", "--help"])).toBe(false);
    expect(hasStandaloneHelpFlag(["commit", "-F", "-h"])).toBe(false);
    expect(hasStandaloneHelpFlag(["state", "set-task", "T1", "--title", "--help"])).toBe(false);
    expect(hasStandaloneHelpFlag(["commit", "--", "--help"])).toBe(false);
    expect(hasStandaloneHelpFlag(["commit", "--message=--help"])).toBe(false);
  });

  it.each([
    ["init", "--help"],
    ["commit", "--help"],
    ["commit", "-h"],
    ["telemetry", "--help"],
    ["state", "--help"],
    ["note", "--help"],
    ["commit", "-m", "fix --help", "--help"],
  ])("prints usage and returns 0 with zero disk writes for %s", async (...args) => {
    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("unexpected process.exit");
    }) as never);

    const code = await main(args);

    expect(code).toBe(0);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
    expect(logs.join("\n")).toContain("Usage:");
    expect(logs.join("\n")).toContain("lognexus <command> [subcommand] [options]");
    expect(existsSync(join(tempDir, ".lognexus"))).toBe(false);
    expect(existsSync(join(tempDir, ".gitignore"))).toBe(false);
  });

  it("does not intercept commit -m 'fix --help' as a help invocation", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code ?? 0}`);
    }) as never);

    await expect(main(["commit", "-m", "fix --help"])).rejects.toThrow("EXIT:1");
    expect(logs.join("\n")).not.toContain("Usage:");
    expect(errors.join("\n")).toContain("Commit failed:");
  });

  it("exits cleanly with code 0 on doctor --help without running diagnostics", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("unexpected process.exit");
    }) as never);

    const code = await main(["doctor", "--help"]);

    expect(code).toBe(0);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
    expect(logs.join("\n")).toContain("Usage:");
    expect(logs.join("\n")).toContain("doctor [--mcp]");
    expect(logs.join("\n")).not.toContain("Running diagnostics");
  });

  it("fails with process.exitCode = 1 when unknown option is passed to doctor", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("unexpected process.exit");
    }) as never);

    await main(["doctor", "--unknown-flag"]);

    expect(process.exitCode).toBe(1);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(errors.join("\n")).toContain("[ERROR] Unknown doctor option: --unknown-flag");
    expect(logs.join("\n")).toContain("Usage:");
    expect(logs.join("\n")).not.toContain("Running diagnostics");
  });

  it("completes cleanly on doctor --mcp", async () => {
    const savedEnv: Record<string, string | undefined> = {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      APPDATA: process.env.APPDATA,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    };
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.APPDATA = join(tempDir, "AppData", "Roaming");
    process.env.LOCALAPPDATA = join(tempDir, "AppData", "Local");
    process.env.XDG_CONFIG_HOME = join(tempDir, ".config");

    try {
      const logs: string[] = [];
      const errors: string[] = [];
      vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
        logs.push(parts.map(String).join(" "));
      });
      vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
        errors.push(parts.map(String).join(" "));
      });
      const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
        throw new Error("unexpected process.exit");
      }) as never);

      const code = await main(["doctor", "--mcp"]);

      expect(code).toBe(0);
      expect(exitSpy).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(originalExitCode);
      expect(errors).toEqual([]);
      expect(logs.join("\n")).toContain("Running diagnostics...\n");
      expect(logs.join("\n")).toContain("Diagnostic complete.\n");
      expect(logs.join("\n")).toContain("MCP Client Configs");
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });

  it("sets process.exitCode = 1 on doctor --mcp when a diagnostic check fails", async () => {
    const logDir = join(tempDir, ".lognexus");
    mkdirSync(logDir);
    writeFileSync(join(logDir, "policy.json"), "{ invalid-json", "utf8");

    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });

    await main(["doctor", "--mcp"]);

    expect(process.exitCode).toBe(1);
    expect(logs.join("\n")).toContain("[FAIL] LogNexus Rules:");
  });

  it("preserves exit behavior (does not set exitCode) on doctor without --mcp even when a check fails", async () => {
    const logDir = join(tempDir, ".lognexus");
    mkdirSync(logDir);
    writeFileSync(join(logDir, "policy.json"), "{ invalid-json", "utf8");

    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });

    await main(["doctor"]);

    expect(process.exitCode).toBe(originalExitCode);
    expect(logs.join("\n")).toContain("[FAIL] LogNexus Rules:");
  });

  it("exits cleanly with code 0 on note export --help without running git", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("unexpected process.exit");
    }) as never);

    const code = await main(["note", "export", "--help"]);

    expect(code).toBe(0);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
    expect(logs.join("\n")).toContain("Usage:");
    expect(logs.join("\n")).toContain("export [--since <ref>]");
  });

  it("fails with process.exitCode = 1 on note export --unknown", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("unexpected process.exit");
    }) as never);

    await main(["note", "export", "--unknown"]);

    expect(process.exitCode).toBe(1);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(errors.join("\n")).toContain("[ERROR] Unknown note export option: --unknown");
    expect(logs.join("\n")).toContain("Usage:");
  });

  it("outputs pure parseable JSONL to stdout without banner text on note export", async () => {
    execSync("git init", { cwd: tempDir, stdio: "ignore" });
    execSync('git config user.name "Test Runner"', { cwd: tempDir, stdio: "ignore" });
    execSync('git config user.email "test@example.com"', { cwd: tempDir, stdio: "ignore" });
    writeFileSync(join(tempDir, "sample.txt"), "sample data", "utf8");
    execSync("git add sample.txt", { cwd: tempDir, stdio: "ignore" });
    execSync('git commit -m "feat(#82/T1): add sample"', { cwd: tempDir, stdio: "ignore" });

    attachNote(
      JSON.stringify({ issue: { id: 82, title: "Export" }, subtask: { id: "T1" } }),
      "HEAD",
      { cwd: tempDir },
    );

    const logs: string[] = [];
    const stdoutChunks: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      stdoutChunks.push(String(chunk));
      return true;
    });

    const code = await main(["note", "export"]);

    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(logs).toEqual([]);
    const fullStdout = stdoutChunks.join("");
    expect(fullStdout).not.toContain("LogNexus CLI");
    expect(fullStdout).not.toContain("Usage:");
    const lines = fullStdout.trim().split("\n");
    expect(lines.length).toBe(1);
    const parsed = JSON.parse(lines[0]) as { subject: string; note: { subtask: { id: string } } };
    expect(parsed.subject).toContain("feat(#82/T1): add sample");
    expect(parsed.note.subtask.id).toBe("T1");
  });

  it("writes .jsonl file cleanly on note export -o .lognexus/notes-archive.jsonl", async () => {
    execSync("git init", { cwd: tempDir, stdio: "ignore" });
    execSync('git config user.name "Test Runner"', { cwd: tempDir, stdio: "ignore" });
    execSync('git config user.email "test@example.com"', { cwd: tempDir, stdio: "ignore" });
    writeFileSync(join(tempDir, "sample.txt"), "sample data", "utf8");
    execSync("git add sample.txt", { cwd: tempDir, stdio: "ignore" });
    execSync('git commit -m "feat(#82/T1): add sample"', { cwd: tempDir, stdio: "ignore" });

    attachNote(
      JSON.stringify({ issue: { id: 82, title: "Export" }, subtask: { id: "T1" } }),
      "HEAD",
      { cwd: tempDir },
    );

    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });

    const code = await main(["note", "export", "-o", ".lognexus/notes-archive.jsonl"]);

    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(logs.join("\n")).toContain(
      "[OK] Exported 1 Git Note(s) to .lognexus/notes-archive.jsonl",
    );

    const exportedFile = join(tempDir, ".lognexus", "notes-archive.jsonl");
    expect(existsSync(exportedFile)).toBe(true);
    const content = readFileSync(exportedFile, "utf8");
    const lines = content.trim().split("\n");
    expect(lines.length).toBe(1);
    const parsed = JSON.parse(lines[0]) as { subject: string };
    expect(parsed.subject).toContain("feat(#82/T1): add sample");
  });
});

describe("CLI init --protect-tokens parsing and notices", () => {
  let tempDir: string;
  let originalCwd: string;
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    originalCwd = process.cwd();
    originalExitCode = process.exitCode;
    tempDir = mkdtempSync(join(tmpdir(), "lognexus-cli-init-"));
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("supports bare --protect-tokens and --protect-tokens=strict as strict mode", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code ?? 0}`);
    }) as never);

    await main(["init", "--protect-tokens"]);
    expect(exitSpy).not.toHaveBeenCalled();

    const settingsBare = JSON.parse(
      readFileSync(join(tempDir, ".claude", "settings.json"), "utf8"),
    ) as { permissions: { deny: string[] } };
    expect(settingsBare.permissions.deny).toContain("Read(**/node_modules/**)");

    const strictDir = mkdtempSync(join(tmpdir(), "lognexus-cli-init-strict-"));
    try {
      process.chdir(strictDir);
      await main(["init", "--protect-tokens=strict"]);
      expect(exitSpy).not.toHaveBeenCalled();

      const settingsExplicit = JSON.parse(
        readFileSync(join(strictDir, ".claude", "settings.json"), "utf8"),
      ) as { permissions: { deny: string[] } };
      expect(settingsExplicit.permissions.deny).toEqual(settingsBare.permissions.deny);
    } finally {
      process.chdir(tempDir);
      rmSync(strictDir, { recursive: true, force: true });
    }
  });

  it("supports --protect-tokens=types and emits visible mode transition notices", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code ?? 0}`);
    }) as never);

    await main(["init", "--protect-tokens=strict"]);
    logs.length = 0;

    await main(["init", "--protect-tokens=types"]);
    expect(logs.join("\n")).toContain("strict -> types");

    const settingsTypes = JSON.parse(
      readFileSync(join(tempDir, ".claude", "settings.json"), "utf8"),
    ) as { permissions: { deny: string[] } };
    expect(settingsTypes.permissions.deny).not.toContain("Read(**/node_modules/**)");
    for (const rule of CLAUDE_NODE_MODULES_TYPES_RULES) {
      expect(settingsTypes.permissions.deny).toContain(rule);
    }

    logs.length = 0;
    await main(["init", "--protect-tokens=strict"]);
    expect(logs.join("\n")).toContain("types -> strict");
  });

  it.each([
    [["init", "--protect-tokens=TYPES"], "Invalid --protect-tokens mode 'TYPES'"],
    [["init", "--protect-tokens=foo"], "Invalid --protect-tokens mode 'foo'"],
    [["init", "--protect-tokens="], "Invalid --protect-tokens mode ''"],
    [["init", "--protect-tokens", "types"], "--protect-tokens=strict or --protect-tokens=types"],
    [["init", "types"], "Unexpected argument for init: types"],
  ])("rejects invalid arguments %j with EXIT:1", async (argv, expectedError) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code ?? 0}`);
    }) as never);

    await expect(main(argv)).rejects.toThrow("EXIT:1");
    expect(errors.join("\n")).toContain(expectedError);
  });

  it("emits a visible notice when --protect-tokens=types runs in a GEMINI.md-only workspace", async () => {
    writeFileSync(join(tempDir, "GEMINI.md"), "# rules\n", "utf8");
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code ?? 0}`);
    }) as never);

    await main(["init", "--protect-tokens=types"]);

    expect(existsSync(join(tempDir, ".claude", "settings.json"))).toBe(false);
    expect(logs.join("\n")).toContain("applies only to Claude Code (.claude/settings.json)");
    expect(logs.join("\n")).toContain("node_modules/");
  });

  it("handles terms --status cleanly and exits 1 on unknown terms flags", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code ?? 0}`);
    }) as never);

    const code = await main(["terms", "--status"]);
    expect(code).toBe(0);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(logs.join("\n")).toContain("Legal Terms Status:");

    await expect(main(["terms", "--invalid"])).rejects.toThrow("EXIT:1");
    expect(errors.join("\n")).toContain("[ERROR] Unknown terms option: --invalid");
  });

  it("supports handoff --review with --pr and --reviewer (both space and = forms) and rejects conflicting or invalid flags", async () => {
    execSync("git init -q", { cwd: tempDir, stdio: "ignore" });
    execSync('git config user.name "Test Runner"', { cwd: tempDir, stdio: "ignore" });
    execSync('git config user.email "test@example.com"', { cwd: tempDir, stdio: "ignore" });
    writeFileSync(join(tempDir, "README.md"), "# test\n", "utf8");
    execSync("git add README.md", { cwd: tempDir, stdio: "ignore" });
    execSync('git commit -q -m "chore: init"', { cwd: tempDir, stdio: "ignore" });

    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code ?? 0}`);
    }) as never);

    await main([
      "handoff",
      "--review",
      "--pr",
      "109",
      "--reviewer",
      "anthropic/claude-opus-5-5 (claude-desktop)",
    ]);
    expect(existsSync(join(tempDir, ".lognexus", "handoff.md"))).toBe(true);
    expect(logs.join("\n")).toContain("gh pr review 109 --approve");
    expect(logs.join("\n")).toContain("anthropic/claude-opus-5-5 (claude-desktop)");

    logs.length = 0;
    await main([
      "handoff",
      "--review",
      "--pr=42",
      "--reviewer=anthropic/claude-opus-5-5 (claude-code)",
    ]);
    expect(logs.join("\n")).toContain("gh pr merge 42 --merge --delete-branch");
    expect(logs.join("\n")).toContain("anthropic/claude-opus-5-5 (claude-code)");

    await expect(main(["handoff", "--review", "--prompt"])).rejects.toThrow("EXIT:1");
    await expect(main(["handoff", "--review", "--pr", "0"])).rejects.toThrow("EXIT:1");
    await expect(main(["handoff", "--review", "--pr=-3"])).rejects.toThrow("EXIT:1");
    await expect(main(["handoff", "--review", "--pr=abc"])).rejects.toThrow("EXIT:1");
    expect(errors.join("\n")).toContain("Cannot combine --review");
  });

  it("treats new v1.7.0 and v1.8.0 value flags as value-taking in hasStandaloneHelpFlag and rejects boolean flags there", () => {
    expect(hasStandaloneHelpFlag(["seal", "--scope", "--help"])).toBe(false);
    expect(hasStandaloneHelpFlag(["audit", "--base", "--help", "--ci"])).toBe(false);
    expect(hasStandaloneHelpFlag(["review", "prepare", "--summary", "--help"])).toBe(false);
    expect(hasStandaloneHelpFlag(["task", "set", "T1", "--verify-file", "--help"])).toBe(false);
    expect(hasStandaloneHelpFlag(["task", "set", "T1", "--disjoint", "--help"])).toBe(false);
    expect(hasStandaloneHelpFlag(["task", "set", "T1", "--strict-disjoint", "--help"])).toBe(true);
    expect(hasStandaloneHelpFlag(["seal", "--dry-run", "--help"])).toBe(true);
    expect(hasStandaloneHelpFlag(["note", "sync", "--normalize", "-h"])).toBe(true);
  });

  it("documents v1.7.0 and v1.8.0 CLI commands and active flags in --help output", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    expect(await main(["--help"])).toBe(0);
    const usage = logs.join("\n");
    for (const token of [
      "gc",
      "task",
      "check-overlap",
      "--id",
      "--title",
      "--defer-commit",
      "--planned-by",
      "--scope",
      "--signers-from",
      "--max-files",
      "--max-loc",
      "--require-sshsig",
      "--no-sshsig",
      "--normalize-notes",
      "--no-delete-branch",
      "--verify-file",
      "--stdin-json",
      "--disjoint",
      "--strict-disjoint",
      "--markdown",
    ]) {
      expect(usage).toContain(token);
    }
  });

  it("supports handoff --prompt --defer-commit and rejects --defer-commit without --prompt", async () => {
    execSync("git init -q", { cwd: tempDir, stdio: "ignore" });
    execSync('git config user.name "Test Runner"', { cwd: tempDir, stdio: "ignore" });
    execSync('git config user.email "test@example.com"', { cwd: tempDir, stdio: "ignore" });
    writeFileSync(join(tempDir, "README.md"), "# test\n", "utf8");
    execSync("git add README.md", { cwd: tempDir, stdio: "ignore" });
    execSync('git commit -q -m "chore: init"', { cwd: tempDir, stdio: "ignore" });

    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code ?? 0}`);
    }) as never);

    expect(await main(["handoff", "--prompt", "--defer-commit"])).toBe(0);
    expect(logs.join("\n")).toContain("Defer commit (`--defer-commit`)");
    expect(logs.join("\n")).toContain("Do NOT run `git commit`");

    await expect(main(["handoff", "--defer-commit"])).rejects.toThrow("EXIT:1");
    expect(errors.join("\n")).toContain("--defer-commit requires --prompt");
  });
});
