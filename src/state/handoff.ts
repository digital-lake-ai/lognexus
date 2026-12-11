import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { extractTrailers } from "../audit/audit.js";
import { execGitSafe } from "../git/git-safe.js";
import { parseNoteRecords } from "../notes/ndjson-notes.js";
import { getNote } from "../notes/notes.js";
import {
  type EffectiveReviewGateMode,
  type OrchestrationMode,
  resolveRoutingProfile,
} from "../routing/profile.js";
import { ensureLocalGitExclude } from "../update/gate.js";
import {
  atomicWriteText,
  readTextResilient,
  SplitScopeError,
  withScopeLock,
} from "../utils/ntfs-io.js";
import { getCliVersion } from "../version.js";
import { loadState } from "./manager.js";
import type { SubtaskIsolation } from "./schema.js";
import {
  atomicWriteTextSync,
  findTamperedLocalGuardFiles,
  hasActiveSplitScopeLayout,
  resolveScope,
  resolveScopeSync,
  withScopeLockSync,
} from "./split-scope.js";

/** @deprecated Use `.lognexus/routing.md` (`implementer`) or `contract.assignee` instead. */
export const IMPLEMENTER_IDENTITY = "deepseek/VS Code (kimi-code)";
/** @deprecated Use `.lognexus/routing.md` (`reviewer`) instead. */
export const AUDITOR_IDENTITY = "google/gemini-3.8-flash-high (antigravity)";
/** @deprecated Tier-1 flagship default (`Gemini 4 Carbon`, `Gemini 4 Neon`); use `.lognexus/routing.md` (`reviewer`) instead. */
export const ARCHITECT_IDENTITY = "Gemini 4 Carbon";
/** @deprecated Use `.lognexus/routing.md` (`reviewer`) instead. */
export const CO_ARCHITECT_IDENTITY = "Gemini 4 Carbon";
/** @deprecated Use `.lognexus/routing.md` (`reviewer`) instead. */
export const NEON_ARCHITECT_IDENTITY = "Gemini 4 Neon";

/** Hard ceiling on implementation files a single subtask may touch in one turn. */
export const CONTEXT_MAX_FILES = 6;
/** Hard ceiling on total lines of implementation code a single subtask may touch. */
export const CONTEXT_MAX_LOC = 1200;

export interface ContextBudgetStatus {
  exceeded: boolean;
  fileCount: number;
  totalLines: number;
  maxFiles: number;
  maxLines: number;
  recommendation: string | null;
}

const CONTEXT_BUDGET_RECOMMENDATION =
  "Subtask exceeds single-turn context budget (>6 files or >1200 LOC). Consider splitting the subtask or using your host assistant's native subagent/exploration capabilities while keeping contract execution strictly bounded.";

export interface HandoffSubtaskEntry {
  id: string;
  title: string;
  sha: string | null;
  shortSha: string | null;
  author: string | null;
  summary: string | null;
}

export interface HandoffScopeDrift {
  detected: boolean;
  unauthorizedFiles: string[];
}

export interface ContextHandoff {
  generatedAt: string;
  headSha?: string | null;
  focus?: string;
  issue: { id: number; title: string; branch: string; tier: string } | null;
  version: string | null;
  planFile?: string | null;
  contract: {
    id: string;
    title: string;
    tier: string;
    decisionBudget: string;
    allowedFiles: string[];
    forbiddenFiles?: string[];
    assignee?: string;
    isolation?: SubtaskIsolation;
  } | null;
  routing?: {
    orchestration: OrchestrationMode;
    implementer: string | null;
    reviewer: string | null;
    reviewGate: EffectiveReviewGateMode;
    profileLabel: string;
  };
  contextBudget?: ContextBudgetStatus;
  scopeDrift: HandoffScopeDrift;
  completedSubtasks: HandoffSubtaskEntry[];
  nextAction: string;
}

export function getHandoffPath(targetDir: string = process.cwd()): string {
  return join(targetDir, ".lognexus", "handoff.md");
}

function runGit(args: string[], cwd: string): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    }).trim();
  } catch {
    return null;
  }
}

