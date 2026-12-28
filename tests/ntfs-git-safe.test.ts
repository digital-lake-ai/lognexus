import { execFileSync } from "node:child_process";
import fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildHermeticGitArgs,
  execGitBatchCatFile,
  execGitSafe,
  getSafeNullHooksPath,
  resolveGitWorkspace,
} from "../src/git/git-safe.js";
import { detectBaseBranch, verifyCommitish } from "../src/git/safe.js";
import {
  atomicWriteJson,
  atomicWriteText,
  isAgentOrNonInteractive,
  isNtfsContentionError,
  type LockPayload,
  readJsonResilient,
  readTextResilient,
  renameResilient,
  SplitScopeError,
  sleep,
  withScopeLock,
} from "../src/utils/ntfs-io.js";
import { cleanupFixtureDirs, createGitFixture, makeTempDir } from "./helpers/git-fixture.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

const { git, initRepo: initTempGitRepo } = createGitFixture();

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupFixtureDirs();
});

describe("Resilient NTFS atomic I/O and mutex locking (src/utils/ntfs-io.ts)", () => {
  it("writes and reads text and JSON atomically without leaving temp artifacts", async () => {
    const dir = await makeTempDir("lognexus-ntfs-");
    const textPath = path.join(dir, "nested", "note.txt");
    const jsonPath = path.join(dir, "nested", "state.json");

    expect(await readTextResilient(textPath)).toBeNull();
    expect(await readJsonResilient(jsonPath)).toBeNull();

    await atomicWriteText(textPath, "hello\n");
    await atomicWriteJson(jsonPath, { count: 2, ok: true });

    expect(await readTextResilient(textPath)).toBe("hello\n");
    expect(await readJsonResilient<{ count: number; ok: boolean }>(jsonPath)).toEqual({
      count: 2,
      ok: true,
    });

    const entries = await fsp.readdir(path.join(dir, "nested"));
    expect(entries.sort()).toEqual(["note.txt", "state.json"]);
  });

  it("retries transient EPERM/EACCES/EBUSY contention on rename and read", async () => {
    const dir = await makeTempDir("lognexus-retry-");
    const src = path.join(dir, "src.tmp");
    const dest = path.join(dir, "dest.txt");
    await fsp.writeFile(src, "payload", "utf8");

    const origRename = fs.promises.rename.bind(fs.promises);
    let renameCalls = 0;
    vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      renameCalls += 1;
      if (renameCalls === 1) {
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      if (renameCalls === 2) {
        throw Object.assign(new Error("perm"), { code: "EPERM" });
      }
      return origRename(from, to);
    });

    await renameResilient(src, dest, 1_500);
    expect(renameCalls).toBe(3);

    const origReadFile = fs.promises.readFile.bind(fs.promises);
    let readCalls = 0;
    vi.spyOn(fs.promises, "readFile").mockImplementation(async (p, opts) => {
      readCalls += 1;
      if (readCalls === 1) {
        throw Object.assign(new Error("access"), { code: "EACCES" });
      }
      return origReadFile(p, opts as Parameters<typeof fs.promises.readFile>[1]);
    });

    expect(await readTextResilient(dest)).toBe("payload");
    expect(readCalls).toBe(2);
    expect(isNtfsContentionError({ code: "EPERM" })).toBe(true);
    expect(isNtfsContentionError({ code: "ENOENT" })).toBe(false);
  });

  it("serializes 4 concurrent waiters under withScopeLock and cleans up token", async () => {
    const dir = await makeTempDir("lognexus-lock-");
    const lockPath = path.join(dir, "scope.lock");
    let active = 0;
    let maxActive = 0;
    const order: number[] = [];

    await Promise.all(
      [1, 2, 3, 4].map((id) =>
        withScopeLock(lockPath, "issue__119", `op-${id}`, async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await sleep(15);
          order.push(id);
          active -= 1;
        }),
      ),
    );

    expect(maxActive).toBe(1);
    expect(order).toHaveLength(4);
    expect(await readTextResilient(lockPath)).toBeNull();
  });

  it("evicts expired dead-PID stale lock via .evict and throws LOCK_TIMEOUT on active foreign lock", async () => {
    const dir = await makeTempDir("lognexus-stale-");
    const lockPath = path.join(dir, "scope.lock");
    const stalePayload: LockPayload = {
      token: "dead-token",
      pid: 999_999_999,
      hostname: os.hostname(),
      createdAtMs: Date.now() - 60_000,
      scopeKey: "issue__119",
      operation: "stale",
    };
    await fsp.writeFile(lockPath, `${JSON.stringify(stalePayload)}\n`, "utf8");

    const result = await withScopeLock(lockPath, "issue__119", "fresh", async () => "acquired");
    expect(result).toBe("acquired");
    expect(await readTextResilient(`${lockPath}.evict`)).toBeNull();

    const activePayload: LockPayload = {
      token: "live-foreign-token",
      pid: process.pid,
      hostname: os.hostname(),
      createdAtMs: Date.now(),
      scopeKey: "issue__119",
      operation: "busy",
    };
    await fsp.writeFile(lockPath, `${JSON.stringify(activePayload)}\n`, "utf8");

    let caught: unknown;
    try {
      await withScopeLock(lockPath, "issue__119", "blocked", async () => "never", 120);
    } catch (err: unknown) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SplitScopeError);
    expect((caught as SplitScopeError).code).toBe("LOCK_TIMEOUT");
  });

  it("detects non-interactive agent and CI environments safely", () => {
    expect(isAgentOrNonInteractive({}, true)).toBe(false);
    expect(isAgentOrNonInteractive({}, false)).toBe(true);
    expect(isAgentOrNonInteractive({ LOGNEXUS_NONINTERACTIVE: "1" }, true)).toBe(true);
    expect(isAgentOrNonInteractive({ CI: "true" }, true)).toBe(true);
    expect(isAgentOrNonInteractive({ CLAUDECODE: "1" }, true)).toBe(true);
    expect(isAgentOrNonInteractive({ ANTIGRAVITY_SESSION: "abc" }, true)).toBe(true);
    expect(isAgentOrNonInteractive({ ANTIGRAVITY_EMPTY: "   " }, true)).toBe(false);
  });
});

