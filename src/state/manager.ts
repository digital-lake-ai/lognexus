import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordTaskFinish, recordTaskStart } from "../telemetry/collector.js";
import { SplitScopeError } from "../utils/ntfs-io.js";
import { refreshContextHandoff } from "./handoff.js";
import {
  type ActiveIssueState,
  ActiveIssueStateSchema,
  type LognexusState,
  LognexusStateSchema,
  type SubtaskContract,
  type SubtaskIsolation,
  type SubtaskState,
  SubtaskStateSchema,
} from "./schema.js";
import {
  advanceActiveTaskAfterFinish,
  atomicWriteJsonSync,
  computeLocalGuardHashes,
  findTamperedLocalGuardFiles,
  hasActiveSplitScopeLayout,
  isInvalidPlannedByIdentity,
  mutateScopeStateSync,
  resolveBaseCommitRef,
  resolveForkPointBaseSha,
  resolveScopeSync,
  type ScopedResolution,
  setOrQueueScopeTask,
  withScopeLockSync,
} from "./split-scope.js";
import { inferActiveIssueFromBranch } from "./sync.js";
import { toUpstreamLognexusState } from "./upstream-adapter.js";

export function getStatePath(targetDir: string = process.cwd()): string {
  return join(targetDir, ".lognexus", "state.json");
}

export function createEmptyState(): LognexusState {
  return {
    schemaVersion: "1.0.0",
    activeIssue: null,
    currentSubtask: null,
    completedSubtasks: [],
    lastSync: new Date().toISOString(),
  };
}

function resolveFailClosedScope(
  targetDir: string,
  options: {
    scope?: string;
    mutating: boolean;
    allowReadOnly?: boolean;
    allowUninitialized?: boolean;
  },
): ScopedResolution {
  let resolution: ReturnType<typeof resolveScopeSync>;
  try {
    resolution = resolveScopeSync({
      cwd: targetDir,
      explicitScope: options.scope,
    });
  } catch (err: unknown) {
    if (err instanceof SplitScopeError && err.code === "NOT_A_GIT_REPO") {
      throw new SplitScopeError(
        "SCOPE_UNSCOPED",
        `[SCOPE_UNSCOPED] "${targetDir}" is outside any Git worktree for scoped operation.`,
      );
    }
    throw err;
  }

  if (resolution.kind === "UNSCOPED") {
    throw new SplitScopeError(
      "SCOPE_UNSCOPED",
      `[SCOPE_UNSCOPED] Working directory "${targetDir}" is outside any active scoped worktree.`,
    );
  }

  if (
    resolution.isStale ||
    (resolution.state?.guardHashes &&
      findTamperedLocalGuardFiles(resolution.workspace, resolution.state.guardHashes).length > 0)
  ) {
    throw new SplitScopeError(
      "SCOPE_STALE",
      `[SCOPE_STALE] Scope "${resolution.scopeKey}" is stale or protected local guard files changed.`,
    );
  }

  if (options.mutating && resolution.accessMode !== "READ_WRITE") {
    throw new SplitScopeError(
      "SCOPE_UNSCOPED",
      `[SCOPE_UNSCOPED] Working directory "${targetDir}" is outside the owning worktree for scope "${resolution.scopeKey}".`,
    );
  }

  if (
    !options.mutating &&
    !options.allowReadOnly &&
    resolution.accessMode !== "READ_WRITE" &&
    resolution.source === "explicit-env"
  ) {
    throw new SplitScopeError(
      "SCOPE_UNSCOPED",
      `[SCOPE_UNSCOPED] Working directory "${targetDir}" is outside the owning worktree of LOGNEXUS_SCOPE ("${resolution.scopeKey}").`,
    );
  }

  if (!options.allowUninitialized && resolution.state === null) {
    throw new SplitScopeError(
      "SCOPE_UNSCOPED",
      `[SCOPE_UNSCOPED] Scope "${resolution.scopeKey}" is not initialized yet.`,
    );
  }

  return resolution;
}

