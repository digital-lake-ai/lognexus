import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  isInvalidPlaceholderIdentity as isAuditPlaceholderIdentity,
  parseIdentity,
} from "../audit/audit.js";
import {
  IMMUTABLE_PROTECTED_FLOOR,
  loadAuditPolicyFromGitRef,
  resolveEffectiveProtectedPatterns,
} from "../audit/policy.js";
import {
  execGitSafe,
  type GitWorkspacePaths,
  getSafeNullHooksPath,
  resolveGitWorkspace,
} from "../git/git-safe.js";
import {
  atomicWriteJson,
  isNtfsContentionError,
  type LockPayload,
  readJsonResilient,
  renameResilient,
  type ScopeErrorCode,
  SplitScopeError,
  withScopeLock,
} from "../utils/ntfs-io.js";
import type { ScopeStateV2, TaskContract } from "./upstream-adapter.js";

declare module "./upstream-adapter.js" {
  interface ScopeStateV2 {
    lastWorktreePath?: string;
  }
}

export * from "./upstream-adapter.js";
export {
  execGitSafe,
  type GitWorkspacePaths,
  getSafeNullHooksPath,
  resolveGitWorkspace,
  type ScopeErrorCode,
  SplitScopeError,
};

export type ScopeAccessMode = "READ_WRITE" | "READ_ONLY";
export type ScopeResolutionSource =
  | "explicit-flag"
  | "explicit-env"
  | "active-branch"
  | "worktree-binding"
  | "detached-contains"
  | "unscoped";

export interface WorktreeBinding {
  schemaVersion: 1;
  scopeKey: string;
  branch: string;
  pinnedSha?: string;
  boundAt: string;
  reason?: string;
}

export interface ScopedResolution {
  kind: "SCOPED";
  scopeKey: string;
  branch: string;
  source: Exclude<ScopeResolutionSource, "unscoped">;
  accessMode: ScopeAccessMode;
  isStale: boolean;
  staleReason?: string;
  pinWarning?: string;
  scopeDir: string;
  stateFilePath: string;
  handoffFilePath: string;
  lockFilePath: string;
  bindingFilePath: string;
  workspace: GitWorkspacePaths;
  state: ScopeStateV2 | null;
}

export interface UnscopedResolution {
  kind: "UNSCOPED";
  source: "unscoped";
  bindingFilePath: string;
  workspace: GitWorkspacePaths;
}

export type ScopeResolution = ScopedResolution | UnscopedResolution;

export interface ResolveScopeOptions {
  cwd?: string;
  explicitScope?: string;
  env?: NodeJS.ProcessEnv;
  extraBranchPrefixes?: readonly string[];
  baseRef?: string;
}

export interface DriftReport {
  clean: boolean;
  allowedModified: string[];
  outOfScopeFiles: string[];
  forbiddenTouched: string[];
}

export const MAX_BRANCH_LENGTH = 64;
export const LOCAL_GUARD_FILES = [
  ".claude/settings.local.json",
  ".gemini/settings.local.json",
] as const;
export const SYSTEM_PROTECTED_PATTERNS = IMMUTABLE_PROTECTED_FLOOR;

const SAFE_EXTRA_PREFIX_REGEX = /^[a-z][a-z0-9-]*$/;
const RESERVED_BRANCH_PREFIXES = new Set(["issue", "security", "main", "master", "head", "refs"]);
const LOCK_STALE_TTL_MS = 30_000;
const EVICT_LOCK_TTL_MS = 10_000;
const SLEEP_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_WAIT_ARRAY, 0, 0, ms);
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeExtraPrefixes(extraBranchPrefixes?: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of extraBranchPrefixes ?? []) {
    const trimmed = raw.trim();
    if (
      SAFE_EXTRA_PREFIX_REGEX.test(trimmed) &&
      !RESERVED_BRANCH_PREFIXES.has(trimmed) &&
      !seen.has(trimmed)
    ) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return normalized;
}

function resolveEffectiveExtraBranchPrefixes(
  cwd: string,
  extraBranchPrefixes?: readonly string[],
  baseRef = "main",
): string[] {
  if (extraBranchPrefixes !== undefined) {
    return normalizeExtraPrefixes(extraBranchPrefixes);
  }
  try {
    const policyAtBase = loadAuditPolicyFromGitRef(baseRef, cwd);
    return normalizeExtraPrefixes(policyAtBase.extraBranchPrefixes);
  } catch {
    return [];
  }
}

function resolveEffectiveProtectedList(
  cwd: string | undefined,
  protectedPatterns?: readonly string[],
  baseRef = "main",
): string[] {
  if (protectedPatterns !== undefined) {
    return resolveEffectiveProtectedPatterns(null, protectedPatterns);
  }
  if (!cwd) {
    return [...IMMUTABLE_PROTECTED_FLOOR];
  }
  try {
    const policyAtBase = loadAuditPolicyFromGitRef(baseRef, cwd);
    return resolveEffectiveProtectedPatterns(policyAtBase);
  } catch {
    return [...IMMUTABLE_PROTECTED_FLOOR];
  }
}

export const LOGNEXUS_SCRATCH_BRANCH_REGEX = /^lognexus\/[A-Za-z0-9._/-]+$/;

export interface GitWorktreeEntry {
  worktreePath: string;
  headSha: string | null;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  prunable: boolean;
}

function buildStrictBranchRegex(extraBranchPrefixes?: readonly string[]): RegExp {
  const extras = normalizeExtraPrefixes(extraBranchPrefixes);
  const builtin = "(?:issue|security)\\/(?:[0-9]+|[a-z][a-z0-9]*-[0-9]+)-[a-z0-9]+(?:-[a-z0-9]+)*";
  if (extras.length === 0) {
    return new RegExp(`^${builtin}$`);
  }
  const extraGroup = extras.map(escapeRegexLiteral).join("|");
  return new RegExp(`^(?:${builtin}|(?:${extraGroup})\\/[a-z0-9]+(?:-[a-z0-9]+)*)$`);
}

function buildStrictScopeKeyRegex(extraBranchPrefixes?: readonly string[]): RegExp {
  const extras = normalizeExtraPrefixes(extraBranchPrefixes);
  const builtin = "(?:issue|security)__(?:[0-9]+|[a-z][a-z0-9]*-[0-9]+)-[a-z0-9]+(?:-[a-z0-9]+)*";
  if (extras.length === 0) {
    return new RegExp(`^${builtin}$`);
  }
  const extraGroup = extras.map(escapeRegexLiteral).join("|");
  return new RegExp(`^(?:${builtin}|(?:${extraGroup})__[a-z0-9]+(?:-[a-z0-9]+)*)$`);
}

function buildLooseContractPrefixRegex(extraBranchPrefixes?: readonly string[]): RegExp {
  const extras = normalizeExtraPrefixes(extraBranchPrefixes);
  if (extras.length === 0) {
    return /^(issue|security)\//i;
  }
  const extraGroup = extras.map(escapeRegexLiteral).join("|");
  return new RegExp(`^(?:issue|security|${extraGroup})\\/`, "i");
}

/** Computes SHA-256 hashes (or `"ABSENT"`) for critical gitignored local guard files (MINOR-R3). */
export function computeLocalGuardHashes(worktreeRoot: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const relPath of LOCAL_GUARD_FILES) {
    const absPath = path.join(worktreeRoot, relPath);
    if (!fs.existsSync(absPath)) {
      hashes[relPath] = "ABSENT";
      continue;
    }
    const bytes = fs.readFileSync(absPath);
    hashes[relPath] = createHash("sha256").update(bytes).digest("hex");
  }
  return hashes;
}

/** Validates lowercase contract branch naming (`<= 64` chars, D3 fix) and derives scope key. */
export function branchToScopeKey(branch: string, extraBranchPrefixes?: readonly string[]): string {
  const strictRegex = buildStrictBranchRegex(extraBranchPrefixes);
  if (branch.length > MAX_BRANCH_LENGTH || !strictRegex.test(branch)) {
    throw new SplitScopeError("INVALID_CONTRACT_BRANCH", `Invalid contract branch "${branch}".`);
  }
  return branch.replace("/", "__");
}

export function scopeKeyToBranch(
  scopeKey: string,
  extraBranchPrefixes?: readonly string[],
): string {
  const strictRegex = buildStrictScopeKeyRegex(extraBranchPrefixes);
  if (!strictRegex.test(scopeKey)) {
    throw new SplitScopeError("INVALID_SCOPE_KEY", `Invalid scope key "${scopeKey}".`);
  }
  const branch = scopeKey.replace("__", "/");
  if (branch.length > MAX_BRANCH_LENGTH) {
    throw new SplitScopeError(
      "INVALID_SCOPE_KEY",
      `Derived branch exceeds ${MAX_BRANCH_LENGTH} chars.`,
    );
  }
  return branch;
}

export function parseScopeIdentifier(
  input: string,
  extraBranchPrefixes?: readonly string[],
): { scopeKey: string; branch: string } {
  const trimmed = input.trim();
  return trimmed.includes("/")
    ? {
        scopeKey: branchToScopeKey(trimmed, extraBranchPrefixes),
        branch: trimmed,
      }
    : {
        scopeKey: trimmed,
        branch: scopeKeyToBranch(trimmed, extraBranchPrefixes),
      };
}

/** Compares task IDs using natural numeric ordering (`T1 < T2 < T10`) with deterministic tie-breakers (`F-3`). */
export function compareTaskIdsNatural(a: string, b: string): number {
  const tokenize = (s: string) => s.match(/(\d+|\D+)/g) ?? [s];
  const ca = tokenize(a);
  const cb = tokenize(b);
  const len = Math.min(ca.length, cb.length);
  for (let i = 0; i < len; i += 1) {
    const pa = ca[i] ?? "";
    const pb = cb[i] ?? "";
    const da = /^\d+$/.test(pa);
    const db = /^\d+$/.test(pb);
    if (da && db) {
      const diff = Number.parseInt(pa, 10) - Number.parseInt(pb, 10);
      if (diff !== 0) return diff;
      if (pa.length !== pb.length) return pa.length - pb.length;
    } else {
      const cmp = pa.toLowerCase().localeCompare(pb.toLowerCase(), "en");
      if (cmp !== 0) return cmp;
      if (pa !== pb) return pa < pb ? -1 : 1;
    }
  }
  if (ca.length !== cb.length) return ca.length - cb.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

export const ROLE_CLIENT_TOKENS = new Set([
  "orchestrator",
  "orchestration",
  "lead",
  "architect",
  "agent",
  "subagent",
  "sub",
  "role",
  "worker",
  "reviewer",
  "review",
  "gate",
  "cli",
  "ide",
  "code",
  "assist",
  "assistant",
  "ai",
  "bot",
  "master",
  "co",
  "security",
  "architecture",
  "implementation",
  "verifier",
  "swarm",
  "coordinator",
  "planner",
  "implementer",
  "author",
]);

/** Extracts the balanced parenthetical body starting at `openIdx`. */
export function extractBalancedParenthetical(value: string, openIdx: number): string {
  let depth = 0;
  for (let i = openIdx; i < value.length; i += 1) {
    const ch = value.charAt(i);
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return value.slice(openIdx + 1, i).trim();
    }
  }
  return value.slice(openIdx + 1).trim();
}

