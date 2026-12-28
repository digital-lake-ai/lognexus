import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { loadAuditPolicyFromGitRef, resolveEffectiveSshsigRequirement } from "../audit/policy.js";
import {
  assertCleanCommitMetadata,
  classifyReviewPairing,
  evaluateReviewerSeparation,
  type ObservedReviewPairing,
  type ParsedCommitMeta,
  type PendingReviewRecord,
  parseAgentIdentity,
  type ReviewGateMode,
  type ReviewGatePolicy,
  readRangeCommits,
  resolveEnforcedGateFromRef,
  signTaskReview,
  TEST_TTY_BYPASS_SYMBOL,
  validateSafeCommitishRef,
  verifyBranchReviews,
} from "../audit/sshsig-review.js";
import { execGitSafe, type GitWorkspacePaths, resolveGitWorkspace } from "../git/git-safe.js";
import { rejectNotesReference } from "../git/safe.js";
import { LOGNEXUS_NOTES_REF, REVIEWS_NOTES_REF, syncNotes } from "../notes/ndjson-notes.js";
import {
  collectActiveScopeBranches,
  compareTaskIdsNatural,
  computeBranchRatifiableBlobs,
  type GitWorktreeEntry,
  gcOrphanScopes,
  hasZeroCommitsAheadOfBase,
  isInvalidPlaceholderIdentity,
  isResidualBranchName,
  isScopeMergedIntoBase,
  listGitWorktrees,
  listLocalBranchTips,
  listMergedLocalBranches,
  listRemoteTrackingBranches,
  parseScopeIdentifier,
  pruneGitWorktrees,
  resolveBaseCommitRef,
  resolveResidualBranchPrefixes,
  scopeKeyToBranch,
} from "../state/split-scope.js";
import type { ScopeStateV2 } from "../state/upstream-adapter.js";
import {
  isTelemetryActive,
  syncSessionUsage,
  syncTelemetryFromGitNotes,
} from "../telemetry/collector.js";
import { formatSealDryRunHud } from "../ui/banner.js";
import { isAgentOrNonInteractive, readJsonResilient, SplitScopeError } from "../utils/ntfs-io.js";
import { getCliVersion } from "../version.js";
import {
  executeSafePrMerge,
  queryGitHubPullRequestHead,
  type RemotePullRequestHeadInfo,
  validatePrRef,
} from "./merge.js";

export { formatSealDryRunHud } from "../ui/banner.js";

