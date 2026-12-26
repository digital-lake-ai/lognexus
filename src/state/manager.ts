import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseScopedBranch } from "../branch.js";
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
  assertNotAmbiguousSplitScopeSync,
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
    allowPrimaryExplicitFlag?: boolean;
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

  const allowPrimaryExplicitScope =
    options.allowPrimaryExplicitFlag === true &&
    resolution.source === "explicit-flag" &&
    !resolution.workspace.isLinkedWorktree;

  if (options.mutating && resolution.accessMode !== "READ_WRITE" && !allowPrimaryExplicitScope) {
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

function assertNotConflictingScopeLegacy(options?: { scope?: string; legacy?: boolean }): void {
  if (options?.legacy && options?.scope?.trim()) {
    throw new SplitScopeError("INVALID_CLI_ARGS", "Cannot combine --scope and --legacy.");
  }
}

function resolveHybridScopeForMutation(
  targetDir: string,
  operation: string,
): ScopedResolution | null {
  const liveScope = assertNotAmbiguousSplitScopeSync(targetDir, operation);
  if (
    liveScope !== null &&
    liveScope.source === "explicit-env" &&
    liveScope.accessMode !== "READ_WRITE"
  ) {
    throw new SplitScopeError(
      "SCOPE_UNSCOPED",
      `[SCOPE_UNSCOPED] Working directory "${targetDir}" is outside the owning worktree of LOGNEXUS_SCOPE ("${liveScope.scopeKey}").`,
    );
  }
  return liveScope;
}

export function loadState(
  targetDir: string = process.cwd(),
  options?: { scope?: string; allowReadOnly?: boolean; allowUnscoped?: boolean; legacy?: boolean },
): LognexusState {
  assertNotConflictingScopeLegacy(options);
  if (!options?.legacy && hasActiveSplitScopeLayout(targetDir, process.env, options?.scope)) {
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
  options?: { scope?: string; legacy?: boolean },
): void {
  assertNotConflictingScopeLegacy(options);
  if (!options?.legacy && hasActiveSplitScopeLayout(targetDir, process.env, options?.scope)) {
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
  options?: { scope?: string; legacy?: boolean },
): LognexusState {
  assertNotConflictingScopeLegacy(options);
  if (!options?.legacy) {
    const useSplitScope = hasActiveSplitScopeLayout(targetDir, process.env, options?.scope);
    const hybridLiveScope =
      !useSplitScope && !options?.scope?.trim()
        ? resolveHybridScopeForMutation(targetDir, "state clear")
        : null;
    if (useSplitScope || hybridLiveScope !== null) {
      const resolved = resolveFailClosedScope(targetDir, {
        scope: options?.scope ?? hybridLiveScope?.scopeKey,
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
  }

  const empty = createEmptyState();
  saveState(empty, targetDir, options?.legacy ? { legacy: true } : undefined);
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
    disjoint?: DisjointMode;
  },
): LognexusState {
  const normalizedScope = options?.scope !== undefined ? options.scope.trim() : undefined;
  if (options?.scope !== undefined && normalizedScope === "") {
    throw new SplitScopeError("INVALID_CLI_ARGS", "Scope key cannot be empty.");
  }
  const normalizedPlannedBy =
    options?.plannedBy !== undefined ? options.plannedBy.trim() : undefined;
  if (normalizedPlannedBy !== undefined && isInvalidPlannedByIdentity(normalizedPlannedBy)) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      `Invalid Planned-by identity "${options?.plannedBy}".`,
    );
  }

  if (hasActiveSplitScopeLayout(targetDir, process.env, normalizedScope)) {
    const resolved = resolveFailClosedScope(targetDir, {
      scope: normalizedScope,
      mutating: true,
      allowUninitialized: true,
      allowPrimaryExplicitFlag: true,
    });
    if (resolved.state === null) {
      const baseRef = resolveBaseCommitRef(resolved.workspace.worktreeRoot) ?? "HEAD";
      const baseSha = resolveForkPointBaseSha(
        resolved.workspace.worktreeRoot,
        baseRef,
        resolved.branch,
      );
      const inferredIssueId = parseScopedBranch(resolved.branch)?.issueId;
      const guardHashes = computeLocalGuardHashes(resolved.workspace.worktreeRoot);
      const now = new Date().toISOString();
      withScopeLockSync(resolved.lockFilePath, resolved.scopeKey, "init-scope", () => {
        if (!existsSync(resolved.stateFilePath)) {
          const initialState = {
            schemaVersion: 2 as const,
            scopeKey: resolved.scopeKey,
            branch: resolved.branch,
            baseSha,
            ...(inferredIssueId !== undefined ? { linkedIssueId: inferredIssueId } : {}),
            ...(normalizedPlannedBy ? { plannedBy: normalizedPlannedBy } : {}),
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
      plannedBy: normalizedPlannedBy,
      queue: options?.queue,
      ...(options?.disjoint !== undefined ? { disjointMode: options.disjoint } : {}),
    });
    if (!options?.queue || updated.activeTask === taskId) {
      recordTaskStart(taskId, targetDir);
    }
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
  options?: { scope?: string; legacy?: boolean },
): LognexusState {
  assertNotConflictingScopeLegacy(options);
  if (!options?.legacy) {
    const useSplitScope = hasActiveSplitScopeLayout(targetDir, process.env, options?.scope);
    const hybridLiveScope =
      !useSplitScope && !options?.scope?.trim()
        ? resolveHybridScopeForMutation(targetDir, "state finish-task")
        : null;
    if (useSplitScope || hybridLiveScope !== null) {
      const resolved = resolveFailClosedScope(targetDir, {
        scope: options?.scope ?? hybridLiveScope?.scopeKey,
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
  }

  const legacyOpts = options?.legacy ? { legacy: true } : undefined;
  const state = loadState(targetDir, legacyOpts);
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
  saveState(state, targetDir, legacyOpts);
  recordTaskFinish(taskId, targetDir);
  return state;
}

export const SUBTASK_ID_PATTERN = /^T\d+(?:-[a-zA-Z0-9]+)?$/;

const TIERS: ActiveIssueState["tier"][] = ["tier-1", "tier-2", "tier-3"];
const DECISION_BUDGETS: SubtaskContract["decisionBudget"][] = ["none", "narrow", "full"];
const DISJOINT_MODES = ["off", "warn", "strict"] as const;
export type DisjointMode = (typeof DISJOINT_MODES)[number];
const ISOLATION_MODES: readonly SubtaskIsolation[] = [
  "shared",
  "worktree",
  "branch",
  "subagent",
  "swarm",
];

function isAsciiAlphaNum(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) // a-z
  );
}

function isProviderChar(code: number): boolean {
  return isAsciiAlphaNum(code) || code === 95 || code === 46 || code === 45; // _ . -
}

function isModelChar(code: number): boolean {
  return isProviderChar(code) || code === 32; // space
}

/**
 * Deterministic O(N) single-pass validator for `<provider>/<model>` or
 * `<provider>/<model> (<client>)` identities without regex backtracking.
 */
export function isValidAssigneeIdentity(value: string): boolean {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }

  let phase: 0 | 1 | 2 | 3 = 0;
  let providerLen = 0;
  let modelNonSpaceCount = 0;
  let parenNonSpaceCount = 0;

  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 13 || code === 10 || code === 0) {
      return false;
    }

    if (phase === 0) {
      if (code === 47) {
        if (providerLen === 0) {
          return false;
        }
        phase = 1;
        continue;
      }
      if (!isProviderChar(code)) {
        return false;
      }
      providerLen += 1;
      continue;
    }

    if (phase === 1) {
      if (code === 40) {
        if (modelNonSpaceCount === 0) {
          return false;
        }
        phase = 2;
        continue;
      }
      if (code === 41 || !isModelChar(code)) {
        return false;
      }
      if (code !== 32) {
        modelNonSpaceCount += 1;
      }
      continue;
    }

    if (phase === 2) {
      if (code === 40) {
        return false;
      }
      if (code === 41) {
        if (parenNonSpaceCount === 0) {
          return false;
        }
        phase = 3;
        continue;
      }
      if (code !== 32 && code !== 9) {
        parenNonSpaceCount += 1;
      }
      continue;
    }

    // phase === 3: nothing allowed after closing ')'
    return false;
  }

  return (phase === 1 && modelNonSpaceCount > 0) || phase === 3;
}

/** Reads a single-line verification command file and rejects internal newlines or NUL bytes. */
export function readVerifyFileCommand(filePath: string): string {
  const trimmedPath = filePath.trim();
  if (!trimmedPath) {
    throw new SplitScopeError("INVALID_CLI_ARGS", "Verify command file path cannot be empty.");
  }
  let raw: string;
  try {
    raw = readFileSync(trimmedPath, "utf8");
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      `Failed to read --verify-file "${trimmedPath}": ${detail}`,
    );
  }

  let end = raw.length;
  while (end > 0 && (raw[end - 1] === "\n" || raw[end - 1] === "\r")) {
    end -= 1;
  }
  const command = raw.slice(0, end);

  if (command.includes("\0") || command.includes("\r") || command.includes("\n")) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      "Verify command file must contain a single-line command without NUL or newline characters.",
    );
  }
  if (command.trim().length === 0) {
    throw new SplitScopeError("INVALID_CLI_ARGS", "Verify command file cannot be empty.");
  }
  return command;
}

export interface TaskSetStdinPayload {
  id?: string;
  taskId?: string;
  title?: string;
  tier?: ActiveIssueState["tier"];
  allowed?: string[] | string;
  allowedFiles?: string[] | string;
  forbidden?: string[] | string;
  forbiddenFiles?: string[] | string;
  budget?: SubtaskContract["decisionBudget"];
  decisionBudget?: SubtaskContract["decisionBudget"];
  verify?: string;
  verificationCmd?: string;
  verifyFile?: string;
  assignee?: string;
  isolation?: SubtaskIsolation;
  swarmWorkers?: number;
  swarmPosts?: number;
  scope?: string;
  queue?: boolean;
  noActivate?: boolean;
  plannedBy?: string;
  disjoint?: DisjointMode;
  strictDisjoint?: boolean;
}

/** Reads and parses a JSON object payload for `state set-task --stdin-json`. */
export function readTaskSetStdinJson(
  readStdinSync: () => string = () => readFileSync(0, "utf8"),
): TaskSetStdinPayload {
  let raw: string;
  try {
    raw = readStdinSync();
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SplitScopeError("INVALID_CLI_ARGS", `Failed to read --stdin-json input: ${detail}`);
  }
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new SplitScopeError("INVALID_CLI_ARGS", "Empty --stdin-json payload.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      `Invalid JSON in --stdin-json payload: ${detail}`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      "Expected a JSON object for --stdin-json payload.",
    );
  }
  return parsed as TaskSetStdinPayload;
}

export interface ParsedSetTaskArgs {
  taskId: string;
  title: string;
  contract?: SubtaskContract;
  tier?: ActiveIssueState["tier"];
  scope?: string;
  queue?: boolean;
  plannedBy?: string;
  disjoint?: DisjointMode;
  strictDisjoint?: boolean;
}

export interface ParseSetTaskArgsOptions {
  readStdinSync?: () => string;
  defaultDisjoint?: DisjointMode;
}

function readFlagValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new SplitScopeError("INVALID_CLI_ARGS", `Missing value for '${flag}'.`);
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
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      `Invalid ${flag} value '${raw}'. Expected a non-negative integer.`,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      `Invalid ${flag} value '${raw}'. Expected a safe non-negative integer.`,
    );
  }
  return value;
}

