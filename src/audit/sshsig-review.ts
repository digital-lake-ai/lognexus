import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { execGitSafe, resolveGitWorkspace } from "../git/git-safe.js";
import { rejectNotesReference } from "../git/safe.js";
import {
  appendCanonicalNote,
  canonicalizeJson,
  type ParsedNoteRecordsResult,
  REVIEWS_NOTES_REF,
  readCommitNotesBatch,
} from "../notes/ndjson-notes.js";
import {
  compareTaskIdsNatural,
  type DriftReport,
  detectBranchRangeDrift,
  isInvalidPlaceholderIdentity,
  isValidFullBlobOid,
  isValidRatifiedValue,
  parseScopeIdentifier,
  resolveScope,
} from "../state/split-scope.js";
import {
  atomicWriteJson,
  isAgentOrNonInteractive,
  readJsonResilient,
  SplitScopeError,
  withScopeLock,
} from "../utils/ntfs-io.js";
import { getCliVersion } from "../version.js";
import {
  checkReviewGate,
  classifyReviewPairing,
  extractVendor,
  type ObservedReviewPairing,
  parseIdentity,
  parseRoutingGatePolicy,
  resolveEnforcedGateFromRef,
} from "./audit.js";
import { loadAuditPolicyFromGitRef, resolveEffectiveProtectedPatterns } from "./policy.js";

export { isInvalidPlaceholderIdentity } from "../state/split-scope.js";
export { isAgentOrNonInteractive } from "../utils/ntfs-io.js";
export {
  classifyReviewPairing,
  type ObservedReviewPairing,
  parseRoutingGatePolicy,
  resolveEnforcedGateFromRef,
} from "./audit.js";

export const TEST_TTY_BYPASS_SYMBOL: unique symbol = Symbol("lognexus.test.bypassTty");

export type ReviewVerdict = "APPROVED" | "CHANGES_REQUESTED";
export type ReviewGateMode = "intra-fleet" | "cross-vendor" | "advisory" | "off";
export type ReviewGatePolicy = ReviewGateMode | "auto";

export const REVIEW_DEV_TELEMETRY_MAX_LENGTH = 500;

export interface ReviewDevTelemetry {
  cliFriction: string | null;
  contractDrift: string | null;
  templateUx: string | null;
}

export interface PendingReviewRecord {
  v: 1;
  scope: string;
  task: string;
  verdict: ReviewVerdict;
  summary: string;
  commits: string[];
  allRangeCommits?: boolean;
  taskBaseSha: string;
  tipSha: string;
  treeSha: string;
  authorFamily: string;
  reviewer: string;
  reviewerFamily: string;
  /** Backwards-compatible alias of `enforcedGate` (`v: 1`). */
  gateMode: ReviewGateMode;
  configuredGate?: ReviewGatePolicy;
  enforcedGate?: ReviewGateMode;
  observedPairing?: ObservedReviewPairing;
  preparedAt: string;
  devTelemetry?: ReviewDevTelemetry | null;
}

export interface ReviewAttestationV1 {
  v: 1;
  scope: string;
  task: string;
  verdict: "APPROVED";
  commits: string[];
  taskBaseSha: string;
  tipSha: string;
  treeSha: string;
  authorFamily: string;
  reviewer: string;
  reviewerFamily: string;
  signer: string;
  summary: string;
  cliVersion: string;
  ts: string;
  ratifiedBlobs?: Record<string, string>;
  sig: string;
}

export interface BranchVerificationResult {
  valid: boolean;
  headAttested: boolean;
  uncoveredCommits: string[];
  errors: string[];
  verifiedAttestations: ReviewAttestationV1[];
  ratifiedBlobs: Record<string, string>;
  sshKeygenBin: string;
  branchDrift?: DriftReport;
}

export interface ParsedCommitMeta {
  sha: string;
  parents: string[];
  subject: string;
  treeSha: string;
  authors: string[];
  reviewers: string[];
  plannedBy: string[];
  gitAuthorName?: string;
  gitAuthorEmail?: string;
}

export type RangeCommitInfo = ParsedCommitMeta;

const TASK_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FULL_COMMIT_HEX_SHA_REGEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const BOUNDED_PARENT_TRAVERSAL_SUFFIX_RE = /^(.+?)((?:[~^][0-9]{0,4}){1,4})$/;

function hasRefControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/** Validates a branch name, ref, SHA, or bounded parent traversal (`ref^1`, `HEAD~2`) against option/notes injection. */
export function validateSafeCommitishRef(rawRef: string, field = "reference"): string {
  const trimmed = rawRef.trim();
  if (!trimmed || hasRefControlChars(rawRef) || trimmed.startsWith("-") || /\s/.test(trimmed)) {
    throw new SplitScopeError("INVALID_CLI_ARGS", `Unsafe Git ${field} "${rawRef}".`);
  }
  const match = BOUNDED_PARENT_TRAVERSAL_SUFFIX_RE.exec(trimmed);
  const basePart = match ? (match[1] ?? "") : trimmed;
  const suffix = match ? (match[2] ?? "") : "";
  if (!basePart || suffix.length > 16) {
    throw new SplitScopeError("INVALID_CLI_ARGS", `Unsafe Git ${field} "${rawRef}".`);
  }
  try {
    const safeBase = rejectNotesReference(basePart, field);
    return `${safeBase}${suffix}`;
  } catch (err: unknown) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      err instanceof Error ? err.message : `Invalid ${field} "${rawRef}".`,
    );
  }
}
/** Resolves `ssh-keygen` cross-platform (`LOGNEXUS_SSH_KEYGEN` absolute path -> Windows OpenSSH -> `PATH`). */
export function resolveSshKeygenBin(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.LOGNEXUS_SSH_KEYGEN?.trim();
  if (override) {
    if (!path.isAbsolute(override) || !fs.existsSync(override)) {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        "LOGNEXUS_SSH_KEYGEN must be an existing absolute path.",
      );
    }
    return override;
  }
  if (process.platform === "win32") {
    const winBin = path.join(
      env.SystemRoot || "C:\\Windows",
      "System32",
      "OpenSSH",
      "ssh-keygen.exe",
    );
    if (fs.existsSync(winBin)) return winBin;
  }
  return "ssh-keygen";
}

