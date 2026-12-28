import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkReviewGate,
  isInvalidPlaceholderIdentity,
  matchesPath,
  parseIdentity,
} from "./audit/audit.js";
import { loadAuditPolicyFromGitRef, resolveEffectiveProtectedPatterns } from "./audit/policy.js";
import { SCOPED_BRANCH_TEMPLATE } from "./branch.js";
import { execGitSafe } from "./git/git-safe.js";
import { attachCurrentStateToCommit } from "./notes/attach.js";
import { canonicalizeJson } from "./notes/ndjson-notes.js";
import { attachNote } from "./notes/notes.js";
import { resolveRoutingProfile } from "./routing/profile.js";
import { refreshContextHandoff } from "./state/handoff.js";
import {
  assertWritableSplitScope,
  finishSubtask,
  getScopedTaskDurationSec,
  loadState,
} from "./state/manager.js";
import type { LognexusState } from "./state/schema.js";
import {
  advanceActiveTaskAfterFinish,
  assertCanCommitCode,
  detectWorkingTreeDrift,
  hasActiveSplitScopeLayout,
  isInvalidPlaceholderIdentity as isInvalidScopePlaceholder,
  matchesAnyGlob,
  mutateScopeState,
  resolveScope,
  SYSTEM_PROTECTED_PATTERNS,
} from "./state/split-scope.js";
import { inferActiveIssueFromBranch } from "./state/sync.js";
import { recordCommitTelemetry, recordReviewGateBlock } from "./telemetry/collector.js";
import {
  type AuthorTier,
  inferTierFromAuthor,
  isGovernanceOrConfigSurface,
} from "./telemetry/detector.js";
import { atomicWriteText, SplitScopeError } from "./utils/ntfs-io.js";
import { trimTrailingSlashes } from "./utils/slash-trim.js";
import { getCliVersion } from "./version.js";

export const TIER_VALUES = ["tier-1", "tier-2", "tier-3"] as const;

export function isAuthorTier(value: string): value is AuthorTier {
  return (TIER_VALUES as readonly string[]).includes(value);
}

export interface CommitOptions {
  message: string;
  author?: string;
  plannedBy?: string;
  reviewer?: string;
  scope?: string;
  finishTask?: boolean;
  targetDir?: string;
  /** Alias for `targetDir` when callers pass working directory as `cwd`. */
  cwd?: string;
  allowEmpty?: boolean;
  /** Explicit routing tier override; defaults to the tier inferred from the author. */
  tier?: AuthorTier;
  /** Acknowledges a tier-1 author working on a tier-3 subtask. */
  escalated?: boolean;
  /** Stages every modified file that matches the active contract before committing. */
  stageAllowed?: boolean;
  /** Number of active swarm workers participating in this commit's subtask. */
  swarmWorkers?: number;
  /** Number of swarm board posts emitted during this commit's subtask. */
  swarmPosts?: number;
  /** Internal test-only escape hatch for isolated unit tests. Never exposed via CLI or MCP. */
  _internalTestAllowMain?: boolean;
}

export interface ParsedCommitArgs {
  message?: string;
  author?: string;
  plannedBy?: string;
  reviewer?: string;
  scope?: string;
  finishTask: boolean;
  allowEmpty: boolean;
  tier?: AuthorTier;
  escalated: boolean;
  stageAllowed: boolean;
  swarmWorkers?: number;
  swarmPosts?: number;
}