/**
 * Enforces fail-closed Split-Scope write boundaries for mutating operations (`B2`),
 * rejecting unscoped directories, stale scopes, tampered guards, and cross-worktree branches.
 */
export function assertWritableSplitScope(
  targetDir: string = process.cwd(),
  options?: { scope?: string },
): ScopedResolution {
  const resolved = resolveFailClosedScope(targetDir, {
    scope: options?.scope,
    mutating: true,
    allowUninitialized: true,
  });
  if (resolved.workspace.currentBranch !== resolved.branch) {
    throw new SplitScopeError(
      "SCOPE_UNSCOPED",
      `[SCOPE_UNSCOPED] Active branch "${resolved.workspace.currentBranch ?? "(detached)"}" does not match scope "${resolved.branch}".`,
    );
  }
  return resolved;
}

/**
 * Reads recorded `durationSec` for a task inside Split-Scope state without failing on `currentSubtask`
 * after `advanceActiveTaskAfterFinish` has moved the cursor (`B1`).
 */
export function getScopedTaskDurationSec(
  taskId: string,
  targetDir: string = process.cwd(),
  options?: { scope?: string },
): number | undefined {
  if (!hasActiveSplitScopeLayout(targetDir, process.env, options?.scope)) {
    return undefined;
  }
  const res = resolveScopeSync({ cwd: targetDir, explicitScope: options?.scope });
  return res.kind === "SCOPED" ? res.state?.tasks[taskId]?.durationSec : undefined;
}

export function loadState(
  targetDir: string = process.cwd(),
  options?: { scope?: string; allowReadOnly?: boolean; allowUnscoped?: boolean },
): LognexusState {
  if (hasActiveSplitScopeLayout(targetDir, process.env, options?.scope)) {
    if (
      options?.allowUnscoped !== false &&
      !options?.scope?.trim() &&
      !process.env.LOGNEXUS_SCOPE?.trim()
    ) {
      const precheck = resolveScopeSync({ cwd: targetDir });
      if (precheck.kind === "UNSCOPED") {
        return createEmptyState();
      }
    }
    const resolved = resolveFailClosedScope(targetDir, {
      scope: options?.scope,
      mutating: false,
      allowReadOnly: options?.allowReadOnly,
      allowUninitialized: true,
    });
    if (resolved.state === null) {
      return createEmptyState();
    }
    const projected = toUpstreamLognexusState(resolved.state);
    return LognexusStateSchema.parse(projected);
  }

  const filePath = getStatePath(targetDir);

  if (!existsSync(filePath)) {
    return createEmptyState();
  }

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return createEmptyState();
  }

  const backup = () => {
    try {
      writeFileSync(`${filePath}.bak`, raw, "utf8");
    } catch {
      // the backup is best-effort; never block state loading
    }
  };

  const warn = (path: string, message: string) => {
    process.stderr.write(
      `[WARN] .lognexus/state.json schema error at ${path || "<root>"}: ${message}\n`,
    );
  };

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    warn("<root>", "Invalid JSON");
    backup();
    return createEmptyState();
  }

  const parsed = LognexusStateSchema.safeParse(json);
  if (parsed.success) {
    return parsed.data;
  }

  for (const issue of parsed.error.issues) {
    warn(issue.path.join("."), issue.message);
  }
  backup();

  return rescueState(json);
}

function rescueState(json: unknown): LognexusState {
  const source: Record<string, unknown> =
    json !== null && typeof json === "object" && !Array.isArray(json)
      ? (json as Record<string, unknown>)
      : {};

  const rescued = createEmptyState();

  const activeIssue = ActiveIssueStateSchema.safeParse(source.activeIssue);
  if (activeIssue.success) {
    rescued.activeIssue = activeIssue.data;
  }

  const currentSubtask = SubtaskStateSchema.safeParse(source.currentSubtask);
  if (currentSubtask.success) {
    rescued.currentSubtask = currentSubtask.data;
  }

  if (Array.isArray(source.completedSubtasks)) {
    rescued.completedSubtasks = source.completedSubtasks.filter(
      (entry): entry is string => typeof entry === "string",
    );
  }

  return rescued;
}

