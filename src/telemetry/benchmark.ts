import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import {
  buildAnonymousDiagnosticPayload,
  getTelemetryPath,
  isTelemetryActive,
  loadTelemetry,
  type ScopedTelemetryFilter,
  saveTelemetry,
  syncSessionUsage,
  syncTelemetryFromGitNotes,
  toIsoWeekKey,
} from "./collector.js";
import { inferTierFromAuthor } from "./detector.js";
import { resolveConfinedOutputPath } from "./report.js";
import {
  type AnonymousDiagnosticPayload,
  AnonymousDiagnosticPayloadSchema,
  COHORT_MEDIANS_DEFAULT,
  COHORT_TOTALS_DEFAULT,
  type CohortBenchmark,
  CohortBenchmarkSchema,
  type CohortDelta,
  type CohortWatermark,
  CohortWatermarkSchema,
  type SiteCohortMetrics,
  SiteCohortMetricsSchema,
  type SubscriptionTelemetryBlock,
  type WeeklyTelemetryBucket,
} from "./schema.js";

const URL_SCHEMES = ["http", "https", "ftp", "ssh", "git"];

const HOME_ROOT_MARKERS = ["/Users/", "/home/", "/etc/", "/root/", "/var/"];

/** Character codes for the drive-path scan: `:`, `/` and `\`. */
const COLON_CODE = 58;
const SLASH_CODE = 47;
const BACKSLASH_CODE = 92;

const TOKEN_SEPARATORS = new Set([
  " ",
  "\t",
  "\n",
  "\r",
  '"',
  "'",
  ",",
  "{",
  "}",
  "[",
  "]",
  "(",
  ")",
]);

const MIN_FORBIDDEN_TOKEN_LENGTH = 3;

/**
 * Leaf values whose vocabulary is fixed by the schema, so they can never carry a repository
 * name. Property *keys* are never inspected — only the values listed here are skipped.
 */
const TRUSTED_LEAF_PATHS = new Set([
  "schemaVersion",
  "consent.policyVersion",
  "consent.acceptedAt",
  "consent.declinedAt",
  "environment.os",
  "environment.nodeVersion",
  "environment.lognexusVersion",
  "generatedAt",
  "dispatchedAt",
]);

/** Fixed prefixes that make a `modelBreakdown` family a known vocabulary entry. */
const CANONICAL_MODEL_FAMILIES = [
  "gemini/",
  "claude/",
  "deepseek/",
  "openai/",
  "moonshot/",
  "qwen/",
  "xai/",
  "zai/",
];

const UNKNOWN_MODEL_FAMILY = "unknown/other";

const BENCHMARK_SCAN_IGNORED_DIRS = new Set([".git", "node_modules", ".lognexus"]);

const DEFAULT_SNAPSHOT_NAME = "snapshot-v2.json";
const SNAPSHOT_V3_NAME = "snapshot-v3.json";

const FORBIDDEN_EXPORT_FIELDS = ["providerWindowsMachine", "devTelemetry"] as const;

/** Raised when a snapshot would publish a local path, address or private identifier. */
export class ZeroPiiViolationError extends Error {
  constructor(reason: string) {
    super(`Governance violation: zero-PII guarantee breached — ${reason}.`);
    this.name = "ZeroPiiViolationError";
  }
}

/**
 * Confines an exported snapshot to the scanned project.
 *
 * A cohort is built by collecting snapshots from several repositories, and each of them is
 * written by the repository it describes: an exporter that could write anywhere would let a
 * single repository plant data into another project's directory.
 */
function confineSnapshotPath(targetDir: string, outputPath: string): string {
  const resolvedOut = resolveConfinedOutputPath(targetDir, outputPath);
  const resolvedBase = resolve(targetDir);
  if (!existsSync(resolvedBase)) {
    throw new Error(
      `Governance violation: Cannot export a telemetry snapshot from "${resolvedBase}" — the directory does not exist.`,
    );
  }
  return resolvedOut;
}

/**
 * Rejects Windows drive paths, Unix home/system roots, URL literals, email-shaped tokens and
 * any caller-supplied private token (such as the repository name).
 *
 * Every check is a single linear pass over the text — no nested quantifiers and no
 * backtracking — so an adversarial 50k-character payload cannot trigger polynomial ReDoS.
 *
 * The forbidden-token scan is JSON-aware: only untrusted *values* are searched, never property
 * keys and never the fixed schema vocabulary. A payload is written by this project, so its keys
 * (`lognexusVersion`, `docsLinesAdded`) and its enum values (`nodejs`, `source`) are not
 * disclosure — and treating them as such made `telemetry snapshot` abort inside any checkout
 * whose folder happened to be named like a key.
 */