export function parseCommitArgs(args: string[]): ParsedCommitArgs {
  let message: string | undefined;
  let author: string | undefined;
  let plannedBy: string | undefined;
  let reviewer: string | undefined;
  let scope: string | undefined;
  let finishTask = false;
  let allowEmpty = false;
  let tier: AuthorTier | undefined;
  let escalated = false;
  let stageAllowed = false;
  let swarmWorkers: number | undefined;
  let swarmPosts: number | undefined;

  const isFlag = (token: string | undefined): boolean => {
    if (!token) return false;
    return token.startsWith("--") || token === "-F" || token === "-m";
  };

  const parseSwarmCount = (index: number, flag: string): number => {
    const raw = args[index + 1];
    if (!raw || isFlag(raw)) {
      throw new Error(`Flag ${flag} requires a non-negative integer.`);
    }
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`Invalid ${flag} value '${raw}'. Expected a non-negative integer.`);
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new Error(`Invalid ${flag} value '${raw}'. Expected a safe non-negative integer.`);
    }
    return parsed;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-m" || arg === "--message") {
      const parts: string[] = [];
      while (i + 1 < args.length && !isFlag(args[i + 1])) {
        parts.push(args[++i]);
      }
      const val = parts.join(" ").trim();
      message = val.length > 0 ? val : undefined;
    } else if (arg === "-F" || arg === "--file") {
      const filePath = args[++i];
      if (!filePath) {
        throw new Error("Flag -F / --file requires a file path argument.");
      }
      if (!existsSync(filePath)) {
        throw new Error(`Commit message file not found: '${filePath}'`);
      }
      const content = readFileSync(filePath, "utf8").trim();
      message = content.length > 0 ? content : undefined;
    } else if (arg === "--author") {
      const parts: string[] = [];
      while (i + 1 < args.length && !isFlag(args[i + 1])) {
        parts.push(args[++i]);
      }
      const val = parts.join(" ").trim();
      author = val.length > 0 ? val : undefined;
    } else if (arg === "--planned-by") {
      const parts: string[] = [];
      while (i + 1 < args.length && !isFlag(args[i + 1])) {
        parts.push(args[++i]);
      }
      const val = parts.join(" ").trim();
      plannedBy = val.length > 0 ? val : undefined;
    } else if (arg === "--reviewer") {
      const parts: string[] = [];
      while (i + 1 < args.length && !isFlag(args[i + 1])) {
        parts.push(args[++i]);
      }
      const val = parts.join(" ").trim();
      reviewer = val.length > 0 ? val : undefined;
    } else if (arg === "--scope") {
      const rawScope = args[++i];
      if (!rawScope || isFlag(rawScope)) {
        throw new Error("Flag --scope requires a scope key or branch name.");
      }
      scope = rawScope.trim();
    } else if (arg === "--finish-task") {
      finishTask = true;
    } else if (arg === "--allow-empty") {
      allowEmpty = true;
    } else if (arg === "--tier") {
      const value = args[++i]?.toLowerCase();
      if (!value) {
        throw new Error("Flag --tier requires a value: tier-1, tier-2 or tier-3.");
      }
      if (!isAuthorTier(value)) {
        throw new Error(`Invalid --tier value '${value}'. Expected tier-1, tier-2 or tier-3.`);
      }
      tier = value;
    } else if (arg === "--escalated") {
      escalated = true;
    } else if (arg === "--stage-allowed") {
      stageAllowed = true;
    } else if (arg === "--swarm-workers") {
      swarmWorkers = parseSwarmCount(i, arg);
      i += 1;
    } else if (arg === "--swarm-posts") {
      swarmPosts = parseSwarmCount(i, arg);
      i += 1;
    }
  }

  return {
    message,
    author,
    plannedBy,
    reviewer,
    scope,
    finishTask,
    allowEmpty,
    tier,
    escalated,
    stageAllowed,
    swarmWorkers,
    swarmPosts,
  };
}

export interface CommitResult {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  reviewer: string | null;
  subtaskCompleted: string | null;
  noteAttached: boolean;
}

function runGit(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  }).trim();
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

/**
 * Lists the working-tree files that belong to the active contract, so `--stage-allowed`
 * can stage exactly the sanctioned edits and never sweep unrelated changes into a commit.
 */
export function listModifiedAllowedFiles(
  cwd: string,
  allowedRules: string[],
  forbiddenRules: string[],
): string[] {
  const allowed = allowedRules.map(normalizePath).filter((rule) => rule !== "");
  if (allowed.length === 0) return [];
  const forbidden = forbiddenRules.map(normalizePath);

  let raw: string;
  try {
    raw = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
      cwd,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
  } catch {
    return [];
  }

  const files: string[] = [];
  for (const line of raw.replace(/\r\n/g, "\n").split("\n")) {
    if (line.length < 4) continue;
    const status = line.slice(0, 2);
    if (status === "!!" || status === "DD") continue;
    const path = line.slice(3).trim();
    if (path === "") continue;
    const arrow = path.indexOf(" -> ");
    const file = normalizePath(arrow === -1 ? path : path.slice(arrow + 4).trim());
    if (file === "") continue;
    if (!allowed.some((rule) => matchesPath(file, rule))) continue;
    if (forbidden.some((rule) => matchesPath(file, rule))) continue;
    files.push(file);
  }

  return files;
}

function listStagedFiles(cwd: string): string[] {
  try {
    return runGit(["diff", "--cached", "--name-only"], cwd)
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map(normalizePath)
      .filter((file) => file !== "");
  } catch {
    return [];
  }
}