/** Validates task identifier to prevent path traversal outside `<scopeDir>/reviews/`. */
export function validateTaskId(taskId: string): string {
  if (!TASK_ID_REGEX.test(taskId)) {
    throw new SplitScopeError("REVIEW_INVALID_STATE", `Invalid taskId "${taskId}".`);
  }
  return taskId;
}

function resolvePendingReviewPath(
  scopeDir: string,
  taskId: string,
): { validatedTaskId: string; pendingPath: string } {
  const validatedTaskId = validateTaskId(taskId);
  const reviewsDir = path.resolve(scopeDir, "reviews");
  const pendingPath = path.resolve(reviewsDir, `${validatedTaskId}.pending.json`);
  if (path.dirname(pendingPath) !== reviewsDir) {
    throw new SplitScopeError("REVIEW_INVALID_STATE", `Invalid taskId "${taskId}".`);
  }
  return { validatedTaskId, pendingPath };
}

export function parseAgentIdentity(raw: string): {
  full: string;
  family: string;
  vendor: string;
} {
  if (isInvalidPlaceholderIdentity(raw)) {
    throw new SplitScopeError("REVIEW_GATE_VIOLATION", `Invalid placeholder identity "${raw}".`);
  }
  const parsed = parseIdentity(raw);
  if (!parsed) {
    throw new SplitScopeError("REVIEW_GATE_VIOLATION", `Invalid placeholder identity "${raw}".`);
  }
  return {
    full: parsed.full,
    family: parsed.family,
    vendor: extractVendor(parsed),
  };
}

/** Parses `review_gate` from `.lognexus/routing.md` content, defaulting fail-closed to `"intra-fleet"`. */
export function parseRoutingGateMode(raw: string | null | undefined): ReviewGateMode {
  return parseRoutingGatePolicy(raw).enforcedGate;
}

/** Backwards-compatible wrapper returning `enforcedGate` from an immutable Git ref/SHA. */
export function resolveEffectiveGateModeFromRef(
  worktreeRoot: string,
  refOrSha: string,
  override?: ReviewGateMode,
): ReviewGateMode {
  return resolveEnforcedGateFromRef(worktreeRoot, refOrSha, override).enforcedGate;
}

export function evaluateReviewerSeparation(
  authorRaw: string,
  reviewerRaw: string,
  mode: ReviewGateMode,
): { violated: boolean; severity: "error" | "warn"; message?: string } {
  parseAgentIdentity(authorRaw);
  parseAgentIdentity(reviewerRaw);
  return checkReviewGate(authorRaw, reviewerRaw, mode);
}

export function readRangeCommits(cwd: string, baseSha: string, tipSha: string): RangeCommitInfo[] {
  const fmt =
    "%x1e%H%x00%P%x00%s%x00%T%x00%(trailers:key=Authored-by,valueonly,separator=%x1f)%x00%(trailers:key=Reviewed-by,valueonly,separator=%x1f)%x00%(trailers:key=Planned-by,valueonly,separator=%x1f)%x00%an%x00%ae";
  const res = execGitSafe(["log", "--reverse", `--format=${fmt}`, `${baseSha}..${tipSha}`], {
    cwd,
  });
  if (!res.stdout) return [];

  const commits: RangeCommitInfo[] = [];
  for (const record of res.stdout.split("\u001e")) {
    const trimmed = record.trim();
    if (!trimmed) continue;
    const [
      sha = "",
      parentsRaw = "",
      subject = "",
      treeSha = "",
      authorsRaw = "",
      reviewersRaw = "",
      plannedByRaw = "",
      gitAuthorNameRaw = "",
      gitAuthorEmailRaw = "",
    ] = trimmed.split("\u0000");
    const gitAuthorName = gitAuthorNameRaw.trim();
    const gitAuthorEmail = gitAuthorEmailRaw.trim();
    commits.push({
      sha: sha.trim(),
      parents: parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [],
      subject: subject.trim(),
      treeSha: treeSha.trim(),
      authors: authorsRaw
        .split("\u001f")
        .map((s) => s.trim())
        .filter(Boolean),
      reviewers: reviewersRaw
        .split("\u001f")
        .map((s) => s.trim())
        .filter(Boolean),
      plannedBy: plannedByRaw
        .split("\u001f")
        .map((s) => s.trim())
        .filter(Boolean),
      ...(gitAuthorName ? { gitAuthorName } : {}),
      ...(gitAuthorEmail ? { gitAuthorEmail } : {}),
    });
  }
  return commits;
}

export function assertCleanCommitMetadata(commit: ParsedCommitMeta): string {
  if (commit.parents.length > 1) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      `Merge commit "${commit.sha.slice(0, 7)}" is forbidden in task branch.`,
    );
  }
  if (commit.authors.length !== 1) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      `Commit "${commit.sha.slice(0, 7)}" must have exactly 1 Authored-by trailer.`,
    );
  }
  if (commit.reviewers.length > 0) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      `Commit "${commit.sha.slice(0, 7)}" must not carry Reviewed-by trailers.`,
    );
  }
  const author = commit.authors[0] as string;
  if (
    isInvalidPlaceholderIdentity(author) ||
    parseIdentity(author)?.family.endsWith("/unresolved")
  ) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      `Invalid Authored-by placeholder in "${commit.sha.slice(0, 7)}".`,
    );
  }
  return author;
}

