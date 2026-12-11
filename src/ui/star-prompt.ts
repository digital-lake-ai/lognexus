import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { isInvalidPlaceholderIdentity, parseIdentity } from "../audit/audit.js";
import { runAuditV2 } from "../audit/audit-v2.js";
import { readRangeCommits } from "../audit/sshsig-review.js";
import { execGitSafe, resolveGitWorkspace } from "../git/git-safe.js";
import { LOGNEXUS_NOTES_REF, readCommitNotes } from "../notes/ndjson-notes.js";
import { branchToScopeKey } from "../state/split-scope.js";
import { isAgentOrAutomationEnv } from "../telemetry/consent-prompt.js";
import { atomicWriteJson, readJsonResilient } from "../utils/ntfs-io.js";

export const LOGNEXUS_GITHUB_URL = "https://github.com/digital-lake-ai/lognexus";
export const STAR_SNOOZE_CLEAN_CYCLES = 3;
export const STAR_SNOOZE_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000;
export const STAR_MAX_PROMPTS = 2;
export const STAR_PROMPT_TIMEOUT_MS = 15_000;

export type StarPromptStatus = "pending" | "snoozed" | "dismissed" | "starred";

export interface StarPromptPrefs {
  status: StarPromptStatus;
  cleanCyclesObserved: number;
  snoozeRemainingCleanCycles: number;
  promptCount: number;
  cooldownUntil: string | null;
  lastEvaluatedDigest: string | null;
  updatedAt: string;
}

export interface UserPrefsV1 {
  schemaVersion: 1;
  starPrompt: StarPromptPrefs;
}

export type StarPromptAction =
  | "skipped"
  | "already-settled"
  | "already-evaluated"
  | "not-clean"
  | "snoozed-cooldown"
  | "auto-dismissed"
  | "starred"
  | "dismissed"
  | "snoozed";

export interface CleanCycleEvaluation {
  clean: boolean;
  commitCount: number;
  reason?: string;
}

export interface MaybePromptGitHubStarParams {
  cwd?: string;
  baseRef: string;
  tipSha: string;
  branch: string;
  scopeKey?: string;
  rejectedTasks?: readonly string[];
  env?: NodeJS.ProcessEnv;
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  stderrIsTTY?: boolean;
  nowMs?: number;
  askFn?: (promptText: string) => Promise<string | null>;
  writeStderrFn?: (chunk: string) => void;
  openUrlFn?: (url: string) => void;
  /** Internal test flag to exercise prompt behavior inside automated Vitest sessions. */
  _testBypassEnv?: boolean;
}

export interface MaybePromptGitHubStarResult {
  action: StarPromptAction;
  reason?: string;
  prefsPath?: string;
}