export function executeAtomicCommit(options: CommitOptions): CommitResult {
  const cwd = options.targetDir ?? options.cwd ?? process.cwd();
  const trimmedMessage = options.message?.trim();

  if (!trimmedMessage) {
    throw new Error("Commit message cannot be empty.");
  }

  if ((process.env.LOGNEXUS_ROLE ?? "").trim().toLowerCase() === "reviewer") {
    recordReviewGateBlock(cwd);
    throw new SplitScopeError(
      "REVIEW_ROLE_FORBIDDEN",
      "Reviewers cannot create commits (LOGNEXUS_ROLE=reviewer).",
    );
  }

  // 1. Branch governance guard: forbid direct commits on main / master once repository has commits
  let currentBranch = "";
  try {
    currentBranch = runGit(["branch", "--show-current"], cwd);
  } catch {
    // Non-git or detached HEAD
  }

  let hasExistingCommits = true;
  try {
    runGit(["rev-parse", "--verify", "HEAD"], cwd);
  } catch {
    hasExistingCommits = false;
  }

  const PROTECTED_BRANCHES = new Set(["main", "master"]);
  if (
    PROTECTED_BRANCHES.has(currentBranch) &&
    hasExistingCommits &&
    !options._internalTestAllowMain
  ) {
    recordReviewGateBlock(cwd);
    throw new Error(
      `Governance violation: Direct commits on protected branch '${currentBranch}' are strictly forbidden. Switch to a scoped branch first: git checkout -b ${SCOPED_BRANCH_TEMPLATE}`,
    );
  }

  // 2. Resolve author and reviewer
  const explicitAuthor = options.author?.trim();
  if (
    explicitAuthor &&
    (isInvalidPlaceholderIdentity(explicitAuthor) ||
      parseIdentity(explicitAuthor)?.family.endsWith("/unresolved"))
  ) {
    recordReviewGateBlock(cwd);
    throw new Error(
      `Invalid placeholder identity for author: '${explicitAuthor}'. Specify your exact runtime model identity (e.g. 'google/gemini-3.8-flash-high (antigravity)').`,
    );
  }

  let author = explicitAuthor;
  if (!author) {
    author = process.env.LOGNEXUS_AUTHOR?.trim();
  }
  if (!author) {
    try {
      const name = runGit(["config", "user.name"], cwd);
      const email = runGit(["config", "user.email"], cwd);
      author = `${name || "unknown"} (${email || "local"})`;
    } catch {
      author = "agent/unknown (lognexus)";
    }
  }

  if (
    isInvalidPlaceholderIdentity(author) ||
    parseIdentity(author)?.family.endsWith("/unresolved")
  ) {
    recordReviewGateBlock(cwd);
    throw new Error(
      `Invalid placeholder identity for author: '${author}'. Specify your exact runtime model identity (e.g. 'google/gemini-3.8-flash-high (antigravity)').`,
    );
  }

  const explicitPlannedBy = options.plannedBy?.trim() || undefined;
  if (
    explicitPlannedBy &&
    (isInvalidPlaceholderIdentity(explicitPlannedBy) ||
      isInvalidScopePlaceholder(explicitPlannedBy) ||
      parseIdentity(explicitPlannedBy)?.family.endsWith("/unresolved"))
  ) {
    recordReviewGateBlock(cwd);
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      `Invalid placeholder identity for planned-by: '${explicitPlannedBy}'.`,
    );
  }

  const reviewer = options.reviewer?.trim() || null;
  if (reviewer && isInvalidPlaceholderIdentity(reviewer)) {
    recordReviewGateBlock(cwd);
    throw new Error(
      `Invalid placeholder identity for reviewer: '${reviewer}'. Specify your exact runtime model identity (e.g. 'anthropic/claude-opus-5-5 (claude-code)').`,
    );
  }
  if (reviewer && parseIdentity(reviewer)?.family.endsWith("/unresolved")) {
    recordReviewGateBlock(cwd);
    throw new Error(
      `Ambiguous identity for reviewer: '${reviewer}'. Specify your exact canonical model identity.`,
    );
  }

  // 2. Pre-flight check: review gate separation
  if (author && reviewer) {
    const gateMode = resolveRoutingProfile(cwd).effectiveReviewGate;
    const check = checkReviewGate(author, reviewer, gateMode);
    if (check.violated) {
      if (check.severity === "error") {
        recordReviewGateBlock(cwd);
        throw new Error(`Review-gate separation violation: ${check.message}`);
      }
      console.error(`[WARN] Review-gate separation: ${check.message}`);
    }
  }

  // 3. Pre-flight check: subtask contract file constraints against staged changes
  const scopeOpts = options.scope ? { scope: options.scope } : undefined;
  const usingSplitScopeLayout = hasActiveSplitScopeLayout(cwd, process.env, options.scope);
  if (usingSplitScopeLayout && !options._internalTestAllowMain) {
    try {
      assertWritableSplitScope(cwd, scopeOpts);
    } catch (err) {
      recordReviewGateBlock(cwd);
      throw err;
    }
  }
  const state = loadState(cwd, {
    ...scopeOpts,
    allowUnscoped: Boolean(options._internalTestAllowMain),
  });
  if (state.activeIssue === null) {
    state.activeIssue = inferActiveIssueFromBranch(cwd);
  }

  if (options.stageAllowed && state.currentSubtask?.contract) {
    const toStage = listModifiedAllowedFiles(
      cwd,
      state.currentSubtask.contract.allowedFiles ?? [],
      state.currentSubtask.contract.forbiddenFiles ?? [],
    );
    if (toStage.length > 0) {
      runGit(["add", "--", ...toStage], cwd);
    }
  }

  const stagedFiles = listStagedFiles(cwd);
  // 3.1 Tier routing guard: tier-1 authors must acknowledge working outside their scope
  const effectiveTier: AuthorTier =
    options.tier ?? inferTierFromAuthor(author) ?? state.activeIssue?.tier ?? "tier-3";
  const expectedIssueTier = state.activeIssue?.tier ?? "tier-3";

  // A tier-1 issue, an explicit tier-1 override or a pure governance edit all mean the author is
  // inside its declared scope; only an undeclared tier-1 author on tier-3 work needs an ack.
  if (
    effectiveTier === "tier-1" &&
    expectedIssueTier !== "tier-1" &&
    options.tier !== "tier-1" &&
    (expectedIssueTier === "tier-3" || Boolean(state.currentSubtask?.contract)) &&
    !options.escalated
  ) {
    const implementationFiles = stagedFiles.filter(
      (file) => !isGovernanceOrConfigSurface(file) && !file.startsWith(".lognexus/"),
    );
    if (implementationFiles.length > 0) {
      process.stderr.write(
        `[WARN] tier-routing-violation: tier-1 author '${author}' is modifying implementation files on a tier-3 subtask without '--escalated'.\n`,
      );
    }
  }

  if (state.currentSubtask?.contract) {
    const contract = state.currentSubtask.contract;
    const allowed = (contract.allowedFiles ?? []).map(normalizePath);
    const forbidden = (contract.forbiddenFiles ?? []).map(normalizePath);

    const forbiddenTouched = stagedFiles.filter((file) =>
      forbidden.some((rule) => matchesPath(file, rule)),
    );
    if (forbiddenTouched.length > 0) {
      recordReviewGateBlock(cwd);
      throw new Error(
        `Contract violation: staged file(s) touch forbidden set: ${forbiddenTouched.join(", ")}`,
      );
    }

    if (allowed.length > 0) {
      const outsideTouched = stagedFiles.filter(
        (file) => !allowed.some((rule) => matchesPath(file, rule)),
      );
      if (outsideTouched.length > 0) {
        recordReviewGateBlock(cwd);
        throw new Error(
          `Contract violation: staged file(s) are outside the allowed set: ${outsideTouched.join(", ")}`,
        );
      }
    }
  }

  // 4. Construct complete commit message with trailers
  let fullMessage = trimmedMessage;
  const hasAuthorTrailer = extractCommitTrailerValues(fullMessage, "Authored-by").length > 0;
  const existingPlannedTrailers = extractCommitTrailerValues(fullMessage, "Planned-by");
  for (const plannedVal of existingPlannedTrailers) {
    if (
      isInvalidPlaceholderIdentity(plannedVal) ||
      isInvalidScopePlaceholder(plannedVal) ||
      parseIdentity(plannedVal)?.family.endsWith("/unresolved")
    ) {
      recordReviewGateBlock(cwd);
      throw new SplitScopeError(
        "REVIEW_GATE_VIOLATION",
        `Invalid placeholder identity in Planned-by trailer: '${plannedVal}'.`,
      );
    }
  }
  const hasReviewerTrailer = extractCommitTrailerValues(fullMessage, "Reviewed-by").length > 0;

  const trailers: string[] = [];
  if (explicitPlannedBy && existingPlannedTrailers.length === 0) {
    trailers.push(`Planned-by: ${explicitPlannedBy}`);
  }
  if (!hasAuthorTrailer && author) {
    trailers.push(`Authored-by: ${author}`);
  }
  if (!hasReviewerTrailer && reviewer) {
    trailers.push(`Reviewed-by: ${reviewer}`);
  }

  if (trailers.length > 0) {
    fullMessage = `${fullMessage}\n\n${trailers.join("\n")}\n`;
  }

  // 5. Commit using temp message file for safe cross-platform escaping
  const tempDir = mkdtempSync(join(tmpdir(), "lognexus-commit-"));
  const tempMsgFile = join(tempDir, "COMMIT_MSG.txt");
  writeFileSync(tempMsgFile, fullMessage, "utf8");

  try {
    const commitArgs = ["commit", "-F", tempMsgFile];
    if (options.allowEmpty) {
      commitArgs.push("--allow-empty");
    }
    runGit(commitArgs, cwd);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  // 6. Read commit metadata
  const sha = runGit(["rev-parse", "HEAD"], cwd);
  const shortSha = runGit(["rev-parse", "--short", "HEAD"], cwd);
  const subject = runGit(["log", "-1", "--format=%s", "HEAD"], cwd);

  // 7. If finishTask requested, capture pre-finish snapshot (B1) and mark subtask completed
  const preFinishSubtask = state.currentSubtask ? { ...state.currentSubtask } : null;
  let subtaskCompleted: string | null = null;
  let finishedDurationSec: number | undefined;
  if (options.finishTask && preFinishSubtask) {
    subtaskCompleted = preFinishSubtask.id;
    const finishOpts =
      options.scope !== undefined
        ? scopeOpts
        : usingSplitScopeLayout
          ? undefined
          : { legacy: true };
    const finishedState = finishSubtask(subtaskCompleted, cwd, finishOpts);
    finishedDurationSec =
      finishedState.currentSubtask?.id === subtaskCompleted
        ? finishedState.currentSubtask.durationSec
        : getScopedTaskDurationSec(subtaskCompleted, cwd, scopeOpts);
  }

  // 8. Attach current state Git Note using pre-finish completed snapshot so advancing activeTask preserves contract & duration
  const tierExplicit = options.tier !== undefined;
  const noteStateSnapshot: LognexusState = {
    ...state,
    currentSubtask: preFinishSubtask
      ? {
          ...preFinishSubtask,
          status: options.finishTask ? "completed" : preFinishSubtask.status,
          ...(finishedDurationSec !== undefined ? { durationSec: finishedDurationSec } : {}),
        }
      : null,
    completedSubtasks:
      options.finishTask &&
      preFinishSubtask &&
      !state.completedSubtasks.includes(preFinishSubtask.id)
        ? [...state.completedSubtasks, preFinishSubtask.id]
        : state.completedSubtasks,
  };
  attachCurrentStateToCommit("HEAD", {
    cwd,
    tier: effectiveTier,
    tierExplicit,
    author: author || undefined,
    durationSec: finishedDurationSec,
    escalated: Boolean(options.escalated),
    swarmWorkers: options.swarmWorkers,
    swarmPosts: options.swarmPosts,
    scope: options.scope,
    stateSnapshot: noteStateSnapshot,
  });

  // 9. Regenerate the context handoff so the next session starts from disk
  if (options.finishTask && subtaskCompleted !== null) {
    refreshContextHandoff(cwd, scopeOpts);
  }

  // 10. Passive telemetry hook (only active if user opted in)
  recordCommitTelemetry({
    sha,
    author,
    tier: effectiveTier,
    tierExplicit,
    durationSec: finishedDurationSec,
    targetDir: cwd,
  });

  return {
    sha,
    shortSha,
    subject,
    author,
    reviewer,
    subtaskCompleted,
    noteAttached: true,
  };
}

