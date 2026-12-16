/**
 * Hermetic, NTFS-friendly Git fixture harness shared by the Git-heavy test suites.
 *
 * - Every fixture `git` call goes through one synchronous `spawnSync` runner with
 *   `shell: false`, `windowsHide: true`, piped stdio and a hard timeout. The child sees
 *   `GIT_CONFIG_NOSYSTEM=1`, a per-worker empty `GIT_CONFIG_GLOBAL` and explicit
 *   `GIT_AUTHOR_*` / `GIT_COMMITTER_*`, so developer/CI config (signing, hooks, templates,
 *   default branch) can never leak into fixtures — no per-repo `commit.gpgsign` needed.
 * - Repo identity is written straight into `config` (zero extra `git config` spawns) so
 *   code under test that reads `user.email` keeps working.
 * - At most two distinct ed25519 keypairs are generated per worker process and reused
 *   by every file it runs (primary signer + an optional foreign signer).
 * - Temp dirs honour `LOGNEXUS_TEST_TMPDIR` and are removed with NTFS retry semantics.
 *   Fixtures are always built with real `git` commands, never `fs.cpSync` templates,
 *   because copied repos with `.git/worktrees/*` keep absolute gitdir back-links.
 */
import { type SpawnSyncOptions, type SpawnSyncReturns, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveSshKeygenBin } from "../../src/audit/sshsig-review.js";

export interface GitIdentity {
  name: string;
  email: string;
}

export interface RunOptions {
  /** Hard wall-clock budget for the child; defaults to 30s. */
  timeoutMs?: number;
  /** Extra environment merged over the hermetic fixture environment. */
  env?: NodeJS.ProcessEnv;
}

export interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface CachedKeypair {
  keyPath: string;
  publicKey: string;
}

export const DEFAULT_GIT_IDENTITY: GitIdentity = { name: "Test Bot", email: "test@example.com" };

const DEFAULT_TIMEOUT_MS = 30_000;
const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;
const EXIT_HOOK = Symbol.for("lognexus.test.gitFixture.exitHook");
const MAX_CACHED_KEYPAIRS = 2;
const RUN_ID_ENV = "LOGNEXUS_FX_RUN_ID";

const trackedDirs: string[] = [];
const keypairCache = new Map<number, CachedKeypair>();

/** Base directory for every fixture: `LOGNEXUS_TEST_TMPDIR` when set, else the OS temp dir. */
export function fixtureTmpRoot(): string {
  const override = process.env.LOGNEXUS_TEST_TMPDIR?.trim();
  if (override) {
    fs.mkdirSync(override, { recursive: true });
    return override;
  }
  return os.tmpdir();
}

function runScopedPrefix(runId: string): string {
  return `lognexus-fx-${runId}-`;
}

/**
 * Per-worker scratch root holding the empty global gitconfig and cached keypairs.
 *
 * Under `vitest run` the root is keyed by the run id (set in `setup` below) and the Vitest
 * pool slot, so files executed by the same worker slot reuse it and `teardown` removes every
 * root of the run. Outside that harness it falls back to a pid-scoped root removed on exit.
 */
function workerRoot(): string {
  const runId = process.env[RUN_ID_ENV];
  const slot = process.env.VITEST_POOL_ID ?? process.env.VITEST_WORKER_ID;
  const name =
    runId && slot ? `${runScopedPrefix(runId)}w${slot}` : `lognexus-fx-pid-${process.pid}`;
  const root = path.join(fixtureTmpRoot(), name);
  if (!fs.existsSync(root)) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  }
  const proc = process as unknown as Record<symbol, boolean | undefined>;
  if (!(runId && slot) && !proc[EXIT_HOOK]) {
    proc[EXIT_HOOK] = true;
    process.once("exit", () => {
      try {
        fs.rmSync(root, RM_OPTIONS);
      } catch {
        // Best effort: a locked file on NTFS must never fail the worker's exit.
      }
    });
  }
  return root;
}

/** Vitest `globalSetup` hook: tags this run so worker roots can be found by `teardown`. */
export function setup(): void {
  process.env[RUN_ID_ENV] = `${process.pid}-${Date.now().toString(36)}`;
}

/** Vitest `globalSetup` teardown: removes every per-worker root created during this run. */
export function teardown(): void {
  const runId = process.env[RUN_ID_ENV];
  if (!runId) return;
  const base = fixtureTmpRoot();
  for (const entry of fs.readdirSync(base)) {
    if (!entry.startsWith(runScopedPrefix(runId))) continue;
    try {
      fs.rmSync(path.join(base, entry), RM_OPTIONS);
    } catch {
      // Best effort: never fail the run on a lingering NTFS handle.
    }
  }
}

function emptyGlobalGitConfig(): string {
  const file = path.join(workerRoot(), "gitconfig-empty");
  if (!fs.existsSync(file)) fs.writeFileSync(file, "", "utf8");
  return file;
}

/** Hermetic environment for fixture Git children. */
export function hermeticGitEnv(identity: GitIdentity = DEFAULT_GIT_IDENTITY): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: emptyGlobalGitConfig(),
    GIT_TERMINAL_PROMPT: "0",
    GIT_EDITOR: "true",
    GCM_INTERACTIVE: "never",
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
}