const GOVERNED_BRANCH_REGEX = /^(?:issue|security)\//i;
const REWORK_SUBJECT_REGEX = /^(?:fix|revert)(?:\(|:)/i;
const SUBTASK_TAG_REGEX = /\((?:#\d+|[A-Z][A-Z0-9]*-\d+)\/([A-Za-z0-9_.-]+)\):/i;
const FULL_HEX_SHA_REGEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function createDefaultUserPrefs(nowIso = new Date().toISOString()): UserPrefsV1 {
  return {
    schemaVersion: 1,
    starPrompt: {
      status: "pending",
      cleanCyclesObserved: 0,
      snoozeRemainingCleanCycles: 0,
      promptCount: 0,
      cooldownUntil: null,
      lastEvaluatedDigest: null,
      updatedAt: nowIso,
    },
  };
}

function normalizeUserPrefs(raw: unknown): UserPrefsV1 {
  const fallback = createDefaultUserPrefs();
  if (raw === null || typeof raw !== "object") {
    return fallback;
  }
  const obj = raw as { starPrompt?: Partial<StarPromptPrefs> };
  const sp = obj.starPrompt;
  if (!sp || typeof sp !== "object") {
    return fallback;
  }
  const validStatus: StarPromptStatus =
    sp.status === "pending" ||
    sp.status === "snoozed" ||
    sp.status === "dismissed" ||
    sp.status === "starred"
      ? sp.status
      : "pending";
  return {
    schemaVersion: 1,
    starPrompt: {
      status: validStatus,
      cleanCyclesObserved:
        typeof sp.cleanCyclesObserved === "number" && Number.isFinite(sp.cleanCyclesObserved)
          ? Math.max(0, Math.trunc(sp.cleanCyclesObserved))
          : 0,
      snoozeRemainingCleanCycles:
        typeof sp.snoozeRemainingCleanCycles === "number" &&
        Number.isFinite(sp.snoozeRemainingCleanCycles)
          ? Math.max(0, Math.trunc(sp.snoozeRemainingCleanCycles))
          : 0,
      promptCount:
        typeof sp.promptCount === "number" && Number.isFinite(sp.promptCount)
          ? Math.max(0, Math.trunc(sp.promptCount))
          : 0,
      cooldownUntil: typeof sp.cooldownUntil === "string" ? sp.cooldownUntil : null,
      lastEvaluatedDigest:
        typeof sp.lastEvaluatedDigest === "string" ? sp.lastEvaluatedDigest : null,
      updatedAt: typeof sp.updatedAt === "string" ? sp.updatedAt : fallback.starPrompt.updatedAt,
    },
  };
}

/** Resolves the Zero-PII user-global preference path (`~/.lognexus/user-prefs.json`). */
export function resolveUserPrefsPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.LOGNEXUS_USER_PREFS_PATH?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), ".lognexus", "user-prefs.json");
}

/** Reads `~/.lognexus/user-prefs.json`, returning safe defaults if missing or malformed. */
export async function readUserPrefs(env: NodeJS.ProcessEnv = process.env): Promise<UserPrefsV1> {
  const prefsPath = resolveUserPrefsPath(env);
  try {
    const raw = await readJsonResilient<unknown>(prefsPath);
    return normalizeUserPrefs(raw);
  } catch {
    return createDefaultUserPrefs();
  }
}