/** Sanitizes a local review dev-telemetry field to a single safe line capped at 500 chars. */
export function sanitizeReviewDevTelemetryField(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  let out = "";
  const len = raw.length;
  for (let i = 0; i < len; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x1b) {
      const next = i + 1 < len ? raw.charCodeAt(i + 1) : -1;
      if (next === 0x5b) {
        // CSI: ESC [ ... final byte (0x40-0x7e)
        i += 2;
        while (i < len) {
          const c = raw.charCodeAt(i);
          if (c >= 0x40 && c <= 0x7e) break;
          i += 1;
        }
        continue;
      }
      if (next === 0x5d) {
        // OSC: ESC ] ... (BEL or ST)
        i += 2;
        while (i < len) {
          const c = raw.charCodeAt(i);
          if (c === 0x07) break;
          if (c === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        // DCS/SOS/PM/APC: ESC <type> ... ST
        i += 2;
        while (i < len) {
          if (raw.charCodeAt(i) === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (next >= 0x20 && next <= 0x7e) {
        i += 1;
        if (next <= 0x2f) {
          while (i + 1 < len) {
            const c = raw.charCodeAt(i + 1);
            i += 1;
            if (c >= 0x30 && c <= 0x7e) break;
          }
        }
      }
      continue;
    }
    if (code === 0x9b) {
      i += 1;
      while (i < len) {
        const c = raw.charCodeAt(i);
        if (c >= 0x40 && c <= 0x7e) break;
        i += 1;
      }
      continue;
    }
    if (code >= 0x09 && code <= 0x0d) {
      out += " ";
      continue;
    }
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      continue;
    }
    out += raw[i];
  }
  const collapsed = out.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  return collapsed.length > REVIEW_DEV_TELEMETRY_MAX_LENGTH
    ? collapsed.slice(0, REVIEW_DEV_TELEMETRY_MAX_LENGTH).trimEnd()
    : collapsed;
}

function normalizeReviewDevTelemetry(params: {
  cliFriction?: string | null;
  contractDrift?: string | null;
  templateUx?: string | null;
  devTelemetry?: Partial<ReviewDevTelemetry> | null;
}): ReviewDevTelemetry | undefined {
  const cliFriction = sanitizeReviewDevTelemetryField(
    params.cliFriction !== undefined ? params.cliFriction : params.devTelemetry?.cliFriction,
  );
  const contractDrift = sanitizeReviewDevTelemetryField(
    params.contractDrift !== undefined ? params.contractDrift : params.devTelemetry?.contractDrift,
  );
  const templateUx = sanitizeReviewDevTelemetryField(
    params.templateUx !== undefined ? params.templateUx : params.devTelemetry?.templateUx,
  );
  if (cliFriction === null && contractDrift === null && templateUx === null) {
    return undefined;
  }
  return { cliFriction, contractDrift, templateUx };
}

/** Prepares `<scopeDir>/reviews/<taskId>.pending.json` after validating role, commits, and review gate. */
export async function prepareTaskReview(params: {
  cwd?: string;
  explicitScope?: string;
  taskId: string;
  verdict: ReviewVerdict;
  summary: string;
  reviewer: string;
  allRangeCommits?: boolean;
  gateMode?: ReviewGateMode;
  cliFriction?: string | null;
  contractDrift?: string | null;
  templateUx?: string | null;
  devTelemetry?: Partial<ReviewDevTelemetry> | null;
  env?: NodeJS.ProcessEnv;
}): Promise<PendingReviewRecord> {
  const env = params.env ?? process.env;
  if ((env.LOGNEXUS_ROLE ?? "").trim().toLowerCase() === "builder") {
    throw new SplitScopeError(
      "REVIEW_ROLE_FORBIDDEN",
      "Builders cannot run review prepare (LOGNEXUS_ROLE=builder).",
    );
  }

  const resolved = await resolveScope({
    cwd: params.cwd,
    explicitScope: params.explicitScope,
    env,
  });
  if (resolved.kind !== "SCOPED") {
    throw new SplitScopeError("SCOPE_UNSCOPED", "Cannot prepare review outside a scope.");
  }
  if (resolved.isStale) {
    throw new SplitScopeError("SCOPE_STALE", `Scope "${resolved.scopeKey}" is STALE.`);
  }

  const { validatedTaskId, pendingPath } = resolvePendingReviewPath(
    resolved.scopeDir,
    params.taskId,
  );
  const ws = resolved.workspace;
  const reviewerId = parseAgentIdentity(params.reviewer);
  if (reviewerId.family.endsWith("/unresolved")) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      `Ambiguous reviewer identity "${params.reviewer}" does not name a distinct runtime model.`,
    );
  }
  const baseSha =
    resolved.state?.baseSha ??
    execGitSafe(["merge-base", "main", resolved.branch], { cwd: ws.worktreeRoot }).stdout;
  const { configuredGate, enforcedGate } = resolveEnforcedGateFromRef(
    ws.worktreeRoot,
    baseSha,
    params.gateMode,
  );
  const gateMode = enforcedGate;
  const branchTip = execGitSafe(["rev-parse", "--verify", resolved.branch], {
    cwd: ws.worktreeRoot,
    allowNonZero: true,
  });
  const tipRef = branchTip.exitCode === 0 ? branchTip.stdout : (ws.headSha ?? "HEAD");

  const allCommits = readRangeCommits(ws.worktreeRoot, baseSha, tipRef);
  const escapedTask = validatedTaskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const taskSubjectRe = new RegExp(`\\((?:#\\d+|[A-Z][A-Z0-9]*-\\d+)\\/${escapedTask}\\):`, "i");
  const taskCommits = params.allRangeCommits
    ? allCommits
    : allCommits.filter((c) => taskSubjectRe.test(c.subject));
  if (taskCommits.length === 0) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `No commits found for "${validatedTaskId}" in ${resolved.scopeKey}.`,
    );
  }

  const authorFamilies = new Set<string>();
  const rawCommitAuthors: string[] = [];
  for (const commit of taskCommits) {
    const authorRaw = assertCleanCommitMetadata(commit);
    const check = evaluateReviewerSeparation(authorRaw, params.reviewer, gateMode);
    if (check.violated && check.severity === "error") {
      throw new SplitScopeError("REVIEW_GATE_VIOLATION", check.message ?? "Review-gate violation.");
    }
    authorFamilies.add(parseAgentIdentity(authorRaw).family);
    rawCommitAuthors.push(authorRaw);
  }

  const authorFamilyList = Array.from(authorFamilies);
  const observedPairing = classifyReviewPairing(rawCommitAuthors, params.reviewer);
  const firstCommit = taskCommits[0] as ParsedCommitMeta;
  const lastCommit = taskCommits[taskCommits.length - 1] as ParsedCommitMeta;
  const devTelemetry = normalizeReviewDevTelemetry(params);
  const pending: PendingReviewRecord = {
    v: 1,
    scope: resolved.scopeKey,
    task: validatedTaskId,
    verdict: params.verdict,
    summary: params.summary.trim(),
    commits: taskCommits.map((c) => c.sha),
    ...(params.allRangeCommits ? { allRangeCommits: true } : {}),
    taskBaseSha: firstCommit.parents[0] ?? baseSha,
    tipSha: lastCommit.sha,
    treeSha:
      lastCommit.treeSha ||
      execGitSafe(["rev-parse", "--verify", `${lastCommit.sha}^{tree}`], {
        cwd: ws.worktreeRoot,
      }).stdout,
    authorFamily: authorFamilyList.join(","),
    reviewer: params.reviewer.trim(),
    reviewerFamily: reviewerId.family,
    gateMode,
    configuredGate,
    enforcedGate,
    observedPairing,
    preparedAt: new Date().toISOString(),
    ...(devTelemetry ? { devTelemetry } : {}),
  };

  await withScopeLock(
    resolved.lockFilePath,
    resolved.scopeKey,
    `review-prepare:${validatedTaskId}`,
    () => atomicWriteJson(pendingPath, pending),
  );
  return pending;
}

