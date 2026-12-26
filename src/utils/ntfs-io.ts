import { randomBytes } from "node:crypto";
import fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const fsp = fs.promises;

export type ScopeErrorCode =
  | "NOT_A_GIT_REPO"
  | "INVALID_SCOPE_KEY"
  | "INVALID_CONTRACT_BRANCH"
  | "INVALID_CLI_ARGS"
  | "AMBIGUOUS_DETACHED_SCOPE"
  | "SCOPE_NOT_FOUND"
  | "SCOPE_STALE"
  | "SCOPE_READ_ONLY"
  | "SCOPE_UNSCOPED"
  | "SCOPE_OVERLAP_CONFLICT"
  | "SPLIT_SCOPE_ACTIVE"
  | "BRANCH_MISMATCH"
  | "NO_ACTIVE_TASK"
  | "LOCK_TIMEOUT"
  | "HOOKS_DIR_COMPROMISED"
  | "GIT_EXEC_FAILED"
  | "NOTES_SYNC_FAILED"
  | "NOTES_LEGACY_MULTILINE"
  | "NOTES_MALFORMED"
  | "REVIEW_ROLE_FORBIDDEN"
  | "REVIEW_GATE_VIOLATION"
  | "REVIEW_NONINTERACTIVE_FORBIDDEN"
  | "REVIEW_INVALID_STATE"
  | "REVIEW_VERIFICATION_FAILED";

/** Deterministic domain error for Split-Scope, NTFS, Notes, and Review Gate operations. */
export class SplitScopeError extends Error {
  public readonly code: ScopeErrorCode;

  constructor(code: ScopeErrorCode, message: string) {
    super(message);
    this.name = "SplitScopeError";
    this.code = code;
  }
}

export interface LockPayload {
  token: string;
  pid: number;
  hostname: string;
  createdAtMs: number;
  scopeKey: string;
  operation: string;
}

const NTFS_RETRYABLE_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const LOCK_STALE_TTL_MS = 30_000;
const EVICT_LOCK_TTL_MS = 10_000;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isNtfsContentionError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && NTFS_RETRYABLE_CODES.has(code);
}

/** Detects non-interactive agent or CI environments without blocking interactive human TTY sessions. */
export function isAgentOrNonInteractive(
  env: NodeJS.ProcessEnv = process.env,
  isTty = Boolean(process.stdin.isTTY),
): boolean {
  if (
    env.LOGNEXUS_NONINTERACTIVE === "1" ||
    env.CI === "true" ||
    env.CI === "1" ||
    env.CLAUDECODE ||
    env.CLAUDE_CODE_ENTRYPOINT
  ) {
    return true;
  }
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith("ANTIGRAVITY_") && typeof v === "string" && v.trim() !== "") return true;
  }
  return !isTty;
}

/** Renames a file or directory with exponential backoff + jitter against NTFS contention. */
export async function renameResilient(
  srcPath: string,
  destPath: string,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let delayMs = 10;
  while (true) {
    try {
      await fsp.rename(srcPath, destPath);
      return;
    } catch (err: unknown) {
      if (!isNtfsContentionError(err) || Date.now() >= deadline) throw err;
      await sleep(Math.min(delayMs + Math.floor(Math.random() * 15), 200));
      delayMs = Math.min(delayMs * 2, 200);
    }
  }
}

/** Writes text atomically: same-volume temp file -> fsync -> close -> resilient rename. */
export async function atomicWriteText(targetPath: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let handle: FileHandle | null = null;
  try {
    handle = await fsp.open(tmpPath, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await renameResilient(tmpPath, targetPath, 2_000);
  } finally {
    if (handle !== null) await handle.close().catch(() => undefined);
    await fsp.unlink(tmpPath).catch(() => undefined);
  }
}

export async function atomicWriteJson<T>(targetPath: string, data: T): Promise<void> {
  await atomicWriteText(targetPath, `${JSON.stringify(data, null, 2)}\n`);
}

/** Lock-free read retrying transient NTFS contention; returns null on ENOENT. */
export async function readTextResilient(filePath: string): Promise<string | null> {
  const deadline = Date.now() + 1_000;
  let delayMs = 10;
  while (true) {
    try {
      return await fsp.readFile(filePath, "utf8");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
      if (!isNtfsContentionError(err) || Date.now() >= deadline) throw err;
      await sleep(delayMs);
      delayMs = Math.min(delayMs * 2, 150);
    }
  }
}

export async function readJsonResilient<T>(filePath: string): Promise<T | null> {
  const raw = await readTextResilient(filePath);
  return raw === null ? null : (JSON.parse(raw) as T);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  const duration = Math.max(1, Math.trunc(ms));
  Atomics.wait(SLEEP_ARRAY, 0, 0, duration);
}

function readJsonSync<T>(filePath: string): T | null {
  const deadline = Date.now() + 1_000;
  let delayMs = 10;
  while (true) {
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      return JSON.parse(raw) as T;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
      if (!isNtfsContentionError(err) || Date.now() >= deadline) throw err;
      sleepSync(delayMs);
      delayMs = Math.min(delayMs * 2, 150);
    }
  }
}