export type ScopedCommitTier = AuthorTier;

export interface ScopedCommitParams {
  cwd?: string;
  explicitScope?: string;
  message: string;
  author: string;
  plannedBy?: string;
  tier?: ScopedCommitTier;
  escalated?: boolean;
  stageAllowed?: boolean;
  finishTask?: boolean;
  allowEmpty?: boolean;
  swarmWorkers?: number;
  swarmPosts?: number;
  cliVersion?: string;
  baseRef?: string;
  protectedPatterns?: readonly string[];
  extraBranchPrefixes?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export interface ScopedCommitResult {
  commitSha: string;
  scopeKey: string;
  taskId: string;
  stagedFiles: string[];
  nextActiveTask?: string | null;
}

const COMMIT_SUBJECT_REGEX =
  /^(feat|fix|docs|refactor|test|chore|style|perf|ci|build|security)\((?:#(\d+)|([A-Z][A-Z0-9]*-\d+))\/(T\d+(?:-[A-Za-z0-9]+)?)\):\s+\S+/;
const AUTHOR_HEAD_REGEX = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_. -]+$/;

function hasValidAuthorFormat(raw: string): boolean {
  const head = raw.trim().split("(")[0]?.trim() ?? "";
  return AUTHOR_HEAD_REGEX.test(head) || /^orchestrator\s*\(/i.test(raw.trim());
}

/**
 * Infers the default routing tier using the canonical detector (`R1-m1` parity),
 * falling back to `tier-3` when an identity is unrecognized.
 */
export function inferDefaultTier(author: string): ScopedCommitTier {
  return inferTierFromAuthor(author) ?? "tier-3";
}

function parseStagedNameStatusPaths(rawStdout: string): string[] {
  const tokens = rawStdout.split("\0");
  const staged = new Set<string>();
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i];
    if (!status) continue;
    const p1 = tokens[++i];
    if (p1) staged.add(p1);
    if ((status.startsWith("R") || status.startsWith("C")) && tokens[i + 1]) {
      i += 1;
      const p2 = tokens[i];
      if (p2) staged.add(p2);
    }
  }
  return Array.from(staged).sort();
}

const REVIEWED_BY_PREFIXES = ["reviewed-by:"] as const;
const AUTHORED_BY_PREFIXES = ["authored-by:"] as const;
const PLANNED_BY_PREFIXES = ["planned-by:"] as const;
const EXISTING_TRAILER_PREFIXES = ["planned-by:", "authored-by:", "co-authored-by:"] as const;

function matchTrailerLine(line: string, lowerPrefixes: string | readonly string[]): string | null {
  const trimmed = line.trimStart();
  if (trimmed.length === 0) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (typeof lowerPrefixes === "string") {
    return lower.startsWith(lowerPrefixes) ? trimmed.slice(lowerPrefixes.length).trim() : null;
  }
  for (const prefix of lowerPrefixes) {
    if (lower.startsWith(prefix)) {
      return trimmed.slice(prefix.length).trim();
    }
  }
  return null;
}

/** Extracts trimmed values for all lines matching a given trailer key in O(N) time. */
export function extractCommitTrailerValues(message: string, key: string): string[] {
  const values: string[] = [];
  const lowerPrefix = `${key.toLowerCase()}:`;
  const normalized = message.replace(/\r\n/g, "\n");
  for (const line of normalized.split("\n")) {
    const matched = matchTrailerLine(line, lowerPrefix);
    if (matched !== null) {
      values.push(matched);
    }
  }
  return values;
}

function buildFinalScopedCommitMessage(
  rawMessage: string,
  author: string,
  plannedBy?: string,
): string {
  const normalizedLf = rawMessage.replace(/\r\n/g, "\n").trim();
  const lines = normalizedLf.split("\n");
  for (const line of lines) {
    if (matchTrailerLine(line, REVIEWED_BY_PREFIXES) !== null) {
      throw new SplitScopeError(
        "REVIEW_GATE_VIOLATION",
        "Commits must NEVER carry Reviewed-by trailers; attach human reviews via PR review gate.",
      );
    }
  }

  const normalizedAuthor = author.trim().toLowerCase();
  const existingAuthored = lines
    .map((l) => matchTrailerLine(l, AUTHORED_BY_PREFIXES))
    .filter((v): v is string => v !== null);
  if (existingAuthored.length > 1) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      "Commit message cannot contain multiple Authored-by trailers.",
    );
  }
  if (existingAuthored.length === 1) {
    const existingVal = existingAuthored[0] ?? "";
    if (
      isInvalidPlaceholderIdentity(existingVal) ||
      isInvalidScopePlaceholder(existingVal) ||
      !hasValidAuthorFormat(existingVal) ||
      parseIdentity(existingVal)?.family.endsWith("/unresolved")
    ) {
      throw new SplitScopeError(
        "REVIEW_GATE_VIOLATION",
        `Invalid Authored-by trailer "${existingVal}" in commit message.`,
      );
    }
    if (existingVal.toLowerCase() !== normalizedAuthor) {
      throw new SplitScopeError(
        "REVIEW_GATE_VIOLATION",
        `Commit message Authored-by trailer "${existingVal}" conflicts with --author "${author}".`,
      );
    }
  }

  const existingPlanned = lines
    .map((l) => matchTrailerLine(l, PLANNED_BY_PREFIXES))
    .filter((v): v is string => v !== null);
  for (const plannedVal of existingPlanned) {
    if (
      isInvalidPlaceholderIdentity(plannedVal) ||
      isInvalidScopePlaceholder(plannedVal) ||
      parseIdentity(plannedVal)?.family.endsWith("/unresolved")
    ) {
      throw new SplitScopeError(
        "REVIEW_GATE_VIOLATION",
        `Invalid Planned-by trailer "${plannedVal}" in commit message.`,
      );
    }
  }
  if (plannedBy && existingPlanned.length > 0) {
    const normalizedPlanned = plannedBy.trim().toLowerCase();
    if (!existingPlanned.some((p) => p.toLowerCase() === normalizedPlanned)) {
      throw new SplitScopeError(
        "REVIEW_GATE_VIOLATION",
        `Commit message Planned-by trailer conflicts with --planned-by "${plannedBy}".`,
      );
    }
  }

  const trailersToAdd: string[] = [];
  if (plannedBy && existingPlanned.length === 0) {
    trailersToAdd.push(`Planned-by: ${plannedBy.trim()}`);
  }
  if (existingAuthored.length === 0) {
    trailersToAdd.push(`Authored-by: ${author.trim()}`);
  }

  if (trailersToAdd.length === 0) {
    return `${normalizedLf}\n`;
  }
  const hasBlankSeparator = lines.length > 1 && lines.some((l, idx) => idx > 0 && l.trim() === "");
  const hasExistingTrailer = lines.some(
    (l) => matchTrailerLine(l, EXISTING_TRAILER_PREFIXES) !== null,
  );
  const sep = hasBlankSeparator && hasExistingTrailer ? "\n" : "\n\n";
  return `${normalizedLf}${sep}${trailersToAdd.join("\n")}\n`;
}

