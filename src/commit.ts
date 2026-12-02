import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkReviewGate, isInvalidPlaceholderIdentity, matchesPath } from "./audit/audit.js";
import { SCOPED_BRANCH_TEMPLATE } from "./branch.js";
import { attachCurrentStateToCommit } from "./notes/attach.js";
import { resolveRoutingProfile } from "./routing/profile.js";
import { refreshContextHandoff } from "./state/handoff.js";
import { finishSubtask, loadState } from "./state/manager.js";
import { inferActiveIssueFromBranch } from "./state/sync.js";
import { recordCommitTelemetry, recordReviewGateBlock } from "./telemetry/collector.js";
import {
  type AuthorTier,
  inferTierFromAuthor,
  isGovernanceOrConfigSurface,
} from "./telemetry/detector.js";

export const TIER_VALUES = ["tier-1", "tier-2", "tier-3"] as const;

export function isAuthorTier(value: string): value is AuthorTier {
  return (TIER_VALUES as readonly string[]).includes(value);
}

export interface CommitOptions {
  message: string;
  author?: string;
  reviewer?: string;
  finishTask?: boolean;
  targetDir?: string;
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
  reviewer?: string;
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
  let reviewer: string | undefined;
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
    } else if (arg === "--reviewer") {
      const parts: string[] = [];
      while (i + 1 < args.length && !isFlag(args[i + 1])) {
        parts.push(args[++i]);
      }
      const val = parts.join(" ").trim();
      reviewer = val.length > 0 ? val : undefined;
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
    reviewer,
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
  const cwd = options.targetDir ?? process.cwd();
  const trimmedMessage = options.message?.trim();

  if (!trimmedMessage) {
    throw new Error("Commit message cannot be empty.");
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
  if (explicitAuthor && isInvalidPlaceholderIdentity(explicitAuthor)) {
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

  if (isInvalidPlaceholderIdentity(author)) {
    recordReviewGateBlock(cwd);
    throw new Error(
      `Invalid placeholder identity for author: '${author}'. Specify your exact runtime model identity (e.g. 'google/gemini-3.8-flash-high (antigravity)').`,
    );
  }

  const reviewer = options.reviewer?.trim() || null;
  if (reviewer && isInvalidPlaceholderIdentity(reviewer)) {
    recordReviewGateBlock(cwd);
    throw new Error(
      `Invalid placeholder identity for reviewer: '${reviewer}'. Specify your exact runtime model identity (e.g. 'anthropic/claude-opus-5-5 (claude-code)').`,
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
  const state = loadState(cwd);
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
  const hasAuthorTrailer = /^\s*Authored-by:/im.test(fullMessage);
  const hasReviewerTrailer = /^\s*Reviewed-by:/im.test(fullMessage);

  const trailers: string[] = [];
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

  // 7. If finishTask requested, mark subtask completed
  let subtaskCompleted: string | null = null;
  let finishedDurationSec: number | undefined;
  if (options.finishTask && state.currentSubtask) {
    subtaskCompleted = state.currentSubtask.id;
    const finishedState = finishSubtask(subtaskCompleted, cwd);
    finishedDurationSec = finishedState.currentSubtask?.durationSec;
  }

  // 8. Attach current state Git Note (with completed status preserved)
  const tierExplicit = options.tier !== undefined;
  attachCurrentStateToCommit("HEAD", {
    cwd,
    tier: effectiveTier,
    tierExplicit,
    author: author || undefined,
    durationSec: finishedDurationSec,
    escalated: Boolean(options.escalated),
    swarmWorkers: options.swarmWorkers,
    swarmPosts: options.swarmPosts,
  });

  // 9. Regenerate the context handoff so the next session starts from disk
  if (options.finishTask && subtaskCompleted !== null) {
    refreshContextHandoff(cwd);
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