function normalizeStdinStringList(raw: unknown, fieldName: string): string[] {
  if (typeof raw === "string") {
    return parseCsv(raw);
  }
  if (Array.isArray(raw)) {
    const result: string[] = [];
    for (const entry of raw) {
      if (typeof entry !== "string") {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Invalid --stdin-json '${fieldName}' entry: expected string.`,
        );
      }
      const trimmed = entry.trim();
      if (trimmed.length > 0) {
        result.push(trimmed);
      }
    }
    return result;
  }
  throw new SplitScopeError(
    "INVALID_CLI_ARGS",
    `Invalid --stdin-json '${fieldName}': expected string[] or comma-separated string.`,
  );
}

function stringListsEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((val, idx) => val === b[idx]);
}

function splitEqFlag(arg: string): { flag: string; inlineValue?: string } {
  const eqIndex = arg.indexOf("=");
  if (eqIndex === -1) {
    return { flag: arg };
  }
  return { flag: arg.slice(0, eqIndex), inlineValue: arg.slice(eqIndex + 1) };
}

export function parseSetTaskArgs(
  args: string[],
  options?: ParseSetTaskArgsOptions | (() => string),
): ParsedSetTaskArgs {
  const readStdinSync = typeof options === "function" ? options : options?.readStdinSync;
  const defaultDisjoint = typeof options === "function" ? undefined : options?.defaultDisjoint;
  const positional: string[] = [];
  let flagTaskId: string | undefined;
  let flagTitle: string | undefined;
  let tier: ActiveIssueState["tier"] | undefined;
  let allowedFiles: string[] | undefined;
  let forbiddenFiles: string[] | undefined;
  let decisionBudget: SubtaskContract["decisionBudget"] | undefined;
  let cliVerify: string | undefined;
  let cliVerifyFile: string | undefined;
  let assignee: string | undefined;
  let isolation: SubtaskIsolation | undefined;
  let swarmWorkers: number | undefined;
  let swarmPosts: number | undefined;
  let scope: string | undefined;
  let queue: boolean | undefined;
  let plannedBy: string | undefined;
  let cliDisjoint: DisjointMode | undefined;
  let cliStrictDisjoint: boolean | undefined;
  let useStdinJson = false;

  const consumeValue = (
    flag: string,
    inlineValue: string | undefined,
    index: number,
  ): [string, number] => {
    if (inlineValue !== undefined) {
      if (!inlineValue.trim() || inlineValue.startsWith("--")) {
        throw new SplitScopeError("INVALID_CLI_ARGS", `Missing value for ${flag}.`);
      }
      return [inlineValue, index];
    }
    return [readFlagValue(args, index, flag), index + 1];
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }

    const { flag, inlineValue } = splitEqFlag(arg);

    switch (flag) {
      case "--id": {
        const [val, nextIndex] = consumeValue(flag, inlineValue, index);
        flagTaskId = val.trim();
        index = nextIndex;
        break;
      }
      case "--title": {
        const [val, nextIndex] = consumeValue(flag, inlineValue, index);
        flagTitle = val.trim();
        index = nextIndex;
        break;
      }
      case "--tier": {
        const [value, nextIndex] = consumeValue(flag, inlineValue, index);
        if (!(TIERS as string[]).includes(value)) {
          throw new SplitScopeError(
            "INVALID_CLI_ARGS",
            `Invalid tier '${value}'. Expected one of: ${TIERS.join(", ")}.`,
          );
        }
        tier = value as ActiveIssueState["tier"];
        index = nextIndex;
        break;
      }
      case "--allowed":
      case "--forbidden": {
        const [rawVal, nextIndex] = consumeValue(flag, inlineValue, index);
        const value = parseCsv(rawVal);
        if (flag === "--allowed") {
          allowedFiles = value;
        } else {
          forbiddenFiles = value;
        }
        index = nextIndex;
        break;
      }
      case "--budget": {
        const [value, nextIndex] = consumeValue(flag, inlineValue, index);
        if (!(DECISION_BUDGETS as string[]).includes(value)) {
          throw new SplitScopeError(
            "INVALID_CLI_ARGS",
            `Invalid decision budget '${value}'. Expected one of: ${DECISION_BUDGETS.join(", ")}.`,
          );
        }
        decisionBudget = value as SubtaskContract["decisionBudget"];
        index = nextIndex;
        break;
      }
      case "--verify": {
        const [value, nextIndex] = consumeValue(flag, inlineValue, index);
        cliVerify = value;
        index = nextIndex;
        break;
      }
      case "--verify-file": {
        const [value, nextIndex] = consumeValue(flag, inlineValue, index);
        cliVerifyFile = value;
        index = nextIndex;
        break;
      }
      case "--assignee": {
        const [rawVal, nextIndex] = consumeValue(flag, inlineValue, index);
        const value = rawVal.trim();
        if (!isValidAssigneeIdentity(value)) {
          throw new SplitScopeError(
            "INVALID_CLI_ARGS",
            `Invalid assignee '${value}'. Expected '<provider>/<model>' or '<provider>/<model> (<client>)'.`,
          );
        }
        assignee = value;
        index = nextIndex;
        break;
      }
      case "--isolation": {
        const [rawVal, nextIndex] = consumeValue(flag, inlineValue, index);
        const value = rawVal.toLowerCase();
        if (!(ISOLATION_MODES as readonly string[]).includes(value)) {
          throw new SplitScopeError(
            "INVALID_CLI_ARGS",
            `Invalid isolation mode '${value}'. Expected one of: ${ISOLATION_MODES.join(", ")}.`,
          );
        }
        isolation = value as SubtaskIsolation;
        index = nextIndex;
        break;
      }
      case "--swarm-workers": {
        const [rawVal, nextIndex] = consumeValue(flag, inlineValue, index);
        swarmWorkers = parseNonNegativeInt(rawVal, flag);
        index = nextIndex;
        break;
      }
      case "--swarm-posts": {
        const [rawVal, nextIndex] = consumeValue(flag, inlineValue, index);
        swarmPosts = parseNonNegativeInt(rawVal, flag);
        index = nextIndex;
        break;
      }
      case "--scope": {
        const [rawVal, nextIndex] = consumeValue(flag, inlineValue, index);
        const trimmed = rawVal.trim();
        if (!trimmed) {
          throw new SplitScopeError("INVALID_CLI_ARGS", "Missing value for '--scope'.");
        }
        scope = trimmed;
        index = nextIndex;
        break;
      }
      case "--queue": {
        if (inlineValue !== undefined) {
          if (inlineValue === "true") {
            queue = true;
          } else if (inlineValue === "false") {
            queue = false;
          } else {
            throw new SplitScopeError(
              "INVALID_CLI_ARGS",
              `Invalid --queue value '${inlineValue}'. Expected boolean.`,
            );
          }
        } else {
          queue = true;
        }
        break;
      }
      case "--planned-by": {
        const [rawVal, nextIndex] = consumeValue(flag, inlineValue, index);
        const trimmed = rawVal.trim();
        if (!trimmed) {
          throw new SplitScopeError("INVALID_CLI_ARGS", "Missing value for '--planned-by'.");
        }
        if (isInvalidPlannedByIdentity(trimmed)) {
          throw new SplitScopeError(
            "REVIEW_GATE_VIOLATION",
            `Invalid Planned-by identity "${trimmed}".`,
          );
        }
        plannedBy = trimmed;
        index = nextIndex;
        break;
      }
      case "--disjoint": {
        const [rawVal, nextIndex] = consumeValue(flag, inlineValue, index);
        const normalized = rawVal.trim().toLowerCase();
        if (!(DISJOINT_MODES as readonly string[]).includes(normalized)) {
          throw new SplitScopeError(
            "INVALID_CLI_ARGS",
            `Invalid disjoint mode '${rawVal}'. Expected one of: ${DISJOINT_MODES.join(", ")}.`,
          );
        }
        cliDisjoint = normalized as DisjointMode;
        index = nextIndex;
        break;
      }
      case "--strict-disjoint": {
        if (inlineValue !== undefined) {
          const v = inlineValue.trim().toLowerCase();
          if (v === "true") {
            cliStrictDisjoint = true;
          } else if (v === "false") {
            cliStrictDisjoint = false;
          } else {
            throw new SplitScopeError(
              "INVALID_CLI_ARGS",
              `Invalid --strict-disjoint value '${inlineValue}'. Expected boolean.`,
            );
          }
        } else {
          cliStrictDisjoint = true;
        }
        break;
      }
      case "--stdin-json": {
        if (inlineValue !== undefined) {
          throw new SplitScopeError("INVALID_CLI_ARGS", "--stdin-json does not take a value.");
        }
        useStdinJson = true;
        break;
      }
      default:
        throw new SplitScopeError("INVALID_CLI_ARGS", `Unknown flag '${arg}'.`);
    }
  }

  if (
    (cliStrictDisjoint === true && cliDisjoint !== undefined && cliDisjoint !== "strict") ||
    (cliStrictDisjoint === false && cliDisjoint === "strict")
  ) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      "Conflicting --strict-disjoint and --disjoint values.",
    );
  }
  let strictDisjoint: boolean | undefined = cliStrictDisjoint;
  let disjoint: DisjointMode | undefined =
    cliStrictDisjoint === true
      ? "strict"
      : (cliDisjoint ?? (cliStrictDisjoint === false ? "off" : undefined));

  if (cliVerify !== undefined && cliVerifyFile !== undefined) {
    throw new SplitScopeError("INVALID_CLI_ARGS", "Cannot combine --verify and --verify-file.");
  }

  let cliTaskId: string | undefined;
  let cliTitle: string | undefined;
  if (flagTaskId !== undefined) {
    cliTaskId = flagTaskId;
    if (flagTitle !== undefined) {
      if (positional.length > 0) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Unexpected positional arguments with --id and --title: '${positional.join(" ")}'.`,
        );
      }
      cliTitle = flagTitle;
    } else if (positional.length > 0) {
      cliTitle = positional.join(" ");
    }
  } else {
    const [posId, ...titleTokens] = positional;
    cliTaskId = posId;
    if (flagTitle !== undefined && titleTokens.length > 0) {
      throw new SplitScopeError(
        "INVALID_CLI_ARGS",
        `Cannot combine --title with positional title '${titleTokens.join(" ")}'.`,
      );
    }
    if (flagTitle !== undefined) {
      cliTitle = flagTitle;
    } else if (titleTokens.length > 0) {
      cliTitle = titleTokens.join(" ");
    }
  }

  let stdinTitle: string | undefined;
  let stdinTaskId: string | undefined;
  let stdinVerify: string | undefined;
  let stdinVerifyFile: string | undefined;

  if (useStdinJson) {
    const payload = readTaskSetStdinJson(readStdinSync);

    if (payload.id !== undefined && typeof payload.id !== "string") {
      throw new SplitScopeError("INVALID_CLI_ARGS", "Invalid --stdin-json 'id': expected string.");
    }
    if (payload.taskId !== undefined && typeof payload.taskId !== "string") {
      throw new SplitScopeError(
        "INVALID_CLI_ARGS",
        "Invalid --stdin-json 'taskId': expected string.",
      );
    }
    const idVal = payload.id?.trim();
    const taskIdVal = payload.taskId?.trim();
    if (idVal !== undefined && taskIdVal !== undefined && idVal !== taskIdVal) {
      throw new SplitScopeError(
        "INVALID_CLI_ARGS",
        `Conflicting --stdin-json aliases 'id' ('${idVal}') and 'taskId' ('${taskIdVal}').`,
      );
    }
    stdinTaskId = taskIdVal ?? idVal;
    if (cliTaskId !== undefined && stdinTaskId !== undefined && cliTaskId !== stdinTaskId) {
      throw new SplitScopeError(
        "INVALID_CLI_ARGS",
        `Conflicting subtask ID between CLI ('${cliTaskId}') and --stdin-json ('${stdinTaskId}').`,
      );
    }

    if (payload.title !== undefined) {
      if (typeof payload.title !== "string") {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          "Invalid --stdin-json 'title': expected string.",
        );
      }
      stdinTitle = payload.title.trim();
    }

    if (payload.tier !== undefined) {
      if (typeof payload.tier !== "string" || !(TIERS as string[]).includes(payload.tier)) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Invalid tier '${String(payload.tier)}'. Expected one of: ${TIERS.join(", ")}.`,
        );
      }
      tier ??= payload.tier;
    }

    if (payload.allowed !== undefined || payload.allowedFiles !== undefined) {
      const a1 =
        payload.allowed !== undefined
          ? normalizeStdinStringList(payload.allowed, "allowed")
          : undefined;
      const a2 =
        payload.allowedFiles !== undefined
          ? normalizeStdinStringList(payload.allowedFiles, "allowedFiles")
          : undefined;
      if (a1 !== undefined && a2 !== undefined && !stringListsEqual(a1, a2)) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          "Conflicting --stdin-json aliases 'allowed' and 'allowedFiles'.",
        );
      }
      allowedFiles ??= a2 ?? a1;
    }

    if (payload.forbidden !== undefined || payload.forbiddenFiles !== undefined) {
      const f1 =
        payload.forbidden !== undefined
          ? normalizeStdinStringList(payload.forbidden, "forbidden")
          : undefined;
      const f2 =
        payload.forbiddenFiles !== undefined
          ? normalizeStdinStringList(payload.forbiddenFiles, "forbiddenFiles")
          : undefined;
      if (f1 !== undefined && f2 !== undefined && !stringListsEqual(f1, f2)) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          "Conflicting --stdin-json aliases 'forbidden' and 'forbiddenFiles'.",
        );
      }
      forbiddenFiles ??= f2 ?? f1;
    }

    if (payload.budget !== undefined || payload.decisionBudget !== undefined) {
      if (payload.budget !== undefined && typeof payload.budget !== "string") {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          "Invalid --stdin-json 'budget': expected string.",
        );
      }
      if (payload.decisionBudget !== undefined && typeof payload.decisionBudget !== "string") {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          "Invalid --stdin-json 'decisionBudget': expected string.",
        );
      }
      if (
        payload.budget !== undefined &&
        payload.decisionBudget !== undefined &&
        payload.budget !== payload.decisionBudget
      ) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          "Conflicting --stdin-json aliases 'budget' and 'decisionBudget'.",
        );
      }
      const rawBudget = payload.decisionBudget ?? payload.budget;
      if (rawBudget !== undefined) {
        if (!(DECISION_BUDGETS as string[]).includes(rawBudget)) {
          throw new SplitScopeError(
            "INVALID_CLI_ARGS",
            `Invalid decision budget '${rawBudget}'. Expected one of: ${DECISION_BUDGETS.join(", ")}.`,
          );
        }
        decisionBudget ??= rawBudget as SubtaskContract["decisionBudget"];
      }
    }

    if (payload.verify !== undefined && typeof payload.verify !== "string") {
      throw new SplitScopeError(
        "INVALID_CLI_ARGS",
        "Invalid --stdin-json 'verify': expected string.",
      );
    }
    if (payload.verificationCmd !== undefined && typeof payload.verificationCmd !== "string") {
      throw new SplitScopeError(
        "INVALID_CLI_ARGS",
        "Invalid --stdin-json 'verificationCmd': expected string.",
      );
    }
    if (
      payload.verify !== undefined &&
      payload.verificationCmd !== undefined &&
      payload.verify !== payload.verificationCmd
    ) {
      throw new SplitScopeError(
        "INVALID_CLI_ARGS",
        "Conflicting --stdin-json aliases 'verify' and 'verificationCmd'.",
      );
    }
    stdinVerify = payload.verificationCmd ?? payload.verify;

    if (payload.verifyFile !== undefined) {
      if (typeof payload.verifyFile !== "string" || !payload.verifyFile.trim()) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          "Invalid --stdin-json 'verifyFile': expected non-empty string.",
        );
      }
      stdinVerifyFile = payload.verifyFile;
    }

    if (payload.assignee !== undefined) {
      if (typeof payload.assignee !== "string") {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          "Invalid --stdin-json 'assignee': expected string.",
        );
      }
      const trimmedAssignee = payload.assignee.trim();
      if (!isValidAssigneeIdentity(trimmedAssignee)) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Invalid assignee '${trimmedAssignee}'. Expected '<provider>/<model>' or '<provider>/<model> (<client>)'.`,
        );
      }
      assignee ??= trimmedAssignee;
    }

    if (payload.isolation !== undefined) {
      if (typeof payload.isolation !== "string") {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          "Invalid --stdin-json 'isolation': expected string.",
        );
      }
      const normIso = payload.isolation.toLowerCase();
      if (!(ISOLATION_MODES as readonly string[]).includes(normIso)) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Invalid isolation mode '${normIso}'. Expected one of: ${ISOLATION_MODES.join(", ")}.`,
        );
      }
      isolation ??= normIso as SubtaskIsolation;
    }

    if (payload.swarmWorkers !== undefined) {
      if (
        typeof payload.swarmWorkers !== "number" ||
        !Number.isSafeInteger(payload.swarmWorkers) ||
        payload.swarmWorkers < 0
      ) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Invalid --swarm-workers value '${String(payload.swarmWorkers)}'. Expected a safe non-negative integer.`,
        );
      }
      swarmWorkers ??= payload.swarmWorkers;
    }

    if (payload.swarmPosts !== undefined) {
      if (
        typeof payload.swarmPosts !== "number" ||
        !Number.isSafeInteger(payload.swarmPosts) ||
        payload.swarmPosts < 0
      ) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Invalid --swarm-posts value '${String(payload.swarmPosts)}'. Expected a safe non-negative integer.`,
        );
      }
      swarmPosts ??= payload.swarmPosts;
    }

    if (payload.scope !== undefined) {
      if (typeof payload.scope !== "string" || !payload.scope.trim()) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          "Invalid --stdin-json 'scope': expected non-empty string.",
        );
      }
      scope ??= payload.scope.trim();
    }

    if (payload.queue !== undefined && typeof payload.queue !== "boolean") {
      throw new SplitScopeError(
        "INVALID_CLI_ARGS",
        "Invalid --stdin-json 'queue': expected boolean.",
      );
    }
    if (payload.noActivate !== undefined && typeof payload.noActivate !== "boolean") {
      throw new SplitScopeError(
        "INVALID_CLI_ARGS",
        "Invalid --stdin-json 'noActivate': expected boolean.",
      );
    }
    if (
      payload.queue !== undefined &&
      payload.noActivate !== undefined &&
      payload.queue !== payload.noActivate
    ) {
      throw new SplitScopeError(
        "INVALID_CLI_ARGS",
        "Conflicting --stdin-json aliases 'queue' and 'noActivate'.",
      );
    }
    const stdinQueue = payload.queue ?? payload.noActivate;
    if (stdinQueue !== undefined) {
      queue ??= stdinQueue;
    }

    if (payload.plannedBy !== undefined) {
      if (typeof payload.plannedBy !== "string" || !payload.plannedBy.trim()) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          "Invalid --stdin-json 'plannedBy': expected non-empty string.",
        );
      }
      const trimmedPlanned = payload.plannedBy.trim();
      if (isInvalidPlannedByIdentity(trimmedPlanned)) {
        throw new SplitScopeError(
          "REVIEW_GATE_VIOLATION",
          `Invalid Planned-by identity "${trimmedPlanned}".`,
        );
      }
      plannedBy ??= trimmedPlanned;
    }

    let stdinDisjoint: DisjointMode | undefined;
    if (payload.disjoint !== undefined) {
      if (typeof payload.disjoint !== "string") {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          "Invalid --stdin-json 'disjoint': expected string.",
        );
      }
      const normDisjoint = payload.disjoint.trim().toLowerCase();
      if (!(DISJOINT_MODES as readonly string[]).includes(normDisjoint)) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Invalid disjoint mode '${payload.disjoint}'. Expected one of: ${DISJOINT_MODES.join(", ")}.`,
        );
      }
      stdinDisjoint = normDisjoint as DisjointMode;
    }

    if (payload.strictDisjoint !== undefined && typeof payload.strictDisjoint !== "boolean") {
      throw new SplitScopeError(
        "INVALID_CLI_ARGS",
        "Invalid --stdin-json 'strictDisjoint': expected boolean.",
      );
    }
    if (
      (payload.strictDisjoint === true &&
        stdinDisjoint !== undefined &&
        stdinDisjoint !== "strict") ||
      (payload.strictDisjoint === false && stdinDisjoint === "strict")
    ) {
      throw new SplitScopeError(
        "INVALID_CLI_ARGS",
        "Conflicting --stdin-json fields 'strictDisjoint' and 'disjoint'.",
      );
    }
    const resolvedStdinDisjoint =
      payload.strictDisjoint === true
        ? ("strict" as const)
        : (stdinDisjoint ?? (payload.strictDisjoint === false ? ("off" as const) : undefined));
    if (resolvedStdinDisjoint !== undefined) {
      disjoint ??= resolvedStdinDisjoint;
    }
    if (payload.strictDisjoint !== undefined && cliDisjoint === undefined) {
      strictDisjoint ??= payload.strictDisjoint;
    }
  }
  disjoint ??= defaultDisjoint;

  const hasAnyVerify = cliVerify !== undefined || stdinVerify !== undefined;
  const hasAnyVerifyFile = cliVerifyFile !== undefined || stdinVerifyFile !== undefined;
  if (hasAnyVerify && hasAnyVerifyFile) {
    throw new SplitScopeError("INVALID_CLI_ARGS", "Cannot combine --verify and --verify-file.");
  }

  let verificationCmd: string | undefined;
  if (cliVerifyFile !== undefined) {
    verificationCmd = readVerifyFileCommand(cliVerifyFile);
  } else if (stdinVerifyFile !== undefined) {
    verificationCmd = readVerifyFileCommand(stdinVerifyFile);
  } else if (cliVerify !== undefined) {
    verificationCmd = cliVerify;
  } else if (stdinVerify !== undefined) {
    verificationCmd = stdinVerify;
  }

  const taskId = cliTaskId ?? stdinTaskId;
  const title = cliTitle ?? stdinTitle ?? "";

  if (!taskId) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      "Subtask ID is required (e.g. lognexus state set-task T1 'Add schema').",
    );
  }
  if (!SUBTASK_ID_PATTERN.test(taskId)) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      `Invalid subtask ID '${taskId}'. Expected a format like T1 or T1-v2.`,
    );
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
    ...(scope !== undefined ? { scope } : {}),
    ...(queue !== undefined ? { queue } : {}),
    ...(plannedBy !== undefined ? { plannedBy } : {}),
    ...(disjoint !== undefined ? { disjoint } : {}),
    ...(strictDisjoint !== undefined ? { strictDisjoint } : {}),
  };
}
