import { createHash } from "node:crypto";
import {
  closeSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  type Stats,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { resolveGitWorkspace } from "../git/git-safe.js";
import { type AuthorTier, extractModelFamilyCategory, inferTierFromAuthor } from "./detector.js";
import {
  DEFAULT_TOKEN_USAGE_BUCKETS,
  type MeasurementSource,
  type ProviderWindowUsage,
  type TokenUsageBuckets,
} from "./schema.js";

export const WINDOW_5H_MS = 5 * 60 * 60 * 1000;
export const WINDOW_7D_MS = 7 * 24 * 60 * 60 * 1000;

const CHUNK_BYTES = 64 * 1024;
const MAX_SEEN_IDS = 512;
const MAX_EVENTS = 4000;
const MAX_WALK_DEPTH = 6;
const SKEW_MS = 60_000;

export interface RawTokenCounts {
  uncachedInputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
}

export interface SessionUsageEvent extends RawTokenCounts {
  provider: string;
  model: string;
  modelFamily: string;
  tier: AuthorTier;
  timestampMs: number;
  cwd: string | null;
  encodedProjectDir?: string;
  gitBranch?: string;
  matchedRepoHash?: string;
  requestId?: string;
  reasoningTokens: number;
  effectiveQuotaUnits: number;
  turns: number;
}

export interface CodexCumulativeTotals {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

export interface UsageCursorEntry {
  inode: number;
  byteOffset: number;
  mtimeMs: number;
  provider: string;
  cwd?: string;
  model?: string;
  matchedRepoHash?: string;
  repoMatched?: boolean;
  seenRequestIds: string[];
  codexPrevTotals?: CodexCumulativeTotals;
  events: SessionUsageEvent[];
}

export interface UsageCursorStore {
  schemaVersion: "1.0.0";
  updatedAt: string;
  files: Record<string, UsageCursorEntry>;
}

export interface RepoAttributionInfo {
  mainRepoRoot: string;
  gitCommonDir: string | null;
  attributedPaths: string[];
  normalizedPaths: string[];
  encodedClaudeDirs: string[];
}

export interface SessionScanOptions {
  claudeProjectsDir?: string;
  codexSessionsDir?: string;
  readonly?: boolean;
  cursorStore?: UsageCursorStore;
  attribution?: RepoAttributionInfo;
}

export interface SessionScanResult {
  events: SessionUsageEvent[];
  filesScanned: number;
  bytesRead: number;
  cursorStore: UsageCursorStore;
  cursorsModified: boolean;
}

const r2 = (v: number): number => Math.round(v * 100) / 100;
const pos = (v: number): number => (Number.isFinite(v) && v > 0 ? v : 0);
const posInt = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
const asObj = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const nonEmpty = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;

function readSafeDir(dir: string): Dirent[] {
  if (!existsSync(dir)) return [];
  try {
    const st = lstatSync(dir);
    return !st.isSymbolicLink() && st.isDirectory()
      ? readdirSync(dir, { withFileTypes: true })
      : [];
  } catch {
    return [];
  }
}

function statRegularFile(file: string): Stats | null {
  try {
    const lst = lstatSync(file);
    return !lst.isSymbolicLink() && lst.isFile() ? statSync(file) : null;
  } catch {
    return null;
  }
}

/** Pure Effective Quota Token Units (EQTU) formula — no hardcoded provider caps. */
export function computeEffectiveQuotaUnits(c: RawTokenCounts): number {
  const eq =
    pos(c.uncachedInputTokens) +
    1.25 * pos(c.cacheWriteTokens) +
    0.1 * pos(c.cacheReadTokens) +
    4.0 * pos(c.outputTokens);
  return r2(eq);
}

export const createEmptyTokenUsageBuckets = (
  source: MeasurementSource = "measured-local-log",
): TokenUsageBuckets => ({ ...DEFAULT_TOKEN_USAGE_BUCKETS, measurementSource: source });

export function computeCacheHitRatioPct(u: number, w: number, rd: number): number {
  const total = Math.max(0, u) + Math.max(0, w) + Math.max(0, rd);
  return total <= 0 ? 0 : Math.min(100, Math.max(0, r2((Math.max(0, rd) / total) * 100)));
}

export function buildTokenUsageBuckets(
  events: readonly SessionUsageEvent[],
  source: MeasurementSource = "measured-local-log",
): TokenUsageBuckets {
  if (events.length === 0) return createEmptyTokenUsageBuckets(source);
  const acc = { u: 0, w: 0, rd: 0, o: 0, r: 0, t: 0 };
  for (const e of events) {
    acc.u += Math.max(0, e.uncachedInputTokens);
    acc.w += Math.max(0, e.cacheWriteTokens);
    acc.rd += Math.max(0, e.cacheReadTokens);
    acc.o += Math.max(0, e.outputTokens);
    acc.r += Math.max(0, e.reasoningTokens);
    acc.t += Math.max(0, e.turns);
  }
  const counts = {
    uncachedInputTokens: acc.u,
    cacheWriteTokens: acc.w,
    cacheReadTokens: acc.rd,
    outputTokens: acc.o,
  };
  return {
    ...counts,
    reasoningTokens: acc.r,
    totalRawTokens: acc.u + acc.w + acc.rd + acc.o,
    effectiveQuotaUnits: computeEffectiveQuotaUnits(counts),
    cacheHitRatioPct: computeCacheHitRatioPct(acc.u, acc.w, acc.rd),
    measuredTurns: acc.t,
    measurementSource: source,
  };
}

export function buildProviderWindowUsages(
  events: readonly SessionUsageEvent[],
  nowMs: number = Date.now(),
): ProviderWindowUsage[] {
  if (events.length === 0) return [];
  const cut5h = nowMs - WINDOW_5H_MS;
  const cut7d = nowMs - WINDOW_7D_MS;
  const upper = nowMs + SKEW_MS;
  const grouped = new Map<string, SessionUsageEvent[]>();
  for (const ev of events) {
    const k = ev.provider || "unknown";
    const list = grouped.get(k);
    if (list) list.push(ev);
    else grouped.set(k, [ev]);
  }
  return [...grouped.keys()].sort().map((provider) => {
    const e5: SessionUsageEvent[] = [];
    const e7: SessionUsageEvent[] = [];
    let t1 = 0;
    let off = 0;
    for (const ev of grouped.get(provider) ?? []) {
      if (ev.timestampMs > upper) continue;
      if (ev.timestampMs >= cut7d) {
        e7.push(ev);
        if (ev.tier === "tier-1") t1 += ev.effectiveQuotaUnits;
        else off += ev.effectiveQuotaUnits;
      }
      if (ev.timestampMs >= cut5h) e5.push(ev);
    }
    return {
      provider,
      rolling5h: buildTokenUsageBuckets(e5, "measured-local-log"),
      rolling7d: buildTokenUsageBuckets(e7, "measured-local-log"),
      tier1EffectiveQuotaUnits7d: r2(t1),
      offloadedEffectiveQuotaUnits7d: r2(off),
    };
  });
}

const OPENAI_MODEL_RE = /(?:^|[\s/_-])(?:o[134]|astra|sol|terra|luna|rosalind)(?:$|[\s/_-])/;
const GOOGLE_MODEL_RE = /(?:^|[\s/_-])(?:carbon|neon|argon|hydrogen|helium)(?:$|[\s/_-])/;

export function inferProviderFromModel(model: string, fallback: string): string {
  const s = model.trim().toLowerCase();
  if (!s) return fallback;
  if (s.startsWith("anthropic/") || s.includes("claude")) return "anthropic";
  if (s.startsWith("openai/") || /gpt|codex/.test(s) || OPENAI_MODEL_RE.test(s)) return "openai";
  if (s.startsWith("google/") || s.includes("gemini") || GOOGLE_MODEL_RE.test(s)) return "google";
  if (s.includes("deepseek")) return "deepseek";
  if (s.includes("kimi") || s.includes("moonshot")) return "moonshot";
  return s.includes("qwen") ? "alibaba" : fallback;
}

export function normalizeAttributionPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  let p = trimmed;
  try {
    p = resolve(trimmed);
  } catch {
    // Keep trimmed path.
  }
  p = p.replace(/\\/g, "/");
  let end = p.length;
  while (end > 0 && p.charCodeAt(end - 1) === 47) end -= 1;
  p = end === 0 ? "/" : p.slice(0, end);
  return process.platform === "win32" ? p.toLowerCase() : p;
}

export const encodeClaudeProjectDirName = (rawPath: string): string =>
  normalizeAttributionPath(rawPath).replace(/[^a-zA-Z0-9-]/g, "-");

export function hashAttributionToken(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

export function buildCursorFileKey(keyPrefix: "claude" | "codex", filePath: string): string {
  return `${keyPrefix}:${hashAttributionToken(normalizeAttributionPath(filePath))}`;
}

function isTelemetryEnvDisabled(): boolean {
  const dnt = process.env.DO_NOT_TRACK?.trim().toLowerCase();
  if (dnt === "1" || dnt === "true") return true;
  const flag = process.env.LOGNEXUS_TELEMETRY_DISABLED?.trim().toLowerCase();
  return flag === "1" || flag === "true";
}

function addPathCandidate(target: Set<string>, rawPath: string): void {
  const trimmed = rawPath.trim();
  if (!trimmed) return;
  const norm = normalizeAttributionPath(trimmed);
  if (norm) target.add(norm);
  try {
    if (existsSync(trimmed)) {
      const real = normalizeAttributionPath(realpathSync.native(trimmed));
      if (real) target.add(real);
    }
  } catch {
    // Deleted ephemeral worktrees match by normalized path.
  }
}

function collectLastWorktreePaths(value: unknown, target: Set<string>, depth = 0): void {
  if (depth > 6 || !value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectLastWorktreePaths(item, target, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === "lastWorktreePath" && typeof v === "string" && v.trim()) addPathCandidate(target, v);
    else if (v && typeof v === "object") collectLastWorktreePaths(v, target, depth + 1);
  }
}

function resolveGitDirsWithoutSubprocess(
  resolvedTarget: string,
): { gitCommonDir: string; mainRepoRoot: string } | null {
  const dotGit = join(resolvedTarget, ".git");
  let st: Stats;
  try {
    st = lstatSync(dotGit);
  } catch {
    return null;
  }

  if (st.isDirectory()) {
    return { gitCommonDir: dotGit, mainRepoRoot: resolvedTarget };
  }

  if (st.isFile()) {
    try {
      const content = readFileSync(dotGit, "utf8").trim();
      const firstLine = content.split(/\r?\n/, 1)[0]?.trim() ?? "";
      if (!firstLine.startsWith("gitdir:")) return null;
      const rawGitDir = firstLine.slice("gitdir:".length).trim();
      if (!rawGitDir) return null;
      const gitDir = resolve(resolvedTarget, rawGitDir);
      let gitCommonDir = gitDir;
      const commonDirFile = join(gitDir, "commondir");
      try {
        if (statRegularFile(commonDirFile)) {
          const rawCommon = readFileSync(commonDirFile, "utf8").trim();
          if (rawCommon) {
            gitCommonDir = resolve(gitDir, rawCommon);
          }
        }
      } catch {
        // Fall back to gitDir when optional commondir is unreadable.
      }
      const mainRepoRoot =
        basename(gitCommonDir) === ".git" ? dirname(gitCommonDir) : resolvedTarget;
      return { gitCommonDir, mainRepoRoot };
    } catch {
      return null;
    }
  }

  return null;
}

/** Collects main repo, `<gitCommonDir>/worktrees/∗/gitdir`, and `lastWorktreePath` entries. */
export function collectRepoAttributionPaths(
  targetDir: string = process.cwd(),
  options: { includeWorktrees?: boolean } = {},
): RepoAttributionInfo {
  const candidates = new Set<string>();
  const resolvedTarget = resolve(targetDir);
  let mainRepoRoot = resolvedTarget;
  let gitCommonDir: string | null = null;
  const fastGit = resolveGitDirsWithoutSubprocess(resolvedTarget);
  if (fastGit) {
    gitCommonDir = fastGit.gitCommonDir;
    mainRepoRoot = fastGit.mainRepoRoot;
    addPathCandidate(candidates, mainRepoRoot);
    addPathCandidate(candidates, resolvedTarget);
  } else {
    try {
      const ws = resolveGitWorkspace(targetDir);
      gitCommonDir = ws.gitCommonDir;
      mainRepoRoot = basename(gitCommonDir) === ".git" ? dirname(gitCommonDir) : ws.worktreeRoot;
      addPathCandidate(candidates, mainRepoRoot);
      addPathCandidate(candidates, ws.worktreeRoot);
    } catch {
      addPathCandidate(candidates, targetDir);
    }
  }

  if (options.includeWorktrees !== false && gitCommonDir) {
    for (const e of readSafeDir(join(gitCommonDir, "worktrees"))) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      const wtDir = join(gitCommonDir, "worktrees", e.name);
      const gd = join(wtDir, "gitdir");
      if (!statRegularFile(gd)) continue;
      try {
        const raw = readFileSync(gd, "utf8").trim();
        if (!raw) continue;
        const abs = resolve(wtDir, raw);
        addPathCandidate(candidates, basename(abs) === ".git" ? dirname(abs) : abs);
      } catch {
        // Ignore unreadable gitdir pointers.
      }
    }
    for (const sub of ["scopes", "archive"]) {
      const base = join(gitCommonDir, "lognexus", sub);
      for (const e of readSafeDir(base)) {
        if (e.isSymbolicLink()) continue;
        const full = join(base, e.name);
        const sf = e.isDirectory()
          ? join(full, "state.json")
          : e.name.endsWith(".json")
            ? full
            : null;
        if (!sf || !statRegularFile(sf)) continue;
        try {
          collectLastWorktreePaths(JSON.parse(readFileSync(sf, "utf8")), candidates);
        } catch {
          // Ignore malformed state files.
        }
      }
    }
  }

  const normalizedPaths = [...candidates].sort((a, b) => b.length - a.length);
  const encodedClaudeDirs = [
    ...new Set(normalizedPaths.map(encodeClaudeProjectDirName).filter(Boolean)),
  ];
  return {
    mainRepoRoot: normalizeAttributionPath(mainRepoRoot),
    gitCommonDir,
    attributedPaths: normalizedPaths,
    normalizedPaths,
    encodedClaudeDirs,
  };
}

export function matchEventToBestRepo(
  event: SessionUsageEvent,
  repos: readonly RepoAttributionInfo[],
): RepoAttributionInfo | null {
  let best: RepoAttributionInfo | null = null;
  let bestLen = -1;
  if (event.cwd) {
    const cwd = normalizeAttributionPath(event.cwd);
    for (const repo of repos) {
      for (const p of repo.normalizedPaths) {
        if ((cwd === p || cwd.startsWith(`${p}/`)) && p.length > bestLen) {
          bestLen = p.length;
          best = repo;
        }
      }
    }
    if (best) return best;
  }
  if (event.encodedProjectDir) {
    const isWin = process.platform === "win32";
    const enc = isWin ? event.encodedProjectDir.toLowerCase() : event.encodedProjectDir;
    for (const repo of repos) {
      for (const c of repo.encodedClaudeDirs) {
        if (enc === (isWin ? c.toLowerCase() : c) && c.length > bestLen) {
          bestLen = c.length;
          best = repo;
        }
      }
    }
    if (best) return best;
  }
  if (event.matchedRepoHash) {
    for (const repo of repos) {
      if (hashAttributionToken(repo.mainRepoRoot) === event.matchedRepoHash) {
        return repo;
      }
    }
  }
  return best;
}

export const eventMatchesAttribution = (
  event: SessionUsageEvent,
  attribution: RepoAttributionInfo,
): boolean => matchEventToBestRepo(event, [attribution]) !== null;

export const getUsageCursorsPath = (gitCommonDir: string): string =>
  join(gitCommonDir, "lognexus", "usage-cursors.json");

export const createEmptyUsageCursorStore = (): UsageCursorStore => ({
  schemaVersion: "1.0.0",
  updatedAt: new Date().toISOString(),
  files: {},
});

export function loadUsageCursors(gitCommonDir: string | null): UsageCursorStore {
  if (!gitCommonDir) return createEmptyUsageCursorStore();
  const p = getUsageCursorsPath(gitCommonDir);
  if (!statRegularFile(p)) return createEmptyUsageCursorStore();
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8")) as Partial<UsageCursorStore>;
    if (parsed?.schemaVersion === "1.0.0" && asObj(parsed.files)) {
      return {
        schemaVersion: "1.0.0",
        updatedAt: nonEmpty(parsed.updatedAt) ?? new Date().toISOString(),
        files: parsed.files as Record<string, UsageCursorEntry>,
      };
    }
  } catch {
    // Fall back on corrupt cache.
  }
  return createEmptyUsageCursorStore();
}