export function assertZeroPiiLeakage(serialized: string, forbiddenTokens: string[] = []): void {
  if (containsDrivePath(serialized)) {
    throw new ZeroPiiViolationError("the payload contains an absolute drive path");
  }

  const lowered = serialized.toLowerCase();

  for (const marker of HOME_ROOT_MARKERS) {
    if (lowered.includes(marker.toLowerCase())) {
      throw new ZeroPiiViolationError("the payload contains an absolute system path");
    }
  }

  assertNoForbiddenExportFields(serialized);

  const schemeSeparator = lowered.indexOf("://");
  if (schemeSeparator !== -1) {
    const prefix = lowered.slice(0, schemeSeparator);
    let schemeStart = prefix.length;
    while (schemeStart > 0 && isSchemeCharacter(prefix.charCodeAt(schemeStart - 1))) {
      schemeStart -= 1;
    }
    const scheme = prefix.slice(schemeStart);
    if (scheme === "" || URL_SCHEMES.includes(scheme)) {
      throw new ZeroPiiViolationError("the payload contains a URL literal");
    }
  }

  const tokens = splitTokens(serialized);
  for (const token of tokens) {
    if (token.includes("@") && looksLikeEmail(token)) {
      throw new ZeroPiiViolationError("the payload contains an email-shaped token");
    }
  }

  const candidates: string[] = [];
  for (const forbidden of forbiddenTokens) {
    const candidate = forbidden.trim().toLowerCase();
    if (candidate.length < MIN_FORBIDDEN_TOKEN_LENGTH) continue;
    candidates.push(candidate);
  }
  if (candidates.length === 0) return;

  const untrusted = collectUntrustedLeafValues(serialized);
  if (untrusted === null) {
    // A payload that is not valid JSON cannot be walked, so fall back to the whole document.
    for (const candidate of candidates) {
      if (lowered.includes(candidate)) {
        throw new ZeroPiiViolationError("the payload mentions a private project identifier");
      }
    }
    return;
  }

  for (const leaf of untrusted) {
    const loweredLeaf = leaf.toLowerCase();
    for (const candidate of candidates) {
      if (loweredLeaf.includes(candidate)) {
        throw new ZeroPiiViolationError("the payload mentions a private project identifier");
      }
    }
  }
}

/**
 * Detects `<letter>:\` or `<letter>:/` only where the drive letter starts a token.
 *
 * A bare `[A-Za-z]:[\\/]` pattern would also match the tail of any scheme literal, so every
 * address in the corpus would be reported as a local path and the real URL check would never
 * fire. The scan is linear: one bounds-checked pass, no backtracking.
 */
function containsDrivePath(value: string): boolean {
  for (let index = 0; index < value.length - 2; index += 1) {
    const code = value.charCodeAt(index);
    const isLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (!isLetter) continue;
    if (value.charCodeAt(index + 1) !== COLON_CODE) continue;

    const separator = value.charCodeAt(index + 2);
    if (separator !== SLASH_CODE && separator !== BACKSLASH_CODE) continue;

    if (index === 0) return true;
    if (isTokenBoundary(value.charCodeAt(index - 1))) return true;
  }
  return false;
}

function isTokenBoundary(code: number): boolean {
  if (code === 32 || code === 9 || code === 10 || code === 13) return true;
  if (code === 34 || code === 39 || code === 96) return true;
  return code === 123 || code === 91 || code === 40 || code === 60 || code === 61 || code === 44;
}

function isSchemeCharacter(code: number): boolean {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 43 ||
    code === 45 ||
    code === 46
  );
}

function splitTokens(value: string): string[] {
  const tokens: string[] = [];
  let current = "";
  for (const character of value) {
    if (TOKEN_SEPARATORS.has(character)) {
      if (current !== "") tokens.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  if (current !== "") tokens.push(current);
  return tokens;
}

function looksLikeEmail(token: string): boolean {
  const at = token.indexOf("@");
  if (at <= 0) return false;

  const domain = token.slice(at + 1);
  if (domain === "") return false;
  if (domain.includes("/") || domain.includes("@")) return false;

  return domain.slice(1).includes(".");
}

/** True when `path` is a fixed schema leaf, matched as whole segments and never as a prefix. */
function isTrustedLeafPath(path: string): boolean {
  if (TRUSTED_LEAF_PATHS.has(path)) return true;

  if (path.startsWith("environment.detectedStacks[")) return true;
  if (path.startsWith("languageBreakdown[") && path.endsWith("].category")) return true;
  if (path.startsWith("modelBreakdown[") && path.endsWith("].tier")) return true;
  if (path.startsWith("modelBreakdown[") && path.endsWith("].usageBuckets.measurementSource")) {
    return true;
  }
  if (path === "subscription.billingMode") return true;
  if (path === "subscription.repoUsage.measurementSource") return true;
  if (path === "subscription.updatedAt") return true;
  if (
    path.startsWith("subscription.providerWindowsRepo[") &&
    (path.endsWith("].provider") ||
      path.endsWith("].rolling5h.measurementSource") ||
      path.endsWith("].rolling7d.measurementSource"))
  ) {
    return true;
  }

  return false;
}

function assertNoForbiddenExportFields(serialized: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    const lowered = serialized.toLowerCase();
    for (const field of FORBIDDEN_EXPORT_FIELDS) {
      if (lowered.includes(field.toLowerCase())) {
        throw new ZeroPiiViolationError(
          `the payload contains forbidden local-only field "${field}"`,
        );
      }
    }
    return;
  }

  const stack: unknown[] = [parsed];
  while (stack.length > 0) {
    const current = stack.pop();
    if (Array.isArray(current)) {
      for (const item of current) {
        if (item !== null && typeof item === "object") stack.push(item);
      }
      continue;
    }
    if (current !== null && typeof current === "object") {
      for (const [key, value] of Object.entries(current as Record<string, unknown>)) {
        const lowerKey = key.toLowerCase();
        for (const field of FORBIDDEN_EXPORT_FIELDS) {
          if (lowerKey.includes(field.toLowerCase())) {
            throw new ZeroPiiViolationError(
              `the payload contains forbidden local-only field "${field}"`,
            );
          }
        }
        if (value !== null && typeof value === "object") {
          stack.push(value);
        }
      }
    }
  }
}

function stripForbiddenExportFields(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenExportFields(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const lowerKey = key.toLowerCase();
      if (FORBIDDEN_EXPORT_FIELDS.some((field) => lowerKey.includes(field.toLowerCase()))) {
        continue;
      }
      out[key] = stripForbiddenExportFields(child);
    }
    return out;
  }
  return value;
}