function readPackageVersion(targetDir: string): string | null {
  const raw = runGit(["show", "HEAD:package.json"], targetDir);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && "version" in parsed) {
      const version = (parsed as { version?: unknown }).version;
      return typeof version === "string" && version.trim() !== "" ? version : null;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Resolves the version of the cycle. A repository checkout without a readable
 * `package.json` (installed CLI, fresh scaffold) still reports the running CLI version
 * instead of the opaque "unknown" placeholder.
 */
function readVersion(targetDir: string): string | null {
  return readPackageVersion(targetDir) ?? getCliVersion();
}

function toPosix(value: string): string {
  return value.replace(/\\/g, "/");
}

/**
 * Locates the technical specification of the given issue: the canonical
 * `docs/contexto/issue-<id>-plan.md` first, then any scoped plan filename.
 */
export function discoverPlanFile(
  issueId: number | null,
  targetDir: string = process.cwd(),
): string | null {
  if (issueId === null) return null;

  const canonical = `docs/contexto/issue-${issueId}-plan.md`;
  if (existsSync(join(targetDir, canonical))) {
    return canonical;
  }

  const pattern = new RegExp(`^(?:PLAN-ISSUE-|issue-)${issueId}(?:[-_.]|$).*\\.md$`, "i");
  for (const dir of [".lognexus", "docs/contexto"]) {
    const absoluteDir = join(targetDir, dir);
    if (!existsSync(absoluteDir)) continue;
    try {
      const match = readdirSync(absoluteDir)
        .filter((entry) => pattern.test(entry))
        .sort()[0];
      if (match !== undefined) {
        return toPosix(relative(resolve(targetDir), join(absoluteDir, match)));
      }
    } catch {}
  }

  return null;
}

function firstLine(noteBlob: string | null): string | null {
  if (!noteBlob) return null;
  const parsedNotes = parseNoteRecords<{ subtask?: { title?: unknown } | null }>(noteBlob);
  if (parsedNotes.malformedLines.length === 0 && parsedNotes.records.length > 0) {
    for (let i = parsedNotes.records.length - 1; i >= 0; i -= 1) {
      const record = parsedNotes.records[i];
      if (!record || !("subtask" in record)) continue;
      const title = record.subtask?.title;
      if (typeof title === "string" && title.trim() !== "") {
        return title.trim();
      }
    }
    return null;
  }
  const line = noteBlob.split("\n")[0].trim();
  return line === "" ? null : line;
}

/**
 * Walks the commits reachable from HEAD (newest first) and resolves the commit that
 * belongs to each completed subtask, together with its Git Note provenance.
 */
function collectCompletedSubtasks(
  subtaskIds: string[],
  targetDir: string,
  activeIssueId: number | null = null,
): HandoffSubtaskEntry[] {
  if (subtaskIds.length === 0) return [];

  const log = runGit(["log", "--format=%H%x1f%h%x1f%an%x1f%s%x1f%B%x1e", "-n", "200"], targetDir);
  if (!log) {
    return subtaskIds.map((id) => ({
      id,
      title: "",
      sha: null,
      shortSha: null,
      author: null,
      summary: null,
    }));
  }

  const commits = log
    .split("\u001e")
    .map((record) => record.trim())
    .filter((record) => record !== "")
    .map((record) => {
      const [sha = "", shortSha = "", gitAuthor = "", subject = "", body = ""] =
        record.split("\u001f");
      const trailerAuthor = extractTrailers(body).author;
      return {
        sha: sha.trim(),
        shortSha: shortSha.trim(),
        author: trailerAuthor ?? gitAuthor.trim(),
        subject,
      };
    });

  return subtaskIds.map((id) => {
    // Prefer the commit nested under the active issue, then fall back to any scoped form.
    const scopedPattern =
      activeIssueId !== null ? new RegExp(`\\(#${activeIssueId}/${id}\\)`, "i") : null;
    const fallbackPattern = new RegExp(`\\((?:#\\d+|[A-Z][A-Z0-9]*-\\d+)/${id}\\)`, "i");
    const match =
      (scopedPattern ? commits.find((commit) => scopedPattern.test(commit.subject)) : undefined) ??
      commits.find((commit) => fallbackPattern.test(commit.subject));
    if (!match) {
      return { id, title: "", sha: null, shortSha: null, author: null, summary: null };
    }
    return {
      id,
      title: "",
      sha: match.sha,
      shortSha: match.shortSha || match.sha.slice(0, 7),
      author: match.author === "" ? null : match.author,
      summary: match.subject,
    };
  });
}

/**
 * Rebuilds the completed-subtask list from the commit history when the state file lost
 * it (fresh clone, restored index, crash before write). Chronological order is restored
 * by inverting `git log`, which yields newest first.
 */
function collectCompletedSubtasksFromGit(
  activeIssueId: number,
  targetDir: string,
): HandoffSubtaskEntry[] {
  const log = runGit(["log", "--format=%s", "-n", "200"], targetDir);
  if (!log) return [];

  const pattern = new RegExp(`\\(#${activeIssueId}/(T\\d+(?:-[a-zA-Z0-9]+)?)\\)`, "i");
  const subjects = log.split("\n").reverse();
  const ids: string[] = [];
  for (const subject of subjects) {
    const match = subject.match(pattern);
    if (match === null) continue;
    const id = match[1].toUpperCase();
    if (!ids.includes(id)) ids.push(id);
  }

  return collectCompletedSubtasks(ids, targetDir, activeIssueId);
}

function resolveScopeDrift(targetDir: string, allowedFiles: string[]): HandoffScopeDrift {
  const raw = runGit(["status", "--porcelain", "--untracked-files=all"], targetDir);
  if (!raw) return { detected: false, unauthorizedFiles: [] };

  const ignoredPrefixes = [".lognexus/", "docs/contexto/"];
  const unauthorized = raw
    .split("\n")
    // Porcelain entries start with a two-column XY status; never trim the blob first,
    // the first entry legitimately begins with a space (" M path").
    .filter((line) => line.length > 3 && line.slice(2, 3) === " ")
    .map((line) => {
      // Renames report "R  old -> new": keep the destination path only.
      const path = line.slice(3).trim();
      const arrow = path.indexOf(" -> ");
      return arrow === -1 ? path : path.slice(arrow + 4).trim();
    })
    .filter((path) => path !== "")
    .filter((path) => !ignoredPrefixes.some((prefix) => path.startsWith(prefix)))
    .filter((path) => !allowedFiles.includes(path));

  return { detected: unauthorized.length > 0, unauthorizedFiles: unauthorized };
}

/**
 * Reviews the active contract against the single-turn context ceiling. Large contracts
 * do not fail governance; they carry the delegation recommendation in the handoff.
 */
const GENERATED_LOCKFILES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "composer.lock",
  "Gemfile.lock",
]);