export function saveUsageCursors(
  gitCommonDir: string | null,
  store: UsageCursorStore,
  readonly = false,
  attribution?: RepoAttributionInfo,
): boolean {
  if (readonly || !gitCommonDir || isTelemetryEnvDisabled()) return false;
  const effAttr =
    attribution ??
    (basename(gitCommonDir) === ".git" ? collectRepoAttributionPaths(dirname(gitCommonDir)) : null);
  const effHash = effAttr ? hashAttributionToken(effAttr.mainRepoRoot) : undefined;
  const redactedFiles: Record<string, UsageCursorEntry> = {};

  for (const [key, entry] of Object.entries(store.files)) {
    const filteredEvents = effAttr
      ? entry.events.filter((ev) => eventMatchesAttribution(ev, effAttr))
      : entry.events;
    const repoMatched =
      entry.repoMatched ??
      (entry.cwd && effAttr
        ? matchEventToBestRepo(
            {
              provider: entry.provider,
              model: "",
              modelFamily: "",
              tier: "tier-2",
              timestampMs: 0,
              cwd: entry.cwd,
              uncachedInputTokens: 0,
              cacheWriteTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
              reasoningTokens: 0,
              effectiveQuotaUnits: 0,
              turns: 0,
            },
            [effAttr],
          ) !== null
        : filteredEvents.length > 0);
    if (effAttr !== null && !repoMatched && filteredEvents.length === 0) {
      continue;
    }

    const entryHash = effHash ?? entry.matchedRepoHash;
    const redactedEvents: SessionUsageEvent[] = filteredEvents.map((ev) => {
      const { encodedProjectDir: _enc, gitBranch: _br, ...rest } = ev;
      return {
        ...rest,
        cwd: null,
        ...(entryHash ? { matchedRepoHash: entryHash } : {}),
      };
    });
    const { cwd: _cwd, ...entryRest } = entry;
    redactedFiles[key] = {
      ...entryRest,
      repoMatched: true,
      ...(entryHash ? { matchedRepoHash: entryHash } : {}),
      seenRequestIds: [...entry.seenRequestIds],
      ...(entry.codexPrevTotals ? { codexPrevTotals: { ...entry.codexPrevTotals } } : {}),
      events: redactedEvents,
    };
  }

  const p = getUsageCursorsPath(gitCommonDir);
  try {
    mkdirSync(dirname(p), { recursive: true });
    const payload = {
      schemaVersion: "1.0.0",
      updatedAt: new Date().toISOString(),
      files: redactedFiles,
    };
    writeFileSync(p, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

function recordSeenRequestId(seen: string[], id: string): boolean {
  const idx = seen.indexOf(id);
  if (idx !== -1) {
    seen.splice(idx, 1);
    seen.push(id);
    return true;
  }
  seen.push(id);
  if (seen.length > MAX_SEEN_IDS) seen.splice(0, seen.length - MAX_SEEN_IDS);
  return false;
}

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw > 1e12 ? raw : raw * 1000;
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return fallbackMs;
}

function streamNewLines(
  filePath: string,
  stat: Stats,
  startOffset: number,
  onLine: (line: string) => void,
): { newByteOffset: number; bytesRead: number } | null {
  if (startOffset >= stat.size) return { newByteOffset: stat.size, bytesRead: 0 };
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return null;
  }
  let pos = startOffset;
  let consumed = startOffset;
  let pendingParts: Buffer[] = [];
  let pendingBytes = 0;
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  try {
    while (pos < stat.size) {
      const n = readSync(fd, buf, 0, Math.min(CHUNK_BYTES, stat.size - pos), pos);
      if (n <= 0) break;
      pos += n;
      const chunk = buf.subarray(0, n);
      let start = 0;
      let nl = chunk.indexOf(0x0a, start);
      while (nl !== -1) {
        const segLen = nl - start;
        consumed += pendingBytes + segLen + 1;
        if (pendingParts.length > 0) {
          if (segLen > 0) pendingParts.push(Buffer.from(chunk.subarray(start, nl)));
          onLine(Buffer.concat(pendingParts, pendingBytes + segLen).toString("utf8"));
          pendingParts = [];
          pendingBytes = 0;
        } else if (segLen > 0) {
          onLine(chunk.subarray(start, nl).toString("utf8"));
        }
        start = nl + 1;
        nl = chunk.indexOf(0x0a, start);
      }
      if (start < n) {
        pendingParts.push(Buffer.from(chunk.subarray(start, n)));
        pendingBytes += n - start;
      }
    }
    if (pendingBytes > 0) {
      const tailBuf =
        pendingParts.length === 1 ? pendingParts[0] : Buffer.concat(pendingParts, pendingBytes);
      const tail = tailBuf.toString("utf8").trim();
      if (!tail) consumed += pendingBytes;
      else {
        try {
          JSON.parse(tail);
          onLine(tail);
          consumed += pendingBytes;
        } catch {
          // Wait for remaining bytes on next incremental read.
        }
      }
    }
  } finally {
    closeSync(fd);
  }
  return { newByteOffset: consumed, bytesRead: Math.max(0, consumed - startOffset) };
}

function getCursorEntry(
  store: UsageCursorStore,
  key: string,
  provider: string,
  stat: Stats,
): { entry: UsageCursorEntry; startOffset: number; unchanged: boolean } {
  const cur = store.files[key];
  const sameIno = cur && cur.inode === stat.ino;
  if (sameIno && cur.byteOffset === stat.size && cur.mtimeMs === stat.mtimeMs) {
    return { entry: cur, startOffset: cur.byteOffset, unchanged: true };
  }
  if (sameIno && cur.byteOffset <= stat.size) {
    return { entry: cur, startOffset: cur.byteOffset, unchanged: false };
  }
  const fresh: UsageCursorEntry = {
    inode: stat.ino,
    byteOffset: 0,
    mtimeMs: stat.mtimeMs,
    provider,
    seenRequestIds: [],
    events: [],
  };
  store.files[key] = fresh;
  return { entry: fresh, startOffset: 0, unchanged: false };
}

function makeUsageEvent(
  model: string,
  fallbackProvider: string,
  timestampMs: number,
  cwd: string | null,
  counts: RawTokenCounts & { reasoningTokens: number },
  extra: {
    encodedProjectDir?: string;
    matchedRepoHash?: string;
    requestId?: string;
  } = {},
): SessionUsageEvent {
  return {
    provider: inferProviderFromModel(model, fallbackProvider),
    model,
    modelFamily: extractModelFamilyCategory(model),
    tier: inferTierFromAuthor(model) ?? "tier-2",
    timestampMs,
    cwd,
    ...extra,
    ...counts,
    effectiveQuotaUnits: computeEffectiveQuotaUnits(counts),
    turns: 1,
  };
}

function scanFileWithCursor(
  filePath: string,
  keyPrefix: "claude" | "codex",
  defaultProvider: string,
  cursorStore: UsageCursorStore,
  onLine: (line: string, entry: UsageCursorEntry, stat: Stats) => void,
): { events: SessionUsageEvent[]; bytesRead: number; modified: boolean } {
  const stat = statRegularFile(filePath);
  if (!stat) return { events: [], bytesRead: 0, modified: false };
  const key = buildCursorFileKey(keyPrefix, filePath);
  const { entry, startOffset, unchanged } = getCursorEntry(cursorStore, key, defaultProvider, stat);
  if (unchanged) return { events: entry.events, bytesRead: 0, modified: false };

  const stream = streamNewLines(filePath, stat, startOffset, (line) => onLine(line, entry, stat));
  if (!stream) return { events: entry.events, bytesRead: 0, modified: false };
  entry.inode = stat.ino;
  entry.byteOffset = stream.newByteOffset;
  entry.mtimeMs = stat.mtimeMs;
  if (entry.events.length > MAX_EVENTS) entry.events.splice(0, entry.events.length - MAX_EVENTS);
  return { events: entry.events, bytesRead: stream.bytesRead, modified: true };
}

/** Streaming numeric-only Claude Code adapter with `requestId` multi-block deduplication. */
export function scanClaudeSessionFile(
  filePath: string,
  cursorStore: UsageCursorStore,
  encodedProjectDir?: string,
): { events: SessionUsageEvent[]; bytesRead: number; modified: boolean } {
  let reqIdx: Map<string, number> | null = null;
  return scanFileWithCursor(filePath, "claude", "anthropic", cursorStore, (line, entry, stat) => {
    if (!line.includes('"assistant"') || !line.includes('"usage"')) return;
    let parsed: Record<string, unknown> | null;
    try {
      parsed = asObj(JSON.parse(line));
    } catch {
      return;
    }
    if (parsed?.type !== "assistant") return;
    const msg = asObj(parsed.message);
    const usage = asObj(msg?.usage);
    if (!msg || !usage) return;

    const counts = {
      uncachedInputTokens: posInt(usage.input_tokens),
      cacheWriteTokens: posInt(usage.cache_creation_input_tokens),
      cacheReadTokens: posInt(usage.cache_read_input_tokens),
      outputTokens: posInt(usage.output_tokens),
      reasoningTokens: posInt(usage.reasoning_tokens ?? usage.thinking_tokens ?? 0),
    };
    const sum =
      counts.uncachedInputTokens +
      counts.cacheWriteTokens +
      counts.cacheReadTokens +
      counts.outputTokens +
      counts.reasoningTokens;
    if (sum === 0) return;

    if (!reqIdx) {
      reqIdx = new Map();
      entry.events.forEach((ev, i) => {
        if (ev.requestId) reqIdx?.set(ev.requestId, i);
      });
    }

    const model = nonEmpty(msg.model) ?? "claude/unknown";
    const cwd = nonEmpty(parsed.cwd) ?? entry.cwd ?? null;
    if (cwd) entry.cwd = cwd;
    const timestampMs = parseTimestampMs(parsed.timestamp, stat.mtimeMs);
    const requestId = nonEmpty(parsed.requestId) ?? nonEmpty(msg.id);

    if (requestId) {
      const idx = reqIdx.get(requestId);
      const seen = recordSeenRequestId(entry.seenRequestIds, requestId);
      if (idx !== undefined && entry.events[idx]) {
        const ev = entry.events[idx];
        ev.uncachedInputTokens = Math.max(ev.uncachedInputTokens, counts.uncachedInputTokens);
        ev.cacheWriteTokens = Math.max(ev.cacheWriteTokens, counts.cacheWriteTokens);
        ev.cacheReadTokens = Math.max(ev.cacheReadTokens, counts.cacheReadTokens);
        ev.outputTokens = Math.max(ev.outputTokens, counts.outputTokens);
        ev.reasoningTokens = Math.max(ev.reasoningTokens, counts.reasoningTokens);
        ev.effectiveQuotaUnits = computeEffectiveQuotaUnits(ev);
        ev.timestampMs = Math.max(ev.timestampMs, timestampMs);
        if (!ev.cwd && cwd) ev.cwd = cwd;
        if (!ev.matchedRepoHash && entry.matchedRepoHash) {
          ev.matchedRepoHash = entry.matchedRepoHash;
        }
        return;
      }
      if (seen) return;
    }

    entry.events.push(
      makeUsageEvent(model, "anthropic", timestampMs, cwd, counts, {
        encodedProjectDir,
        requestId,
        ...(entry.matchedRepoHash ? { matchedRepoHash: entry.matchedRepoHash } : {}),
      }),
    );
    if (requestId) reqIdx.set(requestId, entry.events.length - 1);
  });
}

const codexFields = (src: Record<string, unknown>): CodexCumulativeTotals => ({
  inputTokens: posInt(src.input_tokens),
  cachedInputTokens: posInt(src.cached_input_tokens),
  outputTokens: posInt(src.output_tokens),
  reasoningTokens: posInt(src.reasoning_output_tokens ?? src.reasoning_tokens ?? 0),
});

/** Streaming numeric-only Codex CLI adapter binding `cwd` from `session_meta` and `token_count` deltas. */
export function scanCodexSessionFile(
  filePath: string,
  cursorStore: UsageCursorStore,
): { events: SessionUsageEvent[]; bytesRead: number; modified: boolean } {
  return scanFileWithCursor(filePath, "codex", "openai", cursorStore, (line, entry, stat) => {
    const interesting =
      line.includes('"session_meta"') ||
      line.includes('"turn_context"') ||
      line.includes('"token_count"');
    if (!interesting) return;
    let parsed: Record<string, unknown> | null;
    try {
      parsed = asObj(JSON.parse(line));
    } catch {
      return;
    }
    const payload = asObj(parsed?.payload);
    if (!parsed || !payload) return;

    if (parsed.type === "session_meta" || parsed.type === "turn_context") {
      const nextCwd = nonEmpty(payload.cwd);
      if (nextCwd) {
        entry.cwd = nextCwd;
        entry.repoMatched = undefined;
        entry.matchedRepoHash = undefined;
      }
      entry.model = nonEmpty(payload.model) ?? entry.model;
      return;
    }
    if (parsed.type !== "event_msg" || payload.type !== "token_count") return;

    const info = asObj(payload.info);
    entry.model = nonEmpty(info?.model) ?? nonEmpty(payload.model) ?? entry.model;
    const totalObj = asObj(info?.total_token_usage);
    const lastObj = asObj(info?.last_token_usage);
    const flat =
      typeof payload.input_tokens === "number" || typeof payload.output_tokens === "number";
    const directObj = asObj(payload.usage) ?? (flat ? payload : null);

    let d: CodexCumulativeTotals;
    if (totalObj) {
      const c = codexFields(totalObj);
      const p = entry.codexPrevTotals ?? {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      };
      const keys = ["inputTokens", "cachedInputTokens", "outputTokens", "reasoningTokens"] as const;
      d = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 };
      const next = { ...p };
      for (const k of keys) {
        d[k] = Math.max(0, c[k] - p[k]);
        next[k] = Math.max(p[k], c[k]);
      }
      entry.codexPrevTotals = next;
    } else if (lastObj || directObj) {
      d = codexFields((lastObj ?? directObj) as Record<string, unknown>);
    } else {
      return;
    }

    if (d.inputTokens + d.cachedInputTokens + d.outputTokens + d.reasoningTokens === 0) return;
    entry.events.push(
      makeUsageEvent(
        entry.model || "openai/codex",
        "openai",
        parseTimestampMs(parsed.timestamp, stat.mtimeMs),
        entry.cwd ?? null,
        {
          uncachedInputTokens: Math.max(0, d.inputTokens - d.cachedInputTokens),
          cacheWriteTokens: 0,
          cacheReadTokens: d.cachedInputTokens,
          outputTokens: d.outputTokens,
          reasoningTokens: d.reasoningTokens,
        },
        entry.matchedRepoHash ? { matchedRepoHash: entry.matchedRepoHash } : {},
      ),
    );
  });
}