/** True when a `modelBreakdown` family belongs to the closed, published vocabulary. */
function isCanonicalModelFamily(path: string, value: string): boolean {
  if (!path.startsWith("modelBreakdown[") || !path.endsWith("].family")) return false;

  const loweredValue = value.trim().toLowerCase();
  if (loweredValue === UNKNOWN_MODEL_FAMILY) return true;

  for (const prefix of CANONICAL_MODEL_FAMILIES) {
    if (loweredValue.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Walks a JSON document and returns every leaf string whose content could disclose a private
 * identifier, or `null` when the input is not valid JSON.
 *
 * Keys are skipped by construction: only values are collected. The walk is a single scan in
 * array order with an explicit stack, so a deeply nested adversarial document cannot overflow
 * the call stack and no check backtracks.
 */
function collectUntrustedLeafValues(serialized: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    return null;
  }

  const leaves: string[] = [];
  const stack: Array<{ value: unknown; path: string }> = [{ value: parsed, path: "" }];

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;
    const { value, path } = frame;

    if (typeof value === "string") {
      if (isTrustedLeafPath(path)) continue;
      if (isCanonicalModelFamily(path, value)) continue;
      leaves.push(value);
      continue;
    }

    if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index -= 1) {
        stack.push({ value: value[index], path: `${path}[${index}]` });
      }
      continue;
    }

    if (value !== null && typeof value === "object") {
      const entries = Object.entries(value as Record<string, unknown>);
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const [key, child] = entries[index];
        stack.push({ value: child, path: path === "" ? key : `${path}.${key}` });
      }
    }
  }

  return leaves;
}

/**
 * Records the anonymous project id without touching the metrics.
 *
 * Persisting the whole store here would write a full local recording behind the operator's
 * back; only the random UUID is durably relevant to snapshot export.
 */
function saveTelemetryIdentity(targetDir: string, anonymousProjectId: string): void {
  const store = loadTelemetry(targetDir);
  if (store.anonymousProjectId === anonymousProjectId) return;

  store.anonymousProjectId = anonymousProjectId;
  saveTelemetry(store, targetDir);
}

export interface ExportTelemetrySnapshotOptions extends ScopedTelemetryFilter {
  schemaVersion?: "2.0.0" | "3.0.0";
  includeSubscription?: boolean;
  subscription?: SubscriptionTelemetryBlock;
  claudeProjectsDir?: string;
  codexSessionsDir?: string;
  nowMs?: number;
}

/**
 * Writes a validated, zero-PII diagnostic snapshot of the scanned history.
 *
 * Supports backwards-compatible `snapshot-v2.json` and additive `snapshot-v3.json`
 * (including `subscription` when present while ALWAYS stripping `providerWindowsMachine`
 * and `devTelemetry` before serializing).
 */