/**
 * Kills a timed-out child's whole process tree on Win32. `spawnSync` only terminates the
 * direct child, which can orphan helpers (`git-remote-*`, `ssh`, credential managers) that
 * keep NTFS handles open and make the later `rm` fail.
 */
function killTreeOnTimeout(result: SpawnSyncReturns<string>): void {
  const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  if (!timedOut || process.platform !== "win32" || !result.pid) return;
  spawnSync("taskkill", ["/T", "/F", "/PID", String(result.pid)], {
    shell: false,
    windowsHide: true,
    stdio: "ignore",
    timeout: 10_000,
  });
}

/** Synchronous, shell-free, console-hidden process runner with a hard timeout. */
export function runSync(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: RunOptions = {},
): RunResult {
  const spawnOptions: SpawnSyncOptions = {
    cwd,
    env: options.env ? { ...env, ...options.env } : env,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    encoding: "utf8",
  };
  const result = spawnSync(bin, [...args], spawnOptions) as SpawnSyncReturns<string>;
  killTreeOnTimeout(result);
  if (result.error) {
    throw new Error(`${bin} ${args.join(" ")} failed to run in ${cwd}: ${result.error.message}`);
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

export interface GitFixture {
  identity: GitIdentity;
  /** Runs git and returns the raw result without throwing on a non-zero exit. */
  runGit(args: readonly string[], cwd: string, options?: RunOptions): RunResult;
  /** Runs git, throws on a non-zero exit, and returns trimmed stdout. */
  git(args: readonly string[], cwd: string, options?: RunOptions): string;
  /** `git init` (optionally bare) on `dir` and records the fixture identity in its config. */
  initRepo(dir: string, options?: { bare?: boolean; branch?: string }): void;
}

/** Builds a fixture runner bound to one author/committer identity. */
export function createGitFixture(identity: GitIdentity = DEFAULT_GIT_IDENTITY): GitFixture {
  const runGit = (args: readonly string[], cwd: string, options?: RunOptions): RunResult =>
    runSync("git", args, cwd, hermeticGitEnv(identity), options);

  const git = (args: readonly string[], cwd: string, options?: RunOptions): string => {
    const res = runGit(args, cwd, options);
    if (res.status !== 0) {
      throw new Error(
        `git ${args.join(" ")} failed (${res.status}) in ${cwd}: ${res.stderr.trim()}`,
      );
    }
    return res.stdout.trim();
  };

  const initRepo = (dir: string, options: { bare?: boolean; branch?: string } = {}): void => {
    fs.mkdirSync(dir, { recursive: true });
    const args = ["init", "-q", "-b", options.branch ?? "main"];
    if (options.bare) args.push("--bare");
    git(args, dir);
    writeRepoIdentity(dir, identity, { bare: options.bare });
  };

  return { identity, runGit, git, initRepo };
}

/** Appends `[user]` to a fresh repo/clone config without spawning `git config`. */
export function writeRepoIdentity(
  repoDir: string,
  identity: GitIdentity,
  options: { bare?: boolean } = {},
): void {
  const configPath = options.bare
    ? path.join(repoDir, "config")
    : path.join(repoDir, ".git", "config");
  const quote = (v: string) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  fs.appendFileSync(
    configPath,
    `[user]\n\tname = ${quote(identity.name)}\n\temail = ${quote(identity.email)}\n`,
    "utf8",
  );
}

/**
 * Returns a cached ed25519 keypair for this worker. `slot` 0 is the primary signer;
 * slot 1 is a distinct foreign key for tests that must prove a wrong signer is rejected.
 */
export function getCachedEd25519Keypair(slot = 0): CachedKeypair {
  if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_CACHED_KEYPAIRS) {
    throw new Error(`Keypair slot must be 0..${MAX_CACHED_KEYPAIRS - 1} (got ${slot}).`);
  }
  const cached = keypairCache.get(slot);
  if (cached && fs.existsSync(cached.keyPath)) return cached;

  const keyPath = path.join(workerRoot(), `id_ed25519_fixture_${slot}`);
  if (!fs.existsSync(keyPath) || !fs.existsSync(`${keyPath}.pub`)) {
    fs.rmSync(keyPath, { force: true });
    fs.rmSync(`${keyPath}.pub`, { force: true });
    const res = runSync(
      resolveSshKeygenBin(),
      ["-q", "-t", "ed25519", "-N", "", "-C", `lognexus-fixture-${slot}`, "-f", keyPath],
      workerRoot(),
      process.env,
    );
    if (res.status !== 0) {
      throw new Error(`ssh-keygen failed (${res.status}): ${res.stderr.trim()}`);
    }
  }
  const entry: CachedKeypair = {
    keyPath,
    publicKey: fs.readFileSync(`${keyPath}.pub`, "utf8").trim(),
  };
  keypairCache.set(slot, entry);
  return entry;
}

/** Creates a tracked temp dir under the fixture root; remove with `cleanupFixtureDirs`. */
export async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(fixtureTmpRoot(), prefix));
  trackedDirs.push(dir);
  return dir;
}

/** Removes every tracked temp dir with NTFS-tolerant retries; never throws. */
export async function cleanupFixtureDirs(): Promise<void> {
  for (const dir of trackedDirs.splice(0, trackedDirs.length)) {
    await fsp.rm(dir, RM_OPTIONS).catch(() => undefined);
  }
}