export const DECLARATIVE_RELEASE_MANIFESTS = new Set([
  "package.json",
  "pyproject.toml",
  "cargo.toml",
  "server.json",
  "tauri.conf.json",
  "dockerfile",
  "seed.json",
  "gemini-extension.json",
  "manifest.json",
  "jsr.json",
  "deno.json",
  "__init__.py",
  "version.ts",
  "version.py",
]);

export function evaluateContextBudget(
  targetDir: string = process.cwd(),
  options?: { scope?: string },
): ContextBudgetStatus {
  const state = loadState(
    targetDir,
    options?.scope ? { scope: options.scope } : { allowUnscoped: true },
  );
  const contract =
    state.currentSubtask !== null && state.currentSubtask.status !== "completed"
      ? state.currentSubtask.contract
      : undefined;
  const allowedFiles = contract?.allowedFiles ?? [];
  const exemptReleaseManifests = contract?.decisionBudget === "none";

  const implFiles = allowedFiles.filter((file) => {
    if (
      file.endsWith(".md") ||
      file.startsWith(".lognexus/") ||
      file.startsWith("tests/") ||
      GENERATED_LOCKFILES.has(basename(file))
    ) {
      return false;
    }
    if (exemptReleaseManifests) {
      const normalized = file.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
      const base = basename(normalized);
      if (
        DECLARATIVE_RELEASE_MANIFESTS.has(base) ||
        base.endsWith("-seed.json") ||
        normalized === ".claude-plugin/plugin.json"
      ) {
        return false;
      }
    }
    return true;
  });

  let totalLines = 0;
  for (const file of implFiles) {
    const absolutePath = join(targetDir, file);
    if (!existsSync(absolutePath)) continue;
    try {
      const content = readFileSync(absolutePath, "utf8");
      totalLines += content === "" ? 0 : content.split(/\r?\n/).length;
    } catch {}
  }

  const exceeded = implFiles.length > CONTEXT_MAX_FILES || totalLines > CONTEXT_MAX_LOC;

  return {
    exceeded,
    fileCount: implFiles.length,
    totalLines,
    maxFiles: CONTEXT_MAX_FILES,
    maxLines: CONTEXT_MAX_LOC,
    recommendation: exceeded ? CONTEXT_BUDGET_RECOMMENDATION : null,
  };
}

function resolveNextAction(
  state: ReturnType<typeof loadState>,
  profile: ReturnType<typeof resolveRoutingProfile>,
): string {
  if (state.currentSubtask === null || state.currentSubtask.status === "completed") {
    return profile.reviewer
      ? `Independent Reviewer: route review to ${profile.reviewer} (review_gate: ${profile.effectiveReviewGate})`
      : `Independent Reviewer: distinct model required (review_gate: ${profile.effectiveReviewGate})`;
  }
  const impl = state.currentSubtask.contract?.assignee ?? profile.implementer;
  return impl
    ? `Implementer: ${impl}`
    : "Implementer: active execution agent (<provider>/<model> (<client>))";
}