export function exportTelemetrySnapshot(
  targetDir: string = process.cwd(),
  outputPath?: string,
  filter?: ExportTelemetrySnapshotOptions,
): { filePath: string; payload: AnonymousDiagnosticPayload } {
  const store = syncTelemetryFromGitNotes(targetDir, filter);
  const rawPayload = buildAnonymousDiagnosticPayload(store, filter);

  const wantsV3 =
    filter?.schemaVersion === "3.0.0" ||
    filter?.includeSubscription === true ||
    filter?.subscription !== undefined ||
    (outputPath !== undefined && basename(outputPath) === SNAPSHOT_V3_NAME);

  let subscription = filter?.subscription ?? rawPayload.subscription;
  if (subscription === undefined && filter?.includeSubscription === true) {
    subscription = syncSessionUsage(targetDir, {
      readonly: true,
      claudeProjectsDir: filter.claudeProjectsDir,
      codexSessionsDir: filter.codexSessionsDir,
      nowMs: filter.nowMs,
    });
  }

  const candidatePayload: Record<string, unknown> = {
    ...rawPayload,
    ...(wantsV3 ? { schemaVersion: "3.0.0" } : {}),
    ...(subscription !== undefined ? { subscription } : {}),
  };

  // Strictly strip local-only fields (`providerWindowsMachine`, `devTelemetry`) before validation/serialization.
  const sanitizedCandidate = stripForbiddenExportFields(candidatePayload);
  const payload = AnonymousDiagnosticPayloadSchema.parse(sanitizedCandidate);

  // Pin the identity so a later export of the same repository is recognisable, and so a cohort
  // can deduplicate two snapshots instead of counting one repository twice.
  saveTelemetryIdentity(targetDir, store.anonymousProjectId);

  const defaultFileName = wantsV3 ? SNAPSHOT_V3_NAME : DEFAULT_SNAPSHOT_NAME;
  const resolvedOut = confineSnapshotPath(
    targetDir,
    outputPath ?? join(".lognexus", defaultFileName),
  );

  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  assertZeroPiiLeakage(serialized, [basename(resolve(targetDir))]);

  mkdirSync(dirname(resolvedOut), { recursive: true });
  writeFileSync(resolvedOut, serialized, "utf8");

  return { filePath: resolvedOut, payload };
}

/** Collects every `.json` snapshot below the given files and directories. */
function collectSnapshotFiles(inputs: string[], cwd: string): string[] {
  const files: string[] = [];
  const visited = new Set<string>();

  const walk = (absolutePath: string): void => {
    if (visited.has(absolutePath)) return;
    visited.add(absolutePath);

    if (!existsSync(absolutePath)) return;

    const stats = statSync(absolutePath);
    if (stats.isDirectory()) {
      if (BENCHMARK_SCAN_IGNORED_DIRS.has(basename(absolutePath))) return;
      for (const entry of readdirSync(absolutePath)) {
        walk(join(absolutePath, entry));
      }
      return;
    }

    if (stats.isFile() && extname(absolutePath).toLowerCase() === ".json") {
      files.push(absolutePath);
    }
  };

  for (const input of inputs) {
    walk(resolve(cwd, input));
  }

  return files;
}