export function saveState(
  state: LognexusState,
  targetDir: string = process.cwd(),
  options?: { scope?: string },
): void {
  if (hasActiveSplitScopeLayout(targetDir, process.env, options?.scope)) {
    const resolved = resolveFailClosedScope(targetDir, {
      scope: options?.scope,
      mutating: true,
    });
    state.lastSync = new Date().toISOString();
    const validated = LognexusStateSchema.parse(state);
    mutateScopeStateSync(resolved, "save-state", (current) => {
      if (validated.activeIssue) {
        current.linkedIssueId = validated.activeIssue.id;
      }
      if (validated.currentSubtask) {
        const sub = validated.currentSubtask;
        current.activeTask = sub.id;
        current.tasks[sub.id] = {
          id: sub.id,
          title: sub.title,
          allowedFiles: sub.contract?.allowedFiles ?? [],
          forbiddenFiles: sub.contract?.forbiddenFiles ?? [],
          decisionBudget: sub.contract?.decisionBudget ?? "none",
          decisionsUsed: current.tasks[sub.id]?.decisionsUsed ?? 0,
          ...(sub.status === "completed" ? { completed: true } : {}),
          ...(sub.startedAt !== undefined ? { startedAt: sub.startedAt } : {}),
          ...(sub.durationSec !== undefined ? { durationSec: sub.durationSec } : {}),
          ...(sub.contract?.verificationCmd !== undefined
            ? { verificationCmd: sub.contract.verificationCmd }
            : {}),
          ...(sub.contract?.assignee !== undefined ? { assignee: sub.contract.assignee } : {}),
          ...(sub.contract?.isolation !== undefined ? { isolation: sub.contract.isolation } : {}),
          ...(sub.contract?.swarmWorkers !== undefined
            ? { swarmWorkers: sub.contract.swarmWorkers }
            : {}),
          ...(sub.contract?.swarmPosts !== undefined
            ? { swarmPosts: sub.contract.swarmPosts }
            : {}),
        };
      } else {
        current.activeTask = null;
      }
      return current;
    });
    return;
  }

  const dirPath = join(targetDir, ".lognexus");
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true });
  }

  state.lastSync = new Date().toISOString();
  const validated = LognexusStateSchema.parse(state);
  const filePath = getStatePath(targetDir);
  writeFileSync(filePath, JSON.stringify(validated, null, 2), "utf8");
}

export function clearState(
  targetDir: string = process.cwd(),
  options?: { scope?: string },
): LognexusState {
  if (hasActiveSplitScopeLayout(targetDir, process.env, options?.scope)) {
    const resolved = resolveFailClosedScope(targetDir, {
      scope: options?.scope,
      mutating: true,
      allowUninitialized: true,
    });
    if (resolved.state === null) {
      return createEmptyState();
    }
    const updated = mutateScopeStateSync(resolved, "clear-state", (current) => {
      current.activeTask = null;
      current.tasks = {};
      return current;
    });
    return LognexusStateSchema.parse(toUpstreamLognexusState(updated));
  }

  const empty = createEmptyState();
  saveState(empty, targetDir);
  return empty;
}

