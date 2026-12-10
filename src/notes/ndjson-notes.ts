import { execGitSafe } from "../git/git-safe.js";
import { SplitScopeError } from "../utils/ntfs-io.js";

export const LOGNEXUS_NOTES_REF = "refs/notes/lognexus";
export const REVIEWS_NOTES_REF = "refs/notes/lognexus-reviews";

export interface ParsedNotesResult<T = Record<string, unknown>> {
  records: T[];
  malformedLines: string[];
  isLegacyMultiline: boolean;
}

export interface ParseNoteRecordsOptions {
  strict?: boolean;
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
  const sha = execGitSafe(["rev-parse", "--verify", `${commitRef}^{commit}`], { cwd }).stdout;
  const shown = execGitSafe(["notes", `--ref=${notesRef}`, "show", sha], {
    cwd,
    allowNonZero: true,
  });
  if (shown.exitCode !== 0) {
    return { records: [], malformedLines: [], isLegacyMultiline: false };
  }
  return parseNoteRecords<T>(shown.stdout, options);
}

function globPatternToCaseInsensitiveRegex(pattern: string): RegExp {
  let re = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern.charAt(i);
    if (ch === "*") {
      re += ".*";
    } else if (ch === "?") {
      re += ".";
    } else if (ch === "[") {
      const closeIdx = pattern.indexOf("]", i + 1);
      if (closeIdx > i + 1) {
        const inner = pattern.slice(i + 1, closeIdx);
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