/** Tokenizes an agent identity into lowercase alphanumeric words. */
export function tokenizeIdentityAlphaNum(raw: string): string[] {
  const lower = raw.toLowerCase();
  const tokens: string[] = [];
  let start = -1;
  for (let i = 0; i < lower.length; i += 1) {
    const code = lower.charCodeAt(i);
    const isAlphaNum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (isAlphaNum) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      tokens.push(lower.slice(start, i));
      start = -1;
    }
  }
  if (start !== -1) tokens.push(lower.slice(start));
  return tokens;
}

/** Rejects blank, placeholder, template-bracket, or role-only identities via canonical audit gate. */
export function isInvalidPlaceholderIdentity(raw: string | null | undefined): boolean {
  if (!raw || raw.trim() === "") return true;
  return isAuditPlaceholderIdentity(raw);
}

/** Rejects blank, placeholder, role-only, or unresolved Gemini identities (`#115` + `B3`). */
export function isInvalidPlannedByIdentity(raw: string | null | undefined): boolean {
  if (isInvalidPlaceholderIdentity(raw)) return true;
  return Boolean(parseIdentity(raw ?? null)?.family.endsWith("/unresolved"));
}

/** Auto-advances `state.activeTask` in natural order after finishing the active task (`F-3`). */
export function advanceActiveTaskAfterFinish(
  state: ScopeStateV2,
  finishedTaskId: string,
): string | null {
  if (state.activeTask !== finishedTaskId) return state.activeTask;
  const nextPending = Object.values(state.tasks)
    .filter((t) => !t.completed && !t.completedCommitSha && t.id !== finishedTaskId)
    .sort((a, b) => compareTaskIdsNatural(a.id, b.id))[0];
  if (nextPending) {
    state.activeTask = nextPending.id;
    nextPending.startedAt = new Date().toISOString();
  } else {
    state.activeTask = null;
  }
  return state.activeTask;
}

const getBindingFilePath = (ws: GitWorkspacePaths) =>
  path.join(ws.gitDir, "lognexus-wt", "binding.json");

function getScopePaths(ws: GitWorkspacePaths, scopeKey: string) {
  const scopeDir = path.join(ws.gitCommonDir, "lognexus", "scopes", scopeKey);
  return {
    scopeDir,
    stateFilePath: path.join(scopeDir, "state.json"),
    handoffFilePath: path.join(scopeDir, "handoff.md"),
    lockFilePath: path.join(scopeDir, "state.lock"),
    bindingFilePath: getBindingFilePath(ws),
  };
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

export function atomicWriteTextSync(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    renameResilientSync(tmpPath, targetPath, 2_000);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure during cleanup.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Temp file already renamed or absent.
    }
  }
}

export function atomicWriteJsonSync<T>(targetPath: string, data: T): void {
  atomicWriteTextSync(targetPath, `${JSON.stringify(data, null, 2)}\n`);
}

function isProcessAliveSync(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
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
  return !(payload.hostname === os.hostname() && isProcessAliveSync(payload.pid));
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

const REMOVING_SCOPE_DIR_REGEX = /^.+?\.removing-.+$/;

function normalizeRealFsPath(p: string): string {
  let resolved: string;
  try {
    resolved = fs.realpathSync.native(p);
  } catch {
    resolved = path.resolve(p);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Synchronously lists scope keys in `<gitCommonDir>/lognexus/scopes/` whose `state.json`
 * has `status === "ACTIVE"`, ignoring symlinks and interrupted `*.removing-*` directories.
 */
export function listActiveScopeKeysSync(cwd: string = process.cwd()): string[] {
  let ws: GitWorkspacePaths;
  try {
    ws = resolveGitWorkspace(cwd);
  } catch {
    return [];
  }
  const scopesRoot = path.join(ws.gitCommonDir, "lognexus", "scopes");
  if (!fs.existsSync(scopesRoot)) {
    return [];
  }
  try {
    const rootStat = fs.lstatSync(scopesRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return [];
    }
    const entries = fs
      .readdirSync(scopesRoot, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name, "en"));
    const activeKeys: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (REMOVING_SCOPE_DIR_REGEX.test(entry.name)) continue;
      const statePath = path.join(scopesRoot, entry.name, "state.json");
      let state: ScopeStateV2 | null = null;
      try {
        state = readJsonSync<ScopeStateV2>(statePath);
      } catch {
        continue;
      }
      if (state !== null && state.status === "ACTIVE") {
        activeKeys.push(entry.name);
      }
    }
    return activeKeys;
  } catch {
    return [];
  }
}

/**
 * Resolves the single live (`ACTIVE`, non-stale) Split-Scope for `cwd`, or returns `null`
 * when unscoped, uninitialized, stale, archived, or ambiguous across multiple scopes.
 */
export function resolveSingleLiveScopeSync(
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
  explicitScope?: string,
): ScopedResolution | null {
  let resolved: ScopeResolution;
  try {
    resolved = resolveScopeSync({ cwd, env, explicitScope });
  } catch {
    return null;
  }
  if (
    resolved.kind !== "SCOPED" ||
    resolved.isStale ||
    resolved.state === null ||
    resolved.state.status !== "ACTIVE"
  ) {
    return null;
  }
  return resolved;
}

/**
 * Guards legacy implicit commands against active Split-Scopes only when `cwd` does not
 * resolve to a single live scope. Returns the resolved live scope when present.
 */
export function assertNotAmbiguousSplitScopeSync(
  cwd: string,
  operation: string,
  options?: { scope?: string; legacy?: boolean; env?: NodeJS.ProcessEnv },
): ScopedResolution | null {
  if (options?.legacy || options?.scope?.trim()) {
    return null;
  }
  const liveScope = resolveSingleLiveScopeSync(cwd, options?.env ?? process.env);
  if (liveScope !== null) {
    return liveScope;
  }
  const activeScopes = listActiveScopeKeysSync(cwd);
  if (activeScopes.length > 0) {
    throw new SplitScopeError(
      "SPLIT_SCOPE_ACTIVE",
      `[SPLIT_SCOPE_ACTIVE] Active Split-Scope(s) detected (${activeScopes.join(", ")}). Pass --scope <key> to target a scope or --legacy to force legacy .lognexus/state.json for ${operation}.`,
    );
  }
  return null;
}

/**
 * Detects whether `cwd` operates under Split-Scope layout rather than classic `1.6.x` `.lognexus/state.json`.
 * Non-Git directories cleanly return `false` unless `explicitScope` or `LOGNEXUS_SCOPE` is supplied.
 */
export function hasActiveSplitScopeLayout(
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
  explicitScope?: string,
): boolean {
  if ((explicitScope && explicitScope.trim().length > 0) || env.LOGNEXUS_SCOPE?.trim()) {
    return true;
  }
  let ws: GitWorkspacePaths;
  try {
    ws = resolveGitWorkspace(cwd);
  } catch {
    return false;
  }
  if (fs.existsSync(getBindingFilePath(ws))) {
    return true;
  }
  const scopesRoot = path.join(ws.gitCommonDir, "lognexus", "scopes");
  if (!fs.existsSync(scopesRoot)) {
    return false;
  }
  const classicStatePath = path.join(ws.worktreeRoot, ".lognexus", "state.json");
  if (fs.existsSync(classicStatePath)) {
    return false;
  }
  try {
    const entries = fs.readdirSync(scopesRoot, { withFileTypes: true });
    return entries.some(
      (entry) =>
        entry.isDirectory() && fs.existsSync(path.join(scopesRoot, entry.name, "state.json")),
    );
  } catch {
    return false;
  }
}

function branchExistsLocally(cwd: string, branch: string): boolean {
  return (
    execGitSafe(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
      cwd,
      allowNonZero: true,
    }).exitCode === 0
  );
}

const HEX_COMMIT_SHA_REGEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function isAncestor(cwd: string, ancestorSha: string, descendant: string): boolean {
  if (!HEX_COMMIT_SHA_REGEX.test(ancestorSha)) {
    return false;
  }
  return (
    execGitSafe(["merge-base", "--is-ancestor", ancestorSha, descendant], {
      cwd,
      allowNonZero: true,
    }).exitCode === 0
  );
}

/** Resolves the fork-point commit SHA (`git merge-base`) between `baseRefOrSha` and `branch` (or `HEAD`). */
export function resolveForkPointBaseSha(
  worktreeRoot: string,
  baseRefOrSha: string,
  branch: string,
): string {
  const rawBaseTip = execGitSafe(["rev-parse", "--verify", `${baseRefOrSha}^{commit}`], {
    cwd: worktreeRoot,
  }).stdout;
  const branchRef = `refs/heads/${branch}`;
  const branchTarget = branchExistsLocally(worktreeRoot, branch) ? branchRef : "HEAD";
  const mergeBaseRes = execGitSafe(["merge-base", rawBaseTip, branchTarget], {
    cwd: worktreeRoot,
    allowNonZero: true,
  });
  return mergeBaseRes.exitCode === 0 && HEX_COMMIT_SHA_REGEX.test(mergeBaseRes.stdout)
    ? mergeBaseRes.stdout
    : rawBaseTip;
}