function hasPendingRejectionsOnDisk(gitCommonDir: string, scopeKey: string): boolean {
  const reviewsDir = path.join(gitCommonDir, "lognexus", "scopes", scopeKey, "reviews");
  if (!fs.existsSync(reviewsDir)) {
    return false;
  }
  try {
    const entries = fs.readdirSync(reviewsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".pending.json")) continue;
      const raw = fs.readFileSync(path.join(reviewsDir, entry.name), "utf8");
      const parsed = JSON.parse(raw) as { verdict?: unknown };
      if (String(parsed.verdict ?? "").toUpperCase() === "CHANGES_REQUESTED") {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function resolvePreMergeBaseSha(
  worktreeRoot: string,
  baseRef: string,
  tipSha: string,
): string | null {
  if (!FULL_HEX_SHA_REGEX.test(tipSha)) {
    return null;
  }
  const headParentsRaw = execGitSafe(["rev-list", "--parents", "-n", "1", "HEAD"], {
    cwd: worktreeRoot,
    allowNonZero: true,
  }).stdout.trim();
  const headParents = headParentsRaw ? headParentsRaw.split(/\s+/) : [];
  if (headParents.length >= 3 && headParents[2]?.toLowerCase() === tipSha.toLowerCase()) {
    return headParents[1] ?? null;
  }

  const isMergedIntoBase =
    execGitSafe(["merge-base", "--is-ancestor", tipSha, baseRef], {
      cwd: worktreeRoot,
      allowNonZero: true,
    }).exitCode === 0;
  if (isMergedIntoBase) {
    const mergesRaw = execGitSafe(
      ["log", "--merges", "--first-parent", "-n", "15", "--format=%P", baseRef],
      { cwd: worktreeRoot, allowNonZero: true },
    ).stdout.trim();
    for (const line of mergesRaw.split(/\r?\n/)) {
      const parents = line.trim().split(/\s+/);
      if (parents.length >= 2 && parents[1]?.toLowerCase() === tipSha.toLowerCase()) {
        return parents[0] ?? null;
      }
    }
    return null;
  }

  const mergeBaseRes = execGitSafe(["merge-base", baseRef, tipSha], {
    cwd: worktreeRoot,
    allowNonZero: true,
  });
  return mergeBaseRes.exitCode === 0 ? mergeBaseRes.stdout.trim() : null;
}

/**
 * Evaluates whether a sealed or ready branch represents a 100% clean multi-task planned cycle:
 * - governed branch (`issue/*` or `security/*`),
 * - zero `CHANGES_REQUESTED` rejections,
 * - >= 2 non-merge commits ahead of pre-merge base,
 * - 100% Git Notes coverage (`refs/notes/lognexus`),
 * - zero mid-cycle rework (`fix:`/`revert:` after initial commit or duplicate task IDs),
 * - passing `runAuditV2` traceability checks.
 */
export async function evaluateCleanCycleForStar(params: {
  cwd?: string;
  baseRef: string;
  tipSha: string;
  branch: string;
  scopeKey?: string;
  rejectedTasks?: readonly string[];
}): Promise<CleanCycleEvaluation> {
  if (!GOVERNED_BRANCH_REGEX.test(params.branch)) {
    return { clean: false, commitCount: 0, reason: "branch is not a governed issue/security lane" };
  }
  if ((params.rejectedTasks?.length ?? 0) > 0) {
    return { clean: false, commitCount: 0, reason: "CHANGES_REQUESTED verdict detected" };
  }

  let ws: ReturnType<typeof resolveGitWorkspace>;
  try {
    ws = resolveGitWorkspace(params.cwd);
  } catch {
    return { clean: false, commitCount: 0, reason: "not inside a git repository" };
  }

  let effectiveScopeKey = params.scopeKey;
  if (!effectiveScopeKey) {
    try {
      effectiveScopeKey = branchToScopeKey(params.branch);
    } catch {
      effectiveScopeKey = undefined;
    }
  }
  if (effectiveScopeKey && hasPendingRejectionsOnDisk(ws.gitCommonDir, effectiveScopeKey)) {
    return { clean: false, commitCount: 0, reason: "CHANGES_REQUESTED pending review on disk" };
  }

  const effectiveBaseSha = resolvePreMergeBaseSha(ws.worktreeRoot, params.baseRef, params.tipSha);
  if (!effectiveBaseSha) {
    return { clean: false, commitCount: 0, reason: "could not resolve pre-merge commit range" };
  }

  const rangeCommits = readRangeCommits(ws.worktreeRoot, effectiveBaseSha, params.tipSha).filter(
    (c) => c.parents.length <= 1,
  );
  if (rangeCommits.length < 2) {
    return {
      clean: false,
      commitCount: rangeCommits.length,
      reason: "requires at least 2 planned subtask commits",
    };
  }

  const seenTasks = new Set<string>();
  for (let idx = 0; idx < rangeCommits.length; idx += 1) {
    const commit = rangeCommits[idx];
    if (!commit) continue;

    if (
      commit.authors.length !== 1 ||
      isInvalidPlaceholderIdentity(commit.authors[0]) ||
      parseIdentity(commit.authors[0] ?? null)?.family.endsWith("/unresolved") ||
      commit.reviewers.length > 0
    ) {
      return {
        clean: false,
        commitCount: rangeCommits.length,
        reason: "missing or invalid commit provenance trailer",
      };
    }

    const noteRes = readCommitNotes(ws.worktreeRoot, commit.sha, LOGNEXUS_NOTES_REF);
    if (noteRes.records.length === 0) {
      return {
        clean: false,
        commitCount: rangeCommits.length,
        reason: "incomplete Git Notes coverage",
      };
    }

    if (idx > 0 && REWORK_SUBJECT_REGEX.test(commit.subject)) {
      return {
        clean: false,
        commitCount: rangeCommits.length,
        reason: "mid-cycle fix/revert rework detected",
      };
    }

    const taskMatch = SUBTASK_TAG_REGEX.exec(commit.subject);
    if (taskMatch?.[1]) {
      const normalizedTask = taskMatch[1].toUpperCase();
      if (seenTasks.has(normalizedTask)) {
        return {
          clean: false,
          commitCount: rangeCommits.length,
          reason: `rework commit detected on subtask ${normalizedTask}`,
        };
      }
      seenTasks.add(normalizedTask);
    }
  }

  const auditRes = await runAuditV2({
    cwd: ws.worktreeRoot,
    baseRefOrSha: effectiveBaseSha,
    headRefOrSha: params.tipSha,
    explicitScope: effectiveScopeKey,
  });
  if (!auditRes.valid) {
    return {
      clean: false,
      commitCount: rangeCommits.length,
      reason: "audit v2 reported errors",
    };
  }

  return { clean: true, commitCount: rangeCommits.length };
}

function defaultAskStarQuestion(
  promptText: string,
  writeStderr: (chunk: string) => void,
): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const rl = createInterface({
      input: process.stdin,
      output: process.stderr,
      terminal: Boolean(process.stdin.isTTY),
    });

    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      try {
        try {
          rl.close();
        } finally {
          process.stdin.pause();
        }
      } finally {
        resolve(value);
      }
    };

    timer = setTimeout(() => {
      writeStderr("\n");
      finish(null);
    }, STAR_PROMPT_TIMEOUT_MS);
    timer.unref();

    rl.once("line", (line) => finish(line));
    rl.once("SIGINT", () => {
      writeStderr("\n");
      finish(null);
    });
    rl.once("close", () => finish(null));
    rl.once("error", () => finish(null));

    writeStderr(promptText);
  });
}