describe("Hermetic Git execution and worktree path resolution (src/git/git-safe.ts)", () => {
  it("provides a verified empty 0700 hooks directory and flags polluted directories", async () => {
    const isolatedRuntime = await makeTempDir("lognexus-hooks-rt-");
    const prevLocalAppData = process.env.LOCALAPPDATA;
    const prevXdgRuntimeDir = process.env.XDG_RUNTIME_DIR;
    process.env.LOCALAPPDATA = isolatedRuntime;
    process.env.XDG_RUNTIME_DIR = isolatedRuntime;
    try {
      const emptyHooks = getSafeNullHooksPath();
      expect(emptyHooks.startsWith(isolatedRuntime)).toBe(true);
      const entries = await fsp.readdir(emptyHooks);
      expect(entries).toEqual([]);

      const tempProbe = path.join(emptyHooks, "rogue-hook-probe");
      await fsp.writeFile(tempProbe, "exit 1\n", "utf8");
      try {
        let caught: unknown;
        try {
          getSafeNullHooksPath();
        } catch (err: unknown) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(SplitScopeError);
        expect((caught as SplitScopeError).code).toBe("HOOKS_DIR_COMPROMISED");
      } finally {
        await fsp.unlink(tempProbe).catch(() => undefined);
      }
    } finally {
      if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocalAppData;
      if (prevXdgRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = prevXdgRuntimeDir;
    }
  });

  it.skipIf(process.platform === "win32")(
    "falls back to os.tmpdir() when XDG_RUNTIME_DIR is missing, unwritable, or symlinked (#175)",
    async () => {
      const scratch = await makeTempDir("lognexus-xdg-fallback-");
      const prevXdgRuntimeDir = process.env.XDG_RUNTIME_DIR;
      const expectedFallback = path.join(
        os.tmpdir(),
        `lognexus-empty-hooks-${process.getuid?.() ?? "user"}`,
      );
      const unwritableDir = path.join(scratch, "unwritable-runtime");
      const symlinkTarget = path.join(scratch, "real-runtime-target");
      const symlinkDir = path.join(scratch, "symlink-runtime");
      const validDir = path.join(scratch, "valid-runtime");

      await fsp.mkdir(unwritableDir, { mode: 0o700 });
      await fsp.mkdir(symlinkTarget, { mode: 0o700 });
      await fsp.mkdir(validDir, { mode: 0o700 });
      await fsp.symlink(symlinkTarget, symlinkDir);

      try {
        // (a1) Missing XDG_RUNTIME_DIR falls back to os.tmpdir() without EACCES
        process.env.XDG_RUNTIME_DIR = path.join(scratch, "does-not-exist");
        const fromMissing = getSafeNullHooksPath();
        expect(fromMissing).toBe(expectedFallback);
        expect(fs.lstatSync(fromMissing).mode & 0o777).toBe(0o700);

        // (a2) Unwritable XDG_RUNTIME_DIR falls back to os.tmpdir() without EACCES
        await fsp.chmod(unwritableDir, 0o500);
        process.env.XDG_RUNTIME_DIR = unwritableDir;
        if (process.getuid?.() === 0) {
          vi.spyOn(fs, "accessSync").mockImplementationOnce(() => {
            throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          });
        }
        const fromUnwritable = getSafeNullHooksPath();
        expect(fromUnwritable).toBe(expectedFallback);
        expect(await fsp.readdir(unwritableDir)).toEqual([]);

        // (b) Symlinked XDG_RUNTIME_DIR falls back safely without writing through symlink
        process.env.XDG_RUNTIME_DIR = symlinkDir;
        const fromSymlink = getSafeNullHooksPath();
        expect(fromSymlink).toBe(expectedFallback);
        expect(await fsp.readdir(symlinkTarget)).toEqual([]);

        // (c) Valid owned writable XDG_RUNTIME_DIR is used as before
        process.env.XDG_RUNTIME_DIR = validDir;
        const fromValid = getSafeNullHooksPath();
        expect(fromValid).toBe(
          path.join(validDir, `lognexus-empty-hooks-${process.getuid?.() ?? "user"}`),
        );
        expect(fs.lstatSync(fromValid).mode & 0o777).toBe(0o700);

        // (d) Rogue file inside the hooks dir still throws SplitScopeError("HOOKS_DIR_COMPROMISED")
        const rogue = path.join(fromValid, "rogue-hook");
        await fsp.writeFile(rogue, "#!/bin/sh\nexit 1\n", "utf8");
        try {
          let caught: unknown;
          try {
            getSafeNullHooksPath();
          } catch (err: unknown) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(SplitScopeError);
          expect((caught as SplitScopeError).code).toBe("HOOKS_DIR_COMPROMISED");
        } finally {
          await fsp.unlink(rogue).catch(() => undefined);
        }
      } finally {
        await fsp.chmod(unwritableDir, 0o700).catch(() => undefined);
        if (prevXdgRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
        else process.env.XDG_RUNTIME_DIR = prevXdgRuntimeDir;
      }
    },
  );

  it("executes git hermetically ignoring failing repository hooks", async () => {
    const repo = await makeTempDir("lognexus-git-hermetic-");
    initTempGitRepo(repo);

    await fsp.writeFile(path.join(repo, "README.md"), "# Init\n", "utf8");
    git(["add", "README.md"], repo);

    const preCommitHook = path.join(repo, ".git", "hooks", "pre-commit");
    await fsp.writeFile(preCommitHook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    const res = execGitSafe(["commit", "-m", "chore: test hermetic hooks bypass"], { cwd: repo });
    expect(res.exitCode).toBe(0);

    const bad = execGitSafe(["rev-parse", "--verify", "refs/heads/does-not-exist"], {
      cwd: repo,
      allowNonZero: true,
    });
    expect(bad.exitCode).not.toBe(0);
    expect(() =>
      execGitSafe(["rev-parse", "--verify", "refs/heads/does-not-exist"], { cwd: repo }),
    ).toThrowError(SplitScopeError);
  });

  it("resolves primary and linked worktree paths accurately and fails on non-git dirs", async () => {
    const nonGit = await makeTempDir("lognexus-non-git-");
    expect(() => resolveGitWorkspace(nonGit)).toThrowError(SplitScopeError);

    const repo = await makeTempDir("lognexus-wt-main-");
    initTempGitRepo(repo);
    await fsp.writeFile(path.join(repo, "file.txt"), "v1\n", "utf8");
    execGitSafe(["add", "file.txt"], { cwd: repo });
    execGitSafe(["commit", "-m", "feat: base"], { cwd: repo });

    const primary = resolveGitWorkspace(repo);
    expect(primary.isLinkedWorktree).toBe(false);
    expect(primary.currentBranch).toBe("main");
    expect(primary.headSha).toMatch(/^[0-9a-f]{40}$/);

    const wtParent = await makeTempDir("lognexus-wt-linked-");
    const wtDir = path.join(wtParent, "wt-1");
    execGitSafe(["worktree", "add", "-b", "issue/119-test", wtDir, "main"], { cwd: repo });

    const linked = resolveGitWorkspace(wtDir);
    expect(linked.isLinkedWorktree).toBe(true);
    expect(linked.currentBranch).toBe("issue/119-test");
    expect(linked.gitCommonDir).toBe(primary.gitCommonDir);
    expect(linked.gitDir).not.toBe(primary.gitDir);

    execGitSafe(["worktree", "remove", "--force", wtDir], { cwd: repo });
  });

  it("NB6: accepts 64-hex sha256 commit OIDs in resolveGitWorkspace when git supports --object-format=sha256", async () => {
    const sha256Repo = await makeTempDir("lognexus-sha256-");
    const initRes = execGitSafe(["init", "--object-format=sha256", "-b", "main"], {
      cwd: sha256Repo,
      allowNonZero: true,
    });
    if (initRes.exitCode !== 0) return;

    execGitSafe(["config", "user.name", "Test Bot"], { cwd: sha256Repo });
    execGitSafe(["config", "user.email", "test@example.com"], { cwd: sha256Repo });
    await fsp.writeFile(path.join(sha256Repo, "a.txt"), "sha256\n", "utf8");
    execGitSafe(["add", "a.txt"], { cwd: sha256Repo });
    execGitSafe(["commit", "-m", "feat: sha256 root"], { cwd: sha256Repo });

    const ws = resolveGitWorkspace(sha256Repo);
    expect(ws.headSha).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("Win32 console isolation and signing neutralisation (#149)", () => {
  function gitCallOptions(): Array<Record<string, unknown>> {
    return vi
      .mocked(execFileSync)
      .mock.calls.filter(([file]) => file === "git")
      .map(([, , opts]) => (opts ?? {}) as Record<string, unknown>);
  }

  it("prepends commit/tag signing overrides by default and omits them with allowGpgSign", () => {
    const hermetic = buildHermeticGitArgs(["status"]);
    expect(hermetic.slice(-5)).toEqual([
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgSign=false",
      "status",
    ]);
    expect(buildHermeticGitArgs(["status"], { allowGpgSign: false })).toEqual(hermetic);

    const signing = buildHermeticGitArgs(["status"], { allowGpgSign: true });
    expect(signing).not.toContain("commit.gpgsign=false");
    expect(signing).not.toContain("tag.gpgSign=false");
    expect(signing.at(-1)).toBe("status");
    expect(signing[0]).toBe("--no-optional-locks");
  });

  it("commits hermetically despite a repo-level commit.gpgsign=true with a broken signer", async () => {
    const repo = await makeTempDir("lognexus-gpg-off-");
    initTempGitRepo(repo);
    execGitSafe(["config", "commit.gpgsign", "true"], { cwd: repo });
    execGitSafe(["config", "tag.gpgSign", "true"], { cwd: repo });
    execGitSafe(["config", "gpg.program", path.join(repo, "missing-gpg-binary")], { cwd: repo });
    await fsp.writeFile(path.join(repo, "a.txt"), "a\n", "utf8");
    execGitSafe(["add", "a.txt"], { cwd: repo });

    const signed = execGitSafe(["commit", "-m", "feat: must try to sign"], {
      cwd: repo,
      allowNonZero: true,
      allowGpgSign: true,
    });
    expect(signed.exitCode).not.toBe(0);

    const hermetic = execGitSafe(["commit", "-m", "feat: hermetic unsigned"], { cwd: repo });
    expect(hermetic.exitCode).toBe(0);
    expect(execGitSafe(["tag", "-a", "v0.0.1", "-m", "unsigned tag"], { cwd: repo }).exitCode).toBe(
      0,
    );
    const raw = execGitSafe(["cat-file", "commit", "HEAD"], { cwd: repo }).stdout;
    expect(raw).not.toMatch(/^gpgsig/m);
  });

  it("spawns every git-safe and safe.ts child with windowsHide: true", async () => {
    const repo = await makeTempDir("lognexus-winhide-");
    initTempGitRepo(repo);
    await fsp.writeFile(path.join(repo, "b.txt"), "b\n", "utf8");
    execGitSafe(["add", "b.txt"], { cwd: repo });
    execGitSafe(["commit", "-m", "feat: base"], { cwd: repo });
    const head = execGitSafe(["rev-parse", "HEAD"], { cwd: repo }).stdout;

    vi.mocked(execFileSync).mockClear();
    execGitSafe(["status", "--porcelain"], { cwd: repo });
    execGitBatchCatFile([head], { cwd: repo });
    expect(detectBaseBranch(repo)).toBe("main");
    expect(verifyCommitish("main", repo)).toBe(head);

    const calls = gitCallOptions();
    expect(calls.length).toBeGreaterThanOrEqual(4);
    for (const opts of calls) {
      expect(opts.windowsHide).toBe(true);
      expect(opts.shell).toBe(false);
    }
  });

  it("caps Vitest workers at 2 on win32 only", async () => {
    const { default: config } = await import("../vitest.config.js");
    const maxWorkers = (config as { test?: { maxWorkers?: unknown } }).test?.maxWorkers;
    expect(maxWorkers).toBe(process.platform === "win32" ? 2 : undefined);
  });
});