/** Resolves a base branch name, full ref, or commit SHA to a verified commit OID (falling back to `origin/<branch>`). */
export function resolveBaseCommitRef(cwd: string, baseBranch = "main"): string | null {
  const trimmed = baseBranch.trim() || "main";
  const direct = execGitSafe(["rev-parse", "--verify", "--quiet", `${trimmed}^{commit}`], {
    cwd,
    allowNonZero: true,
  });
  if (direct.exitCode === 0 && direct.stdout) return direct.stdout.trim();
  if (!trimmed.startsWith("refs/")) {
    const remote = execGitSafe(
      ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${trimmed}^{commit}`],
      { cwd, allowNonZero: true },
    );
    if (remote.exitCode === 0 && remote.stdout) return remote.stdout.trim();
  }
  return null;
}

/** Lists all local branches and their current tip SHAs in a single `git for-each-ref` call. */
export function listLocalBranchTips(cwd: string): Map<string, string> {
  const res = execGitSafe(
    ["for-each-ref", "--format=%(refname:short)\t%(objectname)", "refs/heads/"],
    { cwd, allowNonZero: true },
  );
  const out = new Map<string, string>();
  if (res.exitCode !== 0 || !res.stdout) return out;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const tabIdx = line.indexOf("\t");
    if (tabIdx <= 0) continue;
    const branch = line.slice(0, tabIdx).trim();
    const sha = line.slice(tabIdx + 1).trim();
    if (branch && sha) out.set(branch, sha);
  }
  return out;
}

/** Lists all local branches whose tips are ancestors of `baseCommitSha` (`0` commits ahead) in a single `git` call. */
export function listMergedLocalBranches(cwd: string, baseCommitSha: string): Set<string> {
  const res = execGitSafe(
    ["for-each-ref", `--merged=${baseCommitSha}`, "--format=%(refname:short)", "refs/heads/"],
    { cwd, allowNonZero: true },
  );
  const out = new Set<string>();
  if (res.exitCode !== 0 || !res.stdout) return out;
  for (const line of res.stdout.split(/\r?\n/)) {
    const b = line.trim();
    if (b) out.add(b);
  }
  return out;
}

/**
 * Returns true when an active scope's branch tip has advanced past `state.baseSha` and is already an ancestor of `baseRefOrSha` (`F-1`).
 */
export function isScopeMergedIntoBase(
  ws: GitWorkspacePaths,
  state: Pick<ScopeStateV2, "baseSha" | "branch"> | null | undefined,
  tipSha: string,
  baseRefOrSha = "main",
  precomputed?: { resolvedBase?: string | null; mergedBranches?: ReadonlySet<string> },
): boolean {
  if (!state?.baseSha || !tipSha || tipSha === state.baseSha) return false;
  const resolvedBase =
    precomputed?.resolvedBase !== undefined
      ? precomputed.resolvedBase
      : resolveBaseCommitRef(ws.worktreeRoot, baseRefOrSha);
  if (!resolvedBase || tipSha === resolvedBase) return false;
  const isMerged =
    precomputed?.mergedBranches && state.branch
      ? precomputed.mergedBranches.has(state.branch)
      : isAncestor(ws.worktreeRoot, tipSha, resolvedBase);
  if (!isMerged) return false;

  // Guard against false positives when a 0-own-commit branch merely fast-forwards `main` via `git merge main` (NB3).
  if (HEX_COMMIT_SHA_REGEX.test(state.baseSha)) {
    const firstParent = execGitSafe(
      ["rev-list", "--first-parent", `${state.baseSha}..${resolvedBase}`],
      { cwd: ws.worktreeRoot, allowNonZero: true },
    );
    if (firstParent.exitCode === 0 && firstParent.stdout) {
      const mainChain = new Set(
        firstParent.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
      );
      if (mainChain.has(tipSha)) {
        return false;
      }
    }
  }
  return true;
}

function evaluateStaleness(
  ws: GitWorkspacePaths,
  state: ScopeStateV2 | null,
): { isStale: boolean; staleReason?: string } {
  if (!state) return { isStale: false };
  if (state.status === "STALE") {
    return { isStale: true, staleReason: "Scope state already marked STALE." };
  }
  if (!HEX_COMMIT_SHA_REGEX.test(state.baseSha)) {
    return {
      isStale: true,
      staleReason: "Invalid baseSha in scope state (expected 40- or 64-hex commit SHA).",
    };
  }
  const branchRef = `refs/heads/${state.branch}`;
  if (
    branchExistsLocally(ws.worktreeRoot, state.branch) &&
    !isAncestor(ws.worktreeRoot, state.baseSha, branchRef)
  ) {
    return {
      isStale: true,
      staleReason: `baseSha (${state.baseSha.slice(0, 8)}) is not an ancestor of ${branchRef}.`,
    };
  }
  return { isStale: false };
}

function findDetachedCandidateBranchesSync(
  ws: GitWorkspacePaths,
  extraPrefixes: readonly string[],
): string[] {
  if (!ws.headSha) return [];
  const strictRegex = buildStrictBranchRegex(extraPrefixes);
  const refRoots = [
    "refs/heads/issue/",
    "refs/heads/security/",
    ...extraPrefixes.map((prefix) => `refs/heads/${prefix}/`),
  ];
  const res = execGitSafe(
    ["for-each-ref", `--contains=${ws.headSha}`, "--format=%(refname:short)", ...refRoots],
    { cwd: ws.worktreeRoot },
  );
  if (!res.stdout) return [];

  const verified: string[] = [];
  for (const branch of res.stdout.split(/\r?\n/).map((line) => line.trim())) {
    if (branch.length > MAX_BRANCH_LENGTH || !strictRegex.test(branch)) continue;
    try {
      const state = readJsonSync<ScopeStateV2>(
        getScopePaths(ws, branchToScopeKey(branch, extraPrefixes)).stateFilePath,
      );
      if (!state || ws.headSha === state.baseSha) continue;
      if (isAncestor(ws.worktreeRoot, state.baseSha, ws.headSha)) verified.push(branch);
    } catch {
      // Ignore unreadable/corrupt candidate scope state.
    }
  }
  return verified;
}

function buildScopedResolutionSync(
  ws: GitWorkspacePaths,
  scopeKey: string,
  branch: string,
  source: Exclude<ScopeResolutionSource, "unscoped">,
  accessMode: ScopeAccessMode,
  pinWarning?: string,
): ScopedResolution {
  const paths = getScopePaths(ws, scopeKey);
  const state = readJsonSync<ScopeStateV2>(paths.stateFilePath);
  const { isStale, staleReason } = evaluateStaleness(ws, state);
  return {
    kind: "SCOPED",
    scopeKey,
    branch,
    source,
    accessMode: isStale ? "READ_ONLY" : accessMode,
    isStale,
    staleReason,
    ...(pinWarning ? { pinWarning } : {}),
    ...paths,
    workspace: ws,
    state,
  };
}

function unlinkQuietSync(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Already absent.
  }
}

/** Synchronous 5-level fail-closed scope resolver without in-memory caching. */
export function resolveScopeSync(options: ResolveScopeOptions = {}): ScopeResolution {
  const env = options.env ?? process.env;
  const ws = resolveGitWorkspace(options.cwd);
  const bindingFilePath = getBindingFilePath(ws);
  const extraPrefixes = resolveEffectiveExtraBranchPrefixes(
    ws.worktreeRoot,
    options.extraBranchPrefixes,
    options.baseRef ?? "main",
  );
  const loosePrefixRegex = buildLooseContractPrefixRegex(extraPrefixes);

  const rawExplicit = options.explicitScope ?? env.LOGNEXUS_SCOPE;
  if (rawExplicit && rawExplicit.trim().length > 0) {
    const { scopeKey, branch } = parseScopeIdentifier(rawExplicit, extraPrefixes);
    const source: ScopeResolutionSource = options.explicitScope ? "explicit-flag" : "explicit-env";
    return buildScopedResolutionSync(
      ws,
      scopeKey,
      branch,
      source,
      ws.currentBranch === branch ? "READ_WRITE" : "READ_ONLY",
    );
  }

  if (ws.currentBranch !== null && loosePrefixRegex.test(ws.currentBranch)) {
    let scopeKey: string;
    try {
      scopeKey = branchToScopeKey(ws.currentBranch, extraPrefixes);
    } catch (err) {
      unlinkQuietSync(bindingFilePath);
      throw err;
    }
    const binding = readJsonSync<WorktreeBinding>(bindingFilePath);
    if (binding && binding.scopeKey !== scopeKey) {
      unlinkQuietSync(bindingFilePath);
    }
    return buildScopedResolutionSync(ws, scopeKey, ws.currentBranch, "active-branch", "READ_WRITE");
  }

  const binding = readJsonSync<WorktreeBinding>(bindingFilePath);
  if (binding) {
    try {
      const { scopeKey, branch } = parseScopeIdentifier(binding.scopeKey, extraPrefixes);
      if (branchExistsLocally(ws.worktreeRoot, branch)) {
        const pinWarning =
          binding.pinnedSha &&
          ws.currentBranch === null &&
          ws.headSha &&
          ws.headSha !== binding.pinnedSha
            ? `Pinned SHA (${binding.pinnedSha.slice(0, 8)}) differs from HEAD (${ws.headSha.slice(0, 8)}).`
            : undefined;
        return buildScopedResolutionSync(
          ws,
          scopeKey,
          branch,
          "worktree-binding",
          "READ_ONLY",
          pinWarning,
        );
      }
    } catch {
      // Stale or invalid binding format is pruned below.
    }
    unlinkQuietSync(bindingFilePath);
  }

  if (ws.currentBranch === null && ws.headSha !== null) {
    const matches = findDetachedCandidateBranchesSync(ws, extraPrefixes);
    if (matches.length === 1) {
      const matchedBranch = matches[0];
      if (matchedBranch) {
        return buildScopedResolutionSync(
          ws,
          branchToScopeKey(matchedBranch, extraPrefixes),
          matchedBranch,
          "detached-contains",
          "READ_ONLY",
        );
      }
    }
    if (matches.length > 1) {
      throw new SplitScopeError(
        "AMBIGUOUS_DETACHED_SCOPE",
        `Detached HEAD matches multiple scopes (${matches.join(", ")}).`,
      );
    }
  }

  return { kind: "UNSCOPED", source: "unscoped", bindingFilePath, workspace: ws };
}

/** Resolves active scope via the 5-level fail-closed cascade without in-memory caching. */
export async function resolveScope(options: ResolveScopeOptions = {}): Promise<ScopeResolution> {
  return resolveScopeSync(options);
}

/** Resolves the active scope contract state or throws `SCOPE_UNSCOPED` when unscoped or uninitialized. */
export function inspectScopeContractSync(options: ResolveScopeOptions = {}): ScopeStateV2 {
  const resolved = resolveScopeSync(options);
  if (resolved.kind !== "SCOPED" || !resolved.state) {
    throw new SplitScopeError(
      "SCOPE_UNSCOPED",
      resolved.kind === "SCOPED"
        ? `Scope "${resolved.scopeKey}" has no initialized contract state.`
        : "No active scope found.",
    );
  }
  return resolved.state;
}

/** Async wrapper for `inspectScopeContractSync`. */
export async function inspectScopeContract(
  options: ResolveScopeOptions = {},
): Promise<ScopeStateV2> {
  return inspectScopeContractSync(options);
}

export async function initializeScopeState(params: {
  cwd?: string;
  branch: string;
  baseRefOrSha: string;
  linkedIssueId?: number;
  plannedBy?: string;
  extraBranchPrefixes?: readonly string[];
  baseRef?: string;
}): Promise<ScopedResolution> {
  const rawPlannedBy = params.plannedBy !== undefined ? params.plannedBy.trim() : undefined;
  if (params.plannedBy !== undefined && isInvalidPlannedByIdentity(rawPlannedBy)) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      `Invalid Planned-by identity "${params.plannedBy}".`,
    );
  }
  const ws = resolveGitWorkspace(params.cwd);
  const extraPrefixes = resolveEffectiveExtraBranchPrefixes(
    ws.worktreeRoot,
    params.extraBranchPrefixes,
    params.baseRef ?? "main",
  );
  const scopeKey = branchToScopeKey(params.branch, extraPrefixes);
  const baseSha = resolveForkPointBaseSha(ws.worktreeRoot, params.baseRefOrSha, params.branch);
  const paths = getScopePaths(ws, scopeKey);

  await withScopeLock(paths.lockFilePath, scopeKey, "init-scope", async () => {
    const existing = await readJsonResilient<ScopeStateV2>(paths.stateFilePath);
    if (existing && evaluateStaleness(ws, existing).isStale) {
      throw new SplitScopeError(
        "SCOPE_STALE",
        `Scope "${scopeKey}" has a STALE prior contract. Run scope reset.`,
      );
    }
    const now = new Date().toISOString();
    const linkedIssueId = params.linkedIssueId ?? existing?.linkedIssueId;
    const plannedBy = rawPlannedBy ?? existing?.plannedBy;
    const lastWorktreePath = ws.isLinkedWorktree ? ws.worktreeRoot : existing?.lastWorktreePath;
    const guardHashes = existing?.guardHashes ?? computeLocalGuardHashes(ws.worktreeRoot);
    await atomicWriteJson(paths.stateFilePath, {
      schemaVersion: 2,
      scopeKey,
      branch: params.branch,
      baseSha,
      ...(linkedIssueId !== undefined ? { linkedIssueId } : {}),
      ...(plannedBy !== undefined ? { plannedBy } : {}),
      ...(lastWorktreePath !== undefined ? { lastWorktreePath } : {}),
      guardHashes,
      status: "ACTIVE",
      activeTask: null,
      tasks: existing?.tasks ?? {},
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    } satisfies ScopeStateV2);
  });

  const resolved = await resolveScope({
    cwd: params.cwd,
    explicitScope: scopeKey,
    extraBranchPrefixes: extraPrefixes,
    baseRef: params.baseRef,
  });
  if (resolved.kind !== "SCOPED") {
    throw new SplitScopeError("SCOPE_NOT_FOUND", `Failed to resolve "${scopeKey}".`);
  }
  return resolved;
}

export function mutateScopeStateSync(
  resolution: ScopedResolution,
  operation: string,
  mutator: (current: ScopeStateV2) => ScopeStateV2,
): ScopeStateV2 {
  if (resolution.isStale) {
    throw new SplitScopeError("SCOPE_STALE", `Scope "${resolution.scopeKey}" is STALE.`);
  }
  return withScopeLockSync(resolution.lockFilePath, resolution.scopeKey, operation, () => {
    const fresh = readJsonSync<ScopeStateV2>(resolution.stateFilePath);
    if (!fresh) {
      throw new SplitScopeError(
        "SCOPE_NOT_FOUND",
        `Missing state.json for "${resolution.scopeKey}".`,
      );
    }
    const staleness = evaluateStaleness(resolution.workspace, fresh);
    if (staleness.isStale) {
      fresh.status = "STALE";
      fresh.updatedAt = new Date().toISOString();
      atomicWriteJsonSync(resolution.stateFilePath, fresh);
      throw new SplitScopeError(
        "SCOPE_STALE",
        `Scope "${resolution.scopeKey}" marked STALE (${staleness.staleReason}).`,
      );
    }
    const updated = mutator(structuredClone(fresh));
    updated.updatedAt = new Date().toISOString();
    atomicWriteJsonSync(resolution.stateFilePath, updated);
    return updated;
  });
}

export async function mutateScopeState(
  resolution: ScopedResolution,
  operation: string,
  mutator: (current: ScopeStateV2) => ScopeStateV2 | Promise<ScopeStateV2>,
): Promise<ScopeStateV2> {
  if (resolution.isStale) {
    throw new SplitScopeError("SCOPE_STALE", `Scope "${resolution.scopeKey}" is STALE.`);
  }
  return withScopeLock(resolution.lockFilePath, resolution.scopeKey, operation, async () => {
    const fresh = await readJsonResilient<ScopeStateV2>(resolution.stateFilePath);
    if (!fresh) {
      throw new SplitScopeError(
        "SCOPE_NOT_FOUND",
        `Missing state.json for "${resolution.scopeKey}".`,
      );
    }
    const staleness = evaluateStaleness(resolution.workspace, fresh);
    if (staleness.isStale) {
      fresh.status = "STALE";
      fresh.updatedAt = new Date().toISOString();
      await atomicWriteJson(resolution.stateFilePath, fresh);
      throw new SplitScopeError(
        "SCOPE_STALE",
        `Scope "${resolution.scopeKey}" marked STALE (${staleness.staleReason}).`,
      );
    }
    const updated = await mutator(structuredClone(fresh));
    updated.updatedAt = new Date().toISOString();
    await atomicWriteJson(resolution.stateFilePath, updated);
    return updated;
  });
}

export type DisjointMode = "off" | "warn" | "strict";

export interface SetOrQueueTaskParams {
  cwd?: string;
  explicitScope?: string;
  taskId: string;
  title?: string;
  allowedFiles?: string[];
  forbiddenFiles?: string[];
  decisionBudget?: TaskContract["decisionBudget"];
  verificationCmd?: string;
  plannedBy?: string;
  assignee?: string;
  isolation?: TaskContract["isolation"];
  swarmWorkers?: number;
  swarmPosts?: number;
  queue?: boolean;
  disjointMode?: DisjointMode;
  extraBranchPrefixes?: readonly string[];
  baseRef?: string;
}

/** Registers or updates a task contract inside `scope` (`F-3` queue preserves activeTask/startedAt). */
export function setOrQueueScopeTask(params: SetOrQueueTaskParams): ScopeStateV2 {
  if (params.plannedBy !== undefined && isInvalidPlannedByIdentity(params.plannedBy.trim())) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      `Invalid Planned-by identity "${params.plannedBy}".`,
    );
  }
  const resolved = resolveScopeSync({
    cwd: params.cwd,
    explicitScope: params.explicitScope,
    extraBranchPrefixes: params.extraBranchPrefixes,
    baseRef: params.baseRef,
  });
  if (resolved.kind !== "SCOPED") {
    throw new SplitScopeError("SCOPE_UNSCOPED", "No active scope to set task.");
  }
  const disjointMode = params.disjointMode ?? "off";
  if (disjointMode !== "off") {
    const patternsToCheck =
      params.allowedFiles ?? resolved.state?.tasks[params.taskId]?.allowedFiles ?? [];
    if (patternsToCheck.length > 0) {
      const overlapReport = checkActiveScopeOverlapsSync({
        cwd: params.cwd,
        explicitScope: resolved.scopeKey,
        allowedFiles: patternsToCheck,
        excludeScopeKey: resolved.scopeKey,
        extraBranchPrefixes: params.extraBranchPrefixes,
        baseRef: params.baseRef,
      });
      if (overlapReport.overlaps.length > 0) {
        const summary = overlapReport.overlaps
          .map(
            (m) =>
              `${m.checkedPattern} <-> ${m.otherPattern} (${m.otherScopeKey}/${m.otherTaskId} on ${m.otherBranch})`,
          )
          .join("; ");
        if (disjointMode === "strict") {
          throw new SplitScopeError(
            "SCOPE_OVERLAP_CONFLICT",
            `Scope "${resolved.scopeKey}" task "${params.taskId}" overlaps active scopes: ${summary}.`,
          );
        }
        process.stderr.write(
          `[lognexus] WARNING: Scope "${resolved.scopeKey}" task "${params.taskId}" overlaps active scopes: ${summary}\n`,
        );
      }
    }
  }
  const trimmedPlannedBy = params.plannedBy?.trim();
  const queueMode = Boolean(params.queue);
  return mutateScopeStateSync(resolved, `task-set:${params.taskId}`, (state) => {
    const existing = state.tasks[params.taskId];
    const now = new Date().toISOString();
    state.tasks[params.taskId] = {
      id: params.taskId,
      title: params.title ?? existing?.title ?? params.taskId,
      allowedFiles: params.allowedFiles ?? existing?.allowedFiles ?? [],
      forbiddenFiles: params.forbiddenFiles ?? existing?.forbiddenFiles ?? [],
      decisionBudget: params.decisionBudget ?? existing?.decisionBudget ?? "none",
      decisionsUsed: existing?.decisionsUsed ?? 0,
      ...(existing?.completed !== undefined ? { completed: existing.completed } : {}),
      ...(existing?.completedCommitSha !== undefined
        ? { completedCommitSha: existing.completedCommitSha }
        : {}),
      ...(queueMode
        ? existing?.startedAt !== undefined
          ? { startedAt: existing.startedAt }
          : {}
        : { startedAt: existing?.startedAt ?? now }),
      ...(params.verificationCmd !== undefined
        ? { verificationCmd: params.verificationCmd }
        : existing?.verificationCmd !== undefined
          ? { verificationCmd: existing.verificationCmd }
          : {}),
      ...(params.assignee !== undefined
        ? { assignee: params.assignee }
        : existing?.assignee !== undefined
          ? { assignee: existing.assignee }
          : {}),
      ...(params.isolation !== undefined
        ? { isolation: params.isolation }
        : existing?.isolation !== undefined
          ? { isolation: existing.isolation }
          : {}),
      ...(params.swarmWorkers !== undefined
        ? { swarmWorkers: params.swarmWorkers }
        : existing?.swarmWorkers !== undefined
          ? { swarmWorkers: existing.swarmWorkers }
          : {}),
      ...(params.swarmPosts !== undefined
        ? { swarmPosts: params.swarmPosts }
        : existing?.swarmPosts !== undefined
          ? { swarmPosts: existing.swarmPosts }
          : {}),
      ...(trimmedPlannedBy !== undefined
        ? { plannedBy: trimmedPlannedBy }
        : existing?.plannedBy !== undefined
          ? { plannedBy: existing.plannedBy }
          : {}),
    };
    if (!queueMode) {
      state.activeTask = params.taskId;
    }
    return state;
  });
}

/** Activates a previously queued incomplete task without altering its contract (`F-3`). */
export function activateScopeTask(params: {
  cwd?: string;
  explicitScope?: string;
  taskId: string;
  extraBranchPrefixes?: readonly string[];
  baseRef?: string;
}): ScopeStateV2 {
  const resolved = resolveScopeSync({
    cwd: params.cwd,
    explicitScope: params.explicitScope,
    extraBranchPrefixes: params.extraBranchPrefixes,
    baseRef: params.baseRef,
  });
  if (resolved.kind !== "SCOPED") {
    throw new SplitScopeError("SCOPE_UNSCOPED", "No active scope to activate task.");
  }
  return mutateScopeStateSync(resolved, `task-activate:${params.taskId}`, (state) => {
    const target = state.tasks[params.taskId];
    if (!target) {
      throw new SplitScopeError(
        "NO_ACTIVE_TASK",
        `Task "${params.taskId}" does not exist in "${state.scopeKey}".`,
      );
    }
    if (target.completed || target.completedCommitSha) {
      throw new SplitScopeError(
        "INVALID_CLI_ARGS",
        `Task "${params.taskId}" is already completed and cannot be re-activated.`,
      );
    }
    state.activeTask = params.taskId;
    target.startedAt = target.startedAt ?? new Date().toISOString();
    return state;
  });
}

export async function bindWorktreeToScope(params: {
  cwd?: string;
  scope: string;
  pinnedSha?: string;
  reason?: string;
  extraBranchPrefixes?: readonly string[];
  baseRef?: string;
}): Promise<WorktreeBinding> {
  const ws = resolveGitWorkspace(params.cwd);
  const extraPrefixes = resolveEffectiveExtraBranchPrefixes(
    ws.worktreeRoot,
    params.extraBranchPrefixes,
    params.baseRef ?? "main",
  );
  const { scopeKey, branch } = parseScopeIdentifier(params.scope, extraPrefixes);
  const binding: WorktreeBinding = {
    schemaVersion: 1,
    scopeKey,
    branch,
    pinnedSha: params.pinnedSha,
    boundAt: new Date().toISOString(),
    reason: params.reason,
  };
  await atomicWriteJson(getBindingFilePath(ws), binding);
  if (ws.isLinkedWorktree) {
    const paths = getScopePaths(ws, scopeKey);
    if (fs.existsSync(paths.stateFilePath)) {
      await withScopeLock(paths.lockFilePath, scopeKey, "bind-worktree", async () => {
        const fresh = await readJsonResilient<ScopeStateV2>(paths.stateFilePath);
        if (!fresh || fresh.status === "ARCHIVED") return;
        if (fresh.lastWorktreePath === ws.worktreeRoot) return;
        fresh.lastWorktreePath = ws.worktreeRoot;
        fresh.updatedAt = new Date().toISOString();
        await atomicWriteJson(paths.stateFilePath, fresh);
      });
    }
  }
  return binding;
}

export async function clearWorktreeBinding(cwd?: string): Promise<void> {
  await fsp.unlink(getBindingFilePath(resolveGitWorkspace(cwd))).catch(() => undefined);
}

// D5 fix: serialized scope directory archival under NTFS-safe scope lock.
async function archiveScopeDirLocked(
  ws: GitWorkspacePaths,
  scopeKey: string,
  suffix: string,
  purge = false,
): Promise<string> {
  const paths = getScopePaths(ws, scopeKey);
  const archiveDir = path.join(ws.gitCommonDir, "lognexus", "archive", `${scopeKey}__${suffix}`);

  await withScopeLock(paths.lockFilePath, scopeKey, "archive-scope", async () => {
    if (!fs.existsSync(paths.scopeDir)) return;
    if (purge) {
      await fsp.rm(paths.scopeDir, { recursive: true, force: true });
      return;
    }
    await fsp.mkdir(path.dirname(archiveDir), { recursive: true });
    await renameResilient(paths.scopeDir, archiveDir, 2_000);
    await fsp.unlink(path.join(archiveDir, "state.lock")).catch(() => undefined);
  });

  const bindingPath = getBindingFilePath(ws);
  const binding = await readJsonResilient<WorktreeBinding>(bindingPath);
  if (binding?.scopeKey === scopeKey) {
    await fsp.unlink(bindingPath).catch(() => undefined);
  }
  return archiveDir;
}

export async function resetScope(params: {
  cwd?: string;
  scope: string;
  extraBranchPrefixes?: readonly string[];
  baseRef?: string;
}): Promise<string | null> {
  const ws = resolveGitWorkspace(params.cwd);
  const extraPrefixes = resolveEffectiveExtraBranchPrefixes(
    ws.worktreeRoot,
    params.extraBranchPrefixes,
    params.baseRef ?? "main",
  );
  const { scopeKey } = parseScopeIdentifier(params.scope, extraPrefixes);
  if (!fs.existsSync(getScopePaths(ws, scopeKey).scopeDir)) return null;
  return archiveScopeDirLocked(
    ws,
    scopeKey,
    `reset-${new Date().toISOString().replace(/[:.]/g, "-")}`,
    false,
  );
}

/** Detects tampered gitignored local guard files across main and linked worktrees (`MINOR-R3`). */
export function findTamperedLocalGuardFiles(
  ws: GitWorkspacePaths,
  guardHashes: Readonly<Record<string, string>>,
): string[] {
  const current = computeLocalGuardHashes(ws.worktreeRoot);
  const canCheckMain =
    ws.isLinkedWorktree && path.basename(ws.gitCommonDir).toLowerCase() === ".git";
  let mainHashes: Record<string, string> | undefined;
  const tampered: string[] = [];

  for (const [relPath, expectedHash] of Object.entries(guardHashes)) {
    const currentHash = current[relPath];
    if (currentHash === expectedHash) continue;

    if (
      ws.isLinkedWorktree &&
      expectedHash !== "ABSENT" &&
      currentHash === "ABSENT" &&
      canCheckMain
    ) {
      if (mainHashes === undefined) {
        mainHashes = computeLocalGuardHashes(path.dirname(ws.gitCommonDir));
      }
      if (mainHashes[relPath] === expectedHash) continue;
    }

    tampered.push(relPath);
  }

  return tampered.sort();
}

export function assertCanCommitCode(resolution: ScopeResolution): {
  scoped: ScopedResolution;
  state: ScopeStateV2;
  task: TaskContract;
} {
  if (resolution.kind === "UNSCOPED") {
    throw new SplitScopeError("SCOPE_UNSCOPED", "No active scope.");
  }
  if (resolution.isStale) {
    throw new SplitScopeError("SCOPE_STALE", `Scope "${resolution.scopeKey}" is STALE.`);
  }
  if (resolution.workspace.currentBranch !== resolution.branch) {
    throw new SplitScopeError("BRANCH_MISMATCH", `HEAD does not match "${resolution.branch}".`);
  }
  if (resolution.accessMode !== "READ_WRITE") {
    throw new SplitScopeError("SCOPE_READ_ONLY", `Scope "${resolution.scopeKey}" is READ_ONLY.`);
  }
  if (!resolution.state) {
    throw new SplitScopeError(
      "SCOPE_NOT_FOUND",
      `Missing state.json for "${resolution.scopeKey}".`,
    );
  }
  const task = resolution.state.activeTask
    ? resolution.state.tasks[resolution.state.activeTask]
    : undefined;
  if (!task) {
    throw new SplitScopeError("NO_ACTIVE_TASK", `No active task in "${resolution.scopeKey}".`);
  }

  if (resolution.state.guardHashes) {
    const tampered = findTamperedLocalGuardFiles(
      resolution.workspace,
      resolution.state.guardHashes,
    );
    if (tampered.length > 0) {
      throw new SplitScopeError(
        "SCOPE_STALE",
        `Protected local guard file "${tampered[0]}" changed unexpectedly.`,
      );
    }
  }
  return { scoped: resolution, state: resolution.state, task };
}

const MAX_BRACE_EXPANSIONS = 64;

function expandBraces(pattern: string, budget = { count: 0 }): string[] {
  const m = /\{([^{}]+)\}/.exec(pattern);
  if (!m) {
    budget.count += 1;
    if (budget.count > MAX_BRACE_EXPANSIONS) {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        `Glob pattern exceeds maximum brace expansion limit (${MAX_BRACE_EXPANSIONS}).`,
      );
    }
    return [pattern];
  }
  const prefix = pattern.slice(0, m.index);
  const suffix = pattern.slice(m.index + m[0].length);
  const body = m[1] ?? "";
  return body.split(",").flatMap((alt) => expandBraces(`${prefix}${alt}${suffix}`, budget));
}

function matchSegmentWildcard(segment: string, pattern: string): boolean {
  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < segment.length) {
    const pc = pattern.charAt(pi);
    if (pi < pattern.length && (pc === "?" || pc === segment.charAt(si))) {
      si += 1;
      pi += 1;
    } else if (pi < pattern.length && pc === "*") {
      starIdx = pi;
      matchIdx = si;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern.charAt(pi) === "*") {
    pi += 1;
  }
  return pi === pattern.length;
}

function matchesSingleGlob(repoRelPath: string, rawGlob: string, ignoreCase = false): boolean {
  const normPathRaw = repoRelPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const normGlobRaw = rawGlob.replace(/\\/g, "/").replace(/^\.\//, "");
  const normPath = ignoreCase ? normPathRaw.toLowerCase() : normPathRaw;
  const normGlob = ignoreCase ? normGlobRaw.toLowerCase() : normGlobRaw;

  if (normGlob === "") return false;
  if (normGlob.endsWith("/") && !normGlob.includes("*") && !normGlob.includes("?")) {
    return normPath.startsWith(normGlob);
  }

  const pathSegs = normPath.split("/").filter(Boolean);
  const globSegs = normGlob.split("/").filter(Boolean);
  const pLen = pathSegs.length;
  const gLen = globSegs.length;

  let prev = new Array<boolean>(pLen + 1).fill(false);
  prev[0] = true;

  for (let gi = 1; gi <= gLen; gi += 1) {
    const g = globSegs[gi - 1] ?? "";
    const curr = new Array<boolean>(pLen + 1).fill(false);
    if (g === "**") {
      curr[0] = prev[0] ?? false;
      for (let pi = 1; pi <= pLen; pi += 1) {
        curr[pi] = Boolean(curr[pi - 1] || prev[pi]);
      }
    } else {
      for (let pi = 1; pi <= pLen; pi += 1) {
        if (prev[pi - 1] && matchSegmentWildcard(pathSegs[pi - 1] ?? "", g)) {
          curr[pi] = true;
        }
      }
    }
    prev = curr;
  }

  return Boolean(prev[pLen]);
}

/** Matches a repo-relative path against glob patterns with bounded brace expansion and linear matching. */
export function matchesAnyGlob(
  repoRelPath: string,
  patterns: readonly string[],
  options: { ignoreCase?: boolean } = {},
): boolean {
  const posixPath = repoRelPath.replace(/\\/g, "/");
  const ic = Boolean(options.ignoreCase);
  return patterns.some((p) => expandBraces(p).some((e) => matchesSingleGlob(posixPath, e, ic)));
}

export interface ScopeOverlapMatch {
  otherScopeKey: string;
  otherBranch: string;
  otherTaskId: string;
  checkedPattern: string;
  otherPattern: string;
}

export interface CheckActiveScopeOverlapsParams {
  cwd?: string;
  explicitScope?: string;
  env?: NodeJS.ProcessEnv;
  allowedFiles?: readonly string[];
  excludeScopeKey?: string;
  extraBranchPrefixes?: readonly string[];
  baseRef?: string;
}

export interface CheckActiveScopeOverlapsResult {
  checkedScopeKey: string | null;
  checkedAllowedFiles: string[];
  overlaps: ScopeOverlapMatch[];
}

const OVERLAP_MAX_BRACE_EXPANSIONS = 16;

function normalizeScopePattern(raw: string): string {
  return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
}

function expandScopePatternBraces(pattern: string): string[] {
  let current = [pattern];
  while (true) {
    let expandedAny = false;
    const next: string[] = [];
    for (let idx = 0; idx < current.length; idx += 1) {
      const item = current[idx] ?? "";
      const match = /\{([^{}]+)\}/.exec(item);
      if (!match) {
        next.push(item);
        continue;
      }
      expandedAny = true;
      const prefix = item.slice(0, match.index);
      const suffix = item.slice(match.index + match[0].length);
      const alts = (match[1] ?? "").split(",");
      const remaining = current.length - 1 - idx;
      if (next.length + alts.length + remaining > OVERLAP_MAX_BRACE_EXPANSIONS) {
        next.push(`${prefix}*${suffix}`);
      } else {
        for (const alt of alts) {
          next.push(`${prefix}${alt}${suffix}`);
        }
      }
    }
    current = next;
    if (!expandedAny) break;
  }
  return current.map((p) => p.replace(/\{([^{}]+)\}/g, "*"));
}

function doGlobSegmentsOverlap(rawA: string, rawB: string): boolean {
  const a = rawA.toLowerCase();
  const b = rawB.toLowerCase();
  if (a === b) return true;
  const m = a.length;
  const n = b.length;
  const dp: boolean[][] = Array.from({ length: m + 1 }, () =>
    new Array<boolean>(n + 1).fill(false),
  );
  const row0 = dp[0];
  if (row0) row0[0] = true;

  for (let i = 0; i <= m; i += 1) {
    const row = dp[i];
    if (!row) continue;
    for (let j = 0; j <= n; j += 1) {
      if (i === 0 && j === 0) continue;
      const ca = i > 0 ? a.charAt(i - 1) : "";
      const cb = j > 0 ? b.charAt(j - 1) : "";
      let ok = false;
      if (ca === "*") {
        ok = ok || Boolean(dp[i - 1]?.[j]);
        if (j > 0) ok = ok || Boolean(row[j - 1]);
      }
      if (cb === "*") {
        ok = ok || Boolean(row[j - 1]);
        if (i > 0) ok = ok || Boolean(dp[i - 1]?.[j]);
      }
      if (i > 0 && j > 0 && ca !== "*" && cb !== "*") {
        if (ca === "?" || cb === "?" || ca === cb) {
          ok = ok || Boolean(dp[i - 1]?.[j - 1]);
        }
      }
      row[j] = ok;
    }
  }
  return Boolean(dp[m]?.[n]);
}

function collapseDoubleStars(segs: string[]): string[] {
  const out: string[] = [];
  for (const seg of segs) {
    if (seg === "**" && out[out.length - 1] === "**") continue;
    out.push(seg);
  }
  return out;
}

function doGlobPathsOverlap(normA: string, normB: string): boolean {
  const prep = (p: string) =>
    p.endsWith("/") && !p.includes("*") && !p.includes("?") ? `${p}**` : p;
  const segsA = collapseDoubleStars(prep(normA).split("/").filter(Boolean));
  const segsB = collapseDoubleStars(prep(normB).split("/").filter(Boolean));
  if (segsA.length === 0 || segsB.length === 0) return false;

  const m = segsA.length;
  const n = segsB.length;
  const dp: boolean[][] = Array.from({ length: m + 1 }, () =>
    new Array<boolean>(n + 1).fill(false),
  );
  const row0 = dp[0];
  if (row0) row0[0] = true;

  for (let i = 0; i <= m; i += 1) {
    const row = dp[i];
    if (!row) continue;
    for (let j = 0; j <= n; j += 1) {
      if (i === 0 && j === 0) continue;
      const sa = i > 0 ? (segsA[i - 1] ?? "") : "";
      const sb = j > 0 ? (segsB[j - 1] ?? "") : "";
      let ok = false;
      if (sa === "**") {
        ok = ok || Boolean(dp[i - 1]?.[j]);
        if (j > 0) ok = ok || Boolean(row[j - 1]);
      }
      if (sb === "**") {
        ok = ok || Boolean(row[j - 1]);
        if (i > 0) ok = ok || Boolean(dp[i - 1]?.[j]);
      }
      if (i > 0 && j > 0 && sa !== "**" && sb !== "**") {
        if (doGlobSegmentsOverlap(sa, sb)) {
          ok = ok || Boolean(dp[i - 1]?.[j - 1]);
        }
      }
      row[j] = ok;
    }
  }
  return Boolean(dp[m]?.[n]);
}

/** Determines whether two scope file/glob patterns can match any common repository path. */
export function doScopePatternsOverlap(a: string, b: string): boolean {
  const normA = normalizeScopePattern(a);
  const normB = normalizeScopePattern(b);
  if (!normA || !normB || normA === "." || normB === ".") return false;

  const listA = expandScopePatternBraces(normA);
  const listB = expandScopePatternBraces(normB);

  for (const pa of listA) {
    if (!pa || pa === ".") continue;
    for (const pb of listB) {
      if (!pb || pb === ".") continue;
      if (pa.toLowerCase() === pb.toLowerCase()) {
        return true;
      }
      if (
        !pa.includes("{") &&
        !pb.includes("{") &&
        (matchesAnyGlob(pa, [pb], { ignoreCase: true }) ||
          matchesAnyGlob(pb, [pa], { ignoreCase: true }))
      ) {
        return true;
      }
      if (doGlobPathsOverlap(pa, pb)) {
        return true;
      }
    }
  }
  return false;
}

/** Checks `allowedFiles` (or the current scope's active task) against all live unmerged scopes for overlaps. */
export function checkActiveScopeOverlapsSync(
  params: CheckActiveScopeOverlapsParams = {},
): CheckActiveScopeOverlapsResult {
  const resolved = resolveScopeSync({
    cwd: params.cwd,
    explicitScope: params.explicitScope,
    env: params.env,
    extraBranchPrefixes: params.extraBranchPrefixes,
    baseRef: params.baseRef,
  });

  let checkedScopeKey: string | null = null;
  let checkedAllowedFiles: string[];
  if (resolved.kind === "SCOPED") {
    checkedScopeKey = resolved.scopeKey;
    if (params.allowedFiles !== undefined) {
      checkedAllowedFiles = [...params.allowedFiles];
    } else {
      if (!resolved.state) {
        throw new SplitScopeError(
          "SCOPE_UNSCOPED",
          `Scope "${resolved.scopeKey}" has no initialized contract state.`,
        );
      }
      const activeTask = resolved.state.activeTask
        ? resolved.state.tasks[resolved.state.activeTask]
        : undefined;
      checkedAllowedFiles = activeTask ? [...activeTask.allowedFiles] : [];
    }
  } else {
    if (params.allowedFiles === undefined) {
      throw new SplitScopeError(
        "SCOPE_UNSCOPED",
        "No active scope found and no --allowed patterns were provided.",
      );
    }
    checkedAllowedFiles = [...params.allowedFiles];
  }

  if (checkedAllowedFiles.length === 0) {
    return { checkedScopeKey, checkedAllowedFiles: [], overlaps: [] };
  }

  const ws = resolved.workspace;
  const scopesRoot = path.join(ws.gitCommonDir, "lognexus", "scopes");
  if (!fs.existsSync(scopesRoot)) {
    return { checkedScopeKey, checkedAllowedFiles, overlaps: [] };
  }

  const baseRef = params.baseRef ?? "main";
  const extraPrefixes = resolveEffectiveExtraBranchPrefixes(
    ws.worktreeRoot,
    params.extraBranchPrefixes,
    baseRef,
  );
  const strictKeyRegex = buildStrictScopeKeyRegex(extraPrefixes);
  const entries = fs
    .readdirSync(scopesRoot, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
  const branchTips = listLocalBranchTips(ws.worktreeRoot);
  const resolvedBase = resolveBaseCommitRef(ws.worktreeRoot, baseRef);
  const mergedBranches = resolvedBase
    ? listMergedLocalBranches(ws.worktreeRoot, resolvedBase)
    : new Set<string>();
  const overlaps: ScopeOverlapMatch[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !strictKeyRegex.test(entry.name)) continue;
    if (entry.name === checkedScopeKey || entry.name === params.excludeScopeKey) continue;

    let state: ScopeStateV2 | null = null;
    try {
      state = readJsonSync<ScopeStateV2>(path.join(scopesRoot, entry.name, "state.json"));
    } catch {
      continue;
    }
    if (!state) continue;
    if (state.scopeKey === checkedScopeKey || state.scopeKey === params.excludeScopeKey) continue;
    if (state.status === "ARCHIVED") continue;

    const tasks = Object.values(state.tasks).sort((a, b) => compareTaskIdsNatural(a.id, b.id));
    const isStarted =
      state.activeTask !== null ||
      tasks.some((t) => Boolean(t.startedAt || t.completed || t.completedCommitSha));
    if (!isStarted) continue;

    const tipSha = branchTips.get(state.branch);
    if (
      tipSha &&
      isScopeMergedIntoBase(ws, state, tipSha, baseRef, { resolvedBase, mergedBranches })
    ) {
      continue;
    }

    for (const task of tasks) {
      for (const checkedPattern of checkedAllowedFiles) {
        for (const otherPattern of task.allowedFiles) {
          if (doScopePatternsOverlap(checkedPattern, otherPattern)) {
            overlaps.push({
              otherScopeKey: state.scopeKey,
              otherBranch: state.branch,
              otherTaskId: task.id,
              checkedPattern,
              otherPattern,
            });
          }
        }
      }
    }
  }

  return { checkedScopeKey, checkedAllowedFiles, overlaps };
}

/** Async wrapper for `checkActiveScopeOverlapsSync`. */
export async function checkActiveScopeOverlaps(
  params: CheckActiveScopeOverlapsParams = {},
): Promise<CheckActiveScopeOverlapsResult> {
  return checkActiveScopeOverlapsSync(params);
}

/** Validates a full Git object ID (40-hex SHA-1 or 64-hex SHA-256) to prevent prefix brute-forcing. */
export function isValidFullBlobOid(oid: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(oid.trim());
}

/** Validates either a full blob OID (40/64 hex) or the explicit `"DELETED"` sentinel. */
export function isValidRatifiedValue(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.toUpperCase() === "DELETED" || isValidFullBlobOid(trimmed);
}

// D4 + MINOR-R2: exact full-OID match on HEAD blob (or verified absence for "DELETED").
function isRatifiedBlobMatch(
  ws: GitWorkspacePaths,
  headSha: string,
  filePath: string,
  ratifiedBlobs: Readonly<Record<string, string>>,
): boolean {
  const rawExpected = ratifiedBlobs[filePath]?.trim();
  if (!rawExpected) return false;
  if (rawExpected.toUpperCase() === "DELETED") {
    const existsRes = execGitSafe(["rev-parse", "--verify", "--quiet", `${headSha}:${filePath}`], {
      cwd: ws.worktreeRoot,
      allowNonZero: true,
    });
    return existsRes.exitCode !== 0;
  }
  const expectedOid = rawExpected.toLowerCase();
  if (!isValidFullBlobOid(expectedOid)) return false;
  const blobRes = execGitSafe(["rev-parse", "--verify", `${headSha}:${filePath}`], {
    cwd: ws.worktreeRoot,
    allowNonZero: true,
  });
  return blobRes.exitCode === 0 && blobRes.stdout.trim().toLowerCase() === expectedOid;
}

function classifyTouchedPaths(
  touched: Set<string>,
  task: Pick<TaskContract, "allowedFiles" | "forbiddenFiles">,
  options: {
    ws?: GitWorkspacePaths;
    headSha?: string;
    ratifiedBlobs?: Readonly<Record<string, string>>;
    protectedPatterns?: readonly string[];
    baseRef?: string;
  } = {},
): DriftReport {
  const protectedList = resolveEffectiveProtectedList(
    options.ws?.worktreeRoot,
    options.protectedPatterns,
    options.baseRef ?? "main",
  );
  const effectiveForbidden = [...protectedList, ...task.forbiddenFiles];
  const allowedModified: string[] = [];
  const outOfScopeFiles: string[] = [];
  const forbiddenTouched: string[] = [];

  for (const file of touched) {
    const isProtectedSystem = matchesAnyGlob(file, protectedList, { ignoreCase: true });
    const hasCanonicalProtectedCase = matchesAnyGlob(file, protectedList, { ignoreCase: false });
    if (
      isProtectedSystem &&
      hasCanonicalProtectedCase &&
      options.ws &&
      options.headSha &&
      options.ratifiedBlobs &&
      isRatifiedBlobMatch(options.ws, options.headSha, file, options.ratifiedBlobs)
    ) {
      allowedModified.push(file);
      continue;
    }
    if (matchesAnyGlob(file, effectiveForbidden, { ignoreCase: true })) {
      forbiddenTouched.push(file);
    } else if (matchesAnyGlob(file, task.allowedFiles)) {
      allowedModified.push(file);
    } else {
      outOfScopeFiles.push(file);
    }
  }

  return {
    clean: outOfScopeFiles.length === 0 && forbiddenTouched.length === 0,
    allowedModified: allowedModified.sort(),
    outOfScopeFiles: outOfScopeFiles.sort(),
    forbiddenTouched: forbiddenTouched.sort(),
  };
}

/** Evaluates `git status --porcelain=v1 -z -uall` plus local guard hashes (D4 + MINOR-R3). */
export function detectWorkingTreeDrift(
  ws: GitWorkspacePaths,
  task: Pick<TaskContract, "allowedFiles" | "forbiddenFiles">,
  options: {
    guardHashes?: Readonly<Record<string, string>>;
    protectedPatterns?: readonly string[];
    baseRef?: string;
  } = {},
): DriftReport {
  const res = execGitSafe(["status", "--porcelain=v1", "-z", "-uall"], {
    cwd: ws.worktreeRoot,
    trimOutput: false,
  });
  const tokens = res.stdout.split("\0");
  const touched = new Set<string>();

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    touched.add(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C" || entry[1] === "R" || entry[1] === "C") {
      const next = tokens[i + 1];
      if (next) {
        touched.add(next);
        i += 1;
      }
    }
  }

  const report = classifyTouchedPaths(touched, task, {
    ws,
    protectedPatterns: options.protectedPatterns,
    baseRef: options.baseRef,
  });
  if (options.guardHashes) {
    for (const relPath of findTamperedLocalGuardFiles(ws, options.guardHashes)) {
      if (!report.forbiddenTouched.includes(relPath)) {
        report.forbiddenTouched.push(relPath);
      }
    }
    report.forbiddenTouched.sort();
    report.clean = report.outOfScopeFiles.length === 0 && report.forbiddenTouched.length === 0;
  }
  return report;
}

/** Evaluates committed history `mergeBase..head` via `diff-tree -r -M -z` (D4 + MINOR-R1 + MINOR-R2). */
export function detectBranchRangeDrift(
  ws: GitWorkspacePaths,
  baseRefOrSha: string,
  headRefOrSha: string,
  task: Pick<TaskContract, "allowedFiles" | "forbiddenFiles">,
  options: {
    ratifiedBlobs?: Readonly<Record<string, string>>;
    protectedPatterns?: readonly string[];
  } = {},
): DriftReport {
  const baseSha = execGitSafe(["rev-parse", "--verify", `${baseRefOrSha}^{commit}`], {
    cwd: ws.worktreeRoot,
  }).stdout;
  const headSha = execGitSafe(["rev-parse", "--verify", `${headRefOrSha}^{commit}`], {
    cwd: ws.worktreeRoot,
  }).stdout;
  const mergeBase = execGitSafe(["merge-base", baseSha, headSha], {
    cwd: ws.worktreeRoot,
  }).stdout;
  const touched = new Set<string>();
  if (mergeBase === headSha) {
    return classifyTouchedPaths(touched, task, {
      ws,
      protectedPatterns: options.protectedPatterns,
      baseRef: baseSha,
    });
  }

  const res = execGitSafe(["diff-tree", "--no-commit-id", "-r", "-M", "-z", mergeBase, headSha], {
    cwd: ws.worktreeRoot,
    trimOutput: false,
  });
  const tokens = res.stdout.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const meta = tokens[i];
    if (!meta?.startsWith(":")) continue;
    const status = meta.trim().split(/\s+/).pop() ?? "";
    const p1 = tokens[i + 1];
    i += 1;
    if (p1) touched.add(p1);
    if (status.startsWith("R") || status.startsWith("C")) {
      const p2 = tokens[i + 1];
      if (p2) {
        touched.add(p2);
        i += 1;
      }
    }
  }

  return classifyTouchedPaths(touched, task, {
    ws,
    headSha,
    ratifiedBlobs: options.ratifiedBlobs,
    protectedPatterns: options.protectedPatterns,
    baseRef: baseSha,
  });
}

export interface RatifiableBlobEntry {
  path: string;
  oid: string;
  change: "A" | "M" | "D";
}

export interface BranchRatifiableBlobsResult {
  ratifiedBlobs: Record<string, string>;
  entries: RatifiableBlobEntry[];
  omittedCaseVariants: string[];
}

/** Computes canonical `<path>=<fullOid|DELETED>` ratifications for protected paths modified in `baseRef..tipSha`. */
export function computeBranchRatifiableBlobs(
  ws: GitWorkspacePaths,
  baseRef: string,
  tipSha: string,
): BranchRatifiableBlobsResult {
  const baseSha = execGitSafe(["rev-parse", "--verify", `${baseRef}^{commit}`], {
    cwd: ws.worktreeRoot,
  }).stdout;
  const resolvedTipSha = execGitSafe(["rev-parse", "--verify", `${tipSha}^{commit}`], {
    cwd: ws.worktreeRoot,
  }).stdout;
  const policyAtBase = loadAuditPolicyFromGitRef(baseSha, ws.worktreeRoot);
  if (!policyAtBase.valid) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `Invalid .lognexus/policy.json at base "${baseRef}": ${policyAtBase.errors.join("; ")}`,
    );
  }
  const protectedPatterns = resolveEffectiveProtectedPatterns(policyAtBase);
  const initial = detectBranchRangeDrift(
    ws,
    baseSha,
    resolvedTipSha,
    { allowedFiles: ["**/*"], forbiddenFiles: [] },
    { protectedPatterns },
  );

  const ratifiedBlobs: Record<string, string> = {};
  const entries: RatifiableBlobEntry[] = [];
  const omittedCaseVariants: string[] = [];

  for (const relPath of initial.forbiddenTouched) {
    const isCanonicalMatch = matchesAnyGlob(relPath, protectedPatterns, { ignoreCase: false });
    const isCaseVariantOnly =
      matchesAnyGlob(relPath, protectedPatterns, { ignoreCase: true }) && !isCanonicalMatch;
    if (
      isCaseVariantOnly &&
      !matchesAnyGlob(relPath, SYSTEM_PROTECTED_PATTERNS, { ignoreCase: false })
    ) {
      omittedCaseVariants.push(relPath);
      continue;
    }
    const baseBlob = execGitSafe(["rev-parse", "--verify", "--quiet", `${baseSha}:${relPath}`], {
      cwd: ws.worktreeRoot,
      allowNonZero: true,
    });
    const headBlob = execGitSafe(
      ["rev-parse", "--verify", "--quiet", `${resolvedTipSha}:${relPath}`],
      {
        cwd: ws.worktreeRoot,
        allowNonZero: true,
      },
    );
    const oid = headBlob.exitCode === 0 ? headBlob.stdout.trim().toLowerCase() : "DELETED";
    const change: "A" | "M" | "D" = oid === "DELETED" ? "D" : baseBlob.exitCode === 0 ? "M" : "A";
    ratifiedBlobs[relPath] = oid;
    entries.push({ path: relPath, oid, change });
  }

  return { ratifiedBlobs, entries, omittedCaseVariants };
}

/** Resolves allowed contract & residual branch prefixes (`issue`, `security`, plus policy `extraBranchPrefixes`). */
export function resolveResidualBranchPrefixes(
  cwd: string,
  extraBranchPrefixes?: readonly string[],
  baseRef = "main",
): string[] {
  const extras = resolveEffectiveExtraBranchPrefixes(cwd, extraBranchPrefixes, baseRef);
  return ["issue", "security", ...extras];
}

/** Matches residual `lognexus/*` scratch branches as well as `issue/*`, `security/*`, and policy `<prefix>/*`. */
export function isResidualBranchName(branch: string, allowedPrefixes: readonly string[]): boolean {
  if (LOGNEXUS_SCRATCH_BRANCH_REGEX.test(branch)) return true;
  const slashIdx = branch.indexOf("/");
  if (slashIdx <= 0) return false;
  return allowedPrefixes.includes(branch.slice(0, slashIdx).toLowerCase());
}

/** Prunes stale missing worktree entries before inspecting live worktrees. */
export function pruneGitWorktrees(cwd: string): void {
  execGitSafe(["worktree", "prune"], {
    cwd,
    allowNonZero: true,
  });
}

/** Lists Git worktrees via `git worktree list --porcelain` (pruning stale entries first by default). */
export function listGitWorktrees(
  ws: GitWorkspacePaths,
  options: { prune?: boolean } = {},
): GitWorktreeEntry[] {
  if (options.prune !== false) {
    pruneGitWorktrees(ws.worktreeRoot);
  }
  const res = execGitSafe(["worktree", "list", "--porcelain"], {
    cwd: ws.worktreeRoot,
    allowNonZero: true,
  });
  if (res.exitCode !== 0 || !res.stdout) return [];

  const entries: GitWorktreeEntry[] = [];
  let current: GitWorktreeEntry | null = null;
  const flush = () => {
    if (current) {
      entries.push(current);
      current = null;
    }
  };

  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      current = {
        worktreePath: line.slice("worktree ".length).trim(),
        headSha: null,
        branch: null,
        detached: false,
        bare: false,
        prunable: false,
      };
    } else if (current) {
      if (line.startsWith("HEAD ")) current.headSha = line.slice("HEAD ".length).trim();
      else if (line.startsWith("branch refs/heads/")) {
        current.branch = line.slice("branch refs/heads/".length).trim();
      } else if (line === "detached") current.detached = true;
      else if (line === "bare") current.bare = true;
      else if (line === "prunable" || line.startsWith("prunable ")) current.prunable = true;
    }
  }
  flush();
  return entries;
}

/** Lists branch names that have a live `refs/remotes/<remote>/<branch>` tracking ref. */
export function listRemoteTrackingBranches(cwd: string): Set<string> {
  const remotesRes = execGitSafe(["remote"], { cwd, allowNonZero: true });
  const configuredRemotes =
    remotesRes.exitCode === 0 && remotesRes.stdout
      ? remotesRes.stdout
          .split(/\r?\n/)
          .map((r) => r.trim())
          .filter(Boolean)
          .sort((a, b) => b.length - a.length)
      : [];

  const refsRes = execGitSafe(["for-each-ref", "--format=%(refname)\t%(symref)", "refs/remotes/"], {
    cwd,
    allowNonZero: true,
    trimOutput: false,
  });
  const out = new Set<string>();
  if (refsRes.exitCode !== 0 || !refsRes.stdout) return out;

  for (const rawLine of refsRes.stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tabIdx = rawLine.indexOf("\t");
    const fullRef = (tabIdx >= 0 ? rawLine.slice(0, tabIdx) : rawLine).trim();
    const symref = (tabIdx >= 0 ? rawLine.slice(tabIdx + 1) : "").trim();
    if (!fullRef || symref || !fullRef.startsWith("refs/remotes/")) continue;

    const rest = fullRef.slice("refs/remotes/".length);
    if (!rest) continue;

    let branch: string | null = null;
    for (const remote of configuredRemotes) {
      if (rest.startsWith(`${remote}/`)) {
        branch = rest.slice(remote.length + 1);
        break;
      }
    }
    if (branch === null) {
      const firstSlash = rest.indexOf("/");
      if (firstSlash > 0) {
        branch = rest.slice(firstSlash + 1);
      }
    }
    if (branch && branch !== "HEAD") {
      out.add(branch);
    }
  }
  return out;
}

/** Verifies `git rev-list --count <base>..refs/heads/<branch>` equals `0` (fail-closed on Git error). */
export function hasZeroCommitsAheadOfBase(
  cwd: string,
  baseCommitSha: string,
  branch: string,
): boolean {
  const res = execGitSafe(["rev-list", "--count", `${baseCommitSha}..refs/heads/${branch}`], {
    cwd,
    allowNonZero: true,
  });
  if (res.exitCode !== 0) return false;
  const trimmed = res.stdout.trim();
  if (!/^\d+$/.test(trimmed)) return false;
  return Number.parseInt(trimmed, 10) === 0;
}

/** Collects all branch names currently associated with an active Split-Scope under `--git-common-dir/lognexus/scopes`. */
export async function collectActiveScopeBranches(
  ws: GitWorkspacePaths,
  extraBranchPrefixes?: readonly string[],
): Promise<Set<string>> {
  const scopesRoot = path.join(ws.gitCommonDir, "lognexus", "scopes");
  const activeBranches = new Set<string>();
  if (!fs.existsSync(scopesRoot)) return activeBranches;

  const entries = await fsp.readdir(scopesRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const parsed = parseScopeIdentifier(entry.name, extraBranchPrefixes);
      activeBranches.add(parsed.branch);
    } catch {
      // Directory name may use a non-standard prefix; still inspect state.json below.
    }
    const state = await readJsonResilient<ScopeStateV2>(
      path.join(scopesRoot, entry.name, "state.json"),
    );
    if (state?.branch?.trim()) {
      activeBranches.add(state.branch.trim());
    }
  }
  return activeBranches;
}

