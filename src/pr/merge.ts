import { execFileSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseIdentity, resolveEnforcedGateFromRef } from "../audit/audit.js";
import {
  hasAllowedSignersAtGitRef,
  loadAuditPolicyFromGitRef,
  resolveEffectiveSshsigRequirement,
} from "../audit/policy.js";
import {
  assertCleanCommitMetadata,
  evaluateReviewerSeparation,
  readRangeCommits,
  TEST_TTY_BYPASS_SYMBOL,
  validateSafeCommitishRef,
  verifyBranchReviews,
} from "../audit/sshsig-review.js";
import { execGitSafe, resolveGitWorkspace } from "../git/git-safe.js";
import { rejectNotesReference } from "../git/safe.js";
import { isInvalidPlaceholderIdentity } from "../state/split-scope.js";
import { isAgentOrNonInteractive, SplitScopeError } from "../utils/ntfs-io.js";
import { isBranchHeldByOtherWorktree } from "./seal.js";

export interface RemotePullRequestHeadInfo {
  number?: number;
  state?: string;
  headRefOid: string;
  headRefName: string;
  baseRefName: string;
}

export interface BuildPrMergeTrailersParams {
  cwd?: string;
  baseRef?: string;
  headRef?: string;
  requireSshsig?: boolean;
  signersFromRef?: string;
  allowedSignersContent?: string;
  bootstrapReviewers?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export interface BuildPrMergeTrailersResult {
  body: string;
  plannedBy: string[];
  authors: string[];
  reviewers: string[];
  ratifiedLines: string[];
  requireSshsig: boolean;
}

export interface ExecuteSafePrMergeParams {
  cwd?: string;
  prRef?: string;
  baseRef?: string;
  headRef?: string;
  remote?: string;
  deleteBranch?: boolean;
  dryRun?: boolean;
  requireSshsig?: boolean;
  signersFromRef?: string;
  allowedSignersContent?: string;
  bootstrapReviewers?: readonly string[];
  inspectRemotePrFn?: (prRef?: string) => RemotePullRequestHeadInfo;
  ghMergeExecFn?: (ghArgs: string[], body: string) => void;
  quiet?: boolean;
  env?: NodeJS.ProcessEnv;
  isTty?: boolean;
  [TEST_TTY_BYPASS_SYMBOL]?: boolean;
}

export interface ExecuteSafePrMergeResult {
  merged: boolean;
  headSha: string;
  remoteVerified: boolean;
  requireSshsig: boolean;
  body: string;
  ghArgs: string[];
}

const POSITIVE_PR_NUMBER_RE = /^[1-9][0-9]{0,9}$/;
const GITHUB_PR_URL_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]{0,9})\/?$/;

function hasMergeControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/** Validates `--pr` references (positive integer, GitHub PR URL, or safe branch name) against `gh` option injection. */
export function validatePrRef(rawPrRef: string): string {
  const trimmed = rawPrRef.trim();
  if (!trimmed || hasMergeControlChars(rawPrRef) || trimmed.startsWith("-") || /\s/.test(trimmed)) {
    throw new SplitScopeError("INVALID_CLI_ARGS", `Unsafe PR reference "${rawPrRef}".`);
  }
  if (POSITIVE_PR_NUMBER_RE.test(trimmed)) {
    return trimmed;
  }
  const urlMatch = GITHUB_PR_URL_RE.exec(trimmed);
  if (urlMatch) {
    const owner = urlMatch[1] ?? "";
    const repo = urlMatch[2] ?? "";
    if (
      owner === "." ||
      owner === ".." ||
      repo === "." ||
      repo === ".." ||
      owner.startsWith("-") ||
      repo.startsWith("-")
    ) {
      throw new SplitScopeError("INVALID_CLI_ARGS", `Unsafe PR URL "${rawPrRef}".`);
    }
    return trimmed;
  }
  try {
    return rejectNotesReference(trimmed, "prRef");
  } catch (err: unknown) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      err instanceof Error ? err.message : `Invalid PR reference "${rawPrRef}".`,
    );
  }
}

function assertSafeTrailerValue(value: string, fieldLabel: string): string {
  const trimmed = value.trim();
  if (!trimmed || hasMergeControlChars(value)) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      `Trailer "${fieldLabel}" contains empty text or forbidden control/newline characters.`,
    );
  }
  return trimmed;
}

