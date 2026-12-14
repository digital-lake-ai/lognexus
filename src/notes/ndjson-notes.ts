import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import {
  execGitBatchCatFile,
  execGitSafe,
  resolveGitWorkspace,
  validateSafeObjectId,
} from "../git/git-safe.js";
import { rejectNotesReference, validateGitReference } from "../git/safe.js";
import {
  atomicWriteText,
  SplitScopeError,
  withScopeLock,
  withScopeLockSync,
} from "../utils/ntfs-io.js";

const BOUNDED_PARENT_TRAVERSAL_SUFFIX_RE = /^(.+?)((?:[~^][0-9]{0,4}){1,4})$/;

function hasControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function validateNotesRefInput(notesRef: string): string {
  const trimmed = notesRef.trim();
  if (!trimmed || hasControlChars(notesRef) || trimmed.startsWith("-")) {
    throw new SplitScopeError("INVALID_CLI_ARGS", `Unsafe Git notes ref "${notesRef}".`);
  }
  try {
    return validateGitReference(trimmed);
  } catch (err: unknown) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      err instanceof Error ? err.message : `Invalid notes ref "${notesRef}".`,
    );
  }
}

function validateRemoteInput(remote: string): string {
  const trimmed = remote.trim();
  if (!trimmed || hasControlChars(remote) || trimmed.startsWith("-")) {
    throw new SplitScopeError("INVALID_CLI_ARGS", `Unsafe Git remote "${remote}".`);
  }
  try {
    return rejectNotesReference(trimmed, "remote");
  } catch (err: unknown) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      err instanceof Error ? err.message : `Invalid remote "${remote}".`,
    );
  }
}

function validateCommitishInput(commitRef: string, field = "commitRef"): string {
  const trimmed = commitRef.trim();
  if (!trimmed || hasControlChars(commitRef) || trimmed.startsWith("-") || /\s/.test(trimmed)) {
    throw new SplitScopeError("INVALID_CLI_ARGS", `Unsafe Git ${field} "${commitRef}".`);
  }
  const match = BOUNDED_PARENT_TRAVERSAL_SUFFIX_RE.exec(trimmed);
  const basePart = match ? (match[1] ?? "") : trimmed;
  const suffix = match ? (match[2] ?? "") : "";
  if (!basePart || suffix.length > 16) {
    throw new SplitScopeError("INVALID_CLI_ARGS", `Unsafe Git ${field} "${commitRef}".`);
  }
  try {
    const safeBase = rejectNotesReference(basePart, field);
    return `${safeBase}${suffix}`;
  } catch (err: unknown) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      err instanceof Error ? err.message : `Invalid ${field} "${commitRef}".`,
    );
  }
}

export const LOGNEXUS_NOTES_REF = "refs/notes/lognexus";
export const REVIEWS_NOTES_REF = "refs/notes/lognexus-reviews";
const NOTE_NAMES = ["lognexus", "lognexus-reviews"] as const;
type NoteName = (typeof NOTE_NAMES)[number];

export interface ParsedNotesResult<T = Record<string, unknown>> {
  records: T[];
  malformedLines: string[];
  isLegacyMultiline: boolean;
}

export type ParsedNoteRecordsResult<T = Record<string, unknown>> = ParsedNotesResult<T>;

export interface ParseNoteRecordsOptions {
  strict?: boolean;
}