const SIGNER_PRINCIPAL_REGEX = /^[^\s,"'<>]+$/;

function quoteShellArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

export type WorktreeCleanState = "clean" | "dirty" | "missing";

export interface RetainedWorktreeInfo {
  branch: string;
  worktreePath: string;
  state: WorktreeCleanState;
  isCurrentCandidate: boolean;
  removeCommand: string;
  deleteBranchCommand: string;
}

export interface SealResidualsReport {
  retainedWorktrees: RetainedWorktreeInfo[];
  prunableFreeBranches: string[];
  cleanedFreeBranches: string[];
  failedFreeBranches: string[];
}

export interface ActiveScopeSummary {
  scopeKey: string;
  branch: string;
  tipSha: string;
  baseSha: string | null;
  linkedIssueId?: number;
  status: string;
  activeTask: string | null;
  pendingTasks: string[];
  completedTasks: string[];
  approvedReviewTask: string | null;
  approvedReviewer: string | null;
  changesRequestedTasks?: string[];
  updatedAt: string;
}

export interface SealCandidate {
  scopeKey: string;
  branch: string;
  tipSha: string;
  pending: PendingReviewRecord;
}

export type SealResultSnapshot = Omit<SealPipelineResult, "renderedHud" | "renderedResiduals">;

export interface SealRenderHooks {
  /** Strictly read-only dry-run HUD formatter executed AFTER gate validation (`C-m6`). */
  renderDryRunHud?: (snapshot: Readonly<SealResultSnapshot>) => string;
  /** Strictly read-only worktree/branch residuals formatter executed AFTER gate validation (`C-m6`). */
  formatResiduals?: (report: Readonly<SealResidualsReport>) => string;
}

export interface SealPipelineParams {
  cwd?: string;
  explicitScope?: string;
  prRef?: string;
  baseRef?: string;
  remote?: string;
  requireSshsig?: boolean;
  keyPath?: string;
  signer?: string;
  ratifiedBlobs?: Record<string, string>;
  ratifyProtected?: boolean;
  normalizeNotes?: boolean;
  cliVersion?: string;
  dryRun?: boolean;
  skipPostSync?: boolean;
  hooks?: SealRenderHooks;
  confirmFn?: (confirmationPayload: string) => Promise<boolean>;
  inspectRemotePrFn?: (prRef?: string) => RemotePullRequestHeadInfo;
  ghMergeExecFn?: (ghArgs: string[], body: string) => void;
  env?: NodeJS.ProcessEnv;
  isTty?: boolean;
  [TEST_TTY_BYPASS_SYMBOL]?: boolean;
}

export interface SealPipelineResult {
  dryRun: boolean;
  signed: boolean;
  synced: boolean;
  merged: boolean;
  scopeKey: string;
  branch: string;
  baseBranch: string;
  taskId: string;
  tipSha: string;
  prRef: string;
  plannedBy: string[];
  authors: string[];
  signer: string;
  reviewer: string;
  configuredGate: ReviewGatePolicy;
  enforcedGate: ReviewGateMode;
  observedPairing: ObservedReviewPairing;
  pendingMetadataDrift?: boolean;
  pendingDriftWarnings?: string[];
  callerOnBaseBranch: boolean;
  mainWorktreePath?: string | null;
  requireSshsig: boolean;
  linkedWorktreeHeld: boolean;
  heldWorktreePath?: string | null;
  heldWorktreeState?: WorktreeCleanState | null;
  residuals?: SealResidualsReport;
  commitCount: number;
  commitSubjects: string[];
  changedFiles: string[];
  asciiGraph: string;
  archivedScopes: string[];
  postSyncPulled?: boolean;
  changedLockfiles?: string[];
  postPullNotice?: string;
  gateBlockers?: string[];
  renderedHud?: string;
  renderedResiduals?: string;
}

const LOCKFILE_SYNC_COMMANDS: Readonly<Record<string, string>> = {
  "package-lock.json": "npm ci",
  "npm-shrinkwrap.json": "npm ci",
  "pnpm-lock.yaml": "pnpm install --frozen-lockfile",
  "yarn.lock": "yarn install --immutable",
  "bun.lock": "bun install --frozen-lockfile",
  "bun.lockb": "bun install --frozen-lockfile",
  "uv.lock": "uv sync --frozen",
  "poetry.lock": "poetry install --sync",
  "Cargo.lock": "cargo fetch --locked",
};

function detectChangedLockfiles(changedFiles: readonly string[]): {
  lockfiles: string[];
  syncCommands: string[];
} {
  const lockfiles: string[] = [];
  const commandsSet = new Set<string>();
  for (const filePath of changedFiles) {
    const base = path.posix.basename(filePath.replace(/\\/g, "/"));
    const syncCmd = Object.hasOwn(LOCKFILE_SYNC_COMMANDS, base)
      ? LOCKFILE_SYNC_COMMANDS[base]
      : undefined;
    if (syncCmd) {
      lockfiles.push(filePath);
      commandsSet.add(syncCmd);
    }
  }
  return { lockfiles, syncCommands: Array.from(commandsSet) };
}

interface TipReviewInspection {
  approved: PendingReviewRecord | null;
  rejectedTasks: string[];
  conflictingReviewers: boolean;
}

function normalizeFsPath(p: string): string {
  let resolved: string;
  try {
    resolved = fs.realpathSync.native(p);
  } catch {
    resolved = path.resolve(p);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSupportedScopeDir(dirName: string, extraPrefixes?: readonly string[]): string | null {
  try {
    return parseScopeIdentifier(dirName, extraPrefixes).branch;
  } catch {
    return null;
  }
}

export function isBranchHeldByOtherWorktree(
  ws: GitWorkspacePaths,
  branch: string,
  worktrees: readonly GitWorktreeEntry[] = listGitWorktrees(ws),
): boolean {
  const selfNorm = normalizeFsPath(ws.worktreeRoot);
  return worktrees.some(
    (wt) =>
      !wt.bare &&
      !wt.prunable &&
      wt.branch === branch &&
      normalizeFsPath(wt.worktreePath) !== selfNorm,
  );
}

function findOtherWorktreeHoldingBranch(
  ws: GitWorkspacePaths,
  branch: string,
  worktrees: readonly GitWorktreeEntry[] = listGitWorktrees(ws),
): GitWorktreeEntry | null {
  const selfNorm = normalizeFsPath(ws.worktreeRoot);
  return (
    worktrees.find(
      (wt) =>
        !wt.bare &&
        !wt.prunable &&
        wt.branch === branch &&
        normalizeFsPath(wt.worktreePath) !== selfNorm,
    ) ?? null
  );
}

function inspectWorktreeCleanState(worktreePath: string): WorktreeCleanState {
  if (!fs.existsSync(worktreePath)) return "missing";
  const res = execGitSafe(["status", "--porcelain"], { cwd: worktreePath, allowNonZero: true });
  if (res.exitCode !== 0) return "missing";
  return res.stdout.trim() === "" ? "clean" : "dirty";
}

export async function inspectAndCleanResiduals(params: {
  ws: GitWorkspacePaths;
  baseBranch: string;
  baseRefOrSha: string;
  candidateBranch: string;
  includeCandidateInRetained: boolean;
  knownCandidateWorktreeState?: WorktreeCleanState | null;
  dryRun: boolean;
  allowSafeBranchDelete: boolean;
  extraPrefixes?: readonly string[];
  worktrees?: readonly GitWorktreeEntry[];
}): Promise<SealResidualsReport> {
  const {
    ws,
    baseBranch,
    baseRefOrSha,
    candidateBranch,
    includeCandidateInRetained,
    knownCandidateWorktreeState,
    dryRun,
    allowSafeBranchDelete,
    extraPrefixes,
  } = params;
  pruneGitWorktrees(ws.worktreeRoot);

  const selfNorm = normalizeFsPath(ws.worktreeRoot);
  const isHexSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(baseRefOrSha.trim());
  const resolvedBaseCommit = isHexSha
    ? baseRefOrSha.trim()
    : resolveBaseCommitRef(ws.worktreeRoot, baseRefOrSha);
  const worktrees =
    params.worktrees && !params.worktrees.some((wt) => wt.prunable)
      ? params.worktrees
      : listGitWorktrees(ws, { prune: false });
  const heldByOtherWt = new Map<string, GitWorktreeEntry>();
  const activeWorktreeBranches = new Set<string>();
  for (const wt of worktrees) {
    if (!wt.bare && !wt.prunable && wt.branch) {
      activeWorktreeBranches.add(wt.branch);
      if (normalizeFsPath(wt.worktreePath) !== selfNorm) {
        heldByOtherWt.set(wt.branch, wt);
      }
    }
  }

  const allowedPrefixes = resolveResidualBranchPrefixes(
    ws.worktreeRoot,
    extraPrefixes,
    baseRefOrSha || baseBranch,
  );
  const resolvedExtraPrefixes = allowedPrefixes.filter(
    (prefix) => prefix !== "issue" && prefix !== "security",
  );
  const mergedBranches = resolvedBaseCommit
    ? listMergedLocalBranches(ws.worktreeRoot, resolvedBaseCommit)
    : new Set<string>();
  const retainedWorktrees: RetainedWorktreeInfo[] = [];
  const prunableFreeBranches: string[] = [];
  const cleanedFreeBranches: string[] = [];
  const failedFreeBranches: string[] = [];

  if (includeCandidateInRetained) {
    const candidateWt = heldByOtherWt.get(candidateBranch);
    if (candidateWt) {
      retainedWorktrees.push({
        branch: candidateBranch,
        worktreePath: candidateWt.worktreePath,
        state: knownCandidateWorktreeState ?? inspectWorktreeCleanState(candidateWt.worktreePath),
        isCurrentCandidate: true,
        removeCommand: `git worktree remove ${quoteShellArg(candidateWt.worktreePath)}`,
        deleteBranchCommand: `git branch -d ${quoteShellArg(candidateBranch)}`,
      });
    }
  }

  const residualCandidates = Array.from(mergedBranches)
    .filter(
      (b) =>
        b !== baseBranch &&
        b !== "main" &&
        b !== "master" &&
        isResidualBranchName(b, allowedPrefixes) &&
        !(includeCandidateInRetained && b === candidateBranch),
    )
    .sort();
  const activeScopeBranches = await collectActiveScopeBranches(ws, resolvedExtraPrefixes);
  const remoteBranches = listRemoteTrackingBranches(ws.worktreeRoot);

  for (const branch of residualCandidates) {
    if (activeScopeBranches.has(branch)) continue;
    const heldWt = heldByOtherWt.get(branch);

    if (heldWt) {
      retainedWorktrees.push({
        branch,
        worktreePath: heldWt.worktreePath,
        state: inspectWorktreeCleanState(heldWt.worktreePath),
        isCurrentCandidate: branch === candidateBranch,
        removeCommand: `git worktree remove ${quoteShellArg(heldWt.worktreePath)}`,
        deleteBranchCommand: `git branch -d ${quoteShellArg(branch)}`,
      });
      continue;
    }

    if (activeWorktreeBranches.has(branch)) continue;
    const allowStaleCandidateRemote =
      !dryRun && allowSafeBranchDelete && branch === candidateBranch;
    if (!allowStaleCandidateRemote && remoteBranches.has(branch)) continue;
    if (
      !resolvedBaseCommit ||
      !hasZeroCommitsAheadOfBase(ws.worktreeRoot, resolvedBaseCommit, branch)
    ) {
      continue;
    }

    if (!dryRun && allowSafeBranchDelete) {
      const delRes = execGitSafe(["branch", "-d", branch], {
        cwd: ws.worktreeRoot,
        allowNonZero: true,
      });
      if (delRes.exitCode === 0) cleanedFreeBranches.push(branch);
      else failedFreeBranches.push(branch);
    } else {
      prunableFreeBranches.push(branch);
    }
  }

  retainedWorktrees.sort((a, b) => a.branch.localeCompare(b.branch));

  return {
    retainedWorktrees,
    prunableFreeBranches,
    cleanedFreeBranches,
    failedFreeBranches,
  };
}

/**
 * MEDIUM-1 fix: inspects ALL `*.pending.json` records matching `tipSha` in `scopeKey`.
 * Any `CHANGES_REQUESTED` verdict or conflicting multi-reviewer approval invalidates approval fail-closed.
 */
async function inspectTipReviews(
  scopeDir: string,
  scopeKey: string,
  tipSha: string,
): Promise<TipReviewInspection> {
  const reviewsDir = path.join(scopeDir, "reviews");
  if (!fs.existsSync(reviewsDir)) {
    return { approved: null, rejectedTasks: [], conflictingReviewers: false };
  }
  const entries = await fsp.readdir(reviewsDir, { withFileTypes: true });
  const approvedMatches: PendingReviewRecord[] = [];
  const rejectedTasks: string[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".pending.json")) continue;
    const rec = await readJsonResilient<PendingReviewRecord>(path.join(reviewsDir, entry.name));
    if (!rec || rec.scope !== scopeKey || rec.tipSha !== tipSha) continue;
    if (rec.verdict === "APPROVED") {
      approvedMatches.push(rec);
    } else {
      rejectedTasks.push(rec.task);
    }
  }

  if (rejectedTasks.length > 0) {
    rejectedTasks.sort();
    return { approved: null, rejectedTasks, conflictingReviewers: false };
  }
  if (approvedMatches.length === 0) {
    return { approved: null, rejectedTasks: [], conflictingReviewers: false };
  }

  const distinctReviewers = new Set(approvedMatches.map((m) => m.reviewer.trim().toLowerCase()));
  if (distinctReviewers.size > 1) {
    return { approved: null, rejectedTasks: [], conflictingReviewers: true };
  }

  approvedMatches.sort((a, b) => {
    if (Boolean(a.allRangeCommits) !== Boolean(b.allRangeCommits)) {
      return a.allRangeCommits ? -1 : 1;
    }
    return b.preparedAt.localeCompare(a.preparedAt);
  });
  return { approved: approvedMatches[0] ?? null, rejectedTasks: [], conflictingReviewers: false };
}

/** Lists all active non-merged local scopes in `<gitCommonDir>/lognexus/scopes/` sorted by `updatedAt` descending. */
export async function listActiveScopes(
  params: { cwd?: string; baseBranch?: string } = {},
): Promise<ActiveScopeSummary[]> {
  const ws = resolveGitWorkspace(params.cwd);
  const scopesRoot = path.join(ws.gitCommonDir, "lognexus", "scopes");
  if (!fs.existsSync(scopesRoot)) return [];

  const baseBranch = params.baseBranch ?? "main";
  const resolvedBase = resolveBaseCommitRef(ws.worktreeRoot, baseBranch);
  const policyAtBase = resolvedBase
    ? loadAuditPolicyFromGitRef(resolvedBase, ws.worktreeRoot)
    : null;
  const extraPrefixes = policyAtBase?.extraBranchPrefixes;

  const entries = await fsp.readdir(scopesRoot, { withFileTypes: true });
  const branchTips = listLocalBranchTips(ws.worktreeRoot);
  let mergedBranches: Set<string> | undefined;
  const summaries: ActiveScopeSummary[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const branch = isSupportedScopeDir(entry.name, extraPrefixes);
    if (!branch) continue;
    const tipSha = branchTips.get(branch);
    if (!tipSha) continue;

    const scopeDir = path.join(scopesRoot, entry.name);
    const state = await readJsonResilient<ScopeStateV2>(path.join(scopeDir, "state.json"));
    if (state?.baseSha && tipSha !== state.baseSha && resolvedBase) {
      mergedBranches ??= listMergedLocalBranches(ws.worktreeRoot, resolvedBase);
      if (isScopeMergedIntoBase(ws, state, tipSha, baseBranch, { resolvedBase, mergedBranches })) {
        continue;
      }
    }

    const inspection = await inspectTipReviews(scopeDir, entry.name, tipSha);
    const tasksObj = state?.tasks ?? {};
    const pendingTasks = Object.values(tasksObj)
      .filter((t) => !t.completed)
      .map((t) => t.id)
      .sort(compareTaskIdsNatural);
    const completedTasks = Object.values(tasksObj)
      .filter((t) => Boolean(t.completed))
      .map((t) => t.id)
      .sort(compareTaskIdsNatural);

    summaries.push({
      scopeKey: entry.name,
      branch,
      tipSha,
      baseSha: state?.baseSha ?? null,
      ...(state?.linkedIssueId !== undefined ? { linkedIssueId: state.linkedIssueId } : {}),
      status: state?.status ?? "ACTIVE",
      activeTask: state?.activeTask ?? null,
      pendingTasks,
      completedTasks,
      approvedReviewTask: inspection.approved?.task ?? null,
      approvedReviewer: inspection.approved?.reviewer ?? null,
      ...(inspection.rejectedTasks.length > 0
        ? { changesRequestedTasks: inspection.rejectedTasks }
        : {}),
      updatedAt: state?.updatedAt ?? inspection.approved?.preparedAt ?? "",
    });
  }

  summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return summaries;
}

/** Discovers the unique scope with an APPROVED pending review matching a live unmerged branch tip (`F-1`, `MEDIUM-1`). */
export async function discoverSealCandidate(
  ws: GitWorkspacePaths,
  explicitScope?: string,
  baseRefOrSha = "main",
  extraPrefixes?: readonly string[],
): Promise<SealCandidate> {
  const scopesRoot = path.join(ws.gitCommonDir, "lognexus", "scopes");
  if (!fs.existsSync(scopesRoot)) {
    throw new SplitScopeError("SCOPE_NOT_FOUND", "No active scopes found in --git-common-dir.");
  }

  const resolvedBase = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(baseRefOrSha.trim())
    ? baseRefOrSha.trim()
    : resolveBaseCommitRef(ws.worktreeRoot, baseRefOrSha);
  const policyAtBase = resolvedBase
    ? loadAuditPolicyFromGitRef(resolvedBase, ws.worktreeRoot)
    : null;
  const effectiveExtraPrefixes = extraPrefixes ?? policyAtBase?.extraBranchPrefixes;

  let targetKeys: string[];
  if (explicitScope && explicitScope.trim() !== "") {
    targetKeys = [parseScopeIdentifier(explicitScope, effectiveExtraPrefixes).scopeKey];
  } else {
    const entries = await fsp.readdir(scopesRoot, { withFileTypes: true });
    targetKeys = entries
      .filter(
        (e) => e.isDirectory() && isSupportedScopeDir(e.name, effectiveExtraPrefixes) !== null,
      )
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, "en"));
  }

  const branchTips = listLocalBranchTips(ws.worktreeRoot);
  let mergedBranches: Set<string> | undefined;
  const candidates: SealCandidate[] = [];
  const blockedDiagnostics: string[] = [];
  const liveUnmergedScopes: Array<{
    scopeKey: string;
    branch: string;
    tipSha: string;
    reviewStatus: string;
  }> = [];

  for (const scopeKey of targetKeys) {
    const branch = scopeKeyToBranch(scopeKey, effectiveExtraPrefixes);
    const tipSha = branchTips.get(branch);
    if (!tipSha) {
      if (explicitScope) {
        throw new SplitScopeError(
          "SCOPE_NOT_FOUND",
          `Local branch "${branch}" for scope "${scopeKey}" does not exist.`,
        );
      }
      continue;
    }
    const scopeDir = path.join(scopesRoot, scopeKey);
    const state = await readJsonResilient<ScopeStateV2>(path.join(scopeDir, "state.json"));
    if (state?.baseSha && tipSha !== state.baseSha && resolvedBase) {
      mergedBranches ??= listMergedLocalBranches(ws.worktreeRoot, resolvedBase);
      if (
        isScopeMergedIntoBase(ws, state, tipSha, baseRefOrSha, { resolvedBase, mergedBranches })
      ) {
        if (explicitScope) {
          throw new SplitScopeError(
            "REVIEW_INVALID_STATE",
            `Scope "${scopeKey}" (${branch}) is already merged into "${baseRefOrSha}".`,
          );
        }
        continue;
      }
    }
    const inspection = await inspectTipReviews(scopeDir, scopeKey, tipSha);
    let reviewStatus = "NONE";
    if (inspection.rejectedTasks.length > 0) {
      reviewStatus = `CHANGES_REQUESTED (${inspection.rejectedTasks.join(",")})`;
      blockedDiagnostics.push(
        `Scope "${scopeKey}" has CHANGES_REQUESTED (${inspection.rejectedTasks.join(",")}) at tip ${tipSha.slice(0, 7)}`,
      );
    } else if (inspection.conflictingReviewers) {
      reviewStatus = "CONFLICTING_REVIEWERS";
      blockedDiagnostics.push(
        `Scope "${scopeKey}" has conflicting APPROVED reviewers at tip ${tipSha.slice(0, 7)}`,
      );
    } else if (inspection.approved) {
      reviewStatus = `APPROVED (${inspection.approved.task} by ${inspection.approved.reviewer})`;
      candidates.push({ scopeKey, branch, tipSha, pending: inspection.approved });
    }
    liveUnmergedScopes.push({ scopeKey, branch, tipSha, reviewStatus });
  }

  if ((!explicitScope || explicitScope.trim() === "") && liveUnmergedScopes.length >= 2) {
    const scopeLines = liveUnmergedScopes
      .map(
        (s) =>
          `  - ${s.scopeKey} (branch: ${s.branch} @ ${s.tipSha.slice(0, 7)}, review: ${s.reviewStatus})`,
      )
      .join("\n");
    throw new SplitScopeError(
      "INVALID_SCOPE_KEY",
      `Multiple live unmerged scopes exist (${liveUnmergedScopes.length}); --scope is required to disambiguate:\n${scopeLines}\nDisambiguate with: npx lognexus seal --scope <scopeKey>`,
    );
  }

  if (explicitScope && blockedDiagnostics.length > 0) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `${blockedDiagnostics.join("; ")}. Commit fixes and re-run review prepare first.`,
    );
  }
  if (candidates.length === 0) {
    const detail = blockedDiagnostics.length > 0 ? ` (${blockedDiagnostics.join("; ")})` : "";
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `No APPROVED pending review matching a live branch tip was found${detail}. Run review prepare first.`,
    );
  }
  if (candidates.length > 1) {
    const list = candidates
      .map((c) => `${c.scopeKey} (${c.pending.task} @ ${c.tipSha.slice(0, 7)})`)
      .join(", ");
    throw new SplitScopeError(
      "AMBIGUOUS_DETACHED_SCOPE",
      `Multiple scopes have APPROVED pending reviews (${list}). Disambiguate with: npx lognexus seal --scope <scopeKey>`,
    );
  }
  return candidates[0] as SealCandidate;
}