function readSnapshot(filePath: string): AnonymousDiagnosticPayload | null {
  try {
    const parsed = AnonymousDiagnosticPayloadSchema.safeParse(
      JSON.parse(readFileSync(filePath, "utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const raw = sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
  return Number(raw.toFixed(2));
}

function round3(value: number): number {
  return Number(value.toFixed(3));
}

function round6(value: number): number {
  return Number(value.toFixed(6));
}

function compareGeneratedAt(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
    return ta - tb;
  }
  return a.localeCompare(b);
}

function isUnscopedSnapshot(payload: AnonymousDiagnosticPayload): boolean {
  return (
    payload.scope === undefined ||
    (payload.scope.issue === null && payload.scope.since === null && payload.scope.branch === null)
  );
}

function shouldReplaceSnapshot(
  existing: AnonymousDiagnosticPayload | undefined,
  candidate: AnonymousDiagnosticPayload,
): boolean {
  if (existing === undefined) return true;
  const existingUnscoped = isUnscopedSnapshot(existing);
  const candidateUnscoped = isUnscopedSnapshot(candidate);
  if (candidateUnscoped && !existingUnscoped) return true;
  if (!candidateUnscoped && existingUnscoped) return false;
  return compareGeneratedAt(candidate.generatedAt, existing.generatedAt) > 0;
}

function needsWeeklyBackfill(
  weeklyBuckets: WeeklyTelemetryBucket[] | undefined,
  totalCommits: number,
): boolean {
  if (totalCommits <= 0) return false;
  if (!weeklyBuckets || weeklyBuckets.length === 0) return true;
  if (weeklyBuckets.some((bucket) => bucket.tierCommits === undefined)) return true;
  return (
    weeklyBuckets.length < 12 &&
    weeklyBuckets.reduce((sum, bucket) => sum + bucket.commits, 0) < totalCommits
  );
}

function mayReadLiveHistory(repoDir: string): boolean {
  return isTelemetryActive(repoDir) && existsSync(join(repoDir, ".git"));
}

function discoverChildRepoPayloads(
  discoverDirs: readonly string[],
  cwd: string,
): AnonymousDiagnosticPayload[] {
  const payloads: AnonymousDiagnosticPayload[] = [];
  const visitedRepos = new Set<string>();

  for (const rawRoot of discoverDirs) {
    const rootDir = resolve(cwd, rawRoot);
    if (!existsSync(rootDir)) continue;
    let rootStats: ReturnType<typeof statSync>;
    try {
      rootStats = statSync(rootDir);
    } catch {
      continue;
    }
    if (!rootStats.isDirectory()) continue;

    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;

      const repoDir = join(rootDir, entry.name);
      if (visitedRepos.has(repoDir)) continue;
      visitedRepos.add(repoDir);

      const snapshotPathV3 = join(repoDir, ".lognexus", SNAPSHOT_V3_NAME);
      const snapshotPathV2 = join(repoDir, ".lognexus", DEFAULT_SNAPSHOT_NAME);
      const snapshotPath = existsSync(snapshotPathV3) ? snapshotPathV3 : snapshotPathV2;
      if (existsSync(snapshotPath)) {
        const snapshot = readSnapshot(snapshotPath);
        if (snapshot !== null && snapshot.summary.totalCommits > 0) {
          if (
            needsWeeklyBackfill(snapshot.weeklyBuckets, snapshot.summary.totalCommits) &&
            mayReadLiveHistory(repoDir)
          ) {
            const syncedStore = syncTelemetryFromGitNotes(repoDir, { persist: false });
            const parsed = AnonymousDiagnosticPayloadSchema.safeParse(
              buildAnonymousDiagnosticPayload(syncedStore),
            );
            if (parsed.success) {
              payloads.push(parsed.data);
              continue;
            }
          }
          payloads.push(snapshot);
          continue;
        }
      }

      const telemetryPath = getTelemetryPath(repoDir);
      if (existsSync(telemetryPath)) {
        const store = loadTelemetry(repoDir);
        if (store.mode === "local" && store.consent.accepted && store.summary.totalCommits > 0) {
          const effectiveStore =
            mayReadLiveHistory(repoDir) &&
            needsWeeklyBackfill(store.weeklyBuckets, store.summary.totalCommits)
              ? syncTelemetryFromGitNotes(repoDir, { persist: false })
              : store;
          if (effectiveStore.summary.totalCommits > 0) {
            const parsed = AnonymousDiagnosticPayloadSchema.safeParse(
              buildAnonymousDiagnosticPayload(effectiveStore),
            );
            if (parsed.success) {
              payloads.push(parsed.data);
            }
          }
        }
      }
    }
  }

  return payloads;
}

export interface AggregateCohortOptions {
  cwd?: string;
  discoverDirs?: string[];
  watermarkPath?: string;
  updateWatermark?: boolean;
}

/**
 * Builds a multi-repository cohort benchmark from exported snapshots.
 *
 * Snapshots are deduplicated per anonymous project — unscoped snapshots beat scoped ones,
 * then the newest `generatedAt` wins — so an operator can point the aggregator at an
 * over-collected directory or workspace root without skewing totals.
 */
export function aggregateBenchmarkCohort(
  inputs: string[],
  cwdOrOptions: string | AggregateCohortOptions = process.cwd(),
  maybeOptions: Omit<AggregateCohortOptions, "cwd"> = {},
): CohortBenchmark {
  const options: AggregateCohortOptions =
    typeof cwdOrOptions === "string" ? { cwd: cwdOrOptions, ...maybeOptions } : cwdOrOptions;
  const cwd = options.cwd ?? process.cwd();
  const discoverDirs = options.discoverDirs ?? [];
  const newestById = new Map<string, AnonymousDiagnosticPayload>();

  for (const filePath of collectSnapshotFiles(inputs, cwd)) {
    const payload = readSnapshot(filePath);
    if (payload === null) continue;
    if (shouldReplaceSnapshot(newestById.get(payload.anonymousProjectId), payload)) {
      newestById.set(payload.anonymousProjectId, payload);
    }
  }

  for (const payload of discoverChildRepoPayloads(discoverDirs, cwd)) {
    if (shouldReplaceSnapshot(newestById.get(payload.anonymousProjectId), payload)) {
      newestById.set(payload.anonymousProjectId, payload);
    }
  }

  const payloads = [...newestById.values()];
  const totals = {
    ...COHORT_TOTALS_DEFAULT,
    tierCommits: { "tier-1": 0, "tier-2": 0, "tier-3": 0 },
  };
  const weeklyMap = new Map<string, WeeklyTelemetryBucket>();

  for (const payload of payloads) {
    const summary = payload.summary;
    totals.commits += summary.totalCommits;
    totals.sourceLinesAdded += summary.sourceLinesAdded;
    totals.testLinesAdded += summary.testLinesAdded;
    totals.docsLinesAdded += summary.docsLinesAdded;
    totals.configLinesAdded += summary.configLinesAdded;
    totals.totalLinesAdded += summary.totalLinesAdded;
    totals.totalLinesDeleted += summary.totalLinesDeleted;
    totals.baselineCostUsd = round6(totals.baselineCostUsd + summary.estimatedBaselineCostUsd);
    totals.actualCostUsd = round6(totals.actualCostUsd + summary.estimatedActualCostUsd);
    totals.costSavingsUsd = round6(totals.costSavingsUsd + summary.estimatedCostSavingsUsd);
    totals.baselineTokens += summary.estimatedBaselineTokens;
    totals.actualTokens += summary.estimatedActualTokens;
    totals.tokensSaved += summary.estimatedTokensSaved;
    totals.escalatedCommits += summary.escalatedCommits;
    totals.reworkCommits += summary.reworkCommits;
    totals.swarmCommits += summary.swarmCommits ?? 0;
    totals.totalSwarmPosts += summary.totalSwarmPosts ?? 0;
    totals.maxSwarmWorkers = Math.max(totals.maxSwarmWorkers ?? 0, summary.maxSwarmWorkers ?? 0);

    const payloadBuckets =
      payload.weeklyBuckets && payload.weeklyBuckets.length > 0
        ? payload.weeklyBuckets
        : summary.totalCommits > 0
          ? [
              {
                week: toIsoWeekKey(Date.parse(payload.generatedAt) || Date.now()),
                commits: summary.totalCommits,
                linesAdded: summary.totalLinesAdded,
                baselineCostUsd: summary.estimatedBaselineCostUsd,
                actualCostUsd: summary.estimatedActualCostUsd,
                costSavingsUsd: summary.estimatedCostSavingsUsd,
                tokensSaved: summary.estimatedTokensSaved,
                tierCommits: { ...summary.tierCommits },
              },
            ]
          : [];

    for (const bucket of payloadBuckets) {
      const acc = weeklyMap.get(bucket.week) ?? {
        week: bucket.week,
        commits: 0,
        linesAdded: 0,
        baselineCostUsd: 0,
        actualCostUsd: 0,
        costSavingsUsd: 0,
        tokensSaved: 0,
        tierCommits: { "tier-1": 0, "tier-2": 0, "tier-3": 0 },
      };
      acc.commits += bucket.commits;
      acc.linesAdded += bucket.linesAdded;
      acc.baselineCostUsd = round3(acc.baselineCostUsd + bucket.baselineCostUsd);
      acc.actualCostUsd = round3(acc.actualCostUsd + bucket.actualCostUsd);
      acc.costSavingsUsd = round3(acc.costSavingsUsd + bucket.costSavingsUsd);
      acc.tokensSaved += bucket.tokensSaved;
      const bucketTiers = bucket.tierCommits ?? { "tier-1": 0, "tier-2": 0, "tier-3": 0 };
      if (acc.tierCommits === undefined) {
        acc.tierCommits = { "tier-1": 0, "tier-2": 0, "tier-3": 0 };
      }
      acc.tierCommits["tier-1"] += bucketTiers["tier-1"] ?? 0;
      acc.tierCommits["tier-2"] += bucketTiers["tier-2"] ?? 0;
      acc.tierCommits["tier-3"] += bucketTiers["tier-3"] ?? 0;
      weeklyMap.set(bucket.week, acc);
    }
  }

  totals.weightedCostSavingsPct =
    totals.baselineCostUsd > 0
      ? Number(((totals.costSavingsUsd / totals.baselineCostUsd) * 100).toFixed(1))
      : 0;

  const medians = { ...COHORT_MEDIANS_DEFAULT };
  medians.costSavingsPct = medianOf(payloads.map((p) => p.summary.estimatedCostSavingsPct));
  medians.gitNotesCoveragePct = medianOf(payloads.map((p) => p.summary.gitNotesCoveragePct));
  medians.contractCompliancePct = medianOf(payloads.map((p) => p.summary.contractCompliancePct));
  medians.reworkRatioPct = medianOf(payloads.map((p) => p.summary.reworkRatioPct));
  medians.commitCadenceSec = medianOf(payloads.map((p) => p.summary.medianCommitCadenceSec));

  const tierDistribution: CohortBenchmark["tierDistribution"] = {
    "tier-1": 0,
    "tier-2": 0,
    "tier-3": 0,
  };
  const stackDistribution: Record<string, number> = {};
  const modelDistribution: CohortBenchmark["modelDistribution"] = {};

  for (const payload of payloads) {
    for (const [tier, commits] of Object.entries(payload.summary.tierCommits)) {
      if (tier === "tier-1" || tier === "tier-2" || tier === "tier-3") {
        tierDistribution[tier] += commits;
        totals.tierCommits[tier] += commits;
      }
    }

    for (const stack of payload.environment.detectedStacks) {
      stackDistribution[stack] = (stackDistribution[stack] ?? 0) + 1;
    }

    for (const model of payload.modelBreakdown) {
      const canonicalTier = inferTierFromAuthor(model.family) ?? model.tier;
      const existing = modelDistribution[model.family] ?? {
        tier: canonicalTier,
        commits: 0,
        sourceLinesAdded: 0,
        docsLinesAdded: 0,
        estimatedCostUsd: 0,
      };
      existing.tier = canonicalTier;
      existing.commits += model.commits;
      existing.sourceLinesAdded += model.sourceLinesAdded;
      existing.docsLinesAdded += model.docsLinesAdded;
      existing.estimatedCostUsd = round6(existing.estimatedCostUsd + model.estimatedCostUsd);
      modelDistribution[model.family] = existing;
    }
  }

  const weekly = [...weeklyMap.values()].sort((a, b) => a.week.localeCompare(b.week)).slice(-12);

  const generatedAt = new Date().toISOString();
  let delta: CohortDelta | undefined;

  if (options.watermarkPath !== undefined) {
    const resolvedWatermark = resolveConfinedOutputPath(cwd, options.watermarkPath);
    let previous: CohortWatermark | null = null;
    if (existsSync(resolvedWatermark)) {
      try {
        const parsed = CohortWatermarkSchema.safeParse(
          JSON.parse(readFileSync(resolvedWatermark, "utf8")),
        );
        if (parsed.success) previous = parsed.data;
      } catch {
        previous = null;
      }
    }

    const prevProjects = previous?.projects ?? {};
    let newProjects = 0;
    let changedProjects = 0;
    let deltaCommits = 0;
    let deltaCostSavingsUsd = 0;
    let deltaTokensSaved = 0;

    for (const payload of payloads) {
      const prevProj = prevProjects[payload.anonymousProjectId];
      if (prevProj === undefined) {
        newProjects += 1;
        deltaCommits += payload.summary.totalCommits;
        deltaCostSavingsUsd += payload.summary.estimatedCostSavingsUsd;
        deltaTokensSaved += payload.summary.estimatedTokensSaved;
      } else {
        const changed =
          payload.summary.totalCommits !== prevProj.commits ||
          round3(payload.summary.estimatedCostSavingsUsd) !== round3(prevProj.costSavingsUsd) ||
          payload.summary.estimatedTokensSaved !== prevProj.tokensSaved;
        if (changed) changedProjects += 1;
        deltaCommits += payload.summary.totalCommits - prevProj.commits;
        deltaCostSavingsUsd += payload.summary.estimatedCostSavingsUsd - prevProj.costSavingsUsd;
        deltaTokensSaved += payload.summary.estimatedTokensSaved - prevProj.tokensSaved;
      }
    }

    delta = {
      previousReviewedAt: previous ? previous.lastReviewedAt : null,
      newProjects,
      changedProjects,
      deltaCommits,
      deltaCostSavingsUsd: round3(deltaCostSavingsUsd),
      deltaTokensSaved,
    };

    if (options.updateWatermark === true) {
      const nextWatermark: CohortWatermark = {
        schemaVersion: "1.0.0",
        lastReviewedAt: generatedAt,
        projects: Object.fromEntries(
          payloads.map((p) => [
            p.anonymousProjectId,
            {
              commits: p.summary.totalCommits,
              costSavingsUsd: p.summary.estimatedCostSavingsUsd,
              tokensSaved: p.summary.estimatedTokensSaved,
              generatedAt: p.generatedAt,
            },
          ]),
        ),
      };
      mkdirSync(dirname(resolvedWatermark), { recursive: true });
      writeFileSync(resolvedWatermark, `${JSON.stringify(nextWatermark, null, 2)}\n`, "utf8");
    }
  }

  return CohortBenchmarkSchema.parse({
    schemaVersion: "2.0.0",
    generatedAt,
    cohortSize: payloads.length,
    projectIds: payloads.map((p) => p.anonymousProjectId),
    totals,
    medians,
    tierDistribution,
    stackDistribution,
    modelDistribution,
    weekly,
    ...(delta !== undefined ? { delta } : {}),
  });
}

function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

/**
 * Renders the cohort benchmark as English Markdown.
 *
 * The report names stacks, tiers and model families only — never a repository — so it can be
 * shared publicly as-is.
 */
export function formatCohortMarkdownReport(cohort: CohortBenchmark): string {
  const lines: string[] = [
    "# LogNexus Multi-Repo Cohort Benchmark Report",
    "",
    `Generated: ${cohort.generatedAt}`,
    `Cohort size: ${cohort.cohortSize} anonymous project(s)`,
    "",
    "## Cohort Totals",
    "",
    "| Metric | Value |",
    "| :--- | ---: |",
    `| Commits | ${cohort.totals.commits} |`,
    `| Source lines added | ${cohort.totals.sourceLinesAdded} |`,
    `| Test lines added | ${cohort.totals.testLinesAdded} |`,
    `| Documentation lines added | ${cohort.totals.docsLinesAdded} |`,
    `| Configuration lines added | ${cohort.totals.configLinesAdded} |`,
    `| Lines added / deleted | ${cohort.totals.totalLinesAdded} / ${cohort.totals.totalLinesDeleted} |`,
    `| Frontier baseline cost | ${formatUsd(cohort.totals.baselineCostUsd)} |`,
    `| Actual cost | ${formatUsd(cohort.totals.actualCostUsd)} |`,
    `| Cost savings | ${formatUsd(cohort.totals.costSavingsUsd)} (${cohort.totals.weightedCostSavingsPct}% weighted) |`,
    `| Tokens saved | ${cohort.totals.tokensSaved} |`,
    ...(cohort.totals.swarmCommits > 0
      ? [
          `| Swarm commits | ${cohort.totals.swarmCommits} |`,
          `| Swarm board posts | ${cohort.totals.totalSwarmPosts} |`,
          `| Peak swarm workers | ${cohort.totals.maxSwarmWorkers} |`,
        ]
      : []),
    "",
    "## Statistical Medians",
    "",
    "| Metric | Median |",
    "| :--- | ---: |",
    `| Cost savings | ${cohort.medians.costSavingsPct}% |`,
    `| Git-notes coverage | ${cohort.medians.gitNotesCoveragePct}% |`,
    `| Contract compliance | ${cohort.medians.contractCompliancePct}% |`,
    `| Rework ratio | ${cohort.medians.reworkRatioPct}% |`,
    `| Commit cadence | ${cohort.medians.commitCadenceSec}s |`,
    "",
    "## Stack Coverage",
    "",
  ];

  const stacks = Object.entries(cohort.stackDistribution).sort((a, b) => b[1] - a[1]);
  if (stacks.length === 0) {
    lines.push("_No detected stacks in this cohort._");
  } else {
    lines.push("| Stack | Projects |", "| :--- | ---: |");
    for (const [stack, count] of stacks) {
      lines.push(`| ${stack} | ${count} |`);
    }
  }

  lines.push(
    "",
    "## Tier Distribution",
    "",
    "| Tier | Commits |",
    "| :--- | ---: |",
    `| tier-1 | ${cohort.tierDistribution["tier-1"]} |`,
    `| tier-2 | ${cohort.tierDistribution["tier-2"]} |`,
    `| tier-3 | ${cohort.tierDistribution["tier-3"]} |`,
    "",
    "## Model Efficiency Matrix",
    "",
  );

  const models = Object.entries(cohort.modelDistribution).sort(
    (a, b) => b[1].commits - a[1].commits,
  );
  if (models.length === 0) {
    lines.push("_No model activity in this cohort._");
  } else {
    lines.push(
      "| Model family | Tier | Commits | Source LOC | Docs/Config LOC | Estimated cost |",
      "| :--- | :--- | ---: | ---: | ---: | ---: |",
    );
    for (const [family, entry] of models) {
      lines.push(
        `| ${family} | ${entry.tier} | ${entry.commits} | ${entry.sourceLinesAdded} | ${entry.docsLinesAdded} | ${formatUsd(entry.estimatedCostUsd)} |`,
      );
    }
  }

  lines.push("", "");

  return lines.join("\n");
}

/** Aggregates the given snapshots and writes the Markdown cohort report inside `cwd`. */
export function generateCohortBenchmarkReportFile(
  inputs: string[],
  outputPath: string,
  cwd: string = process.cwd(),
  options: Omit<AggregateCohortOptions, "cwd"> = {},
): { filePath: string; cohort: CohortBenchmark; content: string } {
  const cohort = aggregateBenchmarkCohort(inputs, cwd, options);
  const content = formatCohortMarkdownReport(cohort);
  const filePath = resolveConfinedOutputPath(cwd, outputPath);

  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");

  return { filePath, cohort, content };
}

/**
 * Exports a compact, strictly Zero-PII cohort metrics JSON file (confined inside `cwd`)
 * suitable for static dashboard panels (no project IDs, repo names, or local paths).
 */
export function exportCohortSiteMetricsFile(
  cohort: CohortBenchmark,
  outputPath: string,
  cwd: string = process.cwd(),
): { filePath: string; metrics: SiteCohortMetrics; bytes: number } {
  const resolvedOut = resolveConfinedOutputPath(cwd, outputPath);
  const metrics = SiteCohortMetricsSchema.parse({
    schemaVersion: "1.0.0",
    updatedAt: cohort.generatedAt,
    projectsCount: cohort.cohortSize,
    totals: {
      commits: cohort.totals.commits,
      totalLinesAdded: cohort.totals.totalLinesAdded,
      weightedCostSavingsPct: cohort.totals.weightedCostSavingsPct,
      costSavingsUsd: round3(cohort.totals.costSavingsUsd),
      tokensSaved: cohort.totals.tokensSaved,
      swarmCommits: cohort.totals.swarmCommits,
      tierCommits: cohort.totals.tierCommits,
    },
    weekly: (cohort.weekly ?? []).slice(-12),
  });

  const serialized = `${JSON.stringify(metrics)}\n`;
  for (const id of cohort.projectIds) {
    if (id !== "" && serialized.includes(id)) {
      throw new ZeroPiiViolationError("the site metrics payload contains an anonymousProjectId");
    }
  }
  assertZeroPiiLeakage(serialized, [basename(resolve(cwd))]);

  mkdirSync(dirname(resolvedOut), { recursive: true });
  writeFileSync(resolvedOut, serialized, "utf8");

  return { filePath: resolvedOut, metrics, bytes: Buffer.byteLength(serialized, "utf8") };
}