export function generateContextHandoff(
  targetDir: string = process.cwd(),
  options?: { scope?: string; focus?: string },
): ContextHandoff {
  const state = loadState(
    targetDir,
    options?.scope ? { scope: options.scope } : { allowUnscoped: true },
  );
  const profile = resolveRoutingProfile(targetDir);
  // A completed subtask releases its contract: nothing is pending, so nothing can drift.
  const activeSubtask =
    state.currentSubtask !== null && state.currentSubtask.status !== "completed"
      ? state.currentSubtask
      : null;
  const contract = activeSubtask?.contract;

  const completedSubtasks = (
    state.completedSubtasks.length > 0 || state.activeIssue === null
      ? collectCompletedSubtasks(state.completedSubtasks, targetDir, state.activeIssue?.id ?? null)
      : collectCompletedSubtasksFromGit(state.activeIssue.id, targetDir)
  ).map((entry) => {
    const note = entry.sha ? getNote(entry.sha, { cwd: targetDir }) : null;
    const summary = firstLine(note);
    return summary === null ? entry : { ...entry, title: summary };
  });

  const rawHeadSha =
    options?.scope && state.activeIssue?.branch
      ? (runGit(["rev-parse", "--verify", `refs/heads/${state.activeIssue.branch}`], targetDir) ??
        runGit(["rev-parse", "HEAD"], targetDir))
      : runGit(["rev-parse", "HEAD"], targetDir);
  const headSha =
    rawHeadSha && /^(?:[0-9a-f]{7,40}|[0-9a-f]{64})$/i.test(rawHeadSha) ? rawHeadSha : null;
  const currentBranch = runGit(["branch", "--show-current"], targetDir);
  const isCrossWorktreeScope =
    Boolean(options?.scope) &&
    Boolean(state.activeIssue?.branch) &&
    currentBranch !== state.activeIssue?.branch;
  const forbiddenFiles = contract?.forbiddenFiles ?? [];
  const trimmedFocus = options?.focus?.trim();
  return {
    generatedAt: new Date().toISOString(),
    headSha,
    ...(trimmedFocus ? { focus: trimmedFocus } : {}),
    issue: state.activeIssue
      ? {
          id: state.activeIssue.id,
          title: state.activeIssue.title,
          branch: state.activeIssue.branch,
          tier: state.activeIssue.tier,
        }
      : null,
    version: readVersion(targetDir),
    planFile: discoverPlanFile(state.activeIssue?.id ?? null, targetDir),
    contract: activeSubtask
      ? {
          id: activeSubtask.id,
          title: activeSubtask.title,
          tier: state.activeIssue?.tier ?? "tier-3",
          decisionBudget: contract?.decisionBudget ?? "none",
          allowedFiles: contract?.allowedFiles ?? [],
          ...(forbiddenFiles.length > 0 ? { forbiddenFiles } : {}),
          ...(contract?.assignee ? { assignee: contract.assignee } : {}),
          ...(contract?.isolation ? { isolation: contract.isolation } : {}),
        }
      : null,
    routing: {
      orchestration: profile.orchestrationMode,
      implementer: profile.implementer,
      reviewer: profile.reviewer,
      reviewGate: profile.effectiveReviewGate,
      profileLabel: profile.ecosystems.profileLabel,
    },
    contextBudget: evaluateContextBudget(
      targetDir,
      options?.scope ? { scope: options.scope } : undefined,
    ),
    scopeDrift: resolveScopeDrift(
      targetDir,
      isCrossWorktreeScope ? [] : (contract?.allowedFiles ?? []),
    ),
    completedSubtasks,
    nextAction: resolveNextAction(state, profile),
  };
}

export function renderContextHandoff(handoff: ContextHandoff): string {
  const lines: string[] = [];

  lines.push("# LogNexus Context Handoff");
  lines.push("");
  lines.push(`_Generated at ${handoff.generatedAt}_`);
  lines.push("");
  lines.push("## Cycle State");
  lines.push("");
  if (handoff.issue) {
    lines.push(`- **Issue:** #${handoff.issue.id} — ${handoff.issue.title}`);
    lines.push(`- **Branch:** \`${handoff.issue.branch}\``);
    lines.push(`- **Issue tier:** ${handoff.issue.tier}`);
  } else {
    lines.push("- **Issue:** none active");
  }
  if (handoff.focus) {
    lines.push(`- **Focus:** ${handoff.focus}`);
  }
  lines.push(`- **Version:** ${handoff.version ?? "unknown"}`);
  if (handoff.planFile) {
    lines.push(`- **Plan file:** \`${handoff.planFile}\``);
  }
  if (handoff.routing) {
    lines.push("");
    lines.push("## Routing");
    lines.push("");
    lines.push(`- Orchestration Mode: \`${handoff.routing.orchestration}\``);
    lines.push(`- Review Gate: \`${handoff.routing.reviewGate}\``);
    lines.push(`- Ecosystem Profile: ${handoff.routing.profileLabel}`);
    if (handoff.routing.implementer === null) {
      lines.push(
        "- Implementer Identity: `auto` — Substitute your real runtime model identity in `--author` (never pass literal `auto` or `<provider>/<model>`).",
      );
    } else {
      lines.push(`- Implementer Identity: \`${handoff.routing.implementer}\``);
    }
    if (handoff.routing.reviewer !== null) {
      lines.push(`- Reviewer Identity: \`${handoff.routing.reviewer}\``);
    }
  }
  lines.push("");
  lines.push("## Active Subtask Contract");
  lines.push("");
  if (handoff.contract) {
    lines.push(`- **ID:** ${handoff.contract.id}`);
    lines.push(`- **Title:** ${handoff.contract.title}`);
    lines.push(`- **Tier:** ${handoff.contract.tier}`);
    lines.push(`- **Decision budget:** ${handoff.contract.decisionBudget}`);
    if (handoff.contract.assignee) {
      lines.push(`- **Assigned agent:** \`${handoff.contract.assignee}\``);
    }
    if (handoff.contract.isolation) {
      lines.push(`- **Isolation:** ${handoff.contract.isolation}`);
    }
    lines.push("- **Allowed files:**");
    if (handoff.contract.allowedFiles.length === 0) {
      lines.push("  - _(none declared)_");
    }
    for (const file of handoff.contract.allowedFiles) {
      lines.push(`  - \`${file}\``);
    }
  } else {
    lines.push("- **Active subtask:** none");
  }
  lines.push("");
  lines.push("## Live Scope-Drift Guard");
  lines.push("");
  if (handoff.scopeDrift.detected) {
    lines.push("[SCOPE DRIFT DETECTED]");
    lines.push("");
    lines.push("Working-tree files outside the active contract:");
    for (const file of handoff.scopeDrift.unauthorizedFiles) {
      lines.push(`- \`${file}\``);
    }
  } else {
    lines.push("[PASS] Working tree matches the active contract.");
  }
  if (handoff.contextBudget?.exceeded) {
    lines.push("");
    lines.push(
      `[WARN] ${handoff.contextBudget.recommendation} (${handoff.contextBudget.fileCount} files, ${handoff.contextBudget.totalLines} LOC)`,
    );
  }
  lines.push("");
  lines.push("## Completed Subtasks");
  lines.push("");
  if (handoff.completedSubtasks.length === 0) {
    lines.push("_No subtasks completed yet._");
  } else {
    lines.push("| Subtask | SHA | Author | Note summary |");
    lines.push("| --- | --- | --- | --- |");
    for (const entry of handoff.completedSubtasks) {
      const sha = entry.shortSha ? `\`${entry.shortSha}\`` : "—";
      const author = entry.author ?? "—";
      const summary = (entry.title || entry.summary || "—")
        .replace(/\\/g, "\\\\")
        .replace(/\|/g, "\\|");
      lines.push(`| ${entry.id} | ${sha} | ${author} | ${summary} |`);
    }
  }
  lines.push("");
  lines.push("## Next Required Action");
  lines.push("");
  lines.push(handoff.nextAction);
  lines.push("");

  return lines.join("\n");
}