export function resolveDefaultSigner(
  ws: GitWorkspacePaths,
  baseSha: string,
  explicitSigner?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromFlagOrEnv = explicitSigner?.trim() || env.LOGNEXUS_SIGNER?.trim();
  if (fromFlagOrEnv) {
    if (!SIGNER_PRINCIPAL_REGEX.test(fromFlagOrEnv)) {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        `Invalid signer principal "${fromFlagOrEnv}".`,
      );
    }
    return fromFlagOrEnv;
  }

  const signersBlob = execGitSafe(["show", `${baseSha}:.lognexus/allowed_signers`], {
    cwd: ws.worktreeRoot,
    allowNonZero: true,
  });
  if (signersBlob.exitCode === 0 && signersBlob.stdout) {
    const principals = signersBlob.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#"))
      .map((l) => l.split(/\s+/)[0] ?? "")
      .filter((p) => SIGNER_PRINCIPAL_REGEX.test(p));
    const uniquePrincipals = Array.from(new Set(principals));
    if (uniquePrincipals.length === 1) {
      return uniquePrincipals[0] as string;
    }
  }

  const gitEmail = execGitSafe(["config", "user.email"], {
    cwd: ws.worktreeRoot,
    allowNonZero: true,
  }).stdout.trim();
  if (gitEmail && SIGNER_PRINCIPAL_REGEX.test(gitEmail)) {
    return gitEmail;
  }

  throw new SplitScopeError(
    "REVIEW_INVALID_STATE",
    "Could not infer signer principal automatically. Pass --signer <email> or set git config user.email.",
  );
}

