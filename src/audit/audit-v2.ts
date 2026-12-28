import { execGitSafe, type GitWorkspacePaths, resolveGitWorkspace } from "../git/git-safe.js";
import {
  LOGNEXUS_NOTES_REF,
  REVIEWS_NOTES_REF,
  readCommitNotesBatch,
} from "../notes/ndjson-notes.js";
import {
  type DriftReport,
  detectBranchRangeDrift,
  isInvalidPlaceholderIdentity,
  isInvalidPlannedByIdentity,
  matchesAnyGlob,
  parseScopeIdentifier,
  resolveScope,
} from "../state/split-scope.js";
import type { TaskContract, UpstreamDecisionBudget } from "../state/upstream-adapter.js";
import { SplitScopeError } from "../utils/ntfs-io.js";
import { trimTrailingSlashes } from "../utils/slash-trim.js";
import { parseIdentity } from "./audit.js";
import {
  hasAllowedSignersAtGitRef,
  loadAuditPolicyFromGitRef,
  resolveEffectiveProtectedPatterns,
  resolveEffectiveSshsigRequirement,
} from "./policy.js";
import {
  type ParsedCommitMeta,
  type ReviewAttestationV1,
  readRangeCommits,
  validateSafeCommitishRef,
  verifyBranchReviews,
} from "./sshsig-review.js";

const KNOWN_BOT_AUTHORS = new Set(["dependabot[bot]", "renovate[bot]", "github-actions[bot]"]);

function detectBotGitAuthor(commit: ParsedCommitMeta): string | null {
  const name = commit.gitAuthorName?.trim() ?? "";
  const email = commit.gitAuthorEmail?.trim() ?? "";
  const lowerName = name.toLowerCase();
  const lowerEmail = email.toLowerCase();
  const emailLocal = lowerEmail.includes("@") ? (lowerEmail.split("@")[0] ?? "") : lowerEmail;

  if (
    KNOWN_BOT_AUTHORS.has(lowerName) ||
    lowerName.endsWith("[bot]") ||
    KNOWN_BOT_AUTHORS.has(emailLocal) ||
    emailLocal.endsWith("[bot]")
  ) {
    return name || email;
  }
  return null;
}

const HEX_COMMIT_SHA_REGEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export function refMatchesPrefixBoundary(refName: string, prefix: string): boolean {
  const clean = trimTrailingSlashes(prefix);
  return clean !== "" && (refName === clean || refName.startsWith(`${clean}/`));
}

function isRefBoundaryBefore(ch: string): boolean {
  return !/[A-Za-z0-9._/-]/.test(ch);
}

function isRefBoundaryAfter(ch: string): boolean {
  return ch === "/" || !/[A-Za-z0-9._-]/.test(ch);
}

export function containsRefPrefixToken(text: string, prefix: string): boolean {
  const clean = trimTrailingSlashes(prefix);
  if (!clean) return false;
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const idx = text.indexOf(clean, searchFrom);
    if (idx === -1) return false;
    const beforeOk = idx === 0 || isRefBoundaryBefore(text.charAt(idx - 1));
    const afterIdx = idx + clean.length;
    const afterOk = afterIdx >= text.length || isRefBoundaryAfter(text.charAt(afterIdx));
    if (beforeOk && afterOk) return true;
    searchFrom = idx + clean.length;
  }
  return false;
}

export const CONTEXT_MAX_FILES = 6;
export const CONTEXT_MAX_LOC = 1200;