function renameResilientSync(srcPath: string, destPath: string, timeoutMs = 2_000): void {
  const deadline = Date.now() + timeoutMs;
  let delayMs = 10;
  while (true) {
    try {
      fs.renameSync(srcPath, destPath);
      return;
    } catch (err: unknown) {
      if (!isNtfsContentionError(err) || Date.now() >= deadline) throw err;
      sleepSync(Math.min(delayMs + Math.floor(Math.random() * 15), 200));
      delayMs = Math.min(delayMs * 2, 200);
    }
  }
}

function isLockFileExpiredSync(lockPath: string, ttlMs: number): boolean {
  let raw: string | null = null;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch {
    return false;
  }
  let payload: LockPayload;
  try {
    payload = JSON.parse(raw) as LockPayload;
  } catch {
    try {
      const stat = fs.statSync(lockPath);
      return Date.now() - stat.mtimeMs > ttlMs;
    } catch {
      return false;
    }
  }
  if (typeof payload.createdAtMs !== "number" || Date.now() - payload.createdAtMs <= ttlMs) {
    return false;
  }
  return !(payload.hostname === os.hostname() && isProcessAlive(payload.pid));
}

function tryEvictStaleLockSync(lockFilePath: string): boolean {
  if (!isLockFileExpiredSync(lockFilePath, LOCK_STALE_TTL_MS)) return false;

  const evictLockPath = `${lockFilePath}.evict`;
  const myEvictToken = randomBytes(8).toString("hex");
  let evictFd: number | null = null;
  try {
    evictFd = fs.openSync(evictLockPath, "wx", 0o600);
    const payload: LockPayload = {
      token: myEvictToken,
      pid: process.pid,
      hostname: os.hostname(),
      createdAtMs: Date.now(),
      scopeKey: "evict",
      operation: "evict",
    };
    fs.writeFileSync(evictFd, `${JSON.stringify(payload)}\n`, "utf8");
    fs.fsyncSync(evictFd);
    fs.closeSync(evictFd);
    evictFd = null;
  } catch (err: unknown) {
    if (evictFd !== null) {
      try {
        fs.closeSync(evictFd);
      } catch {
        // Ignore close error.
      }
    }
    if (
      (err as NodeJS.ErrnoException | undefined)?.code === "EEXIST" &&
      isLockFileExpiredSync(evictLockPath, EVICT_LOCK_TTL_MS)
    ) {
      const staleEvict = `${evictLockPath}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
      try {
        renameResilientSync(evictLockPath, staleEvict, 500);
        fs.unlinkSync(staleEvict);
      } catch {
        // Another waiter rotated the expired evict lock.
      }
    }
    return false;
  }

  try {
    if (!isLockFileExpiredSync(lockFilePath, LOCK_STALE_TTL_MS)) return false;
    const graveyardPath = `${lockFilePath}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
    renameResilientSync(lockFilePath, graveyardPath, 500);
    try {
      fs.unlinkSync(graveyardPath);
    } catch {
      // Ignore cleanup failure.
    }
    return true;
  } catch {
    return false;
  } finally {
    try {
      const current = readJsonSync<LockPayload>(evictLockPath);
      if (current?.token === myEvictToken) {
        fs.unlinkSync(evictLockPath);
      }
    } catch {
      // Ignore release cleanup error.
    }
  }
}

async function isLockFileExpired(lockPath: string, ttlMs: number): Promise<boolean> {
  const raw = await readTextResilient(lockPath);
  if (raw === null) return false;
  let payload: LockPayload;
  try {
    payload = JSON.parse(raw) as LockPayload;
  } catch {
    const stat = await fsp.stat(lockPath).catch(() => null);
    return Boolean(stat && Date.now() - stat.mtimeMs > ttlMs);
  }
  if (typeof payload.createdAtMs !== "number" || Date.now() - payload.createdAtMs <= ttlMs) {
    return false;
  }
  return !(payload.hostname === os.hostname() && isProcessAlive(payload.pid));
}

async function evictExpiredEvictLock(evictLockPath: string): Promise<void> {
  if (!(await isLockFileExpired(evictLockPath, EVICT_LOCK_TTL_MS))) return;
  const staleEvict = `${evictLockPath}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    await renameResilient(evictLockPath, staleEvict, 500);
    await fsp.unlink(staleEvict).catch(() => undefined);
  } catch {
    // Another waiter already rotated the expired evict lock.
  }
}

async function tryEvictStaleLock(lockFilePath: string): Promise<boolean> {
  if (!(await isLockFileExpired(lockFilePath, LOCK_STALE_TTL_MS))) return false;

  const evictLockPath = `${lockFilePath}.evict`;
  const myEvictToken = randomBytes(8).toString("hex");
  let evictHandle: FileHandle | null = null;
  try {
    evictHandle = await fsp.open(evictLockPath, "wx", 0o600);
    const payload: LockPayload = {
      token: myEvictToken,
      pid: process.pid,
      hostname: os.hostname(),
      createdAtMs: Date.now(),
      scopeKey: "evict",
      operation: "evict",
    };
    await evictHandle.writeFile(`${JSON.stringify(payload)}\n`, "utf8");
    await evictHandle.sync();
    await evictHandle.close();
    evictHandle = null;
  } catch (err: unknown) {
    if (evictHandle !== null) await evictHandle.close().catch(() => undefined);
    if ((err as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
      await evictExpiredEvictLock(evictLockPath);
    }
    return false;
  }

  try {
    if (!(await isLockFileExpired(lockFilePath, LOCK_STALE_TTL_MS))) return false;
    const graveyardPath = `${lockFilePath}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
    await renameResilient(lockFilePath, graveyardPath, 500);
    await fsp.unlink(graveyardPath).catch(() => undefined);
    return true;
  } catch {
    return false;
  } finally {
    const current = await readJsonResilient<LockPayload>(evictLockPath).catch(() => null);
    if (current?.token === myEvictToken) {
      await fsp.unlink(evictLockPath).catch(() => undefined);
    }
  }
}

