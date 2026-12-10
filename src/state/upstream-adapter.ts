import { SplitScopeError } from "../utils/ntfs-io.js";

export type UpstreamDecisionBudget = "none" | "narrow" | "full";
export type UpstreamIsolation = "shared" | "worktree" | "branch" | "subagent" | "swarm";
export type ScopeLifecycleStatus = "ACTIVE" | "STALE" | "ARCHIVED";

export interface TaskContract {
  id: string;
  title: string;
  allowedFiles: string[];
  forbiddenFiles: string[];
  decisionBudget: UpstreamDecisionBudget;
  maxDecisions?: number;
  decisionsUsed: number;
  completed?: boolean;
  startedAt?: string;
  durationSec?: number;
  verificationCmd?: string;
  stopCondition?: string;
  assignee?: string;
  isolation?: UpstreamIsolation;
  swarmWorkers?: number;
  swarmPosts?: number;
  plannedBy?: string;
  completedCommitSha?: string;
}

export interface ScopeStateV2 {
  schemaVersion: 2;
  scopeKey: string;
  branch: string;
  baseSha: string;
  linkedIssueId?: number;
  plannedBy?: string;
  guardHashes?: Record<string, string>;
  status: ScopeLifecycleStatus;
  activeTask: string | null;
  tasks: Record<string, TaskContract>;
  createdAt: string;
  updatedAt: string;
}

export interface UpstreamSubtaskContract {
  allowedFiles: string[];
  forbiddenFiles: string[];
  decisionBudget: UpstreamDecisionBudget;
  verificationCmd?: string;
  assignee?: string;
  isolation?: UpstreamIsolation;
  swarmWorkers?: number;
  swarmPosts?: number;
}

export interface UpstreamSubtaskState {
  id: string;
  title: string;
  status: "pending" | "in-progress" | "completed";
  startedAt?: string;
  durationSec?: number;
  contract?: UpstreamSubtaskContract;
}

export interface UpstreamLognexusState {
  schemaVersion: string;
  activeIssue: {
    id: number;
    title: string;
    branch: string;
    phase: "plan" | "branch" | "discovery" | "execute" | "commit" | "pr" | "review" | "done";
    tier: "tier-1" | "tier-2" | "tier-3";
    readiness: "draft" | "ready" | "blocked" | "in-review" | "done";
  } | null;
  currentSubtask: UpstreamSubtaskState | null;
  completedSubtasks: string[];
  lastSync: string;
}

export interface UpstreamAdapterOptions {
  extraBranchPrefixes?: readonly string[];
}

const PREFIX_TOKEN_REGEX = /^[a-z][a-z0-9-]*$/;