/** Resolves SSH private key path, falling back to `~/.ssh/lognexus_review_key` when overrides are empty. */
export function resolveReviewKeyPath(
  explicitKeyPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const rawKeyOverride = explicitKeyPath?.trim() || env.LOGNEXUS_REVIEW_KEY?.trim() || undefined;
  return path.resolve(rawKeyOverride ?? path.join(os.homedir(), ".ssh", "lognexus_review_key"));
}

function findWorktreeHoldingBranch(
  ws: GitWorkspacePaths,
  branchName: string,
  worktrees: readonly GitWorktreeEntry[] = listGitWorktrees(ws),
): string | null {
  return worktrees.find((wt) => !wt.bare && wt.branch === branchName)?.worktreePath ?? null;
}

function collectRangeLineageAndGraph(
  worktreeRoot: string,
  baseSha: string,
  tipSha: string,
  ignoredRefPrefixes: readonly string[] = [],
): {
  commits: ParsedCommitMeta[];
  mergeBase: string;
  plannedBy: string[];
  authors: string[];
  commitSubjects: string[];
  changedFiles: string[];
  asciiGraph: string;
} {
  const mergeBase = execGitSafe(["merge-base", baseSha, tipSha], { cwd: worktreeRoot }).stdout;
  const plannedRaw = execGitSafe(
    [
      "log",
      "--reverse",
      "--format=%(trailers:key=Planned-by,valueonly,separator=%x1f)",
      `${mergeBase}..${tipSha}`,
    ],
    { cwd: worktreeRoot },
  ).stdout;
  const plannedBy = Array.from(
    new Set(
      plannedRaw
        .split("\u001f")
        .flatMap((part) => part.split(/\r?\n/))
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !isInvalidPlaceholderIdentity(s)),
    ),
  );

  const commits = readRangeCommits(worktreeRoot, mergeBase, tipSha);
  const authors = Array.from(
    new Set(commits.flatMap((c) => c.authors).filter((a) => !isInvalidPlaceholderIdentity(a))),
  );
  const commitSubjects = commits.map((c) => `${c.sha.slice(0, 7)} ${c.subject}`);

  const diffRes = execGitSafe(
    ["diff-tree", "--no-commit-id", "-r", "-M", "-z", mergeBase, tipSha],
    {
      cwd: worktreeRoot,
      trimOutput: false,
    },
  );
  const tokens = diffRes.stdout.split("\0");
  const touched = new Set<string>();
  for (let i = 0; i < tokens.length; i += 1) {
    const meta = tokens[i];
    if (!meta?.startsWith(":")) continue;
    const status = meta.trim().split(/\s+/).pop() ?? "";
    const p1 = tokens[++i];
    if (p1) touched.add(p1);
    if ((status.startsWith("R") || status.startsWith("C")) && tokens[i + 1]) {
      const p2 = tokens[++i];
      if (p2) touched.add(p2);
    }
  }
  const changedFiles = Array.from(touched).sort();

  const anchorRes = execGitSafe(["rev-parse", "--verify", "--quiet", `${mergeBase}~2^{commit}`], {
    cwd: worktreeRoot,
    allowNonZero: true,
  });
  const excludedAnchorParents: string[] = [];
  if (anchorRes.exitCode === 0 && anchorRes.stdout.trim()) {
    const parentsRes = execGitSafe(["rev-parse", `${anchorRes.stdout.trim()}^@`], {
      cwd: worktreeRoot,
      allowNonZero: true,
    });
    if (parentsRes.exitCode === 0 && parentsRes.stdout) {
      for (const line of parentsRes.stdout.split(/\r?\n/)) {
        const sha = line.trim();
        if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)) {
          excludedAnchorParents.push(`^${sha}`);
        }
      }
    }
  }

  const normalizedIgnoredGlobs = Array.from(
    new Set([
      "refs/notes/*",
      ...ignoredRefPrefixes.map((p) => {
        const clean = p.trim();
        return clean.endsWith("*") ? clean : clean.endsWith("/") ? `${clean}*` : `${clean}/*`;
      }),
    ]),
  );

  const asciiGraph = execGitSafe(
    [
      "log",
      "--no-color",
      "--graph",
      "--oneline",
      "--decorate=short",
      ...normalizedIgnoredGlobs.map((g) => `--exclude=${g}`),
      ...normalizedIgnoredGlobs.map((g) => `--decorate-refs-exclude=${g}`),
      ...excludedAnchorParents,
      tipSha,
      baseSha,
      "-n",
      "12",
    ],
    { cwd: worktreeRoot, allowNonZero: true },
  ).stdout;

  return { mergeBase, commits, plannedBy, authors, commitSubjects, changedFiles, asciiGraph };
}