export async function readPendingReview(params: {
  cwd?: string;
  explicitScope?: string;
  taskId: string;
  env?: NodeJS.ProcessEnv;
}): Promise<PendingReviewRecord | null> {
  const resolved = await resolveScope({
    cwd: params.cwd,
    explicitScope: params.explicitScope,
    env: params.env,
  });
  if (resolved.kind !== "SCOPED") {
    throw new SplitScopeError("SCOPE_UNSCOPED", "No active scope.");
  }
  const { pendingPath } = resolvePendingReviewPath(resolved.scopeDir, params.taskId);
  return readJsonResilient<PendingReviewRecord>(pendingPath);
}

function parsePreparedAtMs(value: unknown): number {
  if (typeof value !== "string") return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

function comparePendingRecordsNewestFirst(a: PendingReviewRecord, b: PendingReviewRecord): number {
  const timeDiff = parsePreparedAtMs(b.preparedAt) - parsePreparedAtMs(a.preparedAt);
  if (timeDiff !== 0) return timeDiff;
  const taskDiff = compareTaskIdsNatural(b.task, a.task);
  if (taskDiff !== 0) return taskDiff;
  return a.scope.localeCompare(b.scope, "en");
}

async function collectPendingReviewsFromScopeDir(
  scopeDir: string,
  filter: { taskId?: string; tipShaLower?: string },
): Promise<PendingReviewRecord[]> {
  const reviewsDir = path.resolve(scopeDir, "reviews");
  let stat: fs.Stats;
  try {
    stat = await fsp.lstat(reviewsDir);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return [];

  const matchesFilter = (rec: PendingReviewRecord | null): rec is PendingReviewRecord => {
    if (!rec || typeof rec.task !== "string" || typeof rec.tipSha !== "string") return false;
    if (filter.tipShaLower && rec.tipSha.toLowerCase() !== filter.tipShaLower) return false;
    return true;
  };

  if (filter.taskId !== undefined) {
    const { pendingPath } = resolvePendingReviewPath(scopeDir, filter.taskId);
    const rec = await readJsonResilient<PendingReviewRecord>(pendingPath).catch(() => null);
    return matchesFilter(rec) ? [rec] : [];
  }

  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(reviewsDir, { withFileTypes: true });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }

  const out: PendingReviewRecord[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".pending.json")) {
      continue;
    }
    const candidateId = entry.name.slice(0, -".pending.json".length);
    if (!TASK_ID_REGEX.test(candidateId)) continue;
    const rec = await readJsonResilient<PendingReviewRecord>(
      path.join(reviewsDir, entry.name),
    ).catch(() => null);
    if (matchesFilter(rec)) out.push(rec);
  }
  return out;
}

async function collectPendingReviewsAcrossRoot(
  rootDir: string,
  options: {
    requireArchiveDelimiter: boolean;
    explicitScopeKey?: string;
    taskId?: string;
    tipShaLower?: string;
  },
): Promise<PendingReviewRecord[]> {
  let rootStat: fs.Stats;
  try {
    rootStat = await fsp.lstat(rootDir);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];

  const entries = await fsp.readdir(rootDir, { withFileTypes: true });
  const records: PendingReviewRecord[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (options.requireArchiveDelimiter) {
      if (!entry.name.includes("__")) continue;
      if (options.explicitScopeKey && !entry.name.startsWith(`${options.explicitScopeKey}__`)) {
        continue;
      }
    } else if (options.explicitScopeKey && entry.name !== options.explicitScopeKey) {
      continue;
    }
    const found = await collectPendingReviewsFromScopeDir(path.join(rootDir, entry.name), {
      taskId: options.taskId,
      tipShaLower: options.tipShaLower,
    });
    records.push(...found);
  }
  return records;
}

/**
 * Resolves the pending review for `taskId` when specified, or scans pending review files:
 * - Default single-scope mode: scans `<scopeDir>/reviews/*.pending.json` in reverse natural task ID order (`T10 > T2 > T1`).
 * - Spanning/filtered mode (`tipSha` or `includeArchived`): searches `<gitCommonDir>/lognexus/scopes/*\/reviews/*.pending.json`
 *   first and, when `includeArchived: true`, also `<gitCommonDir>/lognexus/archive/*__*\/reviews/*.pending.json`
 *   (sorted newest `preparedAt` first when spanning scopes, filtering by `rec.tipSha === tipSha` when provided).
 */