export interface SyncNotesOptions {
  cwd?: string;
  remote?: string;
  push?: boolean;
  normalize?: boolean;
  refs?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export interface SyncNotesResult {
  remoteExists: boolean;
  fetched: string[];
  merged: string[];
  pushed: string[];
  normalizedCount?: number;
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortJsonValue(item));
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const prop = record[key];
      if (prop !== undefined) {
        sorted[key] = sortJsonValue(prop);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Serializes any JSON value into a deterministic single-line canonical UTF-8 string
 * safe under `git notes merge -s cat_sort_uniq`.
 */
export function canonicalizeJson(value: unknown): string {
  const line = JSON.stringify(sortJsonValue(value));
  if (line === undefined || line.includes("\n") || line.includes("\r")) {
    throw new SplitScopeError("NOTES_MALFORMED", "Canonical JSON record must be a single line.");
  }
  return line;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parses Git Notes supporting both NDJSON (1 JSON object per line) and
 * legacy multi-line pretty-printed JSON from `1.6.x` without changing writers.
 */
export function parseNoteRecords<T = Record<string, unknown>>(
  rawNote: string | null,
  options?: ParseNoteRecordsOptions,
): ParsedNotesResult<T> {
  if (rawNote === null || rawNote.trim() === "") {
    return { records: [], malformedLines: [], isLegacyMultiline: false };
  }

  const lines = rawNote
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const ndjsonParsed: T[] = [];
  let allLinesValid = true;
  for (const line of lines) {
    try {
      const obj: unknown = JSON.parse(line);
      if (!isPlainRecord(obj)) {
        allLinesValid = false;
        break;
      }
      ndjsonParsed.push(obj as T);
    } catch {
      allLinesValid = false;
      break;
    }
  }
  if (allLinesValid) {
    return { records: ndjsonParsed, malformedLines: [], isLegacyMultiline: false };
  }

  try {
    const whole: unknown = JSON.parse(rawNote.trim());
    if (isPlainRecord(whole)) {
      return { records: [whole as T], malformedLines: [], isLegacyMultiline: true };
    }
  } catch {
    // Mixed or partially malformed NDJSON: collect valid records alongside malformed lines.
  }

  const records: T[] = [];
  const malformedLines: string[] = [];
  for (const line of lines) {
    try {
      const obj: unknown = JSON.parse(line);
      if (isPlainRecord(obj)) {
        records.push(obj as T);
      } else {
        malformedLines.push(line);
      }
    } catch {
      malformedLines.push(line);
    }
  }

  if (options?.strict === true && malformedLines.length > 0) {
    throw new SplitScopeError(
      "NOTES_MALFORMED",
      `Encountered ${malformedLines.length} malformed note line(s).`,
    );
  }

  return { records, malformedLines, isLegacyMultiline: false };
}

/** Reads and parses all records attached to a commit under `notesRef`. */
export function readCommitNotes<T = Record<string, unknown>>(
  cwd: string,
  commitRef: string,
  notesRef: string = LOGNEXUS_NOTES_REF,
  options?: ParseNoteRecordsOptions,
): ParsedNotesResult<T> {
  const safeCommitRef = validateCommitishInput(commitRef);
  const safeNotesRef = validateNotesRefInput(notesRef);
  const sha = execGitSafe(["rev-parse", "--verify", `${safeCommitRef}^{commit}`], { cwd }).stdout;
  const shown = execGitSafe(["notes", `--ref=${safeNotesRef}`, "show", sha], {
    cwd,
    allowNonZero: true,
  });
  if (shown.exitCode !== 0) {
    return { records: [], malformedLines: [], isLegacyMultiline: false };
  }
  return parseNoteRecords<T>(shown.stdout, options);
}

/**
 * Reads and parses all records attached to a batch of commit SHAs under `notesRef`
 * using 1 `git notes list` call and 1 `execGitBatchCatFile` call (`O(1)` git spawns).
 */
export function readCommitNotesBatch<T = Record<string, unknown>>(
  cwd: string,
  commitShas: readonly string[],
  notesRef: string = LOGNEXUS_NOTES_REF,
  options?: ParseNoteRecordsOptions,
): Map<string, ParsedNoteRecordsResult<T>> {
  const safeNotesRef = validateNotesRefInput(notesRef);
  const result = new Map<string, ParsedNoteRecordsResult<T>>();
  if (commitShas.length === 0) return result;

  const requestedKeysByLower = new Map<string, string[]>();
  for (const rawSha of commitShas) {
    const safeSha = validateSafeObjectId(rawSha);
    const lower = safeSha.toLowerCase();
    const bucket = requestedKeysByLower.get(lower);
    if (bucket) {
      if (!bucket.includes(safeSha)) bucket.push(safeSha);
    } else {
      requestedKeysByLower.set(lower, [safeSha]);
    }
    result.set(safeSha, { records: [], malformedLines: [], isLegacyMultiline: false });
  }

  const listed = execGitSafe(["notes", `--ref=${safeNotesRef}`, "list"], {
    cwd,
    allowNonZero: true,
  });
  if (listed.exitCode !== 0 || !listed.stdout) {
    return result;
  }

  const blobByLowerCommit = new Map<string, string>();
  for (const line of listed.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const blobSha = parts[0];
    const annotatedSha = parts[1];
    if (!blobSha || !annotatedSha) continue;
    const lowerCommit = annotatedSha.toLowerCase();
    if (requestedKeysByLower.has(lowerCommit)) {
      blobByLowerCommit.set(lowerCommit, blobSha);
    }
  }

  if (blobByLowerCommit.size === 0) {
    return result;
  }

  const blobs = execGitBatchCatFile(Array.from(new Set(blobByLowerCommit.values())), { cwd });
  for (const [lowerCommit, blobSha] of blobByLowerCommit.entries()) {
    const rawBuf = blobs.get(blobSha);
    const rawNote = rawBuf ? rawBuf.toString("utf8") : null;
    const parsed = parseNoteRecords<T>(rawNote, options);
    for (const key of requestedKeysByLower.get(lowerCommit) ?? []) {
      result.set(key, parsed);
    }
  }

  return result;
}

/** Converts a glob pattern to a case-insensitive RegExp while collapsing consecutive `*` wildcards (CWE-1333). */
export function globPatternToCaseInsensitiveRegex(pattern: string): RegExp {
  const collapsed = pattern.replace(/\*+/g, "*");
  let re = "^";
  for (let i = 0; i < collapsed.length; i += 1) {
    const ch = collapsed.charAt(i);
    if (ch === "*") {
      re += ".*";
    } else if (ch === "?") {
      re += ".";
    } else if (ch === "[") {
      const closeIdx = collapsed.indexOf("]", i + 1);
      if (closeIdx > i + 1) {
        const inner = collapsed.slice(i + 1, closeIdx);
        re += inner.startsWith("!") ? `[^${inner.slice(1)}]` : `[${inner}]`;
        i = closeIdx;
      } else {
        re += "\\[";
      }
    } else {
      re += "+^$()|{}!.\\".includes(ch) ? `\\${ch}` : ch;
    }
  }
  return new RegExp(`${re}$`, "i");
}

function overlapsReviewsViaWildmatchPrefix(pattern: string): boolean {
  const metaMatch = /[*?[\\]/.exec(pattern);
  if (!metaMatch) return false;
  const literalPrefix = pattern.slice(0, metaMatch.index).toLowerCase();
  return (
    REVIEWS_NOTES_REF.toLowerCase().startsWith(literalPrefix) ||
    "lognexus-reviews".startsWith(literalPrefix)
  );
}

/**
 * Rejects git config `notes.rewriteRef` or `GIT_NOTES_REWRITE_REF` globs/wildmatch
 * covering `refs/notes/lognexus-reviews`.
 */
export function assertReviewsNotRewritable(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const patterns: string[] = [];
  const cfg = execGitSafe(["config", "--get-all", "notes.rewriteRef"], {
    cwd,
    allowNonZero: true,
  });
  if (cfg.exitCode === 0 && cfg.stdout) {
    for (const line of cfg.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) patterns.push(trimmed);
    }
  }
  const envVal = env.GIT_NOTES_REWRITE_REF ?? "";
  for (const part of envVal.split(/[:;\r\n]+/)) {
    const trimmed = part.trim();
    if (trimmed) patterns.push(trimmed);
  }

  for (const rawPat of patterns) {
    const re = globPatternToCaseInsensitiveRegex(rawPat);
    if (
      re.test(REVIEWS_NOTES_REF) ||
      re.test("lognexus-reviews") ||
      overlapsReviewsViaWildmatchPrefix(rawPat)
    ) {
      throw new SplitScopeError(
        "NOTES_SYNC_FAILED",
        `Unsafe notes rewrite pattern "${rawPat}" covers ${REVIEWS_NOTES_REF}.`,
      );
    }
  }
}

/** Atomically appends a canonical single-line NDJSON record to `notesRef` (`LOGNEXUS_NOTES_REF` or `REVIEWS_NOTES_REF`). */
export async function appendCanonicalNote(
  cwd: string,
  commitRef: string,
  record: unknown,
  notesRef: string = LOGNEXUS_NOTES_REF,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const safeCommitRef = validateCommitishInput(commitRef);
  const safeNotesRef = validateNotesRefInput(notesRef);
  const ws = resolveGitWorkspace(cwd);
  assertReviewsNotRewritable(ws.worktreeRoot, env);
  const sha = execGitSafe(["rev-parse", "--verify", `${safeCommitRef}^{commit}`], {
    cwd: ws.worktreeRoot,
  }).stdout;
  const lockPath = path.join(ws.gitCommonDir, "lognexus", "notes.lock");
  const newLine = canonicalizeJson(record);

  await withScopeLock(lockPath, "notes", `append:${safeNotesRef}`, async () => {
    const existing = readCommitNotes<Record<string, unknown>>(ws.worktreeRoot, sha, safeNotesRef);
    if (existing.malformedLines.length > 0) {
      throw new SplitScopeError(
        "NOTES_MALFORMED",
        `Refusing to overwrite ${safeNotesRef} on ${sha.slice(0, 7)}: found ${existing.malformedLines.length} malformed line(s).`,
      );
    }
    const dedup = new Set<string>(existing.records.map((rec) => canonicalizeJson(rec)));
    dedup.add(newLine);
    const tmpFile = path.join(
      ws.gitCommonDir,
      "lognexus",
      `note-${process.pid}-${randomBytes(4).toString("hex")}.ndjson`,
    );
    try {
      await atomicWriteText(tmpFile, `${Array.from(dedup).join("\n")}\n`);
      execGitSafe(["notes", `--ref=${safeNotesRef}`, "add", "-f", "-F", tmpFile, sha], {
        cwd: ws.worktreeRoot,
      });
    } finally {
      await fsp.unlink(tmpFile).catch(() => undefined);
    }
  });

  return sha;
}

function assertNoLegacyMultilineInRefSync(cwd: string, notesRef: string): void {
  const listed = execGitSafe(["notes", `--ref=${notesRef}`, "list"], {
    cwd,
    allowNonZero: true,
  });
  if (listed.exitCode !== 0 || !listed.stdout) return;

  for (const line of listed.stdout.split(/\r?\n/)) {
    const annotatedSha = line.trim().split(/\s+/)[1];
    if (!annotatedSha) continue;
    const shown = execGitSafe(["notes", `--ref=${notesRef}`, "show", annotatedSha], {
      cwd,
      allowNonZero: true,
    });
    if (shown.exitCode !== 0 || !shown.stdout) continue;
    const parsed = parseNoteRecords<Record<string, unknown>>(shown.stdout);
    if (parsed.malformedLines.length > 0) {
      throw new SplitScopeError(
        "NOTES_MALFORMED",
        `Cannot merge ${notesRef} on ${annotatedSha.slice(0, 7)}: found ${parsed.malformedLines.length} malformed line(s).`,
      );
    }
    if (parsed.isLegacyMultiline) {
      throw new SplitScopeError(
        "NOTES_LEGACY_MULTILINE",
        `Legacy multi-line JSON note detected in ${notesRef} on ${annotatedSha.slice(0, 7)}. Re-run with --normalize before cat_sort_uniq merge.`,
      );
    }
  }
}

function normalizeLegacyNotesInRefUnlockedSync(
  ws: ReturnType<typeof resolveGitWorkspace>,
  safeNotesRef: string,
): number {
  const listed = execGitSafe(["notes", `--ref=${safeNotesRef}`, "list"], {
    cwd: ws.worktreeRoot,
    allowNonZero: true,
  });
  if (listed.exitCode !== 0 || !listed.stdout) return 0;

  let rewritten = 0;
  const scratchDir = path.join(ws.gitCommonDir, "lognexus");
  fs.mkdirSync(scratchDir, { recursive: true });

  for (const line of listed.stdout.split(/\r?\n/)) {
    const annotatedSha = line.trim().split(/\s+/)[1];
    if (!annotatedSha) continue;
    const shown = execGitSafe(["notes", `--ref=${safeNotesRef}`, "show", annotatedSha], {
      cwd: ws.worktreeRoot,
      allowNonZero: true,
    });
    if (shown.exitCode !== 0 || !shown.stdout) continue;
    const parsed = parseNoteRecords<Record<string, unknown>>(shown.stdout);
    if (parsed.malformedLines.length > 0) {
      throw new SplitScopeError(
        "NOTES_MALFORMED",
        `Cannot normalize ${safeNotesRef} on ${annotatedSha.slice(0, 7)}: found ${parsed.malformedLines.length} malformed line(s).`,
      );
    }
    if (parsed.records.length === 0) continue;
    const canonicalContent = `${parsed.records.map((r) => canonicalizeJson(r)).join("\n")}\n`;
    const currentLf = `${shown.stdout.replace(/\r\n/g, "\n").trim()}\n`;
    if (currentLf === canonicalContent) continue;

    const tmpFile = path.join(
      scratchDir,
      `norm-${process.pid}-${randomBytes(4).toString("hex")}.ndjson`,
    );
    try {
      fs.writeFileSync(tmpFile, canonicalContent, { encoding: "utf8", mode: 0o600 });
      execGitSafe(["notes", `--ref=${safeNotesRef}`, "add", "-f", "-F", tmpFile, annotatedSha], {
        cwd: ws.worktreeRoot,
      });
      rewritten += 1;
    } finally {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // Ignore cleanup failure on missing temp file.
      }
    }
  }
  return rewritten;
}

/** Normalizes legacy multi-line JSON notes into single-line canonical NDJSON before `cat_sort_uniq` merge. */
export function normalizeLegacyNotesInRefSync(cwd: string, notesRef: string): number {
  const safeNotesRef = validateNotesRefInput(notesRef);
  const ws = resolveGitWorkspace(cwd);
  const lockPath = path.join(ws.gitCommonDir, "lognexus", "notes.lock");
  return withScopeLockSync(lockPath, "notes", `normalize:${safeNotesRef}`, () =>
    normalizeLegacyNotesInRefUnlockedSync(ws, safeNotesRef),
  );
}

function resolveSelectedNoteNames(refs?: readonly string[]): NoteName[] {
  if (!refs || refs.length === 0) return [...NOTE_NAMES];
  const selected: NoteName[] = [];
  for (const ref of refs) {
    if (ref === LOGNEXUS_NOTES_REF || ref === "lognexus") {
      if (!selected.includes("lognexus")) selected.push("lognexus");
    } else if (ref === REVIEWS_NOTES_REF || ref === "lognexus-reviews") {
      if (!selected.includes("lognexus-reviews")) selected.push("lognexus-reviews");
    } else {
      throw new SplitScopeError("INVALID_CLI_ARGS", `Unsupported LogNexus notes ref "${ref}".`);
    }
  }
  return selected;
}

function configureNotesSyncUnlocked(
  ws: ReturnType<typeof resolveGitWorkspace>,
  safeRemote: string,
  env: NodeJS.ProcessEnv,
  options?: { normalize?: boolean },
): number {
  assertReviewsNotRewritable(ws.worktreeRoot, env);
  let normalizedCount = 0;
  if (options?.normalize) {
    normalizedCount = normalizeLegacyNotesInRefUnlockedSync(ws, LOGNEXUS_NOTES_REF);
  }

  for (const name of NOTE_NAMES) {
    execGitSafe(["config", `notes.${name}.mergeStrategy`, "cat_sort_uniq"], {
      cwd: ws.worktreeRoot,
    });
  }

  const hasRemote =
    execGitSafe(["remote", "get-url", safeRemote], {
      cwd: ws.worktreeRoot,
      allowNonZero: true,
    }).exitCode === 0;
  if (hasRemote) {
    for (const name of NOTE_NAMES) {
      const refspec = `+refs/notes/${name}:refs/notes/remotes/${safeRemote}/${name}`;
      execGitSafe(
        [
          "config",
          "--replace-all",
          `remote.${safeRemote}.fetch`,
          refspec,
          `^\\+?refs/notes/${name}:`,
        ],
        { cwd: ws.worktreeRoot },
      );
    }
  }
  return normalizedCount;
}

/** Configures idempotent `cat_sort_uniq` note merge rules and enforces `notes.rewriteRef` safety. */
export function configureNotesSync(
  cwd: string,
  remote = "origin",
  env: NodeJS.ProcessEnv = process.env,
  options?: { normalize?: boolean },
): number {
  const safeRemote = validateRemoteInput(remote);
  const ws = resolveGitWorkspace(cwd);
  const lockPath = path.join(ws.gitCommonDir, "lognexus", "notes.lock");
  return withScopeLockSync(lockPath, "notes", `configure:${safeRemote}`, () =>
    configureNotesSyncUnlocked(ws, safeRemote, env, options),
  );
}

function listRemoteExistingNotes(cwd: string, safeRemote: string): Set<string> {
  const res = execGitSafe(
    ["ls-remote", "--refs", safeRemote, LOGNEXUS_NOTES_REF, REVIEWS_NOTES_REF],
    {
      cwd,
      allowNonZero: true,
    },
  );
  if (res.exitCode !== 0) {
    throw new SplitScopeError(
      "NOTES_SYNC_FAILED",
      `ls-remote failed for "${safeRemote}": ${res.stderr}`,
    );
  }
  const found = new Set<string>();
  for (const line of res.stdout.split(/\r?\n/)) {
    const refName = line.trim().split(/\s+/)[1];
    if (refName === LOGNEXUS_NOTES_REF) found.add("lognexus");
    if (refName === REVIEWS_NOTES_REF) found.add("lognexus-reviews");
  }
  return found;
}

function fetchAndMergeRemoteNotes(
  ws: ReturnType<typeof resolveGitWorkspace>,
  safeRemote: string,
  selectedNames: readonly NoteName[],
  normalize: boolean,
): { fetched: string[]; merged: string[]; normalizedCount: number } {
  const remotePresent = listRemoteExistingNotes(ws.worktreeRoot, safeRemote);
  const fetched: string[] = [];
  const merged: string[] = [];
  let normalizedCount = 0;

  for (const name of selectedNames) {
    if (!remotePresent.has(name)) continue;
    const targetRef = `refs/notes/${name}`;
    const remoteTrackingRef = `refs/notes/remotes/${safeRemote}/${name}`;
    execGitSafe(["fetch", "--no-tags", safeRemote, `+${targetRef}:${remoteTrackingRef}`], {
      cwd: ws.worktreeRoot,
    });
    fetched.push(targetRef);
    const verified = execGitSafe(["show-ref", "--verify", "--quiet", remoteTrackingRef], {
      cwd: ws.worktreeRoot,
      allowNonZero: true,
    });
    if (verified.exitCode === 0) {
      // R2-m1 pre-merge guard: inspect local and remote blobs before `cat_sort_uniq`.
      if (name === "lognexus" && normalize) {
        normalizedCount += normalizeLegacyNotesInRefUnlockedSync(ws, LOGNEXUS_NOTES_REF);
        normalizedCount += normalizeLegacyNotesInRefUnlockedSync(ws, remoteTrackingRef);
      } else {
        assertNoLegacyMultilineInRefSync(ws.worktreeRoot, targetRef);
        assertNoLegacyMultilineInRefSync(ws.worktreeRoot, remoteTrackingRef);
      }
      execGitSafe(["notes", `--ref=${name}`, "merge", "-s", "cat_sort_uniq", remoteTrackingRef], {
        cwd: ws.worktreeRoot,
      });
      merged.push(targetRef);
    }
  }
  return { fetched, merged, normalizedCount };
}

function listLocalExistingNoteRefs(cwd: string, selectedNames: readonly NoteName[]): string[] {
  const existing: string[] = [];
  for (const name of selectedNames) {
    const ref = `refs/notes/${name}`;
    if (
      execGitSafe(["show-ref", "--verify", "--quiet", ref], { cwd, allowNonZero: true })
        .exitCode === 0
    ) {
      existing.push(ref);
    }
  }
  return existing;
}

/**
 * Safely fetches, merges (`cat_sort_uniq`), and pushes LogNexus notes with mandatory
 * `R2-m1` pre-merge legacy multi-line detection (`--normalize` required to rewrite legacy JSON).
 */
export function syncNotes(options: SyncNotesOptions = {}): SyncNotesResult {
  const ws = resolveGitWorkspace(options.cwd);
  const safeRemote = validateRemoteInput(options.remote ?? "origin");
  const shouldPush = options.push !== false;
  const normalize = options.normalize === true;
  const selectedNames = resolveSelectedNoteNames(options.refs);
  const env = options.env ?? process.env;

  assertReviewsNotRewritable(ws.worktreeRoot, env);

  const lockPath = path.join(ws.gitCommonDir, "lognexus", "notes.lock");
  return withScopeLockSync(lockPath, "notes", `sync:${safeRemote}`, () => {
    if (
      execGitSafe(["remote", "get-url", safeRemote], {
        cwd: ws.worktreeRoot,
        allowNonZero: true,
      }).exitCode !== 0
    ) {
      if (selectedNames.includes("lognexus")) {
        if (normalize) {
          const normalizedCount = normalizeLegacyNotesInRefUnlockedSync(ws, LOGNEXUS_NOTES_REF);
          return { remoteExists: false, fetched: [], merged: [], pushed: [], normalizedCount };
        }
        assertNoLegacyMultilineInRefSync(ws.worktreeRoot, LOGNEXUS_NOTES_REF);
      }
      if (selectedNames.includes("lognexus-reviews")) {
        assertNoLegacyMultilineInRefSync(ws.worktreeRoot, REVIEWS_NOTES_REF);
      }
      return { remoteExists: false, fetched: [], merged: [], pushed: [], normalizedCount: 0 };
    }

    // R2-m1 pre-mutation guard: reject legacy multi-line notes before modifying git config.
    if (selectedNames.includes("lognexus") && !normalize) {
      assertNoLegacyMultilineInRefSync(ws.worktreeRoot, LOGNEXUS_NOTES_REF);
    }
    if (selectedNames.includes("lognexus-reviews")) {
      assertNoLegacyMultilineInRefSync(ws.worktreeRoot, REVIEWS_NOTES_REF);
    }

    let normalizedCount = configureNotesSyncUnlocked(ws, safeRemote, env, { normalize });
    const initial = fetchAndMergeRemoteNotes(ws, safeRemote, selectedNames, normalize);
    const fetched = [...initial.fetched];
    const merged = [...initial.merged];
    normalizedCount += initial.normalizedCount;

    if (!shouldPush) {
      return { remoteExists: true, fetched, merged, pushed: [], normalizedCount };
    }

    const localRefs = listLocalExistingNoteRefs(ws.worktreeRoot, selectedNames);
    if (localRefs.length === 0) {
      return { remoteExists: true, fetched, merged, pushed: [], normalizedCount };
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const pushRes = execGitSafe(["push", safeRemote, ...localRefs], {
        cwd: ws.worktreeRoot,
        allowNonZero: true,
      });
      if (pushRes.exitCode === 0) {
        return { remoteExists: true, fetched, merged, pushed: localRefs, normalizedCount };
      }
      if (attempt === 2) {
        throw new SplitScopeError(
          "NOTES_SYNC_FAILED",
          `Failed to push notes to "${safeRemote}": ${pushRes.stderr}`,
        );
      }
      const retrySync = fetchAndMergeRemoteNotes(ws, safeRemote, selectedNames, normalize);
      normalizedCount += retrySync.normalizedCount;
      for (const ref of retrySync.fetched) if (!fetched.includes(ref)) fetched.push(ref);
      for (const ref of retrySync.merged) if (!merged.includes(ref)) merged.push(ref);
    }

    return { remoteExists: true, fetched, merged, pushed: [], normalizedCount };
  });
}