/**
 * Renders the short dispatch block an orchestrator pastes to the implementer, so the
 * full specification stays in the plan file instead of being inlined into the chat.
 */
export function renderCompactDispatchPrompt(
  handoff: ContextHandoff,
  options?: { deferCommit?: boolean; offline?: boolean },
): string {
  const issueTag = handoff.issue ? `Issue #${handoff.issue.id}` : "active issue";
  const branch = handoff.issue?.branch ?? "current scoped branch";
  const planRef = handoff.planFile ?? ".lognexus/handoff.md";
  const readTargets = [...new Set([planRef, ".lognexus/handoff.md", ".lognexus/state.json"])].map(
    (target) => `\`${target}\``,
  );
  const formattedTargets =
    readTargets.length <= 2
      ? readTargets.join(" and ")
      : `${readTargets.slice(0, -1).join(", ")}, and ${readTargets[readTargets.length - 1]}`;
  const taskRef = handoff.contract ? `subtask ${handoff.contract.id}` : "all planned subtasks";
  const author =
    handoff.contract?.assignee ?? handoff.routing?.implementer ?? "<provider>/<model> (<client>)";
  const authorHint =
    author === "<provider>/<model> (<client>)"
      ? " (substitute your real runtime identity; never pass literal `auto`)"
      : "";
  const forbidden = handoff.contract?.forbiddenFiles ?? [];
  const forbiddenGuard =
    forbidden.length > 0 ? `0 changes in ${forbidden.map((f) => `\`${f}\``).join(", ")}, ` : "";
  const commitInstruction = options?.deferCommit
    ? "2. Defer commit (`--defer-commit`): modify only `allowedFiles` and run verification commands; leave working-tree edits uncommitted for the Tier-1 orchestrator to audit `git diff` and commit."
    : `2. Sign every commit with \`--author "${author}"\`${authorHint} and \`--finish-task\`.`;
  const guardLine =
    options?.offline === true
      ? `3. Governance guards: ${forbiddenGuard}0 \`fetch()\` calls, and strict \`{ shell: false }\`.`
      : `3. Governance guards: ${forbiddenGuard}strict \`{ shell: false }\` subprocess execution, and zero out-of-contract file edits.`;
  const closingInstruction = options?.deferCommit
    ? "5. Do NOT run `git commit`, do NOT write `Reviewed-by:` trailers, do NOT run `git push`, and do NOT open a PR. Run verification commands when done."
    : "5. Do NOT write `Reviewed-by:` trailers, do NOT run `git push`, and do NOT open a PR. Run `npm test && npm run build && npx lognexus audit main` when done.";
  return [
    `Execute ${issueTag} (${taskRef}) on branch \`${branch}\`.`,
    `1. Read ${formattedTargets} first (do not inline specs in chat).`,
    commitInstruction,
    guardLine,
    `4. Assistant vs. Contract boundary: operate freely with your native IDE/assistant capabilities during conversation and exploration, but once executing the active subtask contract, strictly obey LogNexus contract governance (\`allowedFiles\`, \`forbiddenFiles\`, \`decisionBudget\`, and verification).`,
    closingInstruction,
  ].join("\n");
}

/** Options for rendering a CLI-first independent review dispatch prompt. */
export interface ReviewDispatchOptions {
  prNumber?: number;
  reviewer?: string;
  headSha?: string;
}