export function setSubtask(
  taskId: string,
  title: string = "",
  contract?: SubtaskContract,
  targetDir: string = process.cwd(),
  options?: {
    tier?: ActiveIssueState["tier"];
    scope?: string;
    queue?: boolean;
    plannedBy?: string;
  },
): LognexusState {
  if (options?.plannedBy !== undefined && isInvalidPlannedByIdentity(options.plannedBy.trim())) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      `Invalid Planned-by identity "${options.plannedBy}".`,
    );
  }

  if (hasActiveSplitScopeLayout(targetDir, process.env, options?.scope)) {
    const resolved = resolveFailClosedScope(targetDir, {
      scope: options?.scope,
      mutating: true,
      allowUninitialized: true,
    });
    if (resolved.state === null) {
      const baseRef = resolveBaseCommitRef(resolved.workspace.worktreeRoot) ?? "HEAD";
      const baseSha = resolveForkPointBaseSha(
        resolved.workspace.worktreeRoot,
        baseRef,
        resolved.branch,
      );
      const inferred = inferActiveIssueFromBranch(targetDir);
      const guardHashes = computeLocalGuardHashes(resolved.workspace.worktreeRoot);
      const now = new Date().toISOString();
      withScopeLockSync(resolved.lockFilePath, resolved.scopeKey, "init-scope", () => {
        if (!existsSync(resolved.stateFilePath)) {
          const initialState = {
            schemaVersion: 2 as const,
            scopeKey: resolved.scopeKey,
            branch: resolved.branch,
            baseSha,
            ...(inferred?.id !== undefined ? { linkedIssueId: inferred.id } : {}),
            ...(options?.plannedBy?.trim() ? { plannedBy: options.plannedBy.trim() } : {}),
            guardHashes,
            status: "ACTIVE" as const,
            activeTask: null,
            tasks: {},
            createdAt: now,
            updatedAt: now,
          };
          atomicWriteJsonSync(resolved.stateFilePath, initialState);
        }
      });
    }
    const updated = setOrQueueScopeTask({
      cwd: targetDir,
      explicitScope: resolved.scopeKey,
      taskId,
      title,
      allowedFiles: contract?.allowedFiles ?? [],
      forbiddenFiles: contract?.forbiddenFiles ?? [],
      decisionBudget: contract?.decisionBudget ?? "none",
      verificationCmd: contract?.verificationCmd,
      assignee: contract?.assignee,
      isolation: contract?.isolation,
      swarmWorkers: contract?.swarmWorkers,
      swarmPosts: contract?.swarmPosts,
      plannedBy: options?.plannedBy,
      queue: options?.queue,
    });
    recordTaskStart(taskId, targetDir);
    refreshContextHandoff(targetDir, { scope: resolved.scopeKey });
    const projected = toUpstreamLognexusState(updated);
    if (options?.tier && projected.activeIssue) {
      projected.activeIssue.tier = options.tier;
    }
    return LognexusStateSchema.parse(projected);
  }

  const state = loadState(targetDir);

  if (state.activeIssue === null) {
    state.activeIssue = inferActiveIssueFromBranch(targetDir);
  }

  if (options?.tier && state.activeIssue !== null) {
    state.activeIssue.tier = options.tier;
  }

  const subtask: SubtaskState = {
    id: taskId,
    title,
    status: "in-progress",
    startedAt: new Date().toISOString(),
    contract,
  };
  state.currentSubtask = subtask;
  saveState(state, targetDir);
  recordTaskStart(taskId, targetDir);
  refreshContextHandoff(targetDir);
  return state;
}