function defaultOpenUrl(url: string): void {
  try {
    if (process.platform === "win32") {
      execFileSync("rundll32", ["url.dll,FileProtocolHandler", url], {
        stdio: "ignore",
        shell: false,
      });
    } else if (process.platform === "darwin") {
      execFileSync("open", [url], { stdio: "ignore", shell: false });
    } else {
      execFileSync("xdg-open", [url], { stdio: "ignore", shell: false });
    }
  } catch {
    // Best-effort browser launch only; never fail seal.
  }
}

function renderStarPromptBanner(useColor: boolean): string {
  const accent = useColor ? "\x1b[38;2;0;230;140m" : "";
  const link = useColor
    ? `\x1b]8;;${LOGNEXUS_GITHUB_URL}\x1b\\${LOGNEXUS_GITHUB_URL}\x1b]8;;\x1b\\`
    : LOGNEXUS_GITHUB_URL;
  const reset = useColor ? "\x1b[0m" : "";
  return [
    "",
    `${accent}+--[ LogNexus // Ciclo limpio sellado ]-----------------------------------------+${reset}`,
    `  Gracias por utilizar LogNexus. Si te animas a regalarnos una STAR en GitHub`,
    `  nos ayudarás muchísimo a seguir mejorando el desarrollo:`,
    `  ★ ${link}`,
    `  [o] Abrir GitHub   [Enter] Recordar más tarde (${STAR_SNOOZE_CLEAN_CYCLES} ciclos)   [n] Ignorar`,
    `${accent}+--------------------------------------------------------------------------------+${reset}`,
    "Selección [o / Enter / n]: ",
  ].join("\n");
}

/**
 * Displays a non-invasive interactive TTY prompt asking for a GitHub Star after the user's
 * first 100% clean multi-task governed cycle closes into `main`. Never runs in MCP, CI,
 * `--json`, `--dry-run`, non-TTY streams, or AI agent subprocesses.
 */