/** Builds deterministic LF-delimited PR merge trailers using opt-in sshsig or standard review-gate checks. */
export async function buildPrMergeTrailersBody(
  params: BuildPrMergeTrailersParams = {},
): Promise<BuildPrMergeTrailersResult> {
  const ws = resolveGitWorkspace(params.cwd);
  const baseRef = validateSafeCommitishRef(params.baseRef ?? "main", "baseRef");
  const headRef = validateSafeCommitishRef(params.headRef ?? "HEAD", "headRef");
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
  const mergeBase = execGitSafe(["merge-base", baseSha, headSha], { cwd: ws.worktreeRoot }).stdout;

  const policyAtBase = loadAuditPolicyFromGitRef(baseSha, ws.worktreeRoot);
  if (!policyAtBase.valid) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `Invalid audit policy at base "${baseRef}": ${policyAtBase.errors.join("; ")}`,
    );
  }
  const signersAnchor = signersSha ?? baseSha;
  const enforceAtBase = resolveEffectiveSshsigRequirement({
    baseRef: baseSha,
    targetDir: ws.worktreeRoot,
    policyAtBase,
    explicitRequireSshsig: params.requireSshsig,
  });
  const effectiveRequireSshsig =
    enforceAtBase ||
    (signersAnchor !== baseSha && hasAllowedSignersAtGitRef(signersAnchor, ws.worktreeRoot));
  if (params.requireSshsig === false && effectiveRequireSshsig) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      "Cannot disable sshsig requirement when .lognexus/allowed_signers or requireSshsig: true is active on base.",
    );
  }

  const plannedRaw = execGitSafe(
    [
      "log",
      "--reverse",
      "--format=%(trailers:key=Planned-by,valueonly,separator=%x1f)",
      `${mergeBase}..${headSha}`,
    ],
    { cwd: ws.worktreeRoot },
  ).stdout;
  const plannedBy = Array.from(
    new Set(
      plannedRaw
        .split("\u001f")
        .flatMap((part) => part.split(/\r?\n/))
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !isInvalidPlaceholderIdentity(s)),
    ),
  );

  const commits = readRangeCommits(ws.worktreeRoot, mergeBase, headSha);
  if (commits.length === 0) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      "No commits found between base and HEAD to build merge trailers.",
    );
  }
  const authors = Array.from(
    new Set(commits.flatMap((c) => c.authors).filter((a) => !isInvalidPlaceholderIdentity(a))),
  );
  if (authors.length === 0) {
    throw new SplitScopeError(
      "REVIEW_GATE_VIOLATION",
      "No valid Authored-by trailers found in branch commits.",
    );
  }

  const reviewersSet = new Set<string>();
  const ratifiedLinesSet = new Set<string>();

  if (effectiveRequireSshsig) {
    const verifyRes = await verifyBranchReviews({
      cwd: ws.worktreeRoot,
      baseRefOrSha: baseRef,
      headRefOrSha: headSha,
      signersFromRef: signersSha,
      allowedSignersContent: params.allowedSignersContent,
      env: params.env,
    });
    if (!verifyRes.valid) {
      throw new SplitScopeError(
        "REVIEW_VERIFICATION_FAILED",
        `Cannot build merge trailers: sshsig review verification failed (${verifyRes.errors.join("; ")}).`,
      );
    }
    for (const att of verifyRes.verifiedAttestations) {
      reviewersSet.add(att.reviewer);
      if (att.ratifiedBlobs) {
        for (const [filePath, oid] of Object.entries(att.ratifiedBlobs)) {
          ratifiedLinesSet.add(`Ratified-by: ${att.signer} (${filePath} blob ${oid})`);
        }
      }
    }
  } else {
    const { enforcedGate } = resolveEnforcedGateFromRef(ws.worktreeRoot, baseSha);
    for (const commit of commits) {
      assertCleanCommitMetadata(commit);
    }
    for (const rev of params.bootstrapReviewers ?? []) {
      const trimmed = rev.trim();
      if (!trimmed && rev.length === 0) continue;
      if (hasMergeControlChars(rev) || isInvalidPlaceholderIdentity(trimmed) || !trimmed) {
        throw new SplitScopeError(
          "REVIEW_GATE_VIOLATION",
          `Invalid reviewer identity "${rev.replace(/[\r\n]+/g, " ")}" cannot be used in PR trailers.`,
        );
      }
      const parsedRev = parseIdentity(trimmed);
      if (!parsedRev || parsedRev.family.endsWith("/unresolved")) {
        throw new SplitScopeError(
          "REVIEW_GATE_VIOLATION",
          `Ambiguous reviewer identity "${trimmed}" does not name a distinct model.`,
        );
      }
      for (const author of authors) {
        const sep = evaluateReviewerSeparation(author, trimmed, enforcedGate);
        if (sep.violated && sep.severity === "error") {
          throw new SplitScopeError(
            "REVIEW_GATE_VIOLATION",
            sep.message ?? "Reviewer separation failed.",
          );
        }
      }
      reviewersSet.add(trimmed);
    }
    if (reviewersSet.size === 0) {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        "Specify a validated reviewer in standard trailer gate mode.",
      );
    }
  }

  const reviewers = Array.from(reviewersSet).map((r) => assertSafeTrailerValue(r, "Reviewed-by"));
  const safePlannedBy = plannedBy.map((p) => assertSafeTrailerValue(p, "Planned-by"));
  const safeRatifiedLines = Array.from(ratifiedLinesSet).map((line) =>
    assertSafeTrailerValue(line, "Ratified-by"),
  );
  const safeAuthors = authors.map((a) => assertSafeTrailerValue(a, "Authored-by"));
  const lines = [
    ...safePlannedBy.map((p) => `Planned-by: ${p}`),
    ...safeRatifiedLines,
    ...safeAuthors.map((a) => `Authored-by: ${a}`),
    ...reviewers.map((r) => `Reviewed-by: ${r}`),
  ];

  return {
    body: `${lines.join("\n")}\n`,
    plannedBy: safePlannedBy,
    authors: safeAuthors,
    reviewers,
    ratifiedLines: safeRatifiedLines,
    requireSshsig: effectiveRequireSshsig,
  };
}