export function finishSubtask(
  taskId: string,
  targetDir: string = process.cwd(),
  options?: { scope?: string },
): LognexusState {
  if (hasActiveSplitScopeLayout(targetDir, process.env, options?.scope)) {
    const resolved = resolveFailClosedScope(targetDir, {
      scope: options?.scope,
      mutating: true,
    });
    const updated = mutateScopeStateSync(resolved, `finish-task:${taskId}`, (current) => {
      const target = current.tasks[taskId];
      if (target) {
        target.completed = true;
        if (target.startedAt) {
          const startedMs = Date.parse(target.startedAt);
          if (Number.isFinite(startedMs)) {
            target.durationSec = Math.max(1, Math.round((Date.now() - startedMs) / 1000));
          }
        }
      } else {
        current.tasks[taskId] = {
          id: taskId,
          title: "",
          allowedFiles: [],
          forbiddenFiles: [],
          decisionBudget: "none",
          decisionsUsed: 0,
          completed: true,
        };
      }
      advanceActiveTaskAfterFinish(current, taskId);
      return current;
    });
    recordTaskFinish(taskId, targetDir);
    refreshContextHandoff(targetDir, { scope: resolved.scopeKey });
    return LognexusStateSchema.parse(toUpstreamLognexusState(updated));
  }

  const state = loadState(targetDir);
  if (!state.completedSubtasks.includes(taskId)) {
    state.completedSubtasks.push(taskId);
  }
  if (state.currentSubtask?.id === taskId) {
    state.currentSubtask.status = "completed";
    if (state.currentSubtask.startedAt) {
      const startedMs = Date.parse(state.currentSubtask.startedAt);
      if (Number.isFinite(startedMs)) {
        const durationSec = Math.max(1, Math.round((Date.now() - startedMs) / 1000));
        state.currentSubtask.durationSec = durationSec;
      }
    }
  } else if (!state.currentSubtask) {
    state.currentSubtask = {
      id: taskId,
      title: "",
      status: "completed",
    };
  }
  saveState(state, targetDir);
  recordTaskFinish(taskId, targetDir);
  return state;
}

export const SUBTASK_ID_PATTERN = /^T\d+(?:-[a-zA-Z0-9]+)?$/;

const TIERS: ActiveIssueState["tier"][] = ["tier-1", "tier-2", "tier-3"];
const DECISION_BUDGETS: SubtaskContract["decisionBudget"][] = ["none", "narrow", "full"];
const ISOLATION_MODES: readonly SubtaskIsolation[] = [
  "shared",
  "worktree",
  "branch",
  "subagent",
  "swarm",
];
const ASSIGNEE_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_. -]+(?:\s*\([^()\r\n]+\))?$/;

export interface ParsedSetTaskArgs {
  taskId: string;
  title: string;
  contract?: SubtaskContract;
  tier?: ActiveIssueState["tier"];
}

function readFlagValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`Missing value for '${flag}'.`);
  }
  return value;
}