const TASK_SUBJECT_REGEX =
  /^(feat|fix|docs|refactor|test|chore|style|perf|ci|build|security)\((?:#\d+|[A-Z][A-Z0-9]*-\d+)\/(T[A-Za-z0-9._-]*)\):\s+\S+/i;

export interface AuditInvariantCheck {
  id: "INV-1" | "INV-2" | "INV-3" | "INV-4" | "INV-5" | "INV-6" | "INV-7" | "INV-8";
  name: string;
  passed: boolean;
  details: string[];
}

export interface AuditV2Params {
  cwd?: string;
  baseRefOrSha?: string;
  headRefOrSha?: string;
  ci?: boolean;
  requireSshsig?: boolean;
  signersFromRef?: string;
  allowedSignersContent?: string;
  explicitScope?: string;
  maxFiles?: number;
  maxLoc?: number;
  env?: NodeJS.ProcessEnv;
}

export interface AuditBaseDriftReport {
  scopeBaseSha: string;
  targetBaseSha: string;
  changedFiles: string[];
  overlappingAllowedFiles: string[];
  overlappingBranchFiles: string[];
  protectedFilesChanged: string[];
}

export interface AuditV2Result {
  valid: boolean;
  baseSha: string;
  headSha: string;
  mergeBase: string;
  commitCount: number;
  checks: AuditInvariantCheck[];
  errors: string[];
  warnings: string[];
  baseDrift?: AuditBaseDriftReport;
}

interface NoteSubtaskPayload {
  subtask?: {
    id?: string;
    contract?: {
      allowedFiles?: string[];
      forbiddenFiles?: string[];
      decisionBudget?: UpstreamDecisionBudget;
    };
  } | null;
}

interface ResolvedTaskContract
  extends Pick<TaskContract, "allowedFiles" | "forbiddenFiles" | "decisionBudget"> {
  source: "scope" | "unsigned-note";
}

function isWildcardAllContract(patterns: readonly string[]): boolean {
  return (
    patterns.length > 0 &&
    matchesAnyGlob("__canary_root_file__.txt", patterns) &&
    matchesAnyGlob("__canary_dir__/nested/deep.xyz", patterns)
  );
}

type ParsedNumstatEntry =
  | { kind: "single"; path: string; loc: number }
  | { kind: "rename"; oldPath: string; newPath: string; loc: number };

interface CommitDiffAndNumstat {
  rawPaths: string[];
  numstatEntries: ParsedNumstatEntry[];
}

function readRangeDiffAndNumstat(
  cwd: string,
  baseSha: string,
  headSha: string,
): Map<string, CommitDiffAndNumstat> {
  const result = new Map<string, CommitDiffAndNumstat>();
  const res = execGitSafe(
    [
      "log",
      "--raw",
      "--numstat",
      "-r",
      "--root",
      "-M",
      "-z",
      "--format=%x1e%H",
      `${baseSha}..${headSha}`,
    ],
    {
      cwd,
      trimOutput: false,
    },
  );
  if (!res.stdout) return result;

  for (const block of res.stdout.split("\u001e")) {
    if (!block) continue;
    const tokens = block.split("\0");
    const sha = (tokens[0] ?? "").trim();
    if (!sha) continue;

    const rawPaths = new Set<string>();
    const numstatEntries: ParsedNumstatEntry[] = [];

    for (let i = 1; i < tokens.length; i += 1) {
      let token = tokens[i] ?? "";
      if (i === 1 && token.startsWith("\n")) {
        token = token.slice(1);
      } else if (i === 1 && token.startsWith("\r\n")) {
        token = token.slice(2);
      }
      if (!token) continue;

      if (token.startsWith(":")) {
        const status = token.trim().split(/\s+/).pop() ?? "";
        const p1 = tokens[++i];
        if (p1) rawPaths.add(p1);
        if ((status.startsWith("R") || status.startsWith("C")) && tokens[i + 1] !== undefined) {
          const p2 = tokens[++i];
          if (p2) rawPaths.add(p2);
        }
        continue;
      }

      const parts = token.split("\t");
      if (parts.length < 3) continue;
      const added = Number.parseInt(parts[0] ?? "0", 10);
      const deleted = Number.parseInt(parts[1] ?? "0", 10);
      const loc = (Number.isFinite(added) ? added : 0) + (Number.isFinite(deleted) ? deleted : 0);
      const pathPart = parts.slice(2).join("\t");
      if (pathPart === "") {
        const oldPath = tokens[++i] ?? "";
        const newPath = tokens[++i] ?? "";
        numstatEntries.push({ kind: "rename", oldPath, newPath, loc });
      } else {
        numstatEntries.push({ kind: "single", path: pathPart, loc });
      }
    }

    result.set(sha, { rawPaths: Array.from(rawPaths), numstatEntries });
  }

  return result;
}

function isRatifiedBlobMatch(
  ws: GitWorkspacePaths,
  headSha: string,
  filePath: string,
  ratifiedBlobs: Readonly<Record<string, string>>,
): boolean {
  const rawExpected = ratifiedBlobs[filePath]?.trim();
  if (!rawExpected) return false;
  if (rawExpected.toUpperCase() === "DELETED") {
    const existsRes = execGitSafe(["rev-parse", "--verify", "--quiet", `${headSha}:${filePath}`], {
      cwd: ws.worktreeRoot,
      allowNonZero: true,
    });
    return existsRes.exitCode !== 0;
  }
  const expectedOid = rawExpected.toLowerCase();
  if (!HEX_COMMIT_SHA_REGEX.test(expectedOid)) return false;
  const blobRes = execGitSafe(["rev-parse", "--verify", `${headSha}:${filePath}`], {
    cwd: ws.worktreeRoot,
    allowNonZero: true,
  });
  return blobRes.exitCode === 0 && blobRes.stdout.trim().toLowerCase() === expectedOid;
}

function summarizeCommitNumstat(
  entries: readonly ParsedNumstatEntry[],
  verifiedRatifiedPaths: ReadonlySet<string>,
  protectedPatterns: readonly string[],
): { files: string[]; loc: number; sourceFiles: string[]; sourceLoc: number } {
  const files = new Set<string>();
  const sourceFiles = new Set<string>();
  let loc = 0;
  let sourceLoc = 0;
  const isProtected = (p: string): boolean =>
    Boolean(p) && matchesAnyGlob(p, protectedPatterns, { ignoreCase: true });
  const isVerifiedRatified = (p: string): boolean => Boolean(p) && verifiedRatifiedPaths.has(p);

  for (const entry of entries) {
    let hasSourceTouch = false;
    if (entry.kind === "rename") {
      if (isVerifiedRatified(entry.oldPath) && isVerifiedRatified(entry.newPath)) {
        continue;
      }
      if (entry.oldPath) {
        files.add(entry.oldPath);
        if (!isProtected(entry.oldPath)) {
          sourceFiles.add(entry.oldPath);
          hasSourceTouch = true;
        }
      }
      if (entry.newPath) {
        files.add(entry.newPath);
        if (!isProtected(entry.newPath)) {
          sourceFiles.add(entry.newPath);
          hasSourceTouch = true;
        }
      }
    } else {
      if (isVerifiedRatified(entry.path)) {
        continue;
      }
      files.add(entry.path);
      if (!isProtected(entry.path)) {
        sourceFiles.add(entry.path);
        hasSourceTouch = true;
      }
    }
    loc += entry.loc;
    if (hasSourceTouch) sourceLoc += entry.loc;
  }
  return { files: Array.from(files), loc, sourceFiles: Array.from(sourceFiles), sourceLoc };
}

export function listIgnoredCheckpointRefs(
  cwd: string,
  prefixes: readonly string[],
): Array<{ prefix: string; objects: Set<string> }> {
  const entries: Array<{ prefix: string; objects: Set<string> }> = [];
  for (const rawPrefix of prefixes) {
    const prefix = rawPrefix.trim();
    if (!prefix) continue;
    const clean = trimTrailingSlashes(prefix);
    if (!clean) continue;
    const res = execGitSafe(["for-each-ref", "--format=%(objectname)%09%(refname)", clean], {
      cwd,
      allowNonZero: true,
    });
    const objects = new Set<string>();
    if (res.exitCode === 0 && res.stdout) {
      for (const line of res.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const tabIdx = trimmed.indexOf("\t");
        if (tabIdx === -1) continue;
        const objectSha = trimmed.slice(0, tabIdx).trim();
        const refName = trimmed.slice(tabIdx + 1).trim();
        if (objectSha && refName && refMatchesPrefixBoundary(refName, prefix)) {
          objects.add(objectSha);
        }
      }
    }
    entries.push({ prefix, objects });
  }
  return entries;
}

/** Runs all 8 hardened Phase-2 invariants anchored strictly to `--base`. */
export async function runAuditV2(params: AuditV2Params = {}): Promise<AuditV2Result> {
  const ws = resolveGitWorkspace(params.cwd);
  const baseRef = validateSafeCommitishRef(params.baseRefOrSha ?? "main", "baseRefOrSha");
  const headRef = validateSafeCommitishRef(params.headRefOrSha ?? "HEAD", "headRefOrSha");
  const signersRefValidated =
    params.signersFromRef !== undefined
      ? validateSafeCommitishRef(params.signersFromRef, "signersFromRef")
      : undefined;
  const baseSha = execGitSafe(["rev-parse", "--verify", `${baseRef}^{commit}`], {
    cwd: ws.worktreeRoot,
  }).stdout;
  const headSha = execGitSafe(["rev-parse", "--verify", `${headRef}^{commit}`], {
    cwd: ws.worktreeRoot,
  }).stdout;
  let signersSha: string | undefined;
  if (signersRefValidated !== undefined) {
    const signersRes = execGitSafe(["rev-parse", "--verify", `${signersRefValidated}^{commit}`], {
      cwd: ws.worktreeRoot,
      allowNonZero: true,
    });
    if (signersRes.exitCode !== 0 || !signersRes.stdout) {
      throw new SplitScopeError(
        "INVALID_CLI_ARGS",
        `Invalid or unresolvable signersFromRef "${signersRefValidated}".`,
      );
    }
    signersSha = signersRes.stdout;
  }
  const mbRes = execGitSafe(["merge-base", baseSha, headSha], {
    cwd: ws.worktreeRoot,
    allowNonZero: true,
  });
  const mergeBase = mbRes.exitCode === 0 ? mbRes.stdout : "";

  const policyAtBase = loadAuditPolicyFromGitRef(baseSha, ws.worktreeRoot);
  const effectiveProtectedPatterns = resolveEffectiveProtectedPatterns(policyAtBase);
  const signersAnchor = signersSha ?? baseSha;
  const enforceAtBase = resolveEffectiveSshsigRequirement({
    baseRef: baseSha,
    targetDir: ws.worktreeRoot,
    policyAtBase,
    explicitRequireSshsig: params.requireSshsig,
  });
  const hasSignersAtBase = hasAllowedSignersAtGitRef(baseSha, ws.worktreeRoot);
  const hasSignersAtRef =
    signersAnchor !== baseSha
      ? hasAllowedSignersAtGitRef(signersAnchor, ws.worktreeRoot)
      : hasSignersAtBase;
  const sshsigConfigured = enforceAtBase || hasSignersAtRef;
  const enforceSshsig = Boolean(params.ci || params.requireSshsig) && sshsigConfigured;
  const hasSignersAnchor =
    Boolean(params.allowedSignersContent && params.allowedSignersContent.trim() !== "") ||
    sshsigConfigured;

  let effectiveExplicitScope = params.explicitScope;
  if (!effectiveExplicitScope && headRef !== "HEAD") {
    const normalizedHead = headRef.startsWith("refs/heads/")
      ? headRef.slice("refs/heads/".length)
      : headRef;
    try {
      effectiveExplicitScope = parseScopeIdentifier(normalizedHead).scopeKey;
    } catch {
      // Non-scoped ref or raw SHA; fall back to standard scope resolution.
    }
  }
  const scopeRes = await resolveScope({
    cwd: ws.worktreeRoot,
    explicitScope: effectiveExplicitScope,
    env: params.env,
  }).catch(() => null);
  const scopeState = scopeRes && scopeRes.kind === "SCOPED" ? scopeRes.state : null;

  const warnings: string[] = [];
  let baseDrift: AuditBaseDriftReport | undefined;
  if (
    scopeState?.baseSha &&
    HEX_COMMIT_SHA_REGEX.test(scopeState.baseSha) &&
    scopeState.baseSha.toLowerCase() !== baseSha.toLowerCase()
  ) {
    const driftDiff = execGitSafe(
      ["diff", "--no-renames", "--name-only", "-z", `${scopeState.baseSha}..${baseSha}`],
      { cwd: ws.worktreeRoot, allowNonZero: true, trimOutput: false },
    );
    const changedFiles =
      driftDiff.exitCode === 0 ? driftDiff.stdout.split("\0").filter(Boolean) : [];
    const scopeAllowedPatterns = Object.values(scopeState.tasks ?? {}).flatMap(
      (t) => t.allowedFiles ?? [],
    );
    const overlappingAllowedFiles =
      scopeAllowedPatterns.length > 0
        ? changedFiles.filter((file) => matchesAnyGlob(file, scopeAllowedPatterns))
        : [];
    const branchDiff = mergeBase
      ? execGitSafe(["diff", "--no-renames", "--name-only", "-z", `${mergeBase}..${headSha}`], {
          cwd: ws.worktreeRoot,
          allowNonZero: true,
          trimOutput: false,
        })
      : null;
    const branchChangedSet = new Set(
      branchDiff && branchDiff.exitCode === 0 ? branchDiff.stdout.split("\0").filter(Boolean) : [],
    );
    const overlappingBranchFiles = changedFiles.filter((file) => branchChangedSet.has(file));
    const protectedFilesChanged = changedFiles.filter((file) =>
      matchesAnyGlob(file, effectiveProtectedPatterns, { ignoreCase: true }),
    );
    baseDrift = {
      scopeBaseSha: scopeState.baseSha,
      targetBaseSha: baseSha,
      changedFiles,
      overlappingAllowedFiles,
      overlappingBranchFiles,
      protectedFilesChanged,
    };
    const formatDriftCsv = (items: readonly string[]): string =>
      items.length > 0 ? items.slice(0, 5).join(", ") : "none";
    const protectedDetail =
      protectedFilesChanged.length > 0
        ? `; ${protectedFilesChanged.length} protected file(s) changed (${protectedFilesChanged.slice(0, 5).join(", ")})`
        : "";
    warnings.push(
      `[BASE DRIFT] Scope baseSha (${scopeState.baseSha.slice(0, 7)}) differs from target ${baseRef} (${baseSha.slice(0, 7)}): ${changedFiles.length} file(s) changed upstream; overlaps allowedFiles: ${formatDriftCsv(overlappingAllowedFiles)}; overlaps branch diff: ${formatDriftCsv(overlappingBranchFiles)}${protectedDetail}.`,
    );
  }
  const inv1Details: string[] = [];
  if (!mergeBase) {
    inv1Details.push(
      `No common merge-base between "${baseRef}" (${baseSha.slice(0, 7)}) and "${headRef}" (${headSha.slice(0, 7)}).`,
    );
  }
  if (scopeState?.baseSha) {
    if (!HEX_COMMIT_SHA_REGEX.test(scopeState.baseSha)) {
      inv1Details.push(`Scope state.baseSha "${scopeState.baseSha}" is not a valid commit SHA.`);
    } else {
      const stateAnc = execGitSafe(["merge-base", "--is-ancestor", scopeState.baseSha, headSha], {
        cwd: ws.worktreeRoot,
        allowNonZero: true,
      });
      if (stateAnc.exitCode !== 0) {
        inv1Details.push(
          `Scope state.baseSha (${scopeState.baseSha.slice(0, 7)}) is not an ancestor of HEAD (${headSha.slice(0, 7)}).`,
        );
      }
    }
  }
  if (params.ci && mergeBase) {
    const hasOriginMain =
      execGitSafe(["show-ref", "--verify", "--quiet", "refs/remotes/origin/main"], {
        cwd: ws.worktreeRoot,
        allowNonZero: true,
      }).exitCode === 0;
    if (hasOriginMain) {
      const originAnc = execGitSafe(
        ["merge-base", "--is-ancestor", mergeBase, "refs/remotes/origin/main"],
        {
          cwd: ws.worktreeRoot,
          allowNonZero: true,
        },
      );
      if (originAnc.exitCode !== 0) {
        inv1Details.push(
          `mergeBase (${mergeBase.slice(0, 7)}) is not an ancestor of refs/remotes/origin/main.`,
        );
      }
    }
  }

  const effectiveStart = mergeBase || baseSha;
  const mergeList = mergeBase
    ? execGitSafe(["rev-list", "--merges", `${effectiveStart}..${headSha}`], {
        cwd: ws.worktreeRoot,
      }).stdout
    : "";
  const mergeCommits = mergeList
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const inv2Details = mergeCommits.map(
    (m) => `Forbidden merge commit in task branch: ${m.slice(0, 7)}.`,
  );

  const commits = mergeBase ? readRangeCommits(ws.worktreeRoot, effectiveStart, headSha) : [];
  if (commits.length === 0 && (params.ci || enforceSshsig)) {
    inv1Details.push("Branch range contains 0 commits to audit.");
  }

  const commitShas = commits.map((c) => c.sha);
  const rangeDiffs =
    commits.length > 0
      ? readRangeDiffAndNumstat(ws.worktreeRoot, effectiveStart, headSha)
      : new Map<string, CommitDiffAndNumstat>();
  const logNotesBatch = readCommitNotesBatch<NoteSubtaskPayload>(
    ws.worktreeRoot,
    commitShas,
    LOGNEXUS_NOTES_REF,
  );
  const reviewNotesBatch = readCommitNotesBatch<ReviewAttestationV1>(
    ws.worktreeRoot,
    commitShas,
    REVIEWS_NOTES_REF,
  );

  const inv3Details: string[] = [];
  const inv4Details: string[] = [];
  const inv5Details: string[] = [];
  const inv6Details: string[] = [];
  const inv7Details: string[] = [];
  const inv8Details: string[] = [];

  if (!policyAtBase.valid) {
    inv5Details.push(
      `Invalid .lognexus/policy.json at base ref: ${policyAtBase.errors.join("; ")}`,
    );
  }

  const ignoredPrefixEntries = listIgnoredCheckpointRefs(
    ws.worktreeRoot,
    policyAtBase.ignoredRefPrefixes ?? [],
  );
  const commitTaskIds = new Map<string, string>();
  const taskContracts = new Map<string, ResolvedTaskContract>();

  if (scopeState?.tasks) {
    for (const [id, contract] of Object.entries(scopeState.tasks)) {
      taskContracts.set(id.toUpperCase(), {
        allowedFiles: contract.allowedFiles,
        forbiddenFiles: contract.forbiddenFiles,
        decisionBudget: contract.decisionBudget,
        source: "scope",
      });
    }
  }

  for (const commit of commits) {
    const botAuthor = detectBotGitAuthor(commit);
    if (commit.parents.length <= 1) {
      if (
        commit.authors.length !== 1 ||
        isInvalidPlaceholderIdentity(commit.authors[0]) ||
        parseIdentity(commit.authors[0] ?? null)?.family.endsWith("/unresolved")
      ) {
        inv3Details.push(
          botAuthor
            ? `[BOT-PR] Commit ${commit.sha.slice(0, 7)} was authored by automated bot "${botAuthor}" without a valid Authored-by trailer. Absorb this dependency update into a governed task commit (e.g. cherry-pick/apply onto an issue/* branch with lognexus commit).`
            : `Commit ${commit.sha.slice(0, 7)} must have exactly 1 valid Authored-by trailer.`,
        );
      }
      if (commit.reviewers.length > 0) {
        inv3Details.push(
          `Commit ${commit.sha.slice(0, 7)} carries forbidden Reviewed-by trailer on task commit.`,
        );
      }
      for (const planned of commit.plannedBy) {
        if (isInvalidPlannedByIdentity(planned)) {
          inv3Details.push(
            `Commit ${commit.sha.slice(0, 7)} carries invalid Planned-by trailer "${planned}".`,
          );
        }
      }
    }

    const subjMatch = TASK_SUBJECT_REGEX.exec(commit.subject);
    let taskKey: string | null = null;
    if (!subjMatch?.[2]) {
      inv4Details.push(
        botAuthor
          ? `[BOT-PR] Commit ${commit.sha.slice(0, 7)} from automated bot "${botAuthor}" violates governed subject convention "<type>(#<id>/T<n>): <summary>": "${commit.subject}". Absorb the update into a governed issue/* task commit instead of auditing the raw bot commit.`
          : `Commit ${commit.sha.slice(0, 7)} subject violates convention "<type>(#<id>/T<n>): <summary>": "${commit.subject}".`,
      );
    } else {
      taskKey = subjMatch[2].toUpperCase();
      commitTaskIds.set(commit.sha, taskKey);
    }

    const logNote = logNotesBatch.get(commit.sha) ?? {
      records: [],
      malformedLines: [],
      isLegacyMultiline: false,
    };
    for (const bad of logNote.malformedLines) {
      inv4Details.push(`Malformed lognexus note on ${commit.sha.slice(0, 7)}: ${bad.slice(0, 40)}`);
    }
    const noteSubtask = logNote.records.find((r) => r.subtask?.id)?.subtask;
    if (noteSubtask?.id && taskKey && noteSubtask.id.toUpperCase() !== taskKey) {
      inv4Details.push(
        `Commit ${commit.sha.slice(0, 7)} subject task "${taskKey}" mismatches Git Note subtask "${noteSubtask.id}".`,
      );
    }
    if (taskKey && !taskContracts.has(taskKey) && noteSubtask?.contract) {
      taskContracts.set(taskKey, {
        allowedFiles: noteSubtask.contract.allowedFiles ?? [],
        forbiddenFiles: noteSubtask.contract.forbiddenFiles ?? [],
        decisionBudget: noteSubtask.contract.decisionBudget ?? "none",
        source: "unsigned-note",
      });
      warnings.push(`Task "${taskKey}" contract loaded from unsigned refs/notes/lognexus note.`);
    } else if (
      taskKey &&
      scopeState &&
      Object.keys(scopeState.tasks).length > 0 &&
      !taskContracts.has(taskKey) &&
      !noteSubtask
    ) {
      inv4Details.push(
        `Commit ${commit.sha.slice(0, 7)} references undeclared task "${taskKey}" in scope "${scopeState.scopeKey}".`,
      );
    }

    if (taskKey && taskContracts.has(taskKey)) {
      const contract = taskContracts.get(taskKey) as ResolvedTaskContract;
      if (
        (params.ci || enforceSshsig) &&
        contract.source === "unsigned-note" &&
        (contract.allowedFiles.length === 0 || isWildcardAllContract(contract.allowedFiles))
      ) {
        inv5Details.push(
          `Commit ${commit.sha.slice(0, 7)} (${taskKey}) uses empty or wildcard-all allowedFiles from an unsigned note in strict CI/sshsig mode.`,
        );
      }
      const touchedPaths = rangeDiffs.get(commit.sha)?.rawPaths ?? [];
      for (const p of touchedPaths) {
        if (
          contract.forbiddenFiles.length > 0 &&
          matchesAnyGlob(p, contract.forbiddenFiles, { ignoreCase: true })
        ) {
          inv5Details.push(
            `Commit ${commit.sha.slice(0, 7)} (${taskKey}) touched forbidden file "${p}".`,
          );
        } else if (contract.allowedFiles.length > 0 && !matchesAnyGlob(p, contract.allowedFiles)) {
          inv5Details.push(
            `Commit ${commit.sha.slice(0, 7)} (${taskKey}) touched out-of-contract file "${p}".`,
          );
        }
      }
    }

    for (const entry of ignoredPrefixEntries) {
      if (
        entry.objects.has(commit.sha) ||
        containsRefPrefixToken(commit.subject, entry.prefix) ||
        commit.authors.some((a) => containsRefPrefixToken(a, entry.prefix))
      ) {
        inv7Details.push(
          `Commit ${commit.sha.slice(0, 7)} is contaminated by ignored checkpoint ref prefix (${entry.prefix}).`,
        );
      }
    }

    const revNote = reviewNotesBatch.get(commit.sha) ?? {
      records: [],
      malformedLines: [],
      isLegacyMultiline: false,
    };
    for (const bad of revNote.malformedLines) {
      inv6Details.push(`Malformed review note on ${commit.sha.slice(0, 7)}: ${bad.slice(0, 40)}`);
    }
  }

  let ratifiedBlobs: Record<string, string> = {};
  if (mergeBase && commits.length > 0) {
    const hasAnyRatifiedCandidate = Array.from(reviewNotesBatch.values()).some((note) =>
      note.records.some(
        (att) => Boolean(att.ratifiedBlobs) && Object.keys(att.ratifiedBlobs ?? {}).length > 0,
      ),
    );
    let branchDrift: DriftReport | undefined = !hasAnyRatifiedCandidate
      ? detectBranchRangeDrift(
          ws,
          effectiveStart,
          headSha,
          { allowedFiles: ["**/*"], forbiddenFiles: [] },
          { ratifiedBlobs: {}, protectedPatterns: effectiveProtectedPatterns },
        )
      : undefined;

    if (enforceSshsig || hasSignersAnchor) {
      try {
        const reviewCheck = await verifyBranchReviews({
          cwd: ws.worktreeRoot,
          baseRefOrSha: baseRef,
          headRefOrSha: headSha,
          signersFromRef: signersSha,
          allowedSignersContent: params.allowedSignersContent,
          env: params.env,
          preloaded: {
            rangeCommits: commits,
            reviewNotes: reviewNotesBatch,
            ...(branchDrift ? { branchDrift } : {}),
          },
        });
        ratifiedBlobs = reviewCheck.ratifiedBlobs;
        if (reviewCheck.branchDrift) {
          branchDrift = reviewCheck.branchDrift;
        }
        if (enforceSshsig && !reviewCheck.valid) {
          inv6Details.push(...reviewCheck.errors);
        } else if (!enforceSshsig && !reviewCheck.valid) {
          warnings.push(
            "sshsig review gate not yet enforced (pass --require-sshsig or --ci before merge).",
          );
        }
      } catch (err) {
        if (enforceSshsig) {
          throw err;
        }
        warnings.push(
          "sshsig review gate not yet enforced (pass --require-sshsig or --ci before merge).",
        );
      }
    } else {
      warnings.push(
        "Standard trailer review gate active (opt-in sshsig not configured on base ref).",
      );
    }

    const rangeProtected =
      branchDrift ??
      detectBranchRangeDrift(
        ws,
        effectiveStart,
        headSha,
        { allowedFiles: ["**/*"], forbiddenFiles: [] },
        { ratifiedBlobs, protectedPatterns: effectiveProtectedPatterns },
      );
    for (const f of rangeProtected.forbiddenTouched) {
      if (matchesAnyGlob(f, effectiveProtectedPatterns, { ignoreCase: true })) {
        inv5Details.push(`Unratified system-protected file modified in branch range: "${f}".`);
      }
    }
  }

  const verifiedRatifiedPaths = new Set<string>();
  if (Object.keys(ratifiedBlobs).length > 0) {
    const candidatePaths = new Set<string>();
    for (const diff of rangeDiffs.values()) {
      for (const entry of diff.numstatEntries) {
        if (entry.kind === "rename") {
          if (entry.oldPath) candidatePaths.add(entry.oldPath);
          if (entry.newPath) candidatePaths.add(entry.newPath);
        } else if (entry.path) {
          candidatePaths.add(entry.path);
        }
      }
    }
    for (const p of candidatePaths) {
      if (
        Object.hasOwn(ratifiedBlobs, p) &&
        matchesAnyGlob(p, effectiveProtectedPatterns, { ignoreCase: true }) &&
        isRatifiedBlobMatch(ws, headSha, p, ratifiedBlobs)
      ) {
        verifiedRatifiedPaths.add(p);
      }
    }
  }

  const maxFilesDefault = params.maxFiles ?? CONTEXT_MAX_FILES;
  const maxLocDefault = params.maxLoc ?? CONTEXT_MAX_LOC;
  const statsByGroup = new Map<
    string,
    {
      files: Set<string>;
      loc: number;
      sourceFiles: Set<string>;
      sourceLoc: number;
      taskKey: string | null;
    }
  >();

  for (const commit of commits) {
    const taskKey = commitTaskIds.get(commit.sha) ?? null;
    const groupId = taskKey ?? `commit:${commit.sha.slice(0, 7)}`;
    const group = statsByGroup.get(groupId) ?? {
      files: new Set<string>(),
      loc: 0,
      sourceFiles: new Set<string>(),
      sourceLoc: 0,
      taskKey,
    };
    const stat = summarizeCommitNumstat(
      rangeDiffs.get(commit.sha)?.numstatEntries ?? [],
      verifiedRatifiedPaths,
      effectiveProtectedPatterns,
    );
    for (const f of stat.files) group.files.add(f);
    for (const sf of stat.sourceFiles) group.sourceFiles.add(sf);
    group.loc += stat.loc;
    group.sourceLoc += stat.sourceLoc;
    statsByGroup.set(groupId, group);
  }

  // MINOR-1 fix: unsigned Git Notes can NEVER relax INV-8 context budgets.
  for (const [groupId, group] of statsByGroup.entries()) {
    const contract = group.taskKey ? taskContracts.get(group.taskKey) : undefined;
    const trustedScopeContract = contract?.source === "scope" ? contract : undefined;
    const isFullBudget = trustedScopeContract?.decisionBudget === "full";
    const explicitLiteralCount =
      !isFullBudget &&
      trustedScopeContract &&
      trustedScopeContract.allowedFiles.length > 0 &&
      trustedScopeContract.allowedFiles.every(
        (p) => !p.includes("*") && !p.includes("?") && !p.includes("{") && !p.endsWith("/"),
      )
        ? trustedScopeContract.allowedFiles.length
        : 0;
    const effectiveMaxFiles = Math.max(maxFilesDefault, explicitLiteralCount);
    const filesExceeded = !isFullBudget && group.files.size > effectiveMaxFiles;
    const locExceeded = !isFullBudget && group.loc > maxLocDefault;
    const protectedOnlyPreSignExcess =
      !params.ci &&
      !enforceSshsig &&
      !isFullBudget &&
      (filesExceeded || locExceeded) &&
      group.sourceFiles.size <= effectiveMaxFiles &&
      group.sourceLoc <= maxLocDefault;

    if (protectedOnlyPreSignExcess) {
      const reasons: string[] = [];
      if (filesExceeded) {
        reasons.push(`${group.files.size} files (budget <= ${effectiveMaxFiles})`);
      }
      if (locExceeded) {
        reasons.push(`${group.loc} LOC (budget <= ${maxLocDefault})`);
      }
      warnings.push(
        `[INV-8] Task "${groupId}" exceeds context budget solely via protected file(s) before sshsig ratification: ${reasons.join(", ")} (${group.sourceFiles.size} source file(s), ${group.sourceLoc} source LOC).`,
      );
    } else {
      if (filesExceeded) {
        inv8Details.push(
          `Task "${groupId}" touched ${group.files.size} files (budget <= ${effectiveMaxFiles}).`,
        );
      }
      if (locExceeded) {
        inv8Details.push(
          `Task "${groupId}" changed ${group.loc} LOC (budget <= ${maxLocDefault}).`,
        );
      }
    }

    if (
      !filesExceeded &&
      !locExceeded &&
      group.sourceFiles.size > 0 &&
      (group.sourceFiles.size > CONTEXT_MAX_FILES || group.sourceLoc > CONTEXT_MAX_LOC)
    ) {
      const relaxReason = isFullBudget
        ? "--budget full"
        : explicitLiteralCount > CONTEXT_MAX_FILES
          ? `allowedFiles=${explicitLiteralCount}`
          : "local override";
      warnings.push(
        `Task "${groupId}" exceeds GitHub Actions CI unsigned-note limit (${group.sourceFiles.size} source file(s), ${group.sourceLoc} source LOC; CI enforces <= ${CONTEXT_MAX_FILES} files and <= ${CONTEXT_MAX_LOC} LOC regardless of local ${relaxReason}).`,
      );
    }
  }

  const checks: AuditInvariantCheck[] = [
    { id: "INV-1", name: "Base ancestry", passed: inv1Details.length === 0, details: inv1Details },
    {
      id: "INV-2",
      name: "Linear branch topology",
      passed: inv2Details.length === 0,
      details: inv2Details,
    },
    {
      id: "INV-3",
      name: "Clean commit trailers",
      passed: inv3Details.length === 0,
      details: inv3Details,
    },
    {
      id: "INV-4",
      name: "Task subject & contract traceability",
      passed: inv4Details.length === 0,
      details: inv4Details,
    },
    {
      id: "INV-5",
      name: "Rename-safe file & protected-surface boundary",
      passed: inv5Details.length === 0,
      details: inv5Details,
    },
    {
      id: "INV-6",
      name: "Opt-in cryptographic sshsig coverage",
      passed: inv6Details.length === 0,
      details: inv6Details,
    },
    {
      id: "INV-7",
      name: "Ignored checkpoint ref immunity",
      passed: inv7Details.length === 0,
      details: inv7Details,
    },
    {
      id: "INV-8",
      name: "Context budget (files & LOC)",
      passed: inv8Details.length === 0,
      details: inv8Details,
    },
  ];
  const errors = checks.flatMap((c) => c.details.map((d) => `[${c.id}] ${d}`));

  return {
    valid: errors.length === 0,
    baseSha,
    headSha,
    mergeBase,
    commitCount: commits.length,
    checks,
    errors,
    warnings,
    ...(baseDrift ? { baseDrift } : {}),
  };
}