export async function maybePromptGitHubStar(
  params: MaybePromptGitHubStarParams,
): Promise<MaybePromptGitHubStarResult> {
  const env = params.env ?? process.env;
  if (
    env.DO_NOT_TRACK === "1" ||
    env.DO_NOT_TRACK === "true" ||
    env.LOGNEXUS_NO_PROMPT === "1" ||
    env.LOGNEXUS_NONINTERACTIVE === "1" ||
    (!params._testBypassEnv && isAgentOrAutomationEnv(env))
  ) {
    return { action: "skipped", reason: "non-interactive or agent environment" };
  }

  const stdinTty = params.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  const stdoutTty = params.stdoutIsTTY ?? Boolean(process.stdout.isTTY);
  const stderrTty = params.stderrIsTTY ?? Boolean(process.stderr.isTTY);
  if (!stdinTty || !stdoutTty || !stderrTty) {
    return { action: "skipped", reason: "requires interactive TTY streams" };
  }

  const prefsPath = resolveUserPrefsPath(env);
  const prefs = await readUserPrefs(env);
  const sp = prefs.starPrompt;

  if (sp.status === "dismissed" || sp.status === "starred") {
    return { action: "already-settled", prefsPath };
  }

  const digest = createHash("sha256").update(params.tipSha).digest("hex").slice(0, 16);
  if (sp.lastEvaluatedDigest === digest) {
    return { action: "already-evaluated", prefsPath };
  }

  const evalRes = await evaluateCleanCycleForStar({
    cwd: params.cwd,
    baseRef: params.baseRef,
    tipSha: params.tipSha,
    branch: params.branch,
    scopeKey: params.scopeKey,
    rejectedTasks: params.rejectedTasks,
  });
  if (!evalRes.clean) {
    return { action: "not-clean", reason: evalRes.reason, prefsPath };
  }

  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  sp.lastEvaluatedDigest = digest;
  sp.cleanCyclesObserved += 1;
  sp.updatedAt = nowIso;

  if (sp.status === "snoozed") {
    sp.snoozeRemainingCleanCycles = Math.max(0, sp.snoozeRemainingCleanCycles - 1);
    const cooldownUntilMs = sp.cooldownUntil ? Date.parse(sp.cooldownUntil) : 0;
    const inCooldown = Number.isFinite(cooldownUntilMs) && nowMs < cooldownUntilMs;
    if (sp.snoozeRemainingCleanCycles > 0 || inCooldown) {
      await atomicWriteJson(prefsPath, prefs);
      return { action: "snoozed-cooldown", prefsPath };
    }
    if (sp.promptCount >= STAR_MAX_PROMPTS) {
      sp.status = "dismissed";
      await atomicWriteJson(prefsPath, prefs);
      return { action: "auto-dismissed", prefsPath };
    }
  }

  const writeStderr = params.writeStderrFn ?? ((chunk: string) => process.stderr.write(chunk));
  const useColor = env.NO_COLOR === undefined || env.NO_COLOR === "";
  const promptText = renderStarPromptBanner(useColor);
  const answer = params.askFn
    ? await params.askFn(promptText)
    : await defaultAskStarQuestion(promptText, writeStderr);

  const normalized = (answer ?? "").trim().toLowerCase();
  sp.promptCount += 1;
  sp.updatedAt = nowIso;

  if (normalized === "o" || normalized === "star" || normalized === "s" || normalized === "y") {
    const opener = params.openUrlFn ?? defaultOpenUrl;
    opener(LOGNEXUS_GITHUB_URL);
    sp.status = "starred";
    sp.snoozeRemainingCleanCycles = 0;
    sp.cooldownUntil = null;
    await atomicWriteJson(prefsPath, prefs);
    return { action: "starred", prefsPath };
  }

  if (normalized === "n" || normalized === "no" || normalized === "ignorar" || normalized === "i") {
    sp.status = "dismissed";
    sp.snoozeRemainingCleanCycles = 0;
    sp.cooldownUntil = null;
    await atomicWriteJson(prefsPath, prefs);
    writeStderr("Este mensaje no se volverá a mostrar.\n");
    return { action: "dismissed", prefsPath };
  }

  if (sp.promptCount >= STAR_MAX_PROMPTS) {
    sp.status = "dismissed";
    sp.snoozeRemainingCleanCycles = 0;
    sp.cooldownUntil = null;
    await atomicWriteJson(prefsPath, prefs);
    return { action: "snoozed", prefsPath };
  }

  sp.status = "snoozed";
  sp.snoozeRemainingCleanCycles = STAR_SNOOZE_CLEAN_CYCLES;
  sp.cooldownUntil = new Date(nowMs + STAR_SNOOZE_COOLDOWN_MS).toISOString();
  await atomicWriteJson(prefsPath, prefs);
  return { action: "snoozed", prefsPath };
}