/** Collects orphan or already-merged scopes whose branches are absent or integrated into `baseBranch` (`D5` + `F-1`), and safely prunes eligible local residual branches. */
export async function gcOrphanScopes(
  options: {
    cwd?: string;
    purge?: boolean;
    baseBranch?: string;
    extraBranchPrefixes?: readonly string[];
    pruneBranches?: boolean;
  } = {},
): Promise<{
  archived: string[];
  kept: string[];
  failed: string[];
  prunedBranches: string[];
}> {
  const ws = resolveGitWorkspace(options.cwd);
  const baseBranch = options.baseBranch ?? "main";
  const extraPrefixes = resolveEffectiveExtraBranchPrefixes(
    ws.worktreeRoot,
    options.extraBranchPrefixes,
    baseBranch,
  );
  const strictKeyRegex = buildStrictScopeKeyRegex(extraPrefixes);

  pruneGitWorktrees(ws.worktreeRoot);

  const scopesRoot = path.join(ws.gitCommonDir, "lognexus", "scopes");
  const archived: string[] = [];
  const kept: string[] = [];
  const failed: string[] = [];
  const prunedBranches: string[] = [];
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const branchTips = listLocalBranchTips(ws.worktreeRoot);
  const resolvedBase = resolveBaseCommitRef(ws.worktreeRoot, baseBranch);
  const mergedBranches = resolvedBase
    ? listMergedLocalBranches(ws.worktreeRoot, resolvedBase)
    : new Set<string>();

  if (fs.existsSync(scopesRoot)) {
    const rootStat = fs.lstatSync(scopesRoot);
    if (!rootStat.isSymbolicLink() && rootStat.isDirectory()) {
      const scopesRootReal = fs.realpathSync.native(scopesRoot);
      const scopesRootRealNorm = normalizeRealFsPath(scopesRootReal);
      const liveWorktreeNormPaths = listGitWorktrees(ws, { prune: false }).map((wt) =>
        normalizeRealFsPath(wt.worktreePath),
      );
      const entries = await fsp.readdir(scopesRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (REMOVING_SCOPE_DIR_REGEX.test(entry.name)) {
          try {
            if (entry.isSymbolicLink()) {
              failed.push(entry.name);
              continue;
            }
            const candidatePath = path.join(scopesRoot, entry.name);
            const candidateStat = fs.lstatSync(candidatePath);
            if (candidateStat.isSymbolicLink() || !candidateStat.isDirectory()) {
              failed.push(entry.name);
              continue;
            }
            const candidateReal = fs.realpathSync.native(candidatePath);
            const rel = path.relative(scopesRootReal, candidateReal);
            if (
              !rel ||
              rel === "." ||
              rel.startsWith("..") ||
              path.isAbsolute(rel) ||
              rel.includes(path.sep) ||
              rel.includes("/") ||
              normalizeRealFsPath(path.dirname(candidateReal)) !== scopesRootRealNorm
            ) {
              failed.push(entry.name);
              continue;
            }
            const candidateNorm = normalizeRealFsPath(candidateReal);
            const overlapsWorktree = liveWorktreeNormPaths.some(
              (wtNorm) =>
                wtNorm === candidateNorm || wtNorm.startsWith(`${candidateNorm}${path.sep}`),
            );
            if (overlapsWorktree) {
              failed.push(entry.name);
              continue;
            }
            await fsp.rm(candidateReal, { recursive: true, force: true });
            archived.push(entry.name);
          } catch {
            failed.push(entry.name);
          }
          continue;
        }
        if (!entry.isDirectory() || !strictKeyRegex.test(entry.name)) continue;
        try {
          const branch = scopeKeyToBranch(entry.name, extraPrefixes);
          const tipSha = branchTips.get(branch);
          if (tipSha) {
            const state = await readJsonResilient<ScopeStateV2>(
              getScopePaths(ws, entry.name).stateFilePath,
            );
            if (
              isScopeMergedIntoBase(ws, state, tipSha, baseBranch, { resolvedBase, mergedBranches })
            ) {
              await archiveScopeDirLocked(
                ws,
                entry.name,
                `merged-${stamp}`,
                Boolean(options.purge),
              );
              archived.push(entry.name);
              continue;
            }
            kept.push(entry.name);
            continue;
          }
          await archiveScopeDirLocked(ws, entry.name, `gc-${stamp}`, Boolean(options.purge));
          archived.push(entry.name);
        } catch {
          failed.push(entry.name);
        }
      }
    }
  }

  if (options.pruneBranches !== false && resolvedBase) {
    const worktrees = listGitWorktrees(ws, { prune: false });
    const activeWorktreeBranches = new Set<string>();
    for (const wt of worktrees) {
      if (!wt.bare && !wt.prunable && wt.branch) {
        activeWorktreeBranches.add(wt.branch);
      }
    }

    const activeScopeBranches = await collectActiveScopeBranches(ws, extraPrefixes);
    const remoteBranches = listRemoteTrackingBranches(ws.worktreeRoot);
    const allowedPrefixes = resolveResidualBranchPrefixes(
      ws.worktreeRoot,
      options.extraBranchPrefixes,
      baseBranch,
    );
    const normalizedBase = baseBranch
      .replace(/^refs\/heads\//, "")
      .replace(/^refs\/remotes\/[^/]+\//, "")
      .replace(/^origin\//, "");

    for (const branch of Array.from(mergedBranches).sort()) {
      if (
        branch === baseBranch ||
        branch === normalizedBase ||
        branch === "main" ||
        branch === "master"
      ) {
        continue;
      }
      if (!isResidualBranchName(branch, allowedPrefixes)) continue;
      if (activeWorktreeBranches.has(branch)) continue;
      if (activeScopeBranches.has(branch)) continue;
      if (remoteBranches.has(branch)) continue;
      if (!hasZeroCommitsAheadOfBase(ws.worktreeRoot, resolvedBase, branch)) continue;

      const delRes = execGitSafe(["branch", "-d", branch], {
        cwd: ws.worktreeRoot,
        allowNonZero: true,
      });
      if (delRes.exitCode === 0) {
        prunedBranches.push(branch);
      }
    }
  }

  return { archived, kept, failed, prunedBranches };
}
