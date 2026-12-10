import { execFileSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseIdentity, resolveEnforcedGateFromRef } from "../audit/audit.js";
import { loadAuditPolicyFromGitRef, resolveEffectiveSshsigRequirement } from "../audit/policy.js";
import {
  assertCleanCommitMetadata,
  evaluateReviewerSeparation,
  readRangeCommits,
  TEST_TTY_BYPASS_SYMBOL,
  verifyBranchReviews,
} from "../audit/sshsig-review.js";
import { execGitSafe, resolveGitWorkspace } from "../git/git-safe.js";
import { isInvalidPlaceholderIdentity } from "../state/split-scope.js";
import { isAgentOrNonInteractive, SplitScopeError } from "../utils/ntfs-io.js";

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
  deleteBranch?: boolean;
  dryRun?: boolean;
  requireSshsig?: boolean;
  signersFromRef?: string;
  allowedSignersContent?: string;
  bootstrapReviewers?: readonly string[];
  inspectRemotePrFn?: (prRef?: string) => RemotePullRequestHeadInfo;
  ghMergeExecFn?: (ghArgs: string[], body: string) => void;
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

/** Builds deterministic LF-delimited PR merge trailers using opt-in sshsig or standard review-gate checks. */
export async function buildPrMergeTrailersBody(
  params: BuildPrMergeTrailersParams = {},
): Promise<BuildPrMergeTrailersResult> {
  const ws = resolveGitWorkspace(params.cwd);
  const baseRef = params.baseRef ?? "main";
  const headRef = params.headRef ?? "HEAD";
  const baseSha = execGitSafe(["rev-parse", "--verify", `${baseRef}^{commit}`], {
    cwd: ws.worktreeRoot,
  }).stdout;
  const headSha = execGitSafe(["rev-parse", "--verify", `${headRef}^{commit}`], {
    cwd: ws.worktreeRoot,
  }).stdout;
  const mergeBase = execGitSafe(["merge-base", baseSha, headSha], { cwd: ws.worktreeRoot }).stdout;

  const policyAtBase = loadAuditPolicyFromGitRef(baseSha, ws.worktreeRoot);
  const signersAnchor = params.signersFromRef ?? baseSha;
  const effectiveRequireSshsig = resolveEffectiveSshsigRequirement({
    baseRef: signersAnchor,
    targetDir: ws.worktreeRoot,
    policyAtBase,
    explicitRequireSshsig: params.requireSshsig,
  });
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
      signersFromRef: params.signersFromRef,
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
      if (!trimmed) continue;
      if (parseIdentity(trimmed)?.family === "gemini/unresolved") {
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

  const reviewers = Array.from(reviewersSet);
  const ratifiedLines = Array.from(ratifiedLinesSet);
  const lines = [
    ...plannedBy.map((p) => `Planned-by: ${p}`),
    ...ratifiedLines,
    ...authors.map((a) => `Authored-by: ${a}`),
    ...reviewers.map((r) => `Reviewed-by: ${r}`),
  ];

  return {
    body: `${lines.join("\n")}\n`,
    plannedBy,
    authors,
    reviewers,
    ratifiedLines,
    requireSshsig: effectiveRequireSshsig,
  };
}

/** Queries open GitHub PR metadata via `gh pr view --json`. */
export function queryGitHubPullRequestHead(cwd: string, prRef?: string): RemotePullRequestHeadInfo {
  const ghViewArgs = [
    "pr",
    "view",
    ...(prRef ? [prRef] : []),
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
  const baseRef = params.baseRef ?? "main";
  const headRef = params.headRef ?? "HEAD";
  const expectedHeadSha = execGitSafe(["rev-parse", "--verify", `${headRef}^{commit}`], {
    cwd: ws.worktreeRoot,
  }).stdout;
  const normalizedBaseBranch = baseRef
    .replace(/^refs\/heads\//, "")
    .replace(/^refs\/remotes\/origin\//, "")
    .replace(/^origin\//, "");

  let remoteVerified = false;
  if (!params.dryRun || params.inspectRemotePrFn) {
    const remotePr = params.inspectRemotePrFn
      ? params.inspectRemotePrFn(params.prRef)
      : queryGitHubPullRequestHead(ws.worktreeRoot, params.prRef);
    remoteVerified = true;
    if (remotePr.state !== undefined && remotePr.state.trim().toUpperCase() !== "OPEN") {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        `Remote PR must be OPEN (got state: "${remotePr.state}").`,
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

  const trailerPack = await buildPrMergeTrailersBody({
    cwd: ws.worktreeRoot,
    baseRef,
    headRef: expectedHeadSha,
    requireSshsig: params.requireSshsig,
    signersFromRef: params.signersFromRef,
    allowedSignersContent: params.allowedSignersContent,
    bootstrapReviewers: params.bootstrapReviewers,
    env,
  });

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lognexus-pr-merge-"));
  if (process.platform !== "win32") await fsp.chmod(tmpDir, 0o700);
  const bodyFile = path.join(tmpDir, "merge-body.txt");
  const ghArgs = [
    "pr",
    "merge",
    ...(params.prRef ? [params.prRef] : []),
    "--merge",
    ...(params.deleteBranch !== false ? ["--delete-branch"] : []),
    "--match-head-commit",
    expectedHeadSha,
    "--body-file",
    bodyFile,
  ];

  try {
    if (params.dryRun) {
      return {
        merged: false,
        headSha: expectedHeadSha,
        remoteVerified,
        requireSshsig: trailerPack.requireSshsig,
        body: trailerPack.body,
        ghArgs,
      };
    }
    await fsp.writeFile(bodyFile, Buffer.from(trailerPack.body, "utf8"));
    if (params.ghMergeExecFn) {
      params.ghMergeExecFn(ghArgs, trailerPack.body);
    } else {
      execFileSync("gh", ghArgs, { cwd: ws.worktreeRoot, stdio: "inherit", shell: false });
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