function parseCsv(value: string): string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parseNonNegativeInt(raw: string, flag: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flag} value '${raw}'. Expected a non-negative integer.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${flag} value '${raw}'. Expected a safe non-negative integer.`);
  }
  return value;
}

export function parseSetTaskArgs(args: string[]): ParsedSetTaskArgs {
  const positional: string[] = [];
  let flagTaskId: string | undefined;
  let flagTitle: string | undefined;
  let tier: ActiveIssueState["tier"] | undefined;
  let allowedFiles: string[] | undefined;
  let forbiddenFiles: string[] | undefined;
  let decisionBudget: SubtaskContract["decisionBudget"] | undefined;
  let verificationCmd: string | undefined;
  let assignee: string | undefined;
  let isolation: SubtaskIsolation | undefined;
  let swarmWorkers: number | undefined;
  let swarmPosts: number | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    if (arg.startsWith("--id=")) {
      const val = arg.slice("--id=".length).trim();
      if (!val || val.startsWith("--")) {
        throw new Error("Missing value for --id.");
      }
      flagTaskId = val;
      continue;
    }
    if (arg.startsWith("--title=")) {
      const val = arg.slice("--title=".length).trim();
      if (!val || val.startsWith("--")) {
        throw new Error("Missing value for --title.");
      }
      flagTitle = val;
      continue;
    }

    switch (arg) {
      case "--id": {
        flagTaskId = readFlagValue(args, index, arg).trim();
        index += 1;
        break;
      }
      case "--title": {
        flagTitle = readFlagValue(args, index, arg).trim();
        index += 1;
        break;
      }
      case "--tier": {
        const value = readFlagValue(args, index, arg);
        if (!(TIERS as string[]).includes(value)) {
          throw new Error(`Invalid tier '${value}'. Expected one of: ${TIERS.join(", ")}.`);
        }
        tier = value as ActiveIssueState["tier"];
        index += 1;
        break;
      }
      case "--allowed":
      case "--forbidden": {
        const value = parseCsv(readFlagValue(args, index, arg));
        if (arg === "--allowed") {
          allowedFiles = value;
        } else {
          forbiddenFiles = value;
        }
        index += 1;
        break;
      }
      case "--budget": {
        const value = readFlagValue(args, index, arg);
        if (!(DECISION_BUDGETS as string[]).includes(value)) {
          throw new Error(
            `Invalid decision budget '${value}'. Expected one of: ${DECISION_BUDGETS.join(", ")}.`,
          );
        }
        decisionBudget = value as SubtaskContract["decisionBudget"];
        index += 1;
        break;
      }
      case "--verify": {
        verificationCmd = readFlagValue(args, index, arg);
        index += 1;
        break;
      }
      case "--assignee": {
        const value = readFlagValue(args, index, arg).trim();
        if (!ASSIGNEE_PATTERN.test(value)) {
          throw new Error(
            `Invalid assignee '${value}'. Expected '<provider>/<model>' or '<provider>/<model> (<client>)'.`,
          );
        }
        assignee = value;
        index += 1;
        break;
      }
      case "--isolation": {
        const value = readFlagValue(args, index, arg).toLowerCase();
        if (!(ISOLATION_MODES as readonly string[]).includes(value)) {
          throw new Error(
            `Invalid isolation mode '${value}'. Expected one of: ${ISOLATION_MODES.join(", ")}.`,
          );
        }
        isolation = value as SubtaskIsolation;
        index += 1;
        break;
      }
      case "--swarm-workers": {
        swarmWorkers = parseNonNegativeInt(readFlagValue(args, index, arg), arg);
        index += 1;
        break;
      }
      case "--swarm-posts": {
        swarmPosts = parseNonNegativeInt(readFlagValue(args, index, arg), arg);
        index += 1;
        break;
      }
      default:
        throw new Error(`Unknown flag '${arg}'.`);
    }
  }

  let taskId: string | undefined;
  let title: string;
  if (flagTaskId !== undefined) {
    taskId = flagTaskId;
    if (flagTitle !== undefined) {
      if (positional.length > 0) {
        throw new Error(
          `Unexpected positional arguments with --id and --title: '${positional.join(" ")}'.`,
        );
      }
      title = flagTitle;
    } else {
      title = positional.join(" ");
    }
  } else {
    const [posId, ...titleTokens] = positional;
    taskId = posId;
    if (flagTitle !== undefined && titleTokens.length > 0) {
      throw new Error(`Cannot combine --title with positional title '${titleTokens.join(" ")}'.`);
    }
    title = flagTitle ?? titleTokens.join(" ");
  }
  if (!taskId) {
    throw new Error("Subtask ID is required (e.g. lognexus state set-task T1 'Add schema').");
  }
  if (!SUBTASK_ID_PATTERN.test(taskId)) {
    throw new Error(`Invalid subtask ID '${taskId}'. Expected a format like T1 or T1-v2.`);
  }

  const contract: SubtaskContract | undefined =
    allowedFiles !== undefined ||
    forbiddenFiles !== undefined ||
    decisionBudget !== undefined ||
    verificationCmd !== undefined ||
    assignee !== undefined ||
    isolation !== undefined ||
    swarmWorkers !== undefined ||
    swarmPosts !== undefined
      ? {
          allowedFiles: allowedFiles ?? [],
          forbiddenFiles: forbiddenFiles ?? [],
          decisionBudget: decisionBudget ?? "none",
          verificationCmd,
          ...(assignee !== undefined ? { assignee } : {}),
          ...(isolation !== undefined ? { isolation } : {}),
          ...(swarmWorkers !== undefined ? { swarmWorkers } : {}),
          ...(swarmPosts !== undefined ? { swarmPosts } : {}),
        }
      : undefined;

  return {
    taskId,
    title,
    contract,
    tier,
  };
}