function assertSubjectTicketMatchesScope(
  branch: string,
  linkedIssueId: number | undefined,
  subjectMatch: RegExpExecArray,
  extraBranchPrefixes?: readonly string[],
): void {
  const numBranch = /^(?:issue|security)\/(\d+)-/i.exec(branch);
  const alphaBranch = /^(?:issue|security)\/([a-z][a-z0-9]*-\d+)-/i.exec(branch);
  let expectedNumeric: number | undefined;
  let expectedTicket: string | undefined;

  if (numBranch?.[1]) {
    expectedNumeric = Number.parseInt(numBranch[1], 10);
  } else if (alphaBranch?.[1]) {
    expectedTicket = alphaBranch[1].toUpperCase();
  } else if (extraBranchPrefixes && extraBranchPrefixes.length > 0) {
    const normalizedExtra = extraBranchPrefixes
      .map((prefix) => trimTrailingSlashes(prefix.trim()))
      .filter((prefix) => prefix.length > 0);
    const matchedExtra = normalizedExtra.find((prefix) => branch.startsWith(`${prefix}/`));
    if (matchedExtra) {
      const rest = branch.slice(matchedExtra.length + 1);
      const restNum = /^(\d+)-/.exec(rest);
      const restAlpha = /^([a-z][a-z0-9]*-\d+)-/i.exec(rest);
      if (restNum?.[1]) {
        expectedNumeric = Number.parseInt(restNum[1], 10);
      } else if (restAlpha?.[1]) {
        expectedTicket = restAlpha[1].toUpperCase();
      } else if (linkedIssueId !== undefined) {
        expectedNumeric = linkedIssueId;
      }
    }
  } else if (linkedIssueId !== undefined) {
    expectedNumeric = linkedIssueId;
  }

  if (expectedTicket) {
    const got = subjectMatch[3]?.toUpperCase();
    if (got !== expectedTicket) {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        `Commit subject ticket "${subjectMatch[2] ? `#${subjectMatch[2]}` : (got ?? "(none)")}" does not match branch ticket "${expectedTicket}".`,
      );
    }
  } else if (expectedNumeric !== undefined) {
    const gotNum = subjectMatch[2] !== undefined ? Number.parseInt(subjectMatch[2], 10) : undefined;
    if (gotNum !== expectedNumeric) {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        `Commit subject issue "#${gotNum ?? subjectMatch[3] ?? "(none)"}" does not match scope issue "#${expectedNumeric}".`,
      );
    }
  }
}

