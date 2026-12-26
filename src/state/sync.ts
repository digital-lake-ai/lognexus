import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { parseScopedBranch, SCOPED_BRANCH_PATTERN } from "../branch.js";
import { SplitScopeError } from "../utils/ntfs-io.js";
import { createEmptyState, getStatePath, loadState, saveState } from "./manager.js";
import type { ActiveIssueState, LognexusState } from "./schema.js";
import {
  assertNotAmbiguousSplitScopeSync,
  hasActiveSplitScopeLayout,
  resolveScopeSync,
} from "./split-scope.js";

export function getBranchName(targetDir: string = process.cwd()): string | null {
  try {
    const branch = execFileSync("git", ["branch", "--show-current"], {
      cwd: targetDir,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    }).trim();
    return branch || null;
  } catch {
    return null;
  }
}

export function inferActiveIssueFromBranch(
  targetDir: string = process.cwd(),
): ActiveIssueState | null {
  const branch = getBranchName(targetDir);
  if (!branch || branch === "main" || branch === "master") {
    return null;
  }

  const scoped = parseScopedBranch(branch);
  if (!scoped) {
    return null;
  }

  const title = scoped.slug ? scoped.slug.replace(/-/g, " ") : `Issue #${scoped.issueId}`;

  return {
    id: scoped.issueId,
    title,
    branch,
    phase: "execute",
    tier: "tier-3",
    readiness: "ready",
  };
}

export function fetchIssueMeta(
  issueId: number,
  targetDir: string = process.cwd(),
): { title: string; readiness: ActiveIssueState["readiness"] } | null {
  try {
    if (!Number.isSafeInteger(issueId) || issueId < 0) {
      return null;
    }
    const raw = execFileSync(
      "gh",
      ["issue", "view", String(issueId), "--json", "title,state,labels"],
      {
        cwd: targetDir,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
      },
    );
    const parsed = JSON.parse(raw);
    const title = parsed.title ?? "";

    let readiness: ActiveIssueState["readiness"] = "ready";
    const labels: Array<{ name: string }> = parsed.labels ?? [];
    const labelNames = labels.map((l) => l.name);

    if (labelNames.includes("lognexus/needs-review")) {
      readiness = "in-review";
    } else if (labelNames.includes("lognexus/in-progress")) {
      readiness = "ready";
    } else if (labelNames.includes("lognexus/blocker")) {
      readiness = "blocked";
    }

    return { title, readiness };
  } catch {
    return null;
  }
}

function isInsideGitRepo(targetDir: string): boolean {
  try {
    const out = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: targetDir,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    }).trim();
    return out === "true";
  } catch {
    return false;
  }
}

export function tryFetchRemoteTags(targetDir: string = process.cwd()): void {
  try {
    execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: targetDir,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      timeout: 1500,
    });
  } catch {
    return;
  }

  try {
    execFileSync("git", ["fetch", "--tags", "--quiet", "origin"], {
      cwd: targetDir,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      timeout: 3000,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
      },
    });
  } catch {
    // Offline mode or unreachable origin must never abort state sync.
  }
}

export function syncStateFromGit(
  targetDir: string = process.cwd(),
  options?: { scope?: string; legacy?: boolean },
): LognexusState {
  if (options?.legacy && options?.scope?.trim()) {
    throw new SplitScopeError("INVALID_CLI_ARGS", "Cannot combine --scope and --legacy.");
  }
  let hybridLiveScope: ReturnType<typeof assertNotAmbiguousSplitScopeSync> = null;
  if (!options?.legacy && !options?.scope?.trim() && existsSync(getStatePath(targetDir))) {
    hybridLiveScope = assertNotAmbiguousSplitScopeSync(targetDir, "state sync", options);
    if (hybridLiveScope !== null) {
      if (
        hybridLiveScope.source === "explicit-env" &&
        hybridLiveScope.accessMode !== "READ_WRITE"
      ) {
        throw new SplitScopeError(
          "SCOPE_UNSCOPED",
          `[SCOPE_UNSCOPED] Working directory "${targetDir}" is outside the owning worktree of LOGNEXUS_SCOPE ("${hybridLiveScope.scopeKey}").`,
        );
      }
    }
  }
  if (isInsideGitRepo(targetDir)) {
    tryFetchRemoteTags(targetDir);
  }
  if (hybridLiveScope !== null) {
    return loadState(targetDir, {
      scope: hybridLiveScope.scopeKey,
      allowUnscoped: true,
      allowReadOnly: hybridLiveScope.source !== "explicit-env",
    });
  }
  if (!options?.legacy && hasActiveSplitScopeLayout(targetDir, process.env, options?.scope)) {
    const resolved = resolveScopeSync({ cwd: targetDir, explicitScope: options?.scope });
    if (resolved.kind === "UNSCOPED" || resolved.isStale) {
      return createEmptyState();
    }
    return loadState(targetDir, {
      scope: options?.scope,
      allowUnscoped: true,
      allowReadOnly: Boolean(options?.scope),
    });
  }
  const legacyOpts = options?.legacy ? { legacy: true } : undefined;
  const state = loadState(targetDir, legacyOpts);
  const branch = getBranchName(targetDir);
  const previousIssueId = state.activeIssue?.id ?? null;

  if (!branch || branch === "main" || branch === "master") {
    state.activeIssue = null;
    state.currentSubtask = null;
    state.completedSubtasks = [];
    saveState(state, targetDir, legacyOpts);
    return state;
  }

  const match = branch.match(SCOPED_BRANCH_PATTERN);
  if (match) {
    const issueId = Number.parseInt(match[1], 10);
    const slug = match[2] ? match[2].replace(/-/g, " ") : `Issue #${issueId}`;

    let title = slug;
    let readiness: ActiveIssueState["readiness"] = "ready";

    const remoteMeta = fetchIssueMeta(issueId, targetDir);
    if (remoteMeta) {
      if (remoteMeta.title) title = remoteMeta.title;
      readiness = remoteMeta.readiness;
    }

    if (previousIssueId !== null && previousIssueId !== issueId) {
      // Switching issues retires the previous cycle entirely: its contract, its
      // subtask cursor and its completed history must not leak into the new issue.
      state.currentSubtask = null;
      state.completedSubtasks = [];
    }

    state.activeIssue = {
      id: issueId,
      title,
      branch,
      phase: "commit",
      tier: "tier-3",
      readiness,
    };
  } else {
    state.activeIssue = null;
    state.currentSubtask = null;
    state.completedSubtasks = [];
  }

  saveState(state, targetDir, legacyOpts);
  return state;
}