export async function resolveLatestPendingReview(
  params: {
    cwd?: string;
    explicitScope?: string;
    taskId?: string;
    tipSha?: string;
    includeArchived?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<PendingReviewRecord | null> {
  const validatedTaskId = params.taskId !== undefined ? validateTaskId(params.taskId) : undefined;
  const tipShaLower = params.tipSha?.trim().toLowerCase() || undefined;
  const spanningLookup = Boolean(params.includeArchived) || tipShaLower !== undefined;

  if (!spanningLookup) {
    if (validatedTaskId !== undefined) {
      return readPendingReview({
        cwd: params.cwd,
        explicitScope: params.explicitScope,
        taskId: validatedTaskId,
        env: params.env,
      });
    }

    const resolved = await resolveScope({
      cwd: params.cwd,
      explicitScope: params.explicitScope,
      env: params.env,
    });
    if (resolved.kind !== "SCOPED") {
      throw new SplitScopeError("SCOPE_UNSCOPED", "No active scope.");
    }

    const reviewsDir = path.resolve(resolved.scopeDir, "reviews");
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(reviewsDir, { withFileTypes: true });
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return null;
      }
      throw err;
    }

    const taskIds: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".pending.json")) continue;
      const candidateId = entry.name.slice(0, -".pending.json".length);
      if (!TASK_ID_REGEX.test(candidateId)) continue;
      taskIds.push(candidateId);
    }
    if (taskIds.length === 0) return null;

    taskIds.sort((a, b) => compareTaskIdsNatural(b, a));
    for (const candidateId of taskIds) {
      const pending = await readJsonResilient<PendingReviewRecord>(
        path.join(reviewsDir, `${candidateId}.pending.json`),
      );
      if (pending) return pending;
    }
    return null;
  }

  const ws = resolveGitWorkspace(params.cwd);
  let explicitScopeKey: string | undefined;
  if (params.explicitScope?.trim()) {
    try {
      explicitScopeKey = parseScopeIdentifier(params.explicitScope).scopeKey;
    } catch {
      explicitScopeKey = params.explicitScope.trim().replace("/", "__");
    }
  }

  const scopesRoot = path.join(ws.gitCommonDir, "lognexus", "scopes");
  const activeRecords = await collectPendingReviewsAcrossRoot(scopesRoot, {
    requireArchiveDelimiter: false,
    explicitScopeKey,
    taskId: validatedTaskId,
    tipShaLower,
  });
  if (activeRecords.length > 0) {
    activeRecords.sort(comparePendingRecordsNewestFirst);
    return activeRecords[0] ?? null;
  }

  if (params.includeArchived) {
    const archiveRoot = path.join(ws.gitCommonDir, "lognexus", "archive");
    const archivedRecords = await collectPendingReviewsAcrossRoot(archiveRoot, {
      requireArchiveDelimiter: true,
      explicitScopeKey,
      taskId: validatedTaskId,
      tipShaLower,
    });
    if (archivedRecords.length > 0) {
      archivedRecords.sort(comparePendingRecordsNewestFirst);
      return archivedRecords[0] ?? null;
    }
  }

  return null;
}

/** Builds the exact unsigned canonical UTF-8 JSON payload signed by `ssh-keygen -Y sign`. */
export function buildCanonicalReviewPayload(
  attestation: Omit<ReviewAttestationV1, "sig"> | ReviewAttestationV1,
): string {
  const clone: Record<string, unknown> = { ...(attestation as Record<string, unknown>) };
  delete clone.sig;
  return canonicalizeJson(clone);
}

/** Signs an exact payload string via `ssh-keygen -Y sign` without adding trailing newlines. */
export async function signPayloadWithSshKeygen(params: {
  payload: string;
  keyPath: string;
  namespace?: string;
  interactive?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<string> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lognexus-sign-"));
  if (process.platform !== "win32") await fsp.chmod(tmpDir, 0o700);
  const payloadFile = path.join(tmpDir, "payload.json");
  try {
    await fsp.writeFile(payloadFile, Buffer.from(params.payload, "utf8"));
    execFileSync(
      resolveSshKeygenBin(params.env),
      [
        "-Y",
        "sign",
        "-f",
        params.keyPath,
        "-n",
        params.namespace ?? "lognexus-review",
        payloadFile,
      ],
      {
        stdio: params.interactive === false ? ["ignore", "pipe", "pipe"] : "inherit",
        shell: false,
      },
    );
    return (await fsp.readFile(`${payloadFile}.sig`, "utf8")).replace(/\r\n/g, "\n").trim();
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function revalidatePendingAgainstGit(
  worktreeRoot: string,
  pending: PendingReviewRecord,
  scopeKey: string,
  validatedTaskId: string,
  branch: string,
  baseSha: string,
): void {
  if (pending.scope !== scopeKey || pending.task !== validatedTaskId) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      "Pending review metadata does not match Git history; re-run review prepare.",
    );
  }
  if (
    !FULL_COMMIT_HEX_SHA_REGEX.test(pending.tipSha) ||
    !FULL_COMMIT_HEX_SHA_REGEX.test(pending.taskBaseSha) ||
    !Array.isArray(pending.commits) ||
    pending.commits.some((sha) => !FULL_COMMIT_HEX_SHA_REGEX.test(sha))
  ) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      "Pending review metadata contains malformed commit SHA; re-run review prepare.",
    );
  }
  const reviewerParsed = parseAgentIdentity(pending.reviewer);
  if (reviewerParsed.family.endsWith("/unresolved")) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      `Ambiguous reviewer identity "${pending.reviewer}" does not name a distinct runtime model.`,
    );
  }
  const branchTipRes = execGitSafe(["rev-parse", "--verify", `refs/heads/${branch}`], {
    cwd: worktreeRoot,
    allowNonZero: true,
  });
  if (
    branchTipRes.exitCode !== 0 ||
    execGitSafe(["merge-base", "--is-ancestor", pending.tipSha, branchTipRes.stdout], {
      cwd: worktreeRoot,
      allowNonZero: true,
    }).exitCode !== 0
  ) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `Pending tipSha "${pending.tipSha.slice(0, 7)}" does not belong to branch "${branch}".`,
    );
  }
  if (
    pending.taskBaseSha === pending.tipSha ||
    execGitSafe(["merge-base", "--is-ancestor", baseSha, pending.taskBaseSha], {
      cwd: worktreeRoot,
      allowNonZero: true,
    }).exitCode !== 0 ||
    execGitSafe(["merge-base", "--is-ancestor", pending.taskBaseSha, pending.tipSha], {
      cwd: worktreeRoot,
      allowNonZero: true,
    }).exitCode !== 0
  ) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      "Pending taskBaseSha ancestry is invalid for scope baseSha; re-run review prepare.",
    );
  }
  if (
    execGitSafe(["rev-parse", "--verify", `${pending.tipSha}^{tree}`], { cwd: worktreeRoot })
      .stdout !== pending.treeSha
  ) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `Tree SHA mismatch for "${pending.tipSha}". Re-run review prepare.`,
    );
  }
  if (
    !Array.isArray(pending.commits) ||
    pending.commits.length === 0 ||
    pending.commits[pending.commits.length - 1] !== pending.tipSha
  ) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      "Pending review metadata does not match Git history; re-run review prepare.",
    );
  }

  const allUpToTip = readRangeCommits(worktreeRoot, baseSha, pending.tipSha);
  const escapedTask = validatedTaskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const taskSubjectRe = new RegExp(`\\((?:#\\d+|[A-Z][A-Z0-9]*-\\d+)\\/${escapedTask}\\):`, "i");
  const expectedCommits = pending.allRangeCommits
    ? allUpToTip
    : allUpToTip.filter((c) => taskSubjectRe.test(c.subject));
  if (
    expectedCommits.length === 0 ||
    expectedCommits.length !== pending.commits.length ||
    expectedCommits.some((c, idx) => c.sha !== pending.commits[idx]) ||
    (expectedCommits[0]?.parents[0] ?? baseSha) !== pending.taskBaseSha
  ) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      "Pending commits do not match recomputed task range; re-run review prepare.",
    );
  }

  const effectiveGateMode = resolveEffectiveGateModeFromRef(worktreeRoot, baseSha);
  const recomputedAuthorFamilies = new Set<string>();
  for (const meta of expectedCommits) {
    const authorRaw = assertCleanCommitMetadata(meta);
    const authorParsed = parseAgentIdentity(authorRaw);
    if (authorParsed.family.endsWith("/unresolved")) {
      throw new SplitScopeError(
        "REVIEW_GATE_VIOLATION",
        `Ambiguous Authored-by identity "${authorRaw}" in "${meta.sha.slice(0, 7)}".`,
      );
    }
    const sep = evaluateReviewerSeparation(authorRaw, pending.reviewer, effectiveGateMode);
    if (sep.violated && sep.severity === "error") {
      throw new SplitScopeError("REVIEW_GATE_VIOLATION", sep.message ?? "Review-gate violation.");
    }
    recomputedAuthorFamilies.add(authorParsed.family);
  }

  if (
    Array.from(recomputedAuthorFamilies).join(",") !== pending.authorFamily ||
    parseAgentIdentity(pending.reviewer).family !== pending.reviewerFamily
  ) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      "Pending review metadata does not match Git history; re-run review prepare.",
    );
  }
}