function normalizeExtraPrefixes(extraBranchPrefixes?: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of extraBranchPrefixes ?? []) {
    const trimmed = raw.trim();
    if (
      PREFIX_TOKEN_REGEX.test(trimmed) &&
      trimmed !== "issue" &&
      trimmed !== "security" &&
      !seen.has(trimmed)
    ) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return normalized;
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildValidBranchRegex(extraBranchPrefixes?: readonly string[]): RegExp {
  const extras = normalizeExtraPrefixes(extraBranchPrefixes);
  const builtin = "(?:issue|security)\\/(?:[0-9]+|[a-z][a-z0-9]*-[0-9]+)-[a-z0-9]+(?:-[a-z0-9]+)*";
  if (extras.length === 0) {
    return new RegExp(`^${builtin}$`);
  }
  const extraGroup = extras.map(escapeRegexLiteral).join("|");
  return new RegExp(`^(?:${builtin}|(?:${extraGroup})\\/[a-z0-9]+(?:-[a-z0-9]+)*)$`);
}

function stripBranchSlugPrefix(branch: string, extraBranchPrefixes?: readonly string[]): string {
  const extras = normalizeExtraPrefixes(extraBranchPrefixes);
  const extraGroup = extras.length > 0 ? `|(?:${extras.map(escapeRegexLiteral).join("|")})\\/` : "";
  const regex = new RegExp(`^(?:(?:issue|security)\\/(?:[a-z][a-z0-9]*-)?\\d+-${extraGroup})`, "i");
  return branch.replace(regex, "");
}

function extractNumericIssueId(branch: string): number {
  const match = /^(?:issue|security)\/(?:[a-z][a-z0-9]*-)?(\d+)/i.exec(branch);
  const parsed = match?.[1] ? Number.parseInt(match[1], 10) : 0;
  return Number.isSafeInteger(parsed) ? parsed : 0;
}

/** Projects a `ScopeStateV2` object onto the LogNexus `1.0.0` state schema. */
export function toUpstreamLognexusState(
  scopeState: ScopeStateV2,
  options?: UpstreamAdapterOptions,
): UpstreamLognexusState {
  const completedSubtasks = Object.values(scopeState.tasks)
    .filter((task) => Boolean(task.completed || task.completedCommitSha))
    .map((task) => task.id);
  const task = scopeState.activeTask ? scopeState.tasks[scopeState.activeTask] : undefined;
  const slugTitle = stripBranchSlugPrefix(scopeState.branch, options?.extraBranchPrefixes).replace(
    /-/g,
    " ",
  );

  return {
    schemaVersion: "1.0.0",
    activeIssue: {
      id: scopeState.linkedIssueId ?? extractNumericIssueId(scopeState.branch),
      title: slugTitle || scopeState.branch,
      branch: scopeState.branch,
      phase: "execute",
      tier: "tier-2",
      readiness: scopeState.status === "STALE" ? "blocked" : "ready",
    },
    currentSubtask: task
      ? {
          id: task.id,
          title: task.title,
          status: task.completed || task.completedCommitSha ? "completed" : "in-progress",
          ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
          ...(task.durationSec !== undefined ? { durationSec: task.durationSec } : {}),
          contract: {
            allowedFiles: [...task.allowedFiles],
            forbiddenFiles: [...task.forbiddenFiles],
            decisionBudget: task.decisionBudget,
            ...(task.verificationCmd !== undefined
              ? { verificationCmd: task.verificationCmd }
              : {}),
            ...(task.assignee !== undefined ? { assignee: task.assignee } : {}),
            ...(task.isolation !== undefined ? { isolation: task.isolation } : {}),
            ...(task.swarmWorkers !== undefined ? { swarmWorkers: task.swarmWorkers } : {}),
            ...(task.swarmPosts !== undefined ? { swarmPosts: task.swarmPosts } : {}),
          },
        }
      : null,
    completedSubtasks,
    lastSync: scopeState.updatedAt,
  };
}

function hoistSubtaskContract(sub: UpstreamSubtaskState): Partial<UpstreamSubtaskContract> {
  if (sub.contract) return sub.contract;
  const raw = sub as unknown as Record<string, unknown>;
  return {
    allowedFiles: Array.isArray(raw.allowedFiles) ? raw.allowedFiles.map(String) : [],
    forbiddenFiles: Array.isArray(raw.forbiddenFiles) ? raw.forbiddenFiles.map(String) : [],
    decisionBudget: (raw.decisionBudget as UpstreamDecisionBudget | undefined) ?? "none",
    verificationCmd: typeof raw.verificationCmd === "string" ? raw.verificationCmd : undefined,
    assignee: typeof raw.assignee === "string" ? raw.assignee : undefined,
    isolation: raw.isolation as UpstreamIsolation | undefined,
    swarmWorkers: typeof raw.swarmWorkers === "number" ? raw.swarmWorkers : undefined,
    swarmPosts: typeof raw.swarmPosts === "number" ? raw.swarmPosts : undefined,
  };
}

/** Hydrates a `ScopeStateV2` record from a `.lognexus/state.json` snapshot. */
export function fromUpstreamLognexusState(
  upstream: UpstreamLognexusState,
  baseSha: string,
  options?: UpstreamAdapterOptions,
): ScopeStateV2 {
  const branch = upstream.activeIssue?.branch ?? "issue/0-recovered";
  const branchRegex = buildValidBranchRegex(options?.extraBranchPrefixes);
  if (
    branch.length > 64 ||
    branch.includes("..") ||
    branch.includes("\\") ||
    !branchRegex.test(branch)
  ) {
    throw new SplitScopeError(
      "INVALID_CONTRACT_BRANCH",
      `Unsafe or invalid upstream branch "${branch}".`,
    );
  }

  const tasks: Record<string, TaskContract> = {};
  for (const doneId of upstream.completedSubtasks ?? []) {
    tasks[doneId] = {
      id: doneId,
      title: doneId,
      allowedFiles: [],
      forbiddenFiles: [],
      decisionBudget: "none",
      decisionsUsed: 0,
      completed: true,
    };
  }

  if (upstream.currentSubtask) {
    const sub = upstream.currentSubtask;
    const contract = hoistSubtaskContract(sub);
    tasks[sub.id] = {
      id: sub.id,
      title: sub.title,
      allowedFiles: [...(contract.allowedFiles ?? [])],
      forbiddenFiles: [...(contract.forbiddenFiles ?? [])],
      decisionBudget: contract.decisionBudget ?? "none",
      decisionsUsed: 0,
      ...(sub.startedAt !== undefined ? { startedAt: sub.startedAt } : {}),
      ...(sub.durationSec !== undefined ? { durationSec: sub.durationSec } : {}),
      ...(sub.status === "completed" ? { completed: true } : {}),
      ...(contract.verificationCmd !== undefined
        ? { verificationCmd: contract.verificationCmd }
        : {}),
      ...(contract.assignee !== undefined ? { assignee: contract.assignee } : {}),
      ...(contract.isolation !== undefined ? { isolation: contract.isolation } : {}),
      ...(contract.swarmWorkers !== undefined ? { swarmWorkers: contract.swarmWorkers } : {}),
      ...(contract.swarmPosts !== undefined ? { swarmPosts: contract.swarmPosts } : {}),
    };
  }

  const isCustomPrefix = !/^(?:issue|security)\//i.test(branch);
  const linkedIssueId =
    isCustomPrefix && upstream.activeIssue && upstream.activeIssue.id > 0
      ? upstream.activeIssue.id
      : undefined;

  return {
    schemaVersion: 2,
    scopeKey: branch.replace("/", "__"),
    branch,
    baseSha,
    ...(linkedIssueId !== undefined ? { linkedIssueId } : {}),
    status: upstream.activeIssue?.readiness === "blocked" ? "STALE" : "ACTIVE",
    activeTask: upstream.currentSubtask?.id ?? null,
    tasks,
    createdAt: upstream.lastSync,
    updatedAt: upstream.lastSync,
  };
}