/** Acquires an exclusive `wx` lockfile with serialized stale eviction and token-verified release. */
export async function withScopeLock<T>(
  lockFilePath: string,
  scopeKey: string,
  operation: string,
  fn: () => Promise<T>,
  timeoutMs = 5_000,
): Promise<T> {
  await fsp.mkdir(path.dirname(lockFilePath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const myToken = randomBytes(8).toString("hex");
  let delayMs = 20;
  let acquired = false;

  while (Date.now() < deadline) {
    let handle: FileHandle | null = null;
    try {
      handle = await fsp.open(lockFilePath, "wx", 0o600);
      const payload: LockPayload = {
        token: myToken,
        pid: process.pid,
        hostname: os.hostname(),
        createdAtMs: Date.now(),
        scopeKey,
        operation,
      };
      await handle.writeFile(`${JSON.stringify(payload)}\n`, "utf8");
      await handle.sync();
      await handle.close();
      handle = null;
      acquired = true;
      break;
    } catch (err: unknown) {
      if (handle !== null) await handle.close().catch(() => undefined);
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST" && !isNtfsContentionError(err)) throw err;
      if (await tryEvictStaleLock(lockFilePath)) continue;
      await sleep(Math.min(delayMs + Math.floor(Math.random() * 20), 250));
      delayMs = Math.min(delayMs * 1.8, 250);
    }
  }

  if (!acquired) {
    throw new SplitScopeError(
      "LOCK_TIMEOUT",
      `Lock timeout for "${scopeKey}" after ${timeoutMs}ms (${lockFilePath}).`,
    );
  }
  try {
    return await fn();
  } finally {
    const current = await readJsonResilient<LockPayload>(lockFilePath).catch(() => null);
    if (current?.token === myToken) {
      await fsp.unlink(lockFilePath).catch(() => undefined);
    }
  }
}

/** Synchronous exclusive `wx` lockfile wrapper matching `withScopeLock` for sync callers. */
export function withScopeLockSync<T>(
  lockFilePath: string,
  scopeKey: string,
  operation: string,
  fn: () => T,
  timeoutMs = 5_000,
): T {
  fs.mkdirSync(path.dirname(lockFilePath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const myToken = randomBytes(8).toString("hex");
  let delayMs = 20;
  let acquired = false;

  while (Date.now() < deadline) {
    let fd: number | null = null;
    try {
      fd = fs.openSync(lockFilePath, "wx", 0o600);
      const payload: LockPayload = {
        token: myToken,
        pid: process.pid,
        hostname: os.hostname(),
        createdAtMs: Date.now(),
        scopeKey,
        operation,
      };
      fs.writeFileSync(fd, `${JSON.stringify(payload)}\n`, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      acquired = true;
      break;
    } catch (err: unknown) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error.
        }
      }
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST" && !isNtfsContentionError(err)) throw err;
      if (tryEvictStaleLockSync(lockFilePath)) continue;
      sleepSync(Math.min(delayMs + Math.floor(Math.random() * 20), 250));
      delayMs = Math.min(delayMs * 1.8, 250);
    }
  }

  if (!acquired) {
    throw new SplitScopeError(
      "LOCK_TIMEOUT",
      `Lock timeout for "${scopeKey}" after ${timeoutMs}ms (${lockFilePath}).`,
    );
  }
  try {
    return fn();
  } finally {
    try {
      const current = readJsonSync<LockPayload>(lockFilePath);
      if (current?.token === myToken) {
        fs.unlinkSync(lockFilePath);
      }
    } catch {
      // Ignore cleanup error.
    }
  }
}