function validateAndNormalizeRatifiedBlobs(
  worktreeRoot: string,
  tipSha: string,
  ratifiedBlobs?: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!ratifiedBlobs) return out;
  for (const [rawPath, rawOid] of Object.entries(ratifiedBlobs)) {
    const relPath = rawPath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
    if (
      !relPath ||
      path.posix.isAbsolute(relPath) ||
      relPath.startsWith("/") ||
      relPath.split("/").includes("..")
    ) {
      throw new SplitScopeError("REVIEW_INVALID_STATE", `Invalid ratified path "${rawPath}".`);
    }
    const trimmedVal = rawOid.trim();
    if (trimmedVal.toUpperCase() === "DELETED") {
      const existsRes = execGitSafe(["rev-parse", "--verify", "--quiet", `${tipSha}:${relPath}`], {
        cwd: worktreeRoot,
        allowNonZero: true,
      });
      if (existsRes.exitCode === 0) {
        throw new SplitScopeError(
          "REVIEW_INVALID_STATE",
          `Cannot ratify "${relPath}" as DELETED because it still exists at ${tipSha.slice(0, 7)}.`,
        );
      }
      out[relPath] = "DELETED";
      continue;
    }
    const oid = trimmedVal.toLowerCase();
    if (!isValidFullBlobOid(oid)) {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        `Ratified blob OID for "${relPath}" must be a full 40- or 64-hex SHA or DELETED.`,
      );
    }
    const blobRes = execGitSafe(["rev-parse", "--verify", `${tipSha}:${relPath}`], {
      cwd: worktreeRoot,
      allowNonZero: true,
    });
    if (blobRes.exitCode !== 0 || blobRes.stdout.trim().toLowerCase() !== oid) {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        `Ratified blob OID mismatch for "${relPath}" at ${tipSha.slice(0, 7)}.`,
      );
    }
    out[relPath] = oid;
  }
  return out;
}

async function promptInteractiveSignConfirmation(canonicalPayload: string): Promise<boolean> {
  process.stderr.write(`[REVIEW PAYLOAD] ${canonicalPayload}\n`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question("Sign this APPROVED attestation? Type 'yes' to continue: ");
    return answer.trim() === "yes";
  } finally {
    rl.close();
  }
}

/** Signs an `APPROVED` pending review as a human TTY and appends NDJSON attestation to `refs/notes/lognexus-reviews`. */
export async function signTaskReview(params: {
  cwd?: string;
  explicitScope?: string;
  taskId: string;
  keyPath: string;
  signer: string;
  cliVersion?: string;
  ratifiedBlobs?: Record<string, string>;
  interactive?: boolean;
  confirmFn?: (canonicalPayload: string) => Promise<boolean>;
  env?: NodeJS.ProcessEnv;
  [TEST_TTY_BYPASS_SYMBOL]?: boolean;
}): Promise<ReviewAttestationV1> {
  const env = params.env ?? process.env;
  const bypassTty = Boolean(params[TEST_TTY_BYPASS_SYMBOL]);
  if (!bypassTty && isAgentOrNonInteractive(env)) {
    throw new SplitScopeError(
      "REVIEW_NONINTERACTIVE_FORBIDDEN",
      "review sign requires an interactive human TTY without agent environment variables.",
    );
  }
  const resolved = await resolveScope({
    cwd: params.cwd,
    explicitScope: params.explicitScope,
    env,
  });
  if (resolved.kind !== "SCOPED") {
    throw new SplitScopeError("SCOPE_UNSCOPED", "No active scope.");
  }

  const { validatedTaskId, pendingPath } = resolvePendingReviewPath(
    resolved.scopeDir,
    params.taskId,
  );
  const pending = await readJsonResilient<PendingReviewRecord>(pendingPath);
  if (!pending) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `No pending review found for "${validatedTaskId}".`,
    );
  }
  if (pending.verdict !== "APPROVED") {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `Cannot cryptographically sign verdict "${pending.verdict}".`,
    );
  }

  const ws = resolved.workspace;
  const baseSha =
    resolved.state?.baseSha ??
    execGitSafe(["merge-base", "main", resolved.branch], { cwd: ws.worktreeRoot }).stdout;
  revalidatePendingAgainstGit(
    ws.worktreeRoot,
    pending,
    resolved.scopeKey,
    validatedTaskId,
    resolved.branch,
    baseSha,
  );
  const ratifiedBlobs = validateAndNormalizeRatifiedBlobs(
    ws.worktreeRoot,
    pending.tipSha,
    params.ratifiedBlobs,
  );

  const unsigned: Omit<ReviewAttestationV1, "sig"> = {
    v: 1,
    scope: pending.scope,
    task: pending.task,
    verdict: "APPROVED",
    commits: pending.commits,
    taskBaseSha: pending.taskBaseSha,
    tipSha: pending.tipSha,
    treeSha: pending.treeSha,
    authorFamily: pending.authorFamily,
    reviewer: pending.reviewer,
    reviewerFamily: pending.reviewerFamily,
    signer: params.signer.trim(),
    summary: pending.summary,
    cliVersion: params.cliVersion ?? getCliVersion(),
    ts: new Date().toISOString(),
    ...(Object.keys(ratifiedBlobs).length > 0 ? { ratifiedBlobs } : {}),
  };

  const canonicalPayload = buildCanonicalReviewPayload(unsigned);
  if (params.confirmFn) {
    if (!(await params.confirmFn(canonicalPayload))) {
      throw new SplitScopeError("REVIEW_INVALID_STATE", "Signing aborted by user.");
    }
  } else if (!bypassTty) {
    if (!(await promptInteractiveSignConfirmation(canonicalPayload))) {
      throw new SplitScopeError("REVIEW_INVALID_STATE", "Signing aborted by user.");
    }
  }

  const sig = await signPayloadWithSshKeygen({
    payload: canonicalPayload,
    keyPath: params.keyPath,
    interactive: params.interactive ?? !bypassTty,
    env,
  });
  const attestation: ReviewAttestationV1 = { ...unsigned, sig };
  await appendCanonicalNote(ws.worktreeRoot, pending.tipSha, attestation, REVIEWS_NOTES_REF, env);
  return attestation;
}