/**
 * MEDIUM-2 fix: fetches `<remote>/<base>` and enforces exact parity between local `<base>` and `<remote>/<base>`
 * so an outdated local base branch cannot silently downgrade policy or `requireSshsig`.
 */
function verifyAndFetchAuthoritativeBaseSha(
  ws: GitWorkspacePaths,
  remote: string,
  baseRef: string,
  normalizedBaseBranch: string,
): string {
  const remoteUrlRes = execGitSafe(["remote", "get-url", remote], {
    cwd: ws.worktreeRoot,
    allowNonZero: true,
  });
  if (remoteUrlRes.exitCode !== 0) {
    throw new SplitScopeError("REVIEW_INVALID_STATE", `Git remote "${remote}" is not configured.`);
  }
  const trackingRef = `refs/remotes/${remote}/${normalizedBaseBranch}`;
  const fetchRes = execGitSafe(
    ["fetch", "--no-tags", remote, `+refs/heads/${normalizedBaseBranch}:${trackingRef}`],
    {
      cwd: ws.worktreeRoot,
      allowNonZero: true,
    },
  );
  if (fetchRes.exitCode !== 0) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `Failed to fetch "${remote}/${normalizedBaseBranch}" before seal; cannot verify authoritative baseline.`,
    );
  }
  const remoteBaseSha = execGitSafe(["rev-parse", "--verify", `${trackingRef}^{commit}`], {
    cwd: ws.worktreeRoot,
  }).stdout;
  const localBaseRes = execGitSafe(["rev-parse", "--verify", `${baseRef}^{commit}`], {
    cwd: ws.worktreeRoot,
    allowNonZero: true,
  });
  if (localBaseRes.exitCode === 0 && localBaseRes.stdout !== remoteBaseSha) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `Local "${normalizedBaseBranch}" (${localBaseRes.stdout.slice(0, 7)}) is out of sync with "${remote}/${normalizedBaseBranch}" (${remoteBaseSha.slice(0, 7)}). Sync local "${normalizedBaseBranch}" (git pull --ff-only) before sealing.`,
    );
  }
  return remoteBaseSha;
}

async function promptStandardSealConfirmation(summaryText: string): Promise<boolean> {
  process.stderr.write(`[SEAL TRAILER GATE] ${summaryText}\n`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question("Seal and merge this PR (--no-ff)? Type 'yes' to continue: ");
    return answer.trim() === "yes";
  } finally {
    rl.close();
  }
}