/**
 * Executes a guarded 3-phase multi-worktree commit inside `ScopeStateV2` (`--git-common-dir`):
 * (1) validates role, contract boundaries, and Git staging -> `git commit`;
 * (2) attaches a single-line canonical NDJSON Git Note to `refs/notes/lognexus`;
 * (3) updates `ScopeStateV2` if `finishTask` is set and records local commit telemetry.
 */
export async function executeScopedCommit(params: ScopedCommitParams): Promise<ScopedCommitResult> {
  const env = params.env ?? process.env;
  if ((env.LOGNEXUS_ROLE ?? "").trim().toLowerCase() === "reviewer") {
    throw new SplitScopeError(
      "REVIEW_ROLE_FORBIDDEN",
      "Reviewers cannot create commits (LOGNEXUS_ROLE=reviewer).",
    );
  }

  const resolved = await resolveScope({
    cwd: params.cwd,
    explicitScope: params.explicitScope,
    env,
    extraBranchPrefixes: params.extraBranchPrefixes,
    baseRef: params.baseRef,
  });
  const { scoped, state, task } = assertCanCommitCode(resolved);
  const ws = scoped.workspace;

  const trimmedAuthor = params.author.trim();
  if (
    isInvalidPlaceholderIdentity(trimmedAuthor) ||
    isInvalidScopePlaceholder(trimmedAuthor) ||
    !hasValidAuthorFormat(trimmedAuthor) ||
    parseIdentity(trimmedAuthor)?.family.endsWith("/unresolved")
  ) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      `Invalid Authored-by identity "${params.author}".`,
    );
  }

  if (
    params.plannedBy !== undefined &&
    (isInvalidPlaceholderIdentity(params.plannedBy) ||
      isInvalidScopePlaceholder(params.plannedBy) ||
      parseIdentity(params.plannedBy)?.family.endsWith("/unresolved"))
  ) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      `Invalid Planned-by identity "${params.plannedBy}".`,
    );
  }
  const effectivePlannedBy =
    params.plannedBy?.trim() || task.plannedBy?.trim() || state.plannedBy?.trim() || undefined;
  if (
    effectivePlannedBy &&
    (isInvalidPlaceholderIdentity(effectivePlannedBy) ||
      isInvalidScopePlaceholder(effectivePlannedBy) ||
      parseIdentity(effectivePlannedBy)?.family.endsWith("/unresolved"))
  ) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      `Invalid Planned-by identity "${effectivePlannedBy}".`,
    );
  }

  const subjectLine = params.message.replace(/\r\n/g, "\n").trim().split("\n")[0]?.trim() ?? "";
  const subjectMatch = COMMIT_SUBJECT_REGEX.exec(subjectLine);
  if (!subjectMatch?.[4]) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `Commit subject must match "<type>(#<id>|JIRA-id/T<n>): <summary>": "${subjectLine}".`,
    );
  }
  assertSubjectTicketMatchesScope(
    state.branch,
    state.linkedIssueId,
    subjectMatch,
    params.extraBranchPrefixes,
  );
  const subjectTaskId = subjectMatch[4];
  if (subjectTaskId.toUpperCase() !== task.id.toUpperCase()) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `Commit subject task "${subjectTaskId}" does not match active scope task "${task.id}".`,
    );
  }

  const baseRef = params.baseRef ?? "main";
  const effectiveProtected =
    params.protectedPatterns ??
    resolveEffectiveProtectedPatterns(loadAuditPolicyFromGitRef(baseRef, ws.worktreeRoot));

  if (params.stageAllowed) {
    const drift = detectWorkingTreeDrift(ws, task, {
      guardHashes: state.guardHashes,
      protectedPatterns: effectiveProtected,
      baseRef,
    });
    if (drift.forbiddenTouched.length > 0) {
      throw new SplitScopeError(
        "REVIEW_GATE_VIOLATION",
        `Forbidden or system-protected paths touched: ${drift.forbiddenTouched.join(", ")}.`,
      );
    }
    if (drift.allowedModified.length > 0) {
      execGitSafe(["--literal-pathspecs", "add", "-A", "--", ...drift.allowedModified], {
        cwd: ws.worktreeRoot,
      });
    }
  }

  const cachedRes = execGitSafe(["diff", "--cached", "--name-status", "-M", "-z"], {
    cwd: ws.worktreeRoot,
    trimOutput: false,
  });
  const stagedFiles = parseStagedNameStatusPaths(cachedRes.stdout);
  if (stagedFiles.length === 0 && !params.allowEmpty) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      "No staged files matching contract to commit.",
    );
  }

  const effectiveForbidden = [
    ...new Set([...SYSTEM_PROTECTED_PATTERNS, ...effectiveProtected, ...task.forbiddenFiles]),
  ];
  for (const file of stagedFiles) {
    if (matchesAnyGlob(file, effectiveForbidden, { ignoreCase: true })) {
      throw new SplitScopeError(
        "REVIEW_GATE_VIOLATION",
        `Staged file "${file}" violates forbidden/protected boundary.`,
      );
    }
    if (task.allowedFiles.length > 0 && !matchesAnyGlob(file, task.allowedFiles)) {
      throw new SplitScopeError(
        "REVIEW_GATE_VIOLATION",
        `Staged file "${file}" is outside active task allowedFiles.`,
      );
    }
  }

  const finalMessage = buildFinalScopedCommitMessage(
    params.message,
    trimmedAuthor,
    effectivePlannedBy,
  );
  const scratchDir = join(ws.gitCommonDir, "lognexus");
  mkdirSync(scratchDir, { recursive: true });
  const tmpMsgPath = join(
    scratchDir,
    `commit-msg-${process.pid}-${randomBytes(4).toString("hex")}.txt`,
  );

  try {
    await atomicWriteText(tmpMsgPath, finalMessage);
    execGitSafe(
      ["commit", "--no-verify", ...(params.allowEmpty ? ["--allow-empty"] : []), "-F", tmpMsgPath],
      { cwd: ws.worktreeRoot },
    );
  } finally {
    await fsp.unlink(tmpMsgPath).catch(() => undefined);
  }

  const commitSha = execGitSafe(["rev-parse", "--verify", "HEAD"], { cwd: ws.worktreeRoot }).stdout;
  const startedMs = task.startedAt ? Date.parse(task.startedAt) : Number.NaN;
  const durationSec = Number.isFinite(startedMs)
    ? Math.max(1, Math.round((Date.now() - startedMs) / 1000))
    : undefined;
  const effectiveTier = params.tier ?? inferDefaultTier(trimmedAuthor);
  const issueIdFromSubject = subjectMatch[2]
    ? Number.parseInt(subjectMatch[2], 10)
    : subjectMatch[3]
      ? Number.parseInt(subjectMatch[3].split("-").pop() ?? "0", 10)
      : 0;
  const issueIdNum =
    state.linkedIssueId ?? (Number.isSafeInteger(issueIdFromSubject) ? issueIdFromSubject : 0);

  const isSwarm = task.isolation === "swarm";
  const effectiveSwarmWorkers = params.swarmWorkers ?? task.swarmWorkers;
  const effectiveSwarmPosts = params.swarmPosts ?? task.swarmPosts;
  const notePayload = {
    $schema: "https://lognexus.digital-lake.ai/schemas/git-note-v1.json",
    generator: "LogNexus",
    version: params.cliVersion ?? getCliVersion(),
    timestamp: new Date().toISOString(),
    issue: {
      id: issueIdNum,
      title: state.branch,
      tier: effectiveTier,
    },
    subtask: {
      id: task.id,
      title: task.title,
      status: params.finishTask ? "completed" : "in-progress",
      ...(durationSec !== undefined ? { durationSec } : {}),
      contract: {
        allowedFiles: task.allowedFiles,
        forbiddenFiles: task.forbiddenFiles,
        decisionBudget: task.decisionBudget,
        ...(task.verificationCmd ? { verificationCmd: task.verificationCmd } : {}),
        ...(task.assignee ? { assignee: task.assignee } : {}),
        ...(task.isolation ? { isolation: task.isolation } : {}),
        ...(task.swarmWorkers !== undefined ? { swarmWorkers: task.swarmWorkers } : {}),
        ...(task.swarmPosts !== undefined ? { swarmPosts: task.swarmPosts } : {}),
      },
    },
    tier: effectiveTier,
    tierExplicit: Boolean(params.tier),
    author: trimmedAuthor,
    ...(params.escalated ? { escalated: true } : {}),
    ...(isSwarm || effectiveSwarmWorkers !== undefined || effectiveSwarmPosts !== undefined
      ? {
          swarm: {
            ...(effectiveSwarmWorkers !== undefined
              ? { workers: effectiveSwarmWorkers }
              : isSwarm
                ? { workers: 0 }
                : {}),
            ...(effectiveSwarmPosts !== undefined
              ? { posts: effectiveSwarmPosts }
              : isSwarm
                ? { posts: 0 }
                : {}),
          },
        }
      : {}),
  };

  attachNote(`${canonicalizeJson(notePayload)}\n`, commitSha, { cwd: ws.worktreeRoot });

  let nextActiveTask: string | null = null;
  if (params.finishTask) {
    const updatedState = await mutateScopeState(scoped, `commit-finish:${task.id}`, (s) => {
      const target = s.tasks[task.id];
      if (target) {
        target.completed = true;
        target.completedCommitSha = commitSha;
        if (durationSec !== undefined) target.durationSec = durationSec;
      }
      advanceActiveTaskAfterFinish(s, task.id);
      return s;
    });
    nextActiveTask = updatedState.activeTask;
    refreshContextHandoff(ws.worktreeRoot, {
      scope: scoped.scopeKey,
      focus: `Completed ${task.id}: ${task.title}`,
    });
  }

  recordCommitTelemetry({
    sha: commitSha,
    author: trimmedAuthor,
    tier: effectiveTier,
    tierExplicit: Boolean(params.tier),
    durationSec,
    targetDir: ws.worktreeRoot,
  });

  return {
    commitSha,
    scopeKey: scoped.scopeKey,
    taskId: task.id,
    stagedFiles,
    ...(params.finishTask ? { nextActiveTask } : {}),
  };
}