/** Verifies a single `ReviewAttestationV1` signature against `allowed_signers` content. */
export async function verifyAttestationSignature(
  attestation: ReviewAttestationV1,
  allowedSignersContent: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ valid: boolean; error?: string }> {
  if (Object.hasOwn(attestation, "devTelemetry")) {
    return { valid: false, error: "Attestation must not contain devTelemetry." };
  }
  if (!attestation.sig || !attestation.signer) {
    return { valid: false, error: "Attestation missing signer or sig." };
  }
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lognexus-verify-"));
  if (process.platform !== "win32") await fsp.chmod(tmpDir, 0o700);
  const signersFile = path.join(tmpDir, "allowed_signers");
  const sigFile = path.join(tmpDir, "review.sig");
  try {
    await fsp.writeFile(signersFile, allowedSignersContent, "utf8");
    await fsp.writeFile(sigFile, `${attestation.sig.replace(/\r\n/g, "\n").trim()}\n`, "utf8");
    execFileSync(
      resolveSshKeygenBin(env),
      [
        "-Y",
        "verify",
        "-f",
        signersFile,
        "-I",
        attestation.signer,
        "-n",
        "lognexus-review",
        "-s",
        sigFile,
      ],
      {
        input: Buffer.from(buildCanonicalReviewPayload(attestation), "utf8"),
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
      },
    );
    return { valid: true };
  } catch (err: unknown) {
    return { valid: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function loadAllowedSignersText(
  worktreeRoot: string,
  opts: { signersCommitSha: string; allowedSignersContent?: string },
): string | null {
  if (opts.allowedSignersContent !== undefined) return opts.allowedSignersContent;
  const res = execGitSafe(["show", `${opts.signersCommitSha}:.lognexus/allowed_signers`], {
    cwd: worktreeRoot,
    allowNonZero: true,
  });
  return res.exitCode === 0 ? res.stdout : null;
}

/** Extracts validated full-OID (or `"DELETED"`) file ratifications from verified attestations. */
export function collectSignedRatifiedBlobs(
  attestations: readonly ReviewAttestationV1[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const att of attestations) {
    if (!att.ratifiedBlobs) continue;
    for (const [rawPath, rawOid] of Object.entries(att.ratifiedBlobs)) {
      const relPath = rawPath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
      if (
        !relPath ||
        path.posix.isAbsolute(relPath) ||
        relPath.startsWith("/") ||
        relPath.split("/").includes("..")
      ) {
        continue;
      }
      if (typeof rawOid !== "string" || !isValidRatifiedValue(rawOid)) continue;
      const trimmed = rawOid.trim();
      out[relPath] = trimmed.toUpperCase() === "DELETED" ? "DELETED" : trimmed.toLowerCase();
    }
  }
  return out;
}

/** Verifies linear history, clean trailers, cryptographic `sshsig` coverage, and `HEAD` attestation (fail-closed to `--base`). */
export async function verifyBranchReviews(params: {
  cwd?: string;
  baseRefOrSha?: string;
  headRefOrSha?: string;
  signersFromRef?: string;
  allowedSignersContent?: string;
  gateMode?: ReviewGateMode;
  env?: NodeJS.ProcessEnv;
  preloaded?: {
    rangeCommits?: RangeCommitInfo[];
    reviewNotes?:
      | ReadonlyMap<string, ParsedNoteRecordsResult<ReviewAttestationV1>>
      | ReadonlyMap<string, ParsedNoteRecordsResult>;
    branchDrift?: DriftReport;
  };
}): Promise<BranchVerificationResult> {
  const ws = resolveGitWorkspace(params.cwd);
  const sshKeygenBin = resolveSshKeygenBin(params.env);
  const baseRef = validateSafeCommitishRef(params.baseRefOrSha ?? "main", "baseRefOrSha");
  const headRef = validateSafeCommitishRef(params.headRefOrSha ?? "HEAD", "headRefOrSha");
  const effectiveSignersRef =
    params.signersFromRef !== undefined
      ? validateSafeCommitishRef(params.signersFromRef, "signersFromRef")
      : baseRef;
  const baseSha = execGitSafe(["rev-parse", "--verify", `${baseRef}^{commit}`], {
    cwd: ws.worktreeRoot,
  }).stdout;
  const headSha = execGitSafe(["rev-parse", "--verify", `${headRef}^{commit}`], {
    cwd: ws.worktreeRoot,
  }).stdout;
  const signersCommitSha = execGitSafe(
    ["rev-parse", "--verify", `${effectiveSignersRef}^{commit}`],
    {
      cwd: ws.worktreeRoot,
    },
  ).stdout;

  // MINOR-R2-2: signersFromRef MUST be an ancestor of baseRef (never HEAD or a branch commit).
  if (
    execGitSafe(["merge-base", "--is-ancestor", signersCommitSha, baseSha], {
      cwd: ws.worktreeRoot,
      allowNonZero: true,
    }).exitCode !== 0
  ) {
    return {
      valid: false,
      headAttested: false,
      uncoveredCommits: [],
      errors: [
        `signersFromRef "${effectiveSignersRef}" (${signersCommitSha.slice(0, 7)}) must be an ancestor of base "${baseRef}" (${baseSha.slice(0, 7)}).`,
      ],
      verifiedAttestations: [],
      ratifiedBlobs: {},
      sshKeygenBin,
    };
  }

  const mergeBase = execGitSafe(["merge-base", baseSha, headSha], { cwd: ws.worktreeRoot }).stdout;
  // B2: Policy, gate mode, and protectedPatterns remain anchored to baseSha (never weakened by signersFromRef).
  const gateMode = resolveEffectiveGateModeFromRef(ws.worktreeRoot, baseSha, params.gateMode);
  const policyAtBase = loadAuditPolicyFromGitRef(baseSha, ws.worktreeRoot);
  const protectedPatterns = resolveEffectiveProtectedPatterns(policyAtBase);

  const signersText = loadAllowedSignersText(ws.worktreeRoot, {
    signersCommitSha,
    allowedSignersContent: params.allowedSignersContent,
  });
  if (!signersText || signersText.trim() === "") {
    return {
      valid: false,
      headAttested: false,
      uncoveredCommits: [],
      errors: [`Missing .lognexus/allowed_signers in ref "${effectiveSignersRef}".`],
      verifiedAttestations: [],
      ratifiedBlobs: {},
      sshKeygenBin,
    };
  }
  const commits =
    params.preloaded?.rangeCommits ?? readRangeCommits(ws.worktreeRoot, mergeBase, headSha);
  if (commits.length === 0) {
    return {
      valid: false,
      headAttested: false,
      uncoveredCommits: [],
      errors: ["No commits in range to verify."],
      verifiedAttestations: [],
      ratifiedBlobs: {},
      sshKeygenBin,
    };
  }

  const errors: string[] = [];
  if (!policyAtBase.valid) {
    errors.push(...policyAtBase.errors);
  }
  const commitAuthorMap = new Map<string, string>();
  for (const commit of commits) {
    try {
      commitAuthorMap.set(commit.sha, assertCleanCommitMetadata(commit));
    } catch (err: unknown) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  const reviewNotesMap =
    params.preloaded?.reviewNotes ??
    readCommitNotesBatch<ReviewAttestationV1>(
      ws.worktreeRoot,
      commits.map((c) => c.sha),
      REVIEWS_NOTES_REF,
    );

  const coveredCommits = new Set<string>();
  const verifiedAttestations: ReviewAttestationV1[] = [];
  let headAttested = false;

  for (const commit of commits) {
    const parsedNote = reviewNotesMap.get(commit.sha) ?? {
      records: [],
      malformedLines: [],
      isLegacyMultiline: false,
    };
    const records = parsedNote.records as ReviewAttestationV1[];
    const malformedLines = parsedNote.malformedLines;
    for (const bad of malformedLines) {
      errors.push(`Malformed review NDJSON on ${commit.sha.slice(0, 7)}: ${bad.slice(0, 40)}`);
    }
    for (const att of records) {
      if (
        att.verdict !== "APPROVED" ||
        att.tipSha !== commit.sha ||
        !Array.isArray(att.commits) ||
        !att.commits.includes(commit.sha)
      ) {
        continue;
      }
      const expectedTreeSha =
        commit.treeSha ||
        execGitSafe(["rev-parse", "--verify", `${att.tipSha}^{tree}`], { cwd: ws.worktreeRoot })
          .stdout;
      if (expectedTreeSha !== att.treeSha) {
        errors.push(`Attestation treeSha mismatch on ${commit.sha.slice(0, 7)}.`);
        continue;
      }
      const sigCheck = await verifyAttestationSignature(att, signersText, params.env);
      if (!sigCheck.valid) {
        errors.push(
          `Invalid sshsig on ${commit.sha.slice(0, 7)}: ${sigCheck.error ?? "verify failed"}`,
        );
        continue;
      }
      let allSeparated = true;
      try {
        const reviewerParsed = parseAgentIdentity(att.reviewer);
        if (reviewerParsed.family.endsWith("/unresolved")) {
          errors.push(
            `Ambiguous reviewer identity "${att.reviewer}" on ${commit.sha.slice(0, 7)}.`,
          );
          allSeparated = false;
        } else {
          for (const coveredSha of att.commits) {
            const author = commitAuthorMap.get(coveredSha);
            if (!author) continue;
            const sep = evaluateReviewerSeparation(author, att.reviewer, gateMode);
            if (sep.violated && sep.severity === "error") {
              errors.push(`Review gate violation on ${coveredSha.slice(0, 7)}: ${sep.message}`);
              allSeparated = false;
            }
          }
        }
      } catch (err: unknown) {
        errors.push(
          `Invalid reviewer attestation on ${commit.sha.slice(0, 7)}: ${err instanceof Error ? err.message : String(err)}`,
        );
        allSeparated = false;
      }
      if (!allSeparated) continue;
      for (const coveredSha of att.commits) coveredCommits.add(coveredSha);
      verifiedAttestations.push(att);
      if (commit.sha === headSha) headAttested = true;
    }
  }

  const uncoveredCommits = commits.map((c) => c.sha).filter((sha) => !coveredCommits.has(sha));
  if (uncoveredCommits.length > 0) {
    errors.push(
      `Uncovered commits without APPROVED sshsig: ${uncoveredCommits.map((s) => s.slice(0, 7)).join(", ")}`,
    );
  }
  if (!headAttested) {
    errors.push(`HEAD (${headSha.slice(0, 7)}) has no valid APPROVED sshsig attestation.`);
  }

  const ratifiedBlobs = collectSignedRatifiedBlobs(verifiedAttestations);
  const protectedDrift =
    params.preloaded?.branchDrift ??
    detectBranchRangeDrift(
      ws,
      mergeBase,
      headSha,
      { allowedFiles: ["**/*"], forbiddenFiles: [] },
      { ratifiedBlobs, protectedPatterns },
    );
  if (protectedDrift.forbiddenTouched.length > 0) {
    errors.push(
      `Unratified protected files modified in range: ${protectedDrift.forbiddenTouched.join(", ")}`,
    );
  }

  return {
    valid: errors.length === 0,
    headAttested,
    uncoveredCommits,
    errors,
    verifiedAttestations,
    ratifiedBlobs,
    sshKeygenBin,
    branchDrift: protectedDrift,
  };
}