/** Merges auto-computed protected-blob ratifications with explicit `--ratify` entries, failing closed on conflicts. */
export function mergeRatifiedBlobs(
  computed: Readonly<Record<string, string>>,
  explicit?: Readonly<Record<string, string>>,
): Record<string, string> | undefined {
  const merged: Record<string, string> = {};
  for (const [rawPath, rawVal] of Object.entries(computed)) {
    const relPath = rawPath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
    const trimmed = rawVal.trim();
    merged[relPath] = trimmed.toUpperCase() === "DELETED" ? "DELETED" : trimmed.toLowerCase();
  }
  if (explicit) {
    for (const [rawPath, rawVal] of Object.entries(explicit)) {
      const relPath = rawPath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
      const trimmed = rawVal.trim();
      const normVal = trimmed.toUpperCase() === "DELETED" ? "DELETED" : trimmed.toLowerCase();
      if (Object.hasOwn(merged, relPath) && merged[relPath] !== normVal) {
        throw new SplitScopeError(
          "REVIEW_INVALID_STATE",
          `Conflicting ratification for "${relPath}": --ratify-protected computed "${merged[relPath]}" vs explicit --ratify "${normVal}".`,
        );
      }
      merged[relPath] = normVal;
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Deterministic human-TTY closing pipeline (`lognexus seal`):
 * 1. Verifies interactive human TTY and base checkout cleanliness (`R2`).
 * 2. Fetches `<remote>/<base>` and enforces local/remote parity (`MEDIUM-2`).
 * 3. Resolves base-anchored policy and monotonic opt-in `sshsig` requirement.
 * 4. Discovers the unique APPROVED candidate without `CHANGES_REQUESTED` conflicts (`MEDIUM-1`, `F-1`).
 * 5. Verifies open PR head OID / branch / base parity (`P5`, `LOW-1`).
 * 6. Re-evaluates `review_gate` from `baseSha` across every commit (`M2 + P2`) BEFORE hooks or prompts.
 * 7. Runs read-only `C-m6` render hooks (`SealRenderHooks`) on deep-frozen snapshots.
 * 8. Optionally signs (`sshsig` opt-in), syncs notes, merges `--no-ff`, pulls `base`, and cleans free merged branches (`F-1`).
 */
export async function executeSafeSeal(
  params: SealPipelineParams = {},
): Promise<SealPipelineResult> {
  const env = params.env ?? process.env;
  const bypassTty = params[TEST_TTY_BYPASS_SYMBOL] === true;
  const effectiveIsTty = params.isTty ?? Boolean(process.stdin.isTTY);
  if (!bypassTty && isAgentOrNonInteractive(env, effectiveIsTty)) {
    throw new SplitScopeError(
      "REVIEW_NONINTERACTIVE_FORBIDDEN",
      "seal is restricted to interactive human TTY sessions (agents cannot sign reviews or merge PRs).",
    );
  }

  const ws = resolveGitWorkspace(params.cwd);
  const baseRef = validateSafeCommitishRef(params.baseRef ?? "main", "baseRef");
  let remote: string;
  try {
    remote = rejectNotesReference(params.remote ?? "origin", "remote");
  } catch (err: unknown) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      err instanceof Error ? err.message : `Invalid remote "${params.remote ?? ""}".`,
    );
  }
  if (params.prRef !== undefined) {
    validatePrRef(params.prRef);
  }
  const normalizedBaseBranch = baseRef
    .replace(/^refs\/heads\//, "")
    .replace(/^refs\/remotes\/[^/]+\//, "")
    .replace(/^origin\//, "");

  // R2: live seal executes from the clean trusted base checkout, never from a feature worktree.
  const callerBranch = execGitSafe(["symbolic-ref", "--quiet", "--short", "HEAD"], {
    cwd: ws.worktreeRoot,
    allowNonZero: true,
  }).stdout.trim();
  const callerOnBaseBranch = callerBranch === normalizedBaseBranch;
  if (!params.dryRun && !callerOnBaseBranch) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `Run "npx lognexus seal" from the "${normalizedBaseBranch}" checkout (current HEAD: "${callerBranch || "detached"}"), never from a feature branch or PR worktree.`,
    );
  }
  if (!params.dryRun) {
    const baseDirty = execGitSafe(["status", "--porcelain"], {
      cwd: ws.worktreeRoot,
      allowNonZero: true,
    }).stdout.trim();
    if (baseDirty !== "") {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        `Base checkout "${normalizedBaseBranch}" has uncommitted changes; clean or stash before sealing.`,
      );
    }
  }

  const baseSha = verifyAndFetchAuthoritativeBaseSha(ws, remote, baseRef, normalizedBaseBranch);
  const policyAtBase = loadAuditPolicyFromGitRef(baseSha, ws.worktreeRoot);
  if (!policyAtBase.valid) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `Invalid .lognexus/policy.json at base "${normalizedBaseBranch}": ${policyAtBase.errors.join("; ")}`,
    );
  }
  const requireSshsig = resolveEffectiveSshsigRequirement({
    baseRef: baseSha,
    targetDir: ws.worktreeRoot,
    policyAtBase,
    explicitRequireSshsig: params.requireSshsig,
  });
  if (params.requireSshsig === false && requireSshsig) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      "Cannot disable sshsig requirement when .lognexus/allowed_signers or requireSshsig: true is active on base.",
    );
  }

  const candidate = await discoverSealCandidate(
    ws,
    params.explicitScope,
    baseSha,
    policyAtBase.extraBranchPrefixes,
  );

  // M2: ALWAYS compute `configuredGate` and `enforcedGate` from authoritative `baseSha`.
  const resolvedGate = resolveEnforcedGateFromRef(ws.worktreeRoot, baseSha);
  const configuredGate = resolvedGate.configuredGate;
  const enforcedGate = resolvedGate.enforcedGate;

  let signer = "";
  let keyPath = "";
  if (requireSshsig) {
    signer = resolveDefaultSigner(ws, baseSha, params.signer, env);
    keyPath = resolveReviewKeyPath(params.keyPath, env);
    if (!params.dryRun && (!fs.existsSync(keyPath) || !fs.statSync(keyPath).isFile())) {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        `Review SSH private key file not found at "${keyPath}".`,
      );
    }
  } else if (params.signer?.trim()) {
    signer = params.signer.trim();
  }

  const prLookup = params.prRef ?? candidate.branch;
  const remotePr = params.inspectRemotePrFn
    ? params.inspectRemotePrFn(prLookup)
    : queryGitHubPullRequestHead(ws.worktreeRoot, prLookup);

  // P5 + LOW-1: require `state === "OPEN"` and exact branch/base/tip parity BEFORE prompts.
  if ((remotePr.state ?? "").trim().toUpperCase() !== "OPEN") {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `Remote PR for "${candidate.branch}" must be OPEN (got state: "${remotePr.state ?? "missing"}").`,
    );
  }
  if (remotePr.headRefName !== candidate.branch) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `Remote PR branch "${remotePr.headRefName}" does not match scope branch "${candidate.branch}".`,
    );
  }
  if (remotePr.baseRefName !== normalizedBaseBranch) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `Remote PR base "${remotePr.baseRefName}" does not match --base "${normalizedBaseBranch}".`,
    );
  }
  if (remotePr.headRefOid.toLowerCase() !== candidate.tipSha.toLowerCase()) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `Remote PR head (${remotePr.headRefOid.slice(0, 7)}) does not match approved local tip (${candidate.tipSha.slice(0, 7)}). Push latest commits first.`,
    );
  }

  const effectivePrRef =
    params.prRef ?? (remotePr.number !== undefined ? String(remotePr.number) : candidate.branch);
  let effectiveRatifiedBlobs = params.ratifiedBlobs;
  if (params.ratifyProtected) {
    const computed = computeBranchRatifiableBlobs(ws, baseSha, candidate.tipSha);
    for (const omitted of computed.omittedCaseVariants) {
      console.error(
        `[WARN] Omitting non-canonical casing protected path "${omitted}" from --ratify-protected.`,
      );
    }
    for (const entry of computed.entries) {
      console.error(`[RATIFY] ${entry.change} ${entry.path} -> ${entry.oid}`);
    }
    effectiveRatifiedBlobs = mergeRatifiedBlobs(computed.ratifiedBlobs, params.ratifiedBlobs);
  }
  const initialWorktrees = listGitWorktrees(ws);
  const heldWorktreeEntry = findOtherWorktreeHoldingBranch(ws, candidate.branch, initialWorktrees);
  const linkedWorktreeHeld = heldWorktreeEntry !== null;
  const heldWorktreePath = heldWorktreeEntry?.worktreePath ?? null;
  const heldWorktreeState = heldWorktreePath ? inspectWorktreeCleanState(heldWorktreePath) : null;
  const trackingBaseRef = `refs/remotes/${remote}/${normalizedBaseBranch}`;
  const lineage = collectRangeLineageAndGraph(
    ws.worktreeRoot,
    baseSha,
    candidate.tipSha,
    policyAtBase.ignoredRefPrefixes,
  );
  if (lineage.commits.length === 0) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `No commits ahead of ${trackingBaseRef} to seal on branch "${candidate.branch}".`,
    );
  }
  const parsedReviewer = parseAgentIdentity(candidate.pending.reviewer);
  const observedPairing = classifyReviewPairing(
    lineage.commits.flatMap((c) => c.authors),
    candidate.pending.reviewer,
  );

  const cleanCommitAuthors: Array<{ sha: string; cleanAuthor: string }> = [];
  for (const commit of lineage.commits) {
    cleanCommitAuthors.push({
      sha: commit.sha,
      cleanAuthor: assertCleanCommitMetadata(commit),
    });
  }

  const pendingDriftWarnings: string[] = [];
  if (
    candidate.pending.configuredGate !== undefined &&
    candidate.pending.configuredGate !== configuredGate
  ) {
    pendingDriftWarnings.push(
      `configuredGate pending="${candidate.pending.configuredGate}" vs ${normalizedBaseBranch}="${configuredGate}"`,
    );
  }
  const recordedEnforced = candidate.pending.enforcedGate ?? candidate.pending.gateMode;
  if (recordedEnforced !== undefined && recordedEnforced !== enforcedGate) {
    pendingDriftWarnings.push(
      `enforcedGate pending="${recordedEnforced}" vs ${normalizedBaseBranch}="${enforcedGate}"`,
    );
  }
  if (
    candidate.pending.observedPairing !== undefined &&
    candidate.pending.observedPairing !== observedPairing
  ) {
    pendingDriftWarnings.push(
      `observedPairing pending="${candidate.pending.observedPairing}" vs git="${observedPairing}"`,
    );
  }
  if (candidate.pending.reviewerFamily !== parsedReviewer.family) {
    pendingDriftWarnings.push(
      `reviewerFamily pending="${candidate.pending.reviewerFamily}" vs parsed="${parsedReviewer.family}"`,
    );
  }
  const pendingMetadataDrift = pendingDriftWarnings.length > 0;
  const mainWorktreePath = findWorktreeHoldingBranch(ws, normalizedBaseBranch, initialWorktrees);
  const cliVersion = params.cliVersion ?? getCliVersion();

  // M2 + P2 + NB2: evaluate live gate blockers once so dryRun HUD surfaces them and live seal fails closed!
  const gateBlockers: string[] = [];
  let firstGateViolation: SplitScopeError | null = null;
  for (const entry of cleanCommitAuthors) {
    const sep = evaluateReviewerSeparation(
      entry.cleanAuthor,
      candidate.pending.reviewer,
      enforcedGate,
    );
    if (sep.violated && sep.severity === "error") {
      const msg = `Pre-flight merge gate (${enforcedGate} on ${normalizedBaseBranch}) rejected reviewer "${candidate.pending.reviewer}" against commit ${entry.sha.slice(0, 7)}: ${sep.message ?? "separation violation"}`;
      gateBlockers.push(msg);
      if (!firstGateViolation) {
        firstGateViolation = new SplitScopeError("REVIEW_GATE_VIOLATION", msg);
      }
    }
  }
  let firstPriorViolation: SplitScopeError | null = null;
  if (
    requireSshsig &&
    !candidate.pending.allRangeCommits &&
    candidate.pending.taskBaseSha !== lineage.mergeBase
  ) {
    const priorCheck = await verifyBranchReviews({
      cwd: ws.worktreeRoot,
      baseRefOrSha: baseSha,
      headRefOrSha: candidate.pending.taskBaseSha,
      gateMode: enforcedGate,
      env,
    });
    if (!priorCheck.valid) {
      const msg = `Prior commits before ${candidate.pending.taskBaseSha.slice(0, 7)} lack valid sshsig review attestations: ${priorCheck.errors.join("; ")}`;
      gateBlockers.push(msg);
      firstPriorViolation = new SplitScopeError("REVIEW_VERIFICATION_FAILED", msg);
    }
  }

  if (params.dryRun) {
    const dryResiduals = await inspectAndCleanResiduals({
      ws,
      baseBranch: normalizedBaseBranch,
      baseRefOrSha: baseSha,
      candidateBranch: candidate.branch,
      includeCandidateInRetained: linkedWorktreeHeld,
      knownCandidateWorktreeState: heldWorktreeState,
      dryRun: true,
      allowSafeBranchDelete: false,
      extraPrefixes: policyAtBase.extraBranchPrefixes,
      worktrees: initialWorktrees,
    });
    const drySnapshot: SealResultSnapshot = {
      dryRun: true,
      signed: false,
      synced: false,
      merged: false,
      scopeKey: candidate.scopeKey,
      branch: candidate.branch,
      baseBranch: normalizedBaseBranch,
      taskId: candidate.pending.task,
      tipSha: candidate.tipSha,
      prRef: effectivePrRef,
      plannedBy: lineage.plannedBy,
      authors: lineage.authors,
      signer,
      reviewer: candidate.pending.reviewer,
      configuredGate,
      enforcedGate,
      observedPairing,
      pendingMetadataDrift,
      pendingDriftWarnings,
      gateBlockers,
      callerOnBaseBranch,
      mainWorktreePath,
      requireSshsig,
      linkedWorktreeHeld,
      heldWorktreePath,
      heldWorktreeState,
      residuals: dryResiduals,
      commitCount: lineage.commitSubjects.length,
      commitSubjects: lineage.commitSubjects,
      changedFiles: lineage.changedFiles,
      asciiGraph: lineage.asciiGraph,
      archivedScopes: [],
    };
    const frozenSnapshot = deepFreeze(drySnapshot);
    const renderedHud = params.hooks?.renderDryRunHud
      ? params.hooks.renderDryRunHud(frozenSnapshot)
      : formatSealDryRunHud(
          {
            cliVersion,
            scopeKey: frozenSnapshot.scopeKey,
            branch: frozenSnapshot.branch,
            baseBranch: frozenSnapshot.baseBranch,
            prRef: frozenSnapshot.prRef,
            tipSha: frozenSnapshot.tipSha,
            taskId: frozenSnapshot.taskId,
            plannedBy: frozenSnapshot.plannedBy,
            authors: frozenSnapshot.authors,
            reviewer: frozenSnapshot.reviewer,
            configuredGate: frozenSnapshot.configuredGate,
            enforcedGate: frozenSnapshot.enforcedGate,
            observedPairing: frozenSnapshot.observedPairing,
            pendingMetadataDrift: frozenSnapshot.pendingMetadataDrift,
            pendingDriftWarnings: frozenSnapshot.pendingDriftWarnings,
            gateBlockers: frozenSnapshot.gateBlockers,
            callerOnBaseBranch: frozenSnapshot.callerOnBaseBranch,
            mainWorktreePath: frozenSnapshot.mainWorktreePath,
            signer: frozenSnapshot.signer,
            requireSshsig: frozenSnapshot.requireSshsig,
            linkedWorktreeHeld: frozenSnapshot.linkedWorktreeHeld,
            heldWorktreePath: frozenSnapshot.heldWorktreePath,
            heldWorktreeState: frozenSnapshot.heldWorktreeState,
            residuals: frozenSnapshot.residuals
              ? {
                  retainedWorktrees: frozenSnapshot.residuals.retainedWorktrees,
                  prunableFreeBranches: frozenSnapshot.residuals.prunableFreeBranches,
                }
              : undefined,
            commitCount: frozenSnapshot.commitCount,
            commitSubjects: frozenSnapshot.commitSubjects,
            changedFiles: frozenSnapshot.changedFiles,
            asciiGraph: frozenSnapshot.asciiGraph,
          },
          { env, isTty: effectiveIsTty },
        );
    const renderedResiduals =
      params.hooks?.formatResiduals && frozenSnapshot.residuals
        ? params.hooks.formatResiduals(frozenSnapshot.residuals)
        : undefined;

    return {
      ...drySnapshot,
      renderedHud,
      ...(renderedResiduals !== undefined ? { renderedResiduals } : {}),
    };
  }

  if (firstGateViolation) {
    throw firstGateViolation;
  }
  if (firstPriorViolation) {
    throw firstPriorViolation;
  }

  let signed = false;
  let synced = false;
  if (requireSshsig) {
    await signTaskReview({
      cwd: ws.worktreeRoot,
      explicitScope: candidate.scopeKey,
      taskId: candidate.pending.task,
      keyPath,
      signer,
      cliVersion,
      ratifiedBlobs: effectiveRatifiedBlobs,
      confirmFn: params.confirmFn,
      env,
      ...(bypassTty ? { [TEST_TTY_BYPASS_SYMBOL]: true } : {}),
    });
    signed = true;

    syncNotes({
      cwd: ws.worktreeRoot,
      remote,
      refs: params.normalizeNotes ? [LOGNEXUS_NOTES_REF, REVIEWS_NOTES_REF] : [REVIEWS_NOTES_REF],
      normalize: Boolean(params.normalizeNotes),
      push: true,
      env,
    });
    synced = true;
  } else {
    const standardPayload = `PR #${effectivePrRef} (${candidate.branch} -> ${normalizedBaseBranch}) @ ${candidate.tipSha} | Reviewed-by: ${candidate.pending.reviewer}`;
    if (params.confirmFn) {
      if (!(await params.confirmFn(standardPayload))) {
        throw new SplitScopeError("REVIEW_INVALID_STATE", "Seal aborted by user.");
      }
    } else if (!bypassTty) {
      if (!(await promptStandardSealConfirmation(standardPayload))) {
        throw new SplitScopeError("REVIEW_INVALID_STATE", "Seal aborted by user.");
      }
    }

    if (params.normalizeNotes) {
      syncNotes({
        cwd: ws.worktreeRoot,
        remote,
        refs: [LOGNEXUS_NOTES_REF],
        normalize: true,
        push: true,
        env,
      });
      synced = true;
    }
  }

  await executeSafePrMerge({
    cwd: ws.worktreeRoot,
    prRef: effectivePrRef,
    baseRef,
    headRef: candidate.tipSha,
    deleteBranch: !linkedWorktreeHeld,
    requireSshsig,
    ...(requireSshsig ? { signersFromRef: trackingBaseRef } : {}),
    ...(!requireSshsig ? { bootstrapReviewers: [candidate.pending.reviewer] } : {}),
    inspectRemotePrFn: () => remotePr,
    ghMergeExecFn: params.ghMergeExecFn,
    env,
    ...(bypassTty ? { [TEST_TTY_BYPASS_SYMBOL]: true } : {}),
    isTty: bypassTty ? true : effectiveIsTty,
  });

  if (linkedWorktreeHeld) {
    execGitSafe(["push", remote, "--delete", candidate.branch], {
      cwd: ws.worktreeRoot,
      allowNonZero: true,
    });
  }

  let archivedScopes: string[] = [];
  let postSyncPulled = false;
  if (!params.skipPostSync) {
    const dirty = execGitSafe(["status", "--porcelain"], { cwd: ws.worktreeRoot }).stdout;
    if (dirty === "") {
      const curBranch = execGitSafe(["symbolic-ref", "--quiet", "--short", "HEAD"], {
        cwd: ws.worktreeRoot,
        allowNonZero: true,
      }).stdout;
      let onBaseBranch = curBranch === normalizedBaseBranch;
      if (!onBaseBranch) {
        const checkoutRes = execGitSafe(["checkout", normalizedBaseBranch], {
          cwd: ws.worktreeRoot,
          allowNonZero: true,
        });
        onBaseBranch = checkoutRes.exitCode === 0;
      }
      if (onBaseBranch) {
        const pullRes = execGitSafe(["pull", "--ff-only", remote, normalizedBaseBranch], {
          cwd: ws.worktreeRoot,
          allowNonZero: true,
        });
        postSyncPulled = pullRes.exitCode === 0;
      }
    }
    const gcRes = await gcOrphanScopes({
      cwd: ws.worktreeRoot,
      baseBranch: normalizedBaseBranch,
      pruneBranches: false,
    });
    archivedScopes = gcRes.archived;
    try {
      syncTelemetryFromGitNotes(ws.worktreeRoot);
      if (isTelemetryActive(ws.worktreeRoot)) {
        syncSessionUsage(ws.worktreeRoot);
      }
    } catch {
      // Silent best-effort telemetry refresh must never fail a completed seal.
    }
  }

  const postBaseSha = resolveBaseCommitRef(ws.worktreeRoot, normalizedBaseBranch) ?? baseSha;
  const postWorktrees = listGitWorktrees(ws);
  const postHeldEntry = findOtherWorktreeHoldingBranch(ws, candidate.branch, postWorktrees);
  const postHeld = postHeldEntry !== null;
  const residuals = await inspectAndCleanResiduals({
    ws,
    baseBranch: normalizedBaseBranch,
    baseRefOrSha: postBaseSha,
    candidateBranch: candidate.branch,
    includeCandidateInRetained: postHeld,
    dryRun: false,
    allowSafeBranchDelete: !params.skipPostSync && postSyncPulled,
    extraPrefixes: policyAtBase.extraBranchPrefixes,
    worktrees: postWorktrees,
  });

  const lockfileInfo = detectChangedLockfiles(lineage.changedFiles);
  const lockTargetLabel =
    lockfileInfo.syncCommands.length === 1 && lockfileInfo.syncCommands[0] === "npm ci"
      ? "local node_modules"
      : "local dependencies";
  const postPullNotice =
    postSyncPulled && lockfileInfo.lockfiles.length > 0
      ? `[INFO] Lockfile changed in merge (${lockfileInfo.lockfiles.join(", ")}); run '${lockfileInfo.syncCommands.join(" && ")}' on ${normalizedBaseBranch} to sync ${lockTargetLabel}.`
      : undefined;

  const liveResult: SealResultSnapshot = {
    dryRun: false,
    signed,
    synced,
    merged: true,
    scopeKey: candidate.scopeKey,
    branch: candidate.branch,
    baseBranch: normalizedBaseBranch,
    taskId: candidate.pending.task,
    tipSha: candidate.tipSha,
    prRef: effectivePrRef,
    plannedBy: lineage.plannedBy,
    authors: lineage.authors,
    signer,
    reviewer: candidate.pending.reviewer,
    configuredGate,
    enforcedGate,
    observedPairing,
    callerOnBaseBranch,
    requireSshsig,
    linkedWorktreeHeld: postHeld,
    heldWorktreePath: postHeldEntry?.worktreePath ?? null,
    heldWorktreeState: postHeldEntry ? inspectWorktreeCleanState(postHeldEntry.worktreePath) : null,
    residuals,
    commitCount: lineage.commitSubjects.length,
    commitSubjects: lineage.commitSubjects,
    changedFiles: lineage.changedFiles,
    asciiGraph: lineage.asciiGraph,
    archivedScopes,
    postSyncPulled,
    changedLockfiles: lockfileInfo.lockfiles,
    ...(postPullNotice ? { postPullNotice } : {}),
  };
  const renderedResiduals = params.hooks?.formatResiduals
    ? params.hooks.formatResiduals(deepFreeze(structuredClone(residuals)))
    : undefined;

  return {
    ...liveResult,
    ...(renderedResiduals !== undefined ? { renderedResiduals } : {}),
  };
}