export const getDefaultClaudeProjectsDir = (): string => join(homedir(), ".claude", "projects");

export function getDefaultCodexSessionsDir(): string {
  const codexHome = process.env.CODEX_HOME?.trim();
  return codexHome ? join(codexHome, "sessions") : join(homedir(), ".codex", "sessions");
}

function walkJsonlFiles(dir: string, maxDepth: number, depth = 0): string[] {
  if (depth > maxDepth) return [];
  const out: string[] = [];
  for (const e of readSafeDir(dir)) {
    if (e.isSymbolicLink()) continue;
    const p = join(dir, e.name);
    if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
    else if (e.isDirectory()) out.push(...walkJsonlFiles(p, maxDepth, depth + 1));
  }
  return out;
}

/** Single-pass streaming scan of configured Claude Code and Codex CLI JSONL dirs (0 writes). */
export function scanAllSessionSources(options: SessionScanOptions = {}): SessionScanResult {
  const claudeDir = options.claudeProjectsDir ?? getDefaultClaudeProjectsDir();
  const codexDir = options.codexSessionsDir ?? getDefaultCodexSessionsDir();
  const cursorStore = options.cursorStore ?? createEmptyUsageCursorStore();
  const events: SessionUsageEvent[] = [];
  const seenRequestIdx = new Map<string, number>();
  let filesScanned = 0;
  let bytesRead = 0;
  let cursorsModified = false;

  const collect = (res: { events: SessionUsageEvent[]; bytesRead: number; modified: boolean }) => {
    filesScanned += 1;
    bytesRead += res.bytesRead;
    if (res.modified) cursorsModified = true;
    for (const ev of res.events) {
      if (ev.requestId) {
        const existingIdx = seenRequestIdx.get(ev.requestId);
        if (existingIdx !== undefined && events[existingIdx]) {
          const target = events[existingIdx];
          target.uncachedInputTokens = Math.max(target.uncachedInputTokens, ev.uncachedInputTokens);
          target.cacheWriteTokens = Math.max(target.cacheWriteTokens, ev.cacheWriteTokens);
          target.cacheReadTokens = Math.max(target.cacheReadTokens, ev.cacheReadTokens);
          target.outputTokens = Math.max(target.outputTokens, ev.outputTokens);
          target.reasoningTokens = Math.max(target.reasoningTokens, ev.reasoningTokens);
          target.effectiveQuotaUnits = computeEffectiveQuotaUnits(target);
          target.timestampMs = Math.max(target.timestampMs, ev.timestampMs);
          if (!target.cwd && ev.cwd) target.cwd = ev.cwd;
          if (!target.encodedProjectDir && ev.encodedProjectDir) {
            target.encodedProjectDir = ev.encodedProjectDir;
          }
          if (!target.matchedRepoHash && ev.matchedRepoHash) {
            target.matchedRepoHash = ev.matchedRepoHash;
          }
          continue;
        }
        seenRequestIdx.set(ev.requestId, events.length);
      }
      events.push({ ...ev });
    }
  };
  const claudeFiles: string[] = [];
  if (options.attribution) {
    const isWin = process.platform === "win32";
    const targets = options.attribution.encodedClaudeDirs.map((c) => (isWin ? c.toLowerCase() : c));
    for (const e of readSafeDir(claudeDir)) {
      if (e.isSymbolicLink() || !e.isDirectory()) continue;
      const name = isWin ? e.name.toLowerCase() : e.name;
      if (!targets.some((c) => name === c || name.startsWith(`${c}-`))) continue;
      claudeFiles.push(...walkJsonlFiles(join(claudeDir, e.name), 0));
    }
  } else {
    claudeFiles.push(...walkJsonlFiles(claudeDir, 1));
  }
  for (const fp of claudeFiles) {
    const parent = dirname(fp);
    const enc = parent !== claudeDir ? basename(parent) : undefined;
    collect(scanClaudeSessionFile(fp, cursorStore, enc));
  }
  for (const fp of walkJsonlFiles(codexDir, MAX_WALK_DEPTH)) {
    collect(scanCodexSessionFile(fp, cursorStore));
  }
  return { events, filesScanned, bytesRead, cursorStore, cursorsModified };
}