/** Queries open GitHub PR metadata via `gh pr view --json`. */
export function queryGitHubPullRequestHead(cwd: string, prRef?: string): RemotePullRequestHeadInfo {
  const safePrRef = prRef !== undefined ? validatePrRef(prRef) : undefined;
  const ghViewArgs = [
    "pr",
    "view",
    ...(safePrRef ? [safePrRef] : []),
    "--json",
    "number,state,headRefOid,headRefName,baseRefName",
  ];
  let raw: string;
  try {
    raw = execFileSync("gh", ghViewArgs, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
  } catch (err: unknown) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `Failed to inspect remote PR via 'gh pr view': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed: Partial<RemotePullRequestHeadInfo>;
  try {
    parsed = JSON.parse(raw) as Partial<RemotePullRequestHeadInfo>;
  } catch {
    throw new SplitScopeError("REVIEW_INVALID_STATE", "Invalid JSON returned by 'gh pr view'.");
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    typeof parsed.headRefOid !== "string" ||
    typeof parsed.headRefName !== "string" ||
    typeof parsed.baseRefName !== "string"
  ) {
    throw new SplitScopeError("REVIEW_INVALID_STATE", "Incomplete JSON returned by 'gh pr view'.");
  }
  return {
    ...(typeof parsed.number === "number" ? { number: parsed.number } : {}),
    ...(typeof parsed.state === "string" ? { state: parsed.state.trim() } : {}),
    headRefOid: parsed.headRefOid.trim(),
    headRefName: parsed.headRefName.trim(),
    baseRefName: parsed.baseRefName.trim(),
  };
}

/** Executes `gh pr merge --merge [--delete-branch] --match-head-commit <sha> --body-file <tmp>` strictly from a human TTY. */
export async function executeSafePrMerge(
  params: ExecuteSafePrMergeParams = {},
): Promise<ExecuteSafePrMergeResult> {
  const env = params.env ?? process.env;
  const bypassTty = params[TEST_TTY_BYPASS_SYMBOL] === true;
  if (!bypassTty && isAgentOrNonInteractive(env, params.isTty ?? Boolean(process.stdin.isTTY))) {
    throw new SplitScopeError(
      "REVIEW_NONINTERACTIVE_FORBIDDEN",
      "pr merge is restricted to interactive human TTY sessions (agents cannot merge PRs into main).",
    );
  }
  const ws = resolveGitWorkspace(params.cwd);
  const baseRef = validateSafeCommitishRef(params.baseRef ?? "main", "baseRef");
  const headRef = validateSafeCommitishRef(params.headRef ?? "HEAD", "headRef");
  const safeSignersFromRef =
    params.signersFromRef !== undefined
      ? validateSafeCommitishRef(params.signersFromRef, "signersFromRef")
      : undefined;
  const safePrRef = params.prRef !== undefined ? validatePrRef(params.prRef) : undefined;
  let remote: string;
  try {
    remote = rejectNotesReference(params.remote ?? "origin", "remote");
  } catch (err: unknown) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      err instanceof Error ? err.message : `Invalid remote "${params.remote ?? ""}".`,
    );
  }
  const expectedHeadSha = execGitSafe(["rev-parse", "--verify", `${headRef}^{commit}`], {
    cwd: ws.worktreeRoot,
  }).stdout;
  const normalizedBaseBranch = baseRef
    .replace(/^refs\/heads\//, "")
    .replace(/^refs\/remotes\/origin\//, "")
    .replace(/^origin\//, "");

  let remoteVerified = false;
  let remotePrHeadBranch: string | undefined;
  if (!params.dryRun || params.inspectRemotePrFn) {
    const remotePr = params.inspectRemotePrFn
      ? params.inspectRemotePrFn(safePrRef)
      : queryGitHubPullRequestHead(ws.worktreeRoot, safePrRef);
    remoteVerified = true;
    remotePrHeadBranch = remotePr.headRefName;
    const remoteState = (remotePr.state ?? "").trim().toUpperCase();
    if (remoteState !== "OPEN") {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        `Remote PR must be OPEN (got state: "${remotePr.state ?? "undefined"}").`,
      );
    }
    if (remotePr.headRefOid.toLowerCase() !== expectedHeadSha.toLowerCase()) {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        `Remote PR head (${remotePr.headRefOid.slice(0, 7)}) does not match verified local commit (${expectedHeadSha.slice(0, 7)}).`,
      );
    }
    if (remotePr.baseRefName !== normalizedBaseBranch) {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        `Remote PR base "${remotePr.baseRefName}" does not match --base "${normalizedBaseBranch}".`,
      );
    }
    if (!params.headRef && ws.currentBranch && remotePr.headRefName !== ws.currentBranch) {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        `Remote PR branch "${remotePr.headRefName}" does not match current worktree branch "${ws.currentBranch}".`,
      );
    }
  }

  const headBranchForWorktreeCheck =
    remotePrHeadBranch ??
    (params.headRef &&
    params.headRef.trim() !== "HEAD" &&
    !/^[0-9a-f]{7,64}$/i.test(params.headRef.trim())
      ? params.headRef.trim().replace(/^refs\/heads\//, "")
      : !params.headRef
        ? ws.currentBranch
        : null);

  let heldByOtherWorktree = false;
  if (params.deleteBranch !== false && headBranchForWorktreeCheck) {
    try {
      const currentWs = resolveGitWorkspace(params.cwd);
      heldByOtherWorktree = isBranchHeldByOtherWorktree(currentWs, headBranchForWorktreeCheck);
    } catch {
      heldByOtherWorktree = false;
    }
  }
  const shouldGhDeleteBranch = params.deleteBranch !== false && !heldByOtherWorktree;

  const trailerPack = await buildPrMergeTrailersBody({
    cwd: ws.worktreeRoot,
    baseRef,
    headRef: expectedHeadSha,
    requireSshsig: params.requireSshsig,
    signersFromRef: safeSignersFromRef,
    allowedSignersContent: params.allowedSignersContent,
    bootstrapReviewers: params.bootstrapReviewers,
    env,
  });

  if (params.dryRun) {
    const dryBodyFile = path.join(os.tmpdir(), "lognexus-pr-merge-dry-run", "merge-body.txt");
    const ghArgs = [
      "pr",
      "merge",
      ...(safePrRef ? [safePrRef] : []),
      "--merge",
      ...(shouldGhDeleteBranch ? ["--delete-branch"] : []),
      "--match-head-commit",
      expectedHeadSha,
      "--body-file",
      dryBodyFile,
    ];
    return {
      merged: false,
      headSha: expectedHeadSha,
      remoteVerified,
      requireSshsig: trailerPack.requireSshsig,
      body: trailerPack.body,
      ghArgs,
    };
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lognexus-pr-merge-"));
  if (process.platform !== "win32") await fsp.chmod(tmpDir, 0o700);
  const bodyFile = path.join(tmpDir, "merge-body.txt");
  const ghArgs = [
    "pr",
    "merge",
    ...(safePrRef ? [safePrRef] : []),
    "--merge",
    ...(shouldGhDeleteBranch ? ["--delete-branch"] : []),
    "--match-head-commit",
    expectedHeadSha,
    "--body-file",
    bodyFile,
  ];

  try {
    await fsp.writeFile(bodyFile, Buffer.from(trailerPack.body, "utf8"));
    if (params.ghMergeExecFn) {
      params.ghMergeExecFn(ghArgs, trailerPack.body);
    } else if (params.quiet) {
      try {
        execFileSync("gh", ghArgs, {
          cwd: ws.worktreeRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          shell: false,
        });
      } catch (err: unknown) {
        const stderr = (err as { stderr?: string | Buffer })?.stderr;
        const msg = stderr
          ? String(stderr).trim()
          : err instanceof Error
            ? err.message
            : String(err);
        throw new SplitScopeError("REVIEW_INVALID_STATE", `gh pr merge failed: ${msg}`);
      }
    } else {
      execFileSync("gh", ghArgs, { cwd: ws.worktreeRoot, stdio: "inherit", shell: false });
    }
    if (heldByOtherWorktree && params.deleteBranch !== false && headBranchForWorktreeCheck) {
      execGitSafe(["push", remote, "--delete", headBranchForWorktreeCheck], {
        cwd: ws.worktreeRoot,
        allowNonZero: true,
      });
    }
    return {
      merged: true,
      headSha: expectedHeadSha,
      remoteVerified,
      requireSshsig: trailerPack.requireSshsig,
      body: trailerPack.body,
      ghArgs,
    };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