const HEAD_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** Strips newlines and backticks so untrusted metadata cannot break single-line Markdown or inline code spans. */
function sanitizeInlineText(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/`/g, "'");
}

/** Escapes characters interpreted inside POSIX/bash double-quoted strings (`\`, `"`, `$`, `` ` ``) and flattens newlines. */
function escapeShellDoubleQuoted(value: string): string {
  return value
    .replace(/[\r\n]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/`/g, "\\`");
}

/**
 * Renders a CLI-first Markdown prompt for an independent or Cross-Vendor reviewer
 * (e.g., Claude Desktop / Claude Code / Carbon / Neon) to verify and sign off a branch.
 */
export function renderReviewDispatchPrompt(
  handoff: ContextHandoff,
  options: ReviewDispatchOptions = {},
): string {
  const baseBranch = sanitizeInlineText("main");
  const issueTag = sanitizeInlineText(
    handoff.issue ? `#${handoff.issue.id} — ${handoff.issue.title}` : "active cycle",
  );
  const branch = sanitizeInlineText(handoff.issue?.branch ?? "<scoped-branch>");
  const rawPr = options.prNumber;
  if (rawPr !== undefined && (!Number.isSafeInteger(rawPr) || rawPr <= 0)) {
    throw new RangeError(`Invalid prNumber: expected positive safe integer, got ${rawPr}`);
  }
  const prRef = rawPr !== undefined ? `#${rawPr}` : "<PR_NUMBER>";
  const prArg = rawPr !== undefined ? String(rawPr) : "<PR_NUMBER>";
  const explicitReviewer = options.reviewer?.trim();
  const routedReviewer =
    handoff.routing?.reviewer && handoff.routing.reviewer !== "auto"
      ? handoff.routing.reviewer
      : null;
  const rawReviewer =
    explicitReviewer && explicitReviewer !== ""
      ? explicitReviewer
      : (routedReviewer ?? "anthropic/claude-opus-5-5 (claude-desktop)");
  const reviewer = sanitizeInlineText(rawReviewer);
  const escapedReviewer = escapeShellDoubleQuoted(rawReviewer);
  const reviewGate = sanitizeInlineText(handoff.routing?.reviewGate ?? "auto");
  const explicitHeadSha = options.headSha?.trim();
  const resolvedHeadSha =
    explicitHeadSha !== undefined && explicitHeadSha !== ""
      ? HEAD_SHA_PATTERN.test(explicitHeadSha)
        ? explicitHeadSha
        : null
      : handoff.headSha && HEAD_SHA_PATTERN.test(handoff.headSha.trim())
        ? handoff.headSha.trim()
        : null;
  const headCommitArg = resolvedHeadSha ?? '"$AUDITED_SHA"';

  const completedList =
    handoff.completedSubtasks.length > 0
      ? handoff.completedSubtasks
          .map((entry) => {
            const id = sanitizeInlineText(entry.id);
            const shortSha = sanitizeInlineText(entry.shortSha ?? "pending");
            const author = sanitizeInlineText(entry.author ?? "unknown");
            const summary = sanitizeInlineText(entry.title || entry.summary || "—");
            return `- \`${id}\` (${shortSha}) — ${author}: ${summary}`;
          })
          .join("\n")
      : "- _(inspect `git log main..HEAD` for delivered commits)_";

  return [
    "# LogNexus Independent Review Gate Dispatch",
    "",
    `- **Issue:** ${issueTag}`,
    `- **Branch:** \`${branch}\` (base: \`${baseBranch}\`)`,
    `- **Pull Request:** ${prRef}`,
    `- **Review Gate Mode:** \`${reviewGate}\``,
    `- **Reviewer Identity:** \`${reviewer}\``,
    "",
    "## 1. Governance & Token Hygiene Pre-Flight",
    "- Read `AGENTS.md`, `CLAUDE.md` / `GEMINI.md`, and `.lognexus/routing.md` before auditing.",
    "- **Token Hygiene:** NEVER read `node_modules/`, `package-lock.json`, `dist/`, `dist-pypi/`, or `coverage/`.",
    `- **Anti-Spoofing & Independence:** Confirm \`Reviewed-by: ${reviewer}\` is a distinct canonical model family from every \`Authored-by:\` trailer on \`${branch}\`.`,
    "",
    "## 2. CLI-First Verification Suite",
    "Run these commands locally against the branch checkout:",
    "```bash",
    "npx lognexus note fetch origin",
    'AUDITED_SHA="$(git rev-parse HEAD)"',
    "npx lognexus status",
    `npx lognexus audit ${baseBranch}`,
    `npx lognexus timeline ${baseBranch}`,
    "npm run lint && npm test && npm run build",
    `git diff ${baseBranch}...HEAD`,
    "git notes --ref=refs/notes/lognexus list",
    "npx lognexus note show HEAD",
    "```",
    "",
    "## 3. Delivered Subtasks Snapshot",
    completedList,
    "",
    "## 4. Verdict & `--no-ff` Sign-Off (ONLY on `[PASS]`)",
    "- Report `[PASS]` or `[FAIL]` with `file:line` blocking findings for any failure.",
    `- On \`[PASS]\`, append \`Reviewed-by: ${reviewer}\` to the PR body and merge exclusively with \`--merge\` (never \`--squash\` or \`--rebase\`) pinned to the audited head commit:`,
    "```bash",
    ...(resolvedHeadSha === null
      ? [
          `[ -n "$${"{AUDITED_SHA:-}"}" ] || { echo "[FAIL] AUDITED_SHA is unset; run in the same shell as Step 2 or pass the audited 40-hex SHA." >&2; exit 1; }`,
        ]
      : []),
    'PR_BODY_FILE="$(mktemp)"',
    `if gh pr view ${prArg} --json body -q .body > "$PR_BODY_FILE" && [ -s "$PR_BODY_FILE" ]; then`,
    `  printf "\\nReviewed-by: %s\\n" "${escapedReviewer}" >> "$PR_BODY_FILE"`,
    `  gh pr edit ${prArg} --body-file "$PR_BODY_FILE"`,
    "else",
    '  rm -f "$PR_BODY_FILE"',
    '  echo "[FAIL] Could not fetch non-empty PR body; aborting sign-off edit." >&2',
    "  exit 1",
    "fi",
    'rm -f "$PR_BODY_FILE"',
    "# Optional (only when reviewer uses a distinct GitHub account from PR author):",
    `gh pr review ${prArg} --approve --body "Reviewed-by: ${escapedReviewer}"`,
    `gh pr merge ${prArg} --merge --delete-branch --match-head-commit ${headCommitArg}`,
    "```",
  ].join("\n");
}

export interface HandoffWriteResult {
  scopeKey: string;
  branch: string;
  baseSha: string;
  headSha: string;
  handoffPath: string;
  markdown: string;
}

export interface HandoffReadResult {
  scopeKey: string;
  branch: string;
  handoffPath: string;
  markdown: string | null;
}

interface ScopedRangeCommit {
  sha: string;
  subject: string;
}

function readScopedRangeCommits(
  cwd: string,
  mergeBase: string,
  headSha: string,
): ScopedRangeCommit[] {
  if (mergeBase === headSha) return [];
  const res = execGitSafe(["log", "--reverse", "--format=%H%x00%s", `${mergeBase}..${headSha}`], {
    cwd,
    allowNonZero: true,
  });
  if (res.exitCode !== 0 || !res.stdout) return [];
  const commits: ScopedRangeCommit[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf("\0");
    if (sep <= 0) continue;
    commits.push({
      sha: trimmed.slice(0, sep),
      subject: trimmed.slice(sep + 1),
    });
  }
  return commits;
}

function listChangedPathsInRange(cwd: string, mergeBase: string, headSha: string): string[] {
  if (mergeBase === headSha) return [];
  const res = execGitSafe(["diff-tree", "--no-commit-id", "-r", "-M", "-z", mergeBase, headSha], {
    cwd,
    trimOutput: false,
  });
  const tokens = res.stdout.split("\0");
  const touched = new Set<string>();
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
  return Array.from(touched).sort();
}

function buildScopeHandoffPayload(params: {
  cwd?: string;
  explicitScope?: string;
  focus: string;
  env?: NodeJS.ProcessEnv;
  extraBranchPrefixes?: readonly string[];
  baseRef?: string;
}) {
  const env = params.env ?? process.env;
  if ((env.LOGNEXUS_ROLE ?? "").trim().toLowerCase() === "reviewer") {
    throw new SplitScopeError(
      "REVIEW_ROLE_FORBIDDEN",
      "Reviewers cannot overwrite scope handoff (LOGNEXUS_ROLE=reviewer).",
    );
  }
  const resolved = resolveScopeSync({
    cwd: params.cwd,
    explicitScope: params.explicitScope,
    env,
    extraBranchPrefixes: params.extraBranchPrefixes,
    baseRef: params.baseRef,
  });
  if (resolved.kind !== "SCOPED") {
    throw new SplitScopeError("SCOPE_UNSCOPED", "Cannot write handoff outside an active scope.");
  }
  if (resolved.isStale) {
    throw new SplitScopeError("SCOPE_STALE", `Scope "${resolved.scopeKey}" is STALE.`);
  }
  if (resolved.accessMode !== "READ_WRITE") {
    throw new SplitScopeError(
      "SCOPE_READ_ONLY",
      `Cannot write handoff for scope "${resolved.scopeKey}" from a READ_ONLY worktree.`,
    );
  }
  if (
    resolved.state?.guardHashes &&
    findTamperedLocalGuardFiles(resolved.workspace, resolved.state.guardHashes).length > 0
  ) {
    throw new SplitScopeError(
      "SCOPE_STALE",
      `Scope "${resolved.scopeKey}" has tampered protected local guard files.`,
    );
  }

  const ws = resolved.workspace;
  const branchTip = execGitSafe(["rev-parse", "--verify", `refs/heads/${resolved.branch}`], {
    cwd: ws.worktreeRoot,
    allowNonZero: true,
  });
  const headSha =
    branchTip.exitCode === 0
      ? branchTip.stdout
      : execGitSafe(["rev-parse", "--verify", "HEAD"], { cwd: ws.worktreeRoot }).stdout;
  const rawStateBaseSha = resolved.state?.baseSha?.trim();
  const validStateBaseSha =
    rawStateBaseSha && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(rawStateBaseSha)
      ? rawStateBaseSha
      : null;
  const baseSha =
    validStateBaseSha ??
    execGitSafe(["merge-base", params.baseRef ?? "main", headSha], { cwd: ws.worktreeRoot }).stdout;
  const mergeBase = execGitSafe(["merge-base", baseSha, headSha], { cwd: ws.worktreeRoot }).stdout;
  const commits = readScopedRangeCommits(ws.worktreeRoot, mergeBase, headSha);
  const changedFiles = listChangedPathsInRange(ws.worktreeRoot, mergeBase, headSha);

  const lines: string[] = [
    `# Shared Scope Handoff — \`${resolved.branch}\``,
    "",
    `* **Scope:** \`${resolved.scopeKey}\``,
    `* **Range:** \`${mergeBase.slice(0, 7)}..${headSha.slice(0, 7)}\` (\`HEAD = ${headSha}\`)`,
    `* **Generated:** \`${new Date().toISOString()}\``,
    "",
    "## Commits on Branch",
    ...(commits.length > 0
      ? commits.map((c) => `- \`${c.sha.slice(0, 7)}\` ${c.subject}`)
      : ["- *(no commits yet)*"]),
    "",
    "## Changed Files vs. `merge-base`",
    ...(changedFiles.length > 0 ? changedFiles.map((f) => `- \`${f}\``) : ["- *(none)*"]),
    "",
    "## Focus (`--focus`)",
    params.focus.trim(),
    "",
  ];
  return {
    resolved,
    baseSha,
    headSha,
    markdown: lines.join("\n"),
  };
}

/** Writes `<scopeDir>/handoff.md` in `--git-common-dir` so any linked worktree can read it cleanly. */
export async function writeScopeHandoff(params: {
  cwd?: string;
  explicitScope?: string;
  focus: string;
  env?: NodeJS.ProcessEnv;
  extraBranchPrefixes?: readonly string[];
  baseRef?: string;
}): Promise<HandoffWriteResult> {
  const { resolved, baseSha, headSha, markdown } = buildScopeHandoffPayload(params);
  await withScopeLock(resolved.lockFilePath, resolved.scopeKey, "write-handoff", () =>
    atomicWriteText(resolved.handoffFilePath, markdown),
  );
  return {
    scopeKey: resolved.scopeKey,
    branch: resolved.branch,
    baseSha,
    headSha,
    handoffPath: resolved.handoffFilePath,
    markdown,
  };
}

/** Synchronous variant of `writeScopeHandoff` for synchronous state/commit transitions. */
export function writeScopeHandoffSync(params: {
  cwd?: string;
  explicitScope?: string;
  focus: string;
  env?: NodeJS.ProcessEnv;
  extraBranchPrefixes?: readonly string[];
  baseRef?: string;
}): HandoffWriteResult {
  const { resolved, baseSha, headSha, markdown } = buildScopeHandoffPayload(params);
  withScopeLockSync(resolved.lockFilePath, resolved.scopeKey, "write-handoff", () => {
    atomicWriteTextSync(resolved.handoffFilePath, markdown);
  });
  return {
    scopeKey: resolved.scopeKey,
    branch: resolved.branch,
    baseSha,
    headSha,
    handoffPath: resolved.handoffFilePath,
    markdown,
  };
}

/** Reads `<scopeDir>/handoff.md` lock-free from any worktree (`active-branch`, `binding.json`, detached, or `--scope`). */
export async function readScopeHandoff(
  params: {
    cwd?: string;
    explicitScope?: string;
    env?: NodeJS.ProcessEnv;
    extraBranchPrefixes?: readonly string[];
    baseRef?: string;
  } = {},
): Promise<HandoffReadResult> {
  const resolved = await resolveScope({
    cwd: params.cwd,
    explicitScope: params.explicitScope,
    env: params.env,
    extraBranchPrefixes: params.extraBranchPrefixes,
    baseRef: params.baseRef,
  });
  if (resolved.kind !== "SCOPED") {
    throw new SplitScopeError(
      "SCOPE_UNSCOPED",
      "Specify --scope <key> when reading handoff from an unscoped worktree.",
    );
  }
  const markdown = await readTextResilient(resolved.handoffFilePath);
  return {
    scopeKey: resolved.scopeKey,
    branch: resolved.branch,
    handoffPath: resolved.handoffFilePath,
    markdown,
  };
}

export function writeContextHandoffFile(
  targetDir: string = process.cwd(),
  options?: { scope?: string; focus?: string },
): ContextHandoff {
  const handoff = generateContextHandoff(targetDir, options);
  if (hasActiveSplitScopeLayout(targetDir, process.env, options?.scope)) {
    const resolved = resolveScopeSync({ cwd: targetDir, explicitScope: options?.scope });
    if (resolved.kind === "UNSCOPED" || resolved.accessMode !== "READ_WRITE" || resolved.isStale) {
      return handoff;
    }
  }
  const filePath = getHandoffPath(targetDir);
  const dirPath = join(targetDir, ".lognexus");
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true });
  }
  writeFileSync(filePath, renderContextHandoff(handoff), "utf8");
  ensureLocalGitExclude(targetDir);
  return handoff;
}

/**
 * Best-effort regeneration used by the state and commit engines: a handoff failure
 * must never abort a commit or a subtask transition.
 */
export function refreshContextHandoff(
  targetDir: string = process.cwd(),
  options?: { scope?: string; focus?: string },
): void {
  try {
    if (options?.scope || hasActiveSplitScopeLayout(targetDir)) {
      writeScopeHandoffSync({
        cwd: targetDir,
        explicitScope: options?.scope,
        focus: options?.focus ?? "Subtask state updated",
      });
      return;
    }
    writeContextHandoffFile(targetDir);
  } catch {
    // the handoff is a diagnostic artifact; never block the governance flow
  }
}
