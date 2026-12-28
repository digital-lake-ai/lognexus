import { runAuditV2 } from "./audit/audit-v2.js";
import { loadAuditPolicyFromGitRef, resolveEffectiveProtectedPatterns } from "./audit/policy.js";
import {
  type BranchVerificationResult,
  prepareTaskReview,
  readPendingReview,
  resolveLatestPendingReview,
  signTaskReview,
  validateSafeCommitishRef,
  verifyBranchReviews,
} from "./audit/sshsig-review.js";
import { execGitSafe, resolveGitWorkspace } from "./git/git-safe.js";
import { syncNotes } from "./notes/ndjson-notes.js";
import { executeSafePrMerge } from "./pr/merge.js";
import { executeSafeSeal, listActiveScopes, mergeRatifiedBlobs } from "./pr/seal.js";
import { parseSetTaskArgs, setSubtask } from "./state/manager.js";
import {
  bindWorktreeToScope,
  checkActiveScopeOverlaps,
  clearWorktreeBinding,
  compareTaskIdsNatural,
  computeBranchRatifiableBlobs,
  computeLocalGuardHashes,
  detectBranchRangeDrift,
  detectWorkingTreeDrift,
  gcOrphanScopes,
  initializeScopeState,
  inspectScopeContract,
  isInvalidPlaceholderIdentity,
  mutateScopeState,
  resetScope,
  resolveScope,
} from "./state/split-scope.js";
import { maybePromptGitHubStar } from "./ui/star-prompt.js";
import { isAgentOrNonInteractive, SplitScopeError } from "./utils/ntfs-io.js";

interface ParsedFlags {
  positional: string[];
  values: Map<string, string[]>;
  booleans: Set<string>;
}

function parseCliFlags(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  booleanFlags: ReadonlySet<string>,
  commandLabel: string,
): ParsedFlags {
  const positional: string[] = [];
  const values = new Map<string, string[]>();
  const booleans = new Set<string>();

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("-") || arg === "-") {
      positional.push(arg);
      continue;
    }

    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (!valueFlags.has(flag)) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Unknown option "${flag}" for ${commandLabel}.`,
        );
      }
      if (!val || val.startsWith("-")) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Missing or invalid value for "${flag}" in ${commandLabel}.`,
        );
      }
      const list = values.get(flag) ?? [];
      list.push(val);
      values.set(flag, list);
      continue;
    }

    if (booleanFlags.has(arg)) {
      booleans.add(arg);
      continue;
    }

    if (valueFlags.has(arg)) {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Missing or invalid value for "${arg}" in ${commandLabel}.`,
        );
      }
      i += 1;
      const list = values.get(arg) ?? [];
      list.push(next);
      values.set(arg, list);
      continue;
    }

    throw new SplitScopeError("INVALID_CLI_ARGS", `Unknown option "${arg}" for ${commandLabel}.`);
  }

  return { positional, values, booleans };
}

function getLastFlagValue(parsed: ParsedFlags, flag: string): string | undefined {
  const list = parsed.values.get(flag);
  return list && list.length > 0 ? list[list.length - 1] : undefined;
}

function parseRatifiedPairs(entries: readonly string[]): Record<string, string> | undefined {
  if (entries.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const entry of entries) {
    const eqIdx = entry.indexOf("=");
    if (eqIdx <= 0) {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        `Invalid --ratify "${entry}". Expected <repo-relative-path>=<40/64-hex-oid|DELETED>.`,
      );
    }
    const relPath = entry.slice(0, eqIdx).trim().replace(/\\/g, "/").replace(/^\.\//, "");
    const rawVal = entry.slice(eqIdx + 1).trim();
    if (!relPath || relPath.startsWith("/") || relPath.split("/").includes("..")) {
      throw new SplitScopeError("REVIEW_INVALID_STATE", `Unsafe --ratify path "${relPath}".`);
    }
    if (rawVal.toUpperCase() === "DELETED") {
      out[relPath] = "DELETED";
    } else if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(rawVal)) {
      out[relPath] = rawVal.toLowerCase();
    } else {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        `Invalid --ratify OID "${rawVal}" for "${relPath}". Expected 40/64-hex OID or DELETED.`,
      );
    }
  }
  return out;
}

function parsePositiveIntArg(raw: string, flag: string): number {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      `Invalid ${flag} value "${raw}". Expected positive integer.`,
    );
  }
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(num)) {
    throw new SplitScopeError("INVALID_CLI_ARGS", `Invalid ${flag} value "${raw}".`);
  }
  return num;
}

export type CliRole = "orchestrator" | "builder" | "reviewer";

const VALID_CLI_ROLES = new Set<string>(["orchestrator", "builder", "reviewer"]);
const TASK_SET_VALUE_FLAGS = new Set([
  "--id",
  "--title",
  "--tier",
  "--allowed",
  "--forbidden",
  "--budget",
  "--verify",
  "--verify-file",
  "--assignee",
  "--isolation",
  "--swarm-workers",
  "--swarm-posts",
  "--scope",
  "--planned-by",
  "--disjoint",
]);

/** Validates `--role` against `LOGNEXUS_ROLE`, throwing `REVIEW_ROLE_FORBIDDEN` on contradiction. */
export function resolveEffectiveCliRole(
  explicitRole: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): CliRole | undefined {
  const rawEnv = (env.LOGNEXUS_ROLE ?? "").trim().toLowerCase();
  const rawFlag = explicitRole !== undefined ? explicitRole.trim().toLowerCase() : undefined;
  if (rawFlag !== undefined && !VALID_CLI_ROLES.has(rawFlag)) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      `Invalid --role "${explicitRole}". Expected one of: orchestrator, builder, reviewer.`,
    );
  }
  if (rawEnv && rawFlag && rawEnv !== rawFlag) {
    throw new SplitScopeError(
      "REVIEW_ROLE_FORBIDDEN",
      `--role "${rawFlag}" contradicts LOGNEXUS_ROLE="${env.LOGNEXUS_ROLE}".`,
    );
  }
  if (rawFlag !== undefined) {
    return rawFlag as CliRole;
  }
  if (rawEnv && VALID_CLI_ROLES.has(rawEnv)) {
    return rawEnv as CliRole;
  }
  return undefined;
}

/** Extracts `--role <val>` / `--role=<val>` while skipping values of `valueTakingFlags` and stopping at `--`. */
export function extractCliRoleFlag(
  args: readonly string[],
  valueTakingFlags: ReadonlySet<string> = new Set(),
): { role?: CliRole; rest: string[] } {
  const rest: string[] = [];
  let role: CliRole | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      rest.push(...args.slice(i));
      break;
    }
    if (arg === "--role" || arg.startsWith("--role=")) {
      const rawVal = arg === "--role" ? args[++i] : arg.slice("--role=".length);
      if (!rawVal || rawVal.startsWith("-")) {
        throw new SplitScopeError("INVALID_CLI_ARGS", 'Missing or invalid value for "--role".');
      }
      const norm = rawVal.trim().toLowerCase();
      if (!VALID_CLI_ROLES.has(norm)) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Invalid --role "${rawVal}". Expected one of: orchestrator, builder, reviewer.`,
        );
      }
      if (role !== undefined && role !== norm) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Conflicting --role values ("${role}" vs "${norm}").`,
        );
      }
      role = norm as CliRole;
      continue;
    }
    rest.push(arg);
    if (valueTakingFlags.has(arg) && i + 1 < args.length) {
      i += 1;
      rest.push(args[i] ?? "");
    }
  }

  return { role, rest };
}

function getValidatedRoleFlag(parsed: ParsedFlags): string | undefined {
  const list = parsed.values.get("--role");
  if (!list || list.length === 0) return undefined;
  const first = list[0]?.trim().toLowerCase();
  for (const val of list.slice(1)) {
    if (val.trim().toLowerCase() !== first) {
      throw new SplitScopeError(
        "INVALID_CLI_ARGS",
        `Conflicting --role values ("${first}" vs "${val}").`,
      );
    }
  }
  return first;
}

/** CLI handler for `lognexus seal`. */
export async function handleSealCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const parsed = parseCliFlags(
    args,
    new Set(["--scope", "--pr", "--base", "--remote", "--key", "--signer", "--ratify", "--role"]),
    new Set([
      "--dry-run",
      "--json",
      "--no-color",
      "--require-sshsig",
      "--no-sshsig",
      "--normalize-notes",
      "--ratify-protected",
    ]),
    "seal",
  );
  if (parsed.positional.length > 0) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      `Unexpected positional argument "${parsed.positional[0]}" for seal.`,
    );
  }
  const flagRole = getValidatedRoleFlag(parsed);
  const effectiveRole = resolveEffectiveCliRole(flagRole, env);
  if (effectiveRole === "builder") {
    throw new SplitScopeError(
      "REVIEW_ROLE_FORBIDDEN",
      `Role "${flagRole ?? env.LOGNEXUS_ROLE}" cannot run seal.`,
    );
  }
  const requireSshsigFlag = parsed.booleans.has("--require-sshsig");
  const noSshsigFlag = parsed.booleans.has("--no-sshsig");
  if (requireSshsigFlag && noSshsigFlag) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      "Cannot combine --require-sshsig and --no-sshsig.",
    );
  }
  const effectiveEnv: NodeJS.ProcessEnv = parsed.booleans.has("--no-color")
    ? { ...env, NO_COLOR: "1" }
    : env;
  const result = await executeSafeSeal({
    cwd: process.cwd(),
    explicitScope: getLastFlagValue(parsed, "--scope"),
    prRef: getLastFlagValue(parsed, "--pr"),
    baseRef: getLastFlagValue(parsed, "--base") ?? "main",
    remote: getLastFlagValue(parsed, "--remote") ?? "origin",
    keyPath: getLastFlagValue(parsed, "--key"),
    signer: getLastFlagValue(parsed, "--signer"),
    ratifiedBlobs: parseRatifiedPairs(parsed.values.get("--ratify") ?? []),
    ratifyProtected: parsed.booleans.has("--ratify-protected"),
    requireSshsig: requireSshsigFlag ? true : noSshsigFlag ? false : undefined,
    dryRun: parsed.booleans.has("--dry-run"),
    normalizeNotes: parsed.booleans.has("--normalize-notes"),
    env: effectiveEnv,
  });

  if (parsed.booleans.has("--json")) {
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  if (result.dryRun) {
    console.log(result.renderedHud ?? "");
    return 0;
  }

  console.log(
    `[OK] Sealed ${result.branch} -> ${result.baseBranch} (${result.tipSha.slice(0, 7)}) | sshsig: ${result.requireSshsig ? "STRICT" : "STANDARD"}`,
  );
  if (result.postPullNotice) {
    console.log(result.postPullNotice);
  }
  if (result.residuals) {
    if (result.residuals.cleanedFreeBranches.length > 0) {
      console.log(`     Cleaned free branches: ${result.residuals.cleanedFreeBranches.join(", ")}`);
    }
    if (result.residuals.failedFreeBranches.length > 0) {
      console.error(
        `[WARN] Branches not deleted: ${result.residuals.failedFreeBranches.join(", ")}`,
      );
    }
    for (const wt of result.residuals.retainedWorktrees) {
      console.log(`[WORKTREE] Retained (${wt.state}): ${wt.worktreePath} [${wt.branch}]`);
      if (wt.state === "clean") {
        console.log(`           Manual remove: ${wt.removeCommand}`);
      } else {
        console.error(
          `[WARN] Dirty worktree retained (${wt.worktreePath}); inspect changes before removing.`,
        );
      }
    }
  }
  if (result.merged) {
    try {
      await maybePromptGitHubStar({
        cwd: process.cwd(),
        baseRef: result.baseBranch,
        tipSha: result.tipSha,
        branch: result.branch,
        scopeKey: result.scopeKey,
        env: effectiveEnv,
      });
    } catch {
      // Non-invasive star prompt must never fail a completed seal.
    }
  }
  return 0;
}

/** CLI handler for `lognexus check-protected`. */
export async function handleCheckProtectedCli(args: readonly string[]): Promise<number> {
  for (const blocked of ["--allow-system-paths", "--from-trailers", "--ratified"]) {
    if (args.includes(blocked) || args.some((a) => a.startsWith(`${blocked}=`))) {
      throw new SplitScopeError(
        "REVIEW_INVALID_STATE",
        `Unsigned bypass/ratification flag "${blocked}" is forbidden; ratify via 'review sign --ratify <path>=<fullOid|DELETED>'.`,
      );
    }
  }

  const parsed = parseCliFlags(
    args,
    new Set(["--base", "--head", "--signers-from"]),
    new Set(["--print-ratify"]),
    "check-protected",
  );
  if (parsed.positional.length > 0) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      `Unexpected positional argument "${parsed.positional[0]}" for check-protected.`,
    );
  }

  const baseRef = validateSafeCommitishRef(getLastFlagValue(parsed, "--base") ?? "main", "base");
  const headRef = validateSafeCommitishRef(getLastFlagValue(parsed, "--head") ?? "HEAD", "head");
  const signersFromRaw = getLastFlagValue(parsed, "--signers-from");
  const signersFrom =
    signersFromRaw !== undefined
      ? validateSafeCommitishRef(signersFromRaw, "signersFrom")
      : undefined;

  const ws = resolveGitWorkspace(process.cwd());
  const baseSha = execGitSafe(["rev-parse", "--verify", `${baseRef}^{commit}`], {
    cwd: ws.worktreeRoot,
  }).stdout;
  const headSha = execGitSafe(["rev-parse", "--verify", `${headRef}^{commit}`], {
    cwd: ws.worktreeRoot,
  }).stdout;
  let signersSha: string | undefined;
  if (signersFrom !== undefined) {
    const signersRes = execGitSafe(["rev-parse", "--verify", `${signersFrom}^{commit}`], {
      cwd: ws.worktreeRoot,
      allowNonZero: true,
    });
    if (signersRes.exitCode !== 0 || !signersRes.stdout) {
      throw new SplitScopeError(
        "INVALID_CLI_ARGS",
        `Invalid or unresolvable --signers-from "${signersFrom}".`,
      );
    }
    signersSha = signersRes.stdout;
  }

  const policyAtBase = loadAuditPolicyFromGitRef(baseSha, ws.worktreeRoot);
  if (!policyAtBase.valid) {
    throw new SplitScopeError(
      "REVIEW_INVALID_STATE",
      `Invalid .lognexus/policy.json at base "${baseRef}": ${policyAtBase.errors.join("; ")}`,
    );
  }
  const protectedPatterns = resolveEffectiveProtectedPatterns(policyAtBase);

  const initial = detectBranchRangeDrift(
    ws,
    baseSha,
    headSha,
    { allowedFiles: ["**/*"], forbiddenFiles: [] },
    { protectedPatterns },
  );

  if (parsed.booleans.has("--print-ratify")) {
    const computed = computeBranchRatifiableBlobs(ws, baseSha, headSha);
    for (const relPath of computed.omittedCaseVariants) {
      console.error(
        `[WARN] Omitting non-canonical casing protected path "${relPath}" from --print-ratify.`,
      );
    }
    const flags: string[] = [];
    for (const entry of computed.entries) {
      console.error(`[RATIFY] ${entry.change} ${entry.path} -> ${entry.oid}`);
      flags.push(`--ratify ${entry.path}=${entry.oid}`);
    }
    if (flags.length === 0) {
      console.error("[INFO] No ratifiable protected paths modified between --base and --head.");
    } else {
      console.log(flags.join(" "));
    }
    return 0;
  }

  if (initial.clean) {
    console.log(JSON.stringify({ clean: true, forbiddenTouched: [], ratifiedBlobs: {} }, null, 2));
    return 0;
  }

  const reviewRes: BranchVerificationResult = await verifyBranchReviews({
    cwd: ws.worktreeRoot,
    baseRefOrSha: baseSha,
    headRefOrSha: headSha,
    signersFromRef: signersSha,
  });
  const finalReport = detectBranchRangeDrift(
    ws,
    baseSha,
    headSha,
    { allowedFiles: ["**/*"], forbiddenFiles: [] },
    { ratifiedBlobs: reviewRes.ratifiedBlobs, protectedPatterns },
  );
  const clean = finalReport.clean && reviewRes.valid;
  console.log(
    JSON.stringify(
      {
        clean,
        forbiddenTouched: finalReport.forbiddenTouched,
        ratifiedBlobs: reviewRes.ratifiedBlobs,
        reviewValid: reviewRes.valid,
        errors: reviewRes.errors,
      },
      null,
      2,
    ),
  );
  return clean ? 0 : 1;
}

/** CLI handler for `lognexus review`. */
export async function handleReviewCli(args: readonly string[]): Promise<number> {
  const sub = args[0]?.toLowerCase();
  const rest = args.slice(1);

  switch (sub) {
    case "prepare": {
      const parsed = parseCliFlags(
        rest,
        new Set([
          "--task",
          "--verdict",
          "--summary",
          "--reviewer",
          "--scope",
          "--role",
          "--cli-friction",
          "--contract-drift",
          "--template-ux",
        ]),
        new Set(["--all-commits"]),
        "review prepare",
      );
      const flagRole = getValidatedRoleFlag(parsed);
      const effectiveRole = resolveEffectiveCliRole(flagRole, process.env);
      if (effectiveRole === "builder") {
        throw new SplitScopeError(
          "REVIEW_ROLE_FORBIDDEN",
          `Role "${flagRole ?? process.env.LOGNEXUS_ROLE}" cannot run review prepare.`,
        );
      }
      const taskId = getLastFlagValue(parsed, "--task") ?? parsed.positional[0];
      const verdictRaw = getLastFlagValue(parsed, "--verdict")?.toUpperCase();
      const summary = getLastFlagValue(parsed, "--summary");
      const reviewer = getLastFlagValue(parsed, "--reviewer");
      if (
        !taskId ||
        (verdictRaw !== "APPROVED" && verdictRaw !== "CHANGES_REQUESTED") ||
        !summary ||
        !reviewer
      ) {
        throw new SplitScopeError(
          "REVIEW_INVALID_STATE",
          "Usage: lognexus review prepare <taskId> --verdict <APPROVED|CHANGES_REQUESTED> --summary <text> --reviewer <identity> [--all-commits] [--cli-friction <text>] [--contract-drift <text>] [--template-ux <text>] [--scope <key>]",
        );
      }
      const cliFriction = getLastFlagValue(parsed, "--cli-friction");
      const contractDrift = getLastFlagValue(parsed, "--contract-drift");
      const templateUx = getLastFlagValue(parsed, "--template-ux");
      const pending = await prepareTaskReview({
        cwd: process.cwd(),
        explicitScope: getLastFlagValue(parsed, "--scope"),
        taskId,
        verdict: verdictRaw,
        summary,
        reviewer,
        allRangeCommits: parsed.booleans.has("--all-commits"),
        ...(cliFriction !== undefined ? { cliFriction } : {}),
        ...(contractDrift !== undefined ? { contractDrift } : {}),
        ...(templateUx !== undefined ? { templateUx } : {}),
      });
      console.log(JSON.stringify(pending, null, 2));
      return 0;
    }

    case "show": {
      const parsed = parseCliFlags(
        rest,
        new Set(["--task", "--scope"]),
        new Set(["--json", "--markdown"]),
        "review show",
      );
      if (parsed.booleans.has("--json") && parsed.booleans.has("--markdown")) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          "Cannot combine --json and --markdown in review show.",
        );
      }
      if (parsed.positional.length > 1) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Unexpected positional argument "${parsed.positional[1]}" for review show.`,
        );
      }
      const taskId = getLastFlagValue(parsed, "--task") ?? parsed.positional[0];
      const pending = await resolveLatestPendingReview({
        cwd: process.cwd(),
        explicitScope: getLastFlagValue(parsed, "--scope"),
        ...(taskId !== undefined ? { taskId } : {}),
      });
      if (!pending) {
        throw new SplitScopeError(
          "REVIEW_INVALID_STATE",
          taskId
            ? `No pending review found for "${taskId}".`
            : "No pending review found in active scope.",
        );
      }
      if (parsed.booleans.has("--markdown")) {
        const lines = [
          `# Pending Review: ${pending.task} [${pending.verdict}]`,
          "",
          `- Scope: ${pending.scope}`,
          `- Reviewer: ${pending.reviewer}`,
          `- Author Family: ${pending.authorFamily}`,
          `- Gate Mode: ${pending.gateMode}`,
          `- Tip SHA: ${pending.tipSha}`,
          `- Tree SHA: ${pending.treeSha}`,
          `- Commits: ${pending.commits.join(", ")}`,
          `- Prepared At: ${pending.preparedAt}`,
          "",
          pending.summary,
        ];
        console.log(lines.join("\n"));
      } else {
        console.log(JSON.stringify(pending, null, 2));
      }
      return 0;
    }

    case "sign": {
      const parsed = parseCliFlags(
        rest,
        new Set(["--task", "--key", "--signer", "--ratify", "--scope", "--role"]),
        new Set(["--ratify-protected"]),
        "review sign",
      );
      const flagRole = getValidatedRoleFlag(parsed);
      const effectiveRole = resolveEffectiveCliRole(flagRole, process.env);
      if (effectiveRole === "builder") {
        throw new SplitScopeError(
          "REVIEW_ROLE_FORBIDDEN",
          `Role "${flagRole ?? process.env.LOGNEXUS_ROLE}" cannot run review sign.`,
        );
      }
      const taskId = getLastFlagValue(parsed, "--task") ?? parsed.positional[0];
      const keyPath = getLastFlagValue(parsed, "--key");
      const signer = getLastFlagValue(parsed, "--signer");
      const explicitScope = getLastFlagValue(parsed, "--scope");
      if (!taskId || !keyPath || !signer) {
        throw new SplitScopeError(
          "REVIEW_INVALID_STATE",
          "Usage: lognexus review sign <taskId> --key <path> --signer <principal> [--ratify <path>=<oid|DELETED>] [--ratify-protected] [--scope <key>]",
        );
      }
      let ratifiedBlobs = parseRatifiedPairs(parsed.values.get("--ratify") ?? []);
      if (parsed.booleans.has("--ratify-protected")) {
        if (isAgentOrNonInteractive()) {
          throw new SplitScopeError(
            "REVIEW_NONINTERACTIVE_FORBIDDEN",
            "review sign --ratify-protected requires an interactive human TTY without agent environment variables.",
          );
        }
        const resolved = await resolveScope({
          cwd: process.cwd(),
          explicitScope,
        });
        if (resolved.kind !== "SCOPED") {
          throw new SplitScopeError("SCOPE_UNSCOPED", "No active scope.");
        }
        const pending = await readPendingReview({
          cwd: process.cwd(),
          explicitScope,
          taskId,
        });
        if (!pending) {
          throw new SplitScopeError(
            "REVIEW_INVALID_STATE",
            `No pending review found for "${taskId}".`,
          );
        }
        const baseSha =
          resolved.state?.baseSha ??
          execGitSafe(["merge-base", "main", resolved.branch], {
            cwd: resolved.workspace.worktreeRoot,
          }).stdout;
        const computed = computeBranchRatifiableBlobs(resolved.workspace, baseSha, pending.tipSha);
        for (const omitted of computed.omittedCaseVariants) {
          console.error(
            `[WARN] Omitting non-canonical casing protected path "${omitted}" from --ratify-protected.`,
          );
        }
        for (const entry of computed.entries) {
          console.error(`[RATIFY] ${entry.change} ${entry.path} -> ${entry.oid}`);
        }
        ratifiedBlobs = mergeRatifiedBlobs(computed.ratifiedBlobs, ratifiedBlobs);
      }
      const att = await signTaskReview({
        cwd: process.cwd(),
        explicitScope,
        taskId,
        keyPath,
        signer,
        ratifiedBlobs,
      });
      console.log(JSON.stringify(att, null, 2));
      return 0;
    }

    case "verify": {
      const parsed = parseCliFlags(
        rest,
        new Set(["--base", "--head", "--signers-from"]),
        new Set(["--json"]),
        "review verify",
      );
      if (parsed.positional.length > 0) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Unexpected positional argument "${parsed.positional[0]}" for review verify.`,
        );
      }
      const res = await verifyBranchReviews({
        cwd: process.cwd(),
        baseRefOrSha: getLastFlagValue(parsed, "--base") ?? "main",
        headRefOrSha: getLastFlagValue(parsed, "--head") ?? "HEAD",
        signersFromRef: getLastFlagValue(parsed, "--signers-from"),
      });
      console.log(JSON.stringify(res, null, 2));
      return res.valid ? 0 : 1;
    }

    case "status": {
      const parsed = parseCliFlags(
        rest,
        new Set(["--scope", "--task", "--base"]),
        new Set(["--json"]),
        "review status",
      );
      const explicitScope = getLastFlagValue(parsed, "--scope");
      const taskId = getLastFlagValue(parsed, "--task") ?? parsed.positional[0];
      if (taskId) {
        const pending = await readPendingReview({
          cwd: process.cwd(),
          explicitScope,
          taskId,
        });
        console.log(JSON.stringify({ taskId, pending }, null, 2));
        return 0;
      }
      const scopes = await listActiveScopes({
        cwd: process.cwd(),
        baseBranch: getLastFlagValue(parsed, "--base") ?? "main",
      });
      if (parsed.booleans.has("--json")) {
        console.log(JSON.stringify(scopes, null, 2));
        return 0;
      }
      if (scopes.length === 0) {
        console.log("[EMPTY] No active scopes with review state.");
        return 0;
      }
      for (const s of scopes) {
        const revLabel = s.approvedReviewTask
          ? `APPROVED by ${s.approvedReviewer ?? "reviewer"} (${s.approvedReviewTask})`
          : s.changesRequestedTasks && s.changesRequestedTasks.length > 0
            ? `CHANGES_REQUESTED (${s.changesRequestedTasks.join(", ")})`
            : "pending review";
        console.log(`${s.scopeKey} [${s.branch} @ ${s.tipSha.slice(0, 7)}] ${revLabel}`);
      }
      return 0;
    }

    default:
      console.error(
        `Unknown review subcommand: ${sub ?? "(none)"}. Expected: prepare, show, sign, verify, status.\n`,
      );
      return 1;
  }
}

/** CLI handler for `lognexus scope`. */
export async function handleScopeCli(
  args: readonly string[],
  cwd: string = process.cwd(),
): Promise<number> {
  const sub = args[0]?.toLowerCase();
  const rest = args.slice(1);

  switch (sub) {
    case "init": {
      const parsed = parseCliFlags(
        rest,
        new Set(["--branch", "--base", "--linked-issue", "--planned-by"]),
        new Set(),
        "scope init",
      );
      if (parsed.positional.length > 0) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Unexpected positional argument "${parsed.positional[0]}" for scope init.`,
        );
      }
      const ws = resolveGitWorkspace(cwd);
      const branch = getLastFlagValue(parsed, "--branch") ?? ws.currentBranch;
      if (!branch) {
        throw new SplitScopeError(
          "INVALID_CONTRACT_BRANCH",
          "Cannot initialize scope on detached HEAD without --branch.",
        );
      }
      const linkedRaw = getLastFlagValue(parsed, "--linked-issue");
      const linkedIssueId =
        linkedRaw !== undefined ? parsePositiveIntArg(linkedRaw, "--linked-issue") : undefined;
      const plannedBy = getLastFlagValue(parsed, "--planned-by");
      if (plannedBy !== undefined && isInvalidPlaceholderIdentity(plannedBy)) {
        throw new SplitScopeError(
          "REVIEW_GATE_VIOLATION",
          `Invalid --planned-by placeholder identity "${plannedBy}".`,
        );
      }
      const res = await initializeScopeState({
        cwd,
        branch,
        baseRefOrSha: getLastFlagValue(parsed, "--base") ?? "main",
        linkedIssueId,
        plannedBy,
      });
      if (res.kind !== "SCOPED") {
        throw new SplitScopeError("SCOPE_UNSCOPED", "Failed to initialize scope.");
      }
      console.log(`[OK] Initialized scope "${res.scopeKey}" -> ${res.stateFilePath}`);
      return 0;
    }

    case "list": {
      const parsed = parseCliFlags(rest, new Set(["--base"]), new Set(["--json"]), "scope list");
      if (parsed.positional.length > 0) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Unexpected positional argument "${parsed.positional[0]}" for scope list.`,
        );
      }
      const scopes = await listActiveScopes({
        cwd,
        baseBranch: getLastFlagValue(parsed, "--base") ?? "main",
      });
      if (parsed.booleans.has("--json")) {
        console.log(JSON.stringify(scopes, null, 2));
        return 0;
      }
      if (scopes.length === 0) {
        console.log("[EMPTY] No active scopes.");
        return 0;
      }
      for (const s of scopes) {
        const taskLabel = s.activeTask ? `task=${s.activeTask}` : "task=(none)";
        const revLabel = s.approvedReviewTask
          ? `review=APPROVED(${s.approvedReviewTask})`
          : s.changesRequestedTasks && s.changesRequestedTasks.length > 0
            ? `CHANGES_REQUESTED(${s.changesRequestedTasks.join(",")})`
            : "review=none";
        console.log(
          `${s.scopeKey} [${s.branch} @ ${s.tipSha.slice(0, 7)}] ${taskLabel} | ${revLabel}`,
        );
      }
      return 0;
    }

    case "status": {
      const parsed = parseCliFlags(rest, new Set(["--scope"]), new Set(["--json"]), "scope status");
      if (parsed.positional.length > 0) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Unexpected positional argument "${parsed.positional[0]}" for scope status.`,
        );
      }
      const explicitScope = getLastFlagValue(parsed, "--scope");
      const res = await resolveScope({ cwd, explicitScope });
      const nonInteractive = isAgentOrNonInteractive();
      if (res.kind === "UNSCOPED") {
        if (parsed.booleans.has("--json")) {
          console.log(JSON.stringify({ ...res, nonInteractive }, null, 2));
        } else {
          console.log(`[UNSCOPED] Branch: ${res.workspace.currentBranch ?? "(detached)"}`);
        }
        return 0;
      }
      const activeTask = res.state?.activeTask ? res.state.tasks[res.state.activeTask] : undefined;
      const drift = activeTask
        ? detectWorkingTreeDrift(res.workspace, activeTask, {
            guardHashes: res.state?.guardHashes,
          })
        : null;
      if (parsed.booleans.has("--json")) {
        console.log(
          JSON.stringify(
            {
              kind: res.kind,
              scopeKey: res.scopeKey,
              branch: res.branch,
              source: res.source,
              accessMode: res.accessMode,
              isStale: res.isStale,
              staleReason: res.staleReason,
              pinWarning: res.pinWarning,
              linkedIssueId: res.state?.linkedIssueId ?? null,
              activeTask: res.state?.activeTask ?? null,
              drift,
              nonInteractive,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(`Scope:  ${res.scopeKey} (${res.source}, ${res.accessMode})`);
        console.log(`Branch: ${res.branch}`);
        console.log(`Issue:  ${res.state?.linkedIssueId ?? "(none)"}`);
        if (res.pinWarning) console.error(`[WARN] ${res.pinWarning}`);
        if (res.isStale) console.error(`[STALE] ${res.staleReason}`);
        if (drift && !drift.clean) {
          if (drift.outOfScopeFiles.length > 0) {
            console.log(`Out-of-scope: ${drift.outOfScopeFiles.join(", ")}`);
          }
          if (drift.forbiddenTouched.length > 0) {
            console.log(`Forbidden:    ${drift.forbiddenTouched.join(", ")}`);
          }
        }
      }
      return res.isStale ? 2 : 0;
    }

    case "bind": {
      const parsed = parseCliFlags(
        rest,
        new Set(["--scope", "--pinned-sha", "--reason"]),
        new Set(),
        "scope bind",
      );
      const targetScope = getLastFlagValue(parsed, "--scope") ?? parsed.positional[0];
      if (!targetScope) {
        throw new SplitScopeError("INVALID_SCOPE_KEY", "Usage: lognexus scope bind <scope>");
      }
      const binding = await bindWorktreeToScope({
        cwd,
        scope: targetScope,
        pinnedSha: getLastFlagValue(parsed, "--pinned-sha"),
        reason: getLastFlagValue(parsed, "--reason"),
      });
      console.log(`[OK] Bound worktree to "${binding.scopeKey}" (${binding.branch}).`);
      return 0;
    }

    case "clear": {
      const parsed = parseCliFlags(rest, new Set(), new Set(), "scope clear");
      if (parsed.positional.length > 0) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          "scope clear accepts no positional arguments.",
        );
      }
      await clearWorktreeBinding(cwd);
      console.log("[OK] Cleared worktree binding.");
      return 0;
    }

    case "reset": {
      const parsed = parseCliFlags(rest, new Set(["--scope"]), new Set(), "scope reset");
      let scopeId = getLastFlagValue(parsed, "--scope") ?? parsed.positional[0];
      if (!scopeId) {
        const res = await resolveScope({ cwd });
        if (res.kind !== "SCOPED") {
          throw new SplitScopeError("SCOPE_UNSCOPED", "No active scope to reset.");
        }
        scopeId = res.scopeKey;
      }
      const archived = await resetScope({ cwd, scope: scopeId });
      console.log(
        archived
          ? `[OK] Archived scope "${scopeId}" to ${archived}.`
          : `[OK] Nothing to archive for "${scopeId}".`,
      );
      return 0;
    }

    case "refresh-guards": {
      if (isAgentOrNonInteractive()) {
        throw new SplitScopeError(
          "REVIEW_NONINTERACTIVE_FORBIDDEN",
          "scope refresh-guards is restricted to interactive human TTY sessions.",
        );
      }
      const parsed = parseCliFlags(rest, new Set(["--scope"]), new Set(), "scope refresh-guards");
      if (parsed.positional.length > 0) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Unexpected positional argument "${parsed.positional[0]}" for scope refresh-guards.`,
        );
      }
      const res = await resolveScope({
        cwd,
        explicitScope: getLastFlagValue(parsed, "--scope"),
      });
      if (res.kind !== "SCOPED") {
        throw new SplitScopeError("SCOPE_UNSCOPED", "No active scope.");
      }
      await mutateScopeState(res, "refresh-guards", (s) => {
        s.guardHashes = computeLocalGuardHashes(res.workspace.worktreeRoot);
        return s;
      });
      console.log(`[OK] Updated local guard hashes for "${res.scopeKey}".`);
      return 0;
    }

    case "show": {
      const parsed = parseCliFlags(rest, new Set(["--scope"]), new Set(["--json"]), "scope show");
      if (parsed.positional.length > 0) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Unexpected positional argument "${parsed.positional[0]}" for scope show.`,
        );
      }
      const contract = await inspectScopeContract({
        cwd,
        explicitScope: getLastFlagValue(parsed, "--scope"),
      });
      if (parsed.booleans.has("--json")) {
        console.log(JSON.stringify(contract, null, 2));
      } else {
        console.log(`Scope:       ${contract.scopeKey}`);
        console.log(`Branch:      ${contract.branch}`);
        console.log(`Base SHA:    ${contract.baseSha}`);
        console.log(`Issue:       ${contract.linkedIssueId ?? "(none)"}`);
        console.log(`Planned-by:  ${contract.plannedBy ?? "(none)"}`);
        console.log(`Status:      ${contract.status}`);
        console.log(`Active Task: ${contract.activeTask ?? "(none)"}`);
        const sortedTasks = Object.values(contract.tasks).sort((a, b) =>
          compareTaskIdsNatural(a.id, b.id),
        );
        for (const task of sortedTasks) {
          const marker = task.completed
            ? "[DONE]"
            : contract.activeTask === task.id
              ? "[ACTIVE]"
              : "[PENDING]";
          console.log(
            `  ${marker} ${task.id}: ${task.title} (budget=${task.decisionBudget}, allowed=${task.allowedFiles.length})`,
          );
        }
      }
      return 0;
    }

    case "tasks":
      return runScopeTasksList(rest, cwd, "scope tasks");

    case "check-overlap": {
      const parsed = parseCliFlags(
        rest,
        new Set(["--scope", "--allowed", "--base"]),
        new Set(["--strict", "--json"]),
        "scope check-overlap",
      );
      if (parsed.positional.length > 0) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Unexpected positional argument "${parsed.positional[0]}" for scope check-overlap.`,
        );
      }
      const allowedRaw = getLastFlagValue(parsed, "--allowed");
      const allowedFiles =
        allowedRaw !== undefined
          ? allowedRaw
              .split(",")
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0)
          : undefined;
      const res = await checkActiveScopeOverlaps({
        cwd,
        baseRef: getLastFlagValue(parsed, "--base") ?? "main",
        explicitScope: getLastFlagValue(parsed, "--scope"),
        ...(allowedFiles !== undefined ? { allowedFiles } : {}),
      });
      const clean = res.overlaps.length === 0;
      if (parsed.booleans.has("--json")) {
        console.log(JSON.stringify({ clean, ...res }, null, 2));
      } else if (clean) {
        console.log(
          `[OK] Disjoint check clean (${res.checkedAllowedFiles.length} pattern(s) checked).`,
        );
      } else {
        const detail = res.overlaps
          .map(
            (o) =>
              `${o.otherScopeKey} (${o.otherTaskId}): "${o.checkedPattern}" overlaps "${o.otherPattern}"`,
          )
          .join("; ");
        if (!parsed.booleans.has("--strict")) {
          console.error(`[WARN] Active scope overlap detected: ${detail}`);
        }
      }
      if (!clean && parsed.booleans.has("--strict")) {
        if (parsed.booleans.has("--json")) {
          return 1;
        }
        const detail = res.overlaps
          .map(
            (o) =>
              `${o.otherScopeKey} (${o.otherTaskId}): "${o.checkedPattern}" overlaps "${o.otherPattern}"`,
          )
          .join("; ");
        throw new SplitScopeError(
          "SCOPE_OVERLAP_CONFLICT",
          `Active scope overlap conflict: ${detail}`,
        );
      }
      return 0;
    }

    case "gc": {
      const parsed = parseCliFlags(
        rest,
        new Set(["--base"]),
        new Set(["--purge", "--json"]),
        "scope gc",
      );
      if (parsed.positional.length > 0) {
        throw new SplitScopeError(
          "INVALID_CLI_ARGS",
          `Unexpected positional argument "${parsed.positional[0]}" for scope gc.`,
        );
      }
      const result = await gcOrphanScopes({
        cwd,
        purge: parsed.booleans.has("--purge"),
        baseBranch: getLastFlagValue(parsed, "--base") ?? "main",
      });
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }

    default:
      console.error(
        `Unknown scope subcommand: ${sub ?? "(none)"}. Expected: init, list, show, tasks, check-overlap, status, bind, clear, reset, refresh-guards, gc.\n`,
      );
      return 1;
  }
}

async function runScopeTasksList(
  rest: readonly string[],
  cwd: string,
  commandLabel: string,
): Promise<number> {
  const parsed = parseCliFlags(rest, new Set(["--scope"]), new Set(["--json"]), commandLabel);
  if (parsed.positional.length > 0) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      `Unexpected positional argument "${parsed.positional[0]}" for ${commandLabel}.`,
    );
  }
  const contract = await inspectScopeContract({
    cwd,
    explicitScope: getLastFlagValue(parsed, "--scope"),
  });
  const tasks = Object.values(contract.tasks).sort((a, b) => compareTaskIdsNatural(a.id, b.id));
  if (parsed.booleans.has("--json")) {
    console.log(
      JSON.stringify(
        {
          scopeKey: contract.scopeKey,
          branch: contract.branch,
          status: contract.status,
          activeTask: contract.activeTask ?? null,
          tasks,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(`Scope: ${contract.scopeKey} (${contract.branch})`);
    for (const task of tasks) {
      const marker = task.completed
        ? "[DONE]"
        : contract.activeTask === task.id
          ? "[ACTIVE]"
          : "[PENDING]";
      console.log(
        `${marker} ${task.id}: ${task.title} (budget=${task.decisionBudget}, allowed=${task.allowedFiles.length})`,
      );
    }
  }
  return 0;
}

/** CLI handler for `lognexus task <list|set>`. */
export async function handleTaskCli(
  args: readonly string[],
  cwd: string = process.cwd(),
  options?: { readStdinSync?: () => string },
): Promise<number> {
  const sub = args[0]?.toLowerCase();
  const rest = args.slice(1);

  switch (sub) {
    case "list":
      return runScopeTasksList(rest, cwd, "task list");

    case "set": {
      const extracted = extractCliRoleFlag(rest, TASK_SET_VALUE_FLAGS);
      const effectiveRole = resolveEffectiveCliRole(extracted.role, process.env);
      if (effectiveRole === "builder") {
        throw new SplitScopeError(
          "REVIEW_ROLE_FORBIDDEN",
          `Role "${extracted.role ?? process.env.LOGNEXUS_ROLE}" cannot mutate task contracts via task set.`,
        );
      }
      const parsed = parseSetTaskArgs([...extracted.rest], {
        defaultDisjoint: "warn",
        ...(options?.readStdinSync ? { readStdinSync: options.readStdinSync } : {}),
      });
      setSubtask(parsed.taskId, parsed.title, parsed.contract, cwd, {
        tier: parsed.tier,
        scope: parsed.scope,
        queue: parsed.queue,
        plannedBy: parsed.plannedBy,
        disjoint: parsed.disjoint,
      });
      console.log(
        `[OK] ${parsed.queue ? "Queued" : "Active"} subtask set: ${parsed.taskId}${parsed.title ? ` — ${parsed.title}` : ""}`,
      );
      return 0;
    }

    default:
      throw new SplitScopeError(
        "INVALID_CLI_ARGS",
        `Unknown task subcommand "${sub ?? "(none)"}". Expected: list, set.`,
      );
  }
}

/** CLI handler for `lognexus pr`. */
export async function handlePrCli(args: readonly string[]): Promise<number> {
  const sub = args[0]?.toLowerCase();
  if (sub !== "merge") {
    console.error(`Unknown pr subcommand: ${sub ?? "(none)"}. Expected: merge.\n`);
    return 1;
  }

  const parsed = parseCliFlags(
    args.slice(1),
    new Set(["--pr", "--base", "--head", "--signers-from", "--reviewer"]),
    new Set(["--dry-run", "--json", "--require-sshsig", "--no-sshsig", "--no-delete-branch"]),
    "pr merge",
  );
  const requireSshsigFlag = parsed.booleans.has("--require-sshsig");
  const noSshsigFlag = parsed.booleans.has("--no-sshsig");
  if (requireSshsigFlag && noSshsigFlag) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      "Cannot combine --require-sshsig and --no-sshsig.",
    );
  }

  const result = await executeSafePrMerge({
    cwd: process.cwd(),
    prRef: getLastFlagValue(parsed, "--pr") ?? parsed.positional[0],
    baseRef: getLastFlagValue(parsed, "--base") ?? "main",
    headRef: getLastFlagValue(parsed, "--head"),
    deleteBranch: !parsed.booleans.has("--no-delete-branch"),
    dryRun: parsed.booleans.has("--dry-run"),
    requireSshsig: requireSshsigFlag ? true : noSshsigFlag ? false : undefined,
    signersFromRef: getLastFlagValue(parsed, "--signers-from"),
    bootstrapReviewers: parsed.values.get("--reviewer") ?? [],
    quiet: parsed.booleans.has("--json"),
  });

  if (parsed.booleans.has("--json") || result.merged === false) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`[OK] Merged pull request (--no-ff) @ ${result.headSha.slice(0, 7)}`);
  }
  return 0;
}

/** CLI handler for `lognexus note sync`. */
export async function handleNoteSyncCli(args: readonly string[]): Promise<number> {
  const parsed = parseCliFlags(
    args,
    new Set(["--remote", "--ref"]),
    new Set(["--no-push", "--normalize", "--json"]),
    "note sync",
  );
  if (parsed.positional.length > 0) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      `Unexpected positional argument "${parsed.positional[0]}" for note sync.`,
    );
  }
  const refs = parsed.values.get("--ref");
  const res = syncNotes({
    cwd: process.cwd(),
    remote: getLastFlagValue(parsed, "--remote") ?? "origin",
    push: !parsed.booleans.has("--no-push"),
    normalize: parsed.booleans.has("--normalize"),
    refs: refs && refs.length > 0 ? refs : undefined,
  });

  if (parsed.booleans.has("--json")) {
    console.log(JSON.stringify(res, null, 2));
    return 0;
  }
  if (!res.remoteExists) {
    console.log(
      `[OK] Local notes checked (no remote configured; normalized=${res.normalizedCount ?? 0}).`,
    );
    return 0;
  }
  console.log(
    `[OK] Notes synced (fetched=${res.fetched.length}, merged=${res.merged.length}, pushed=${res.pushed.length}, normalized=${res.normalizedCount ?? 0}).`,
  );
  return 0;
}

/** CLI handler for `lognexus audit` v2 / CI invariant checks. */
export async function handleAuditV2Cli(args: readonly string[]): Promise<number> {
  const parsed = parseCliFlags(
    args,
    new Set(["--base", "--head", "--signers-from", "--scope", "--max-files", "--max-loc"]),
    new Set(["--v2", "--ci", "--require-sshsig", "--json"]),
    "audit",
  );

  const baseRefOrSha = getLastFlagValue(parsed, "--base") ?? parsed.positional[0] ?? "main";
  const headRefOrSha = getLastFlagValue(parsed, "--head") ?? "HEAD";
  const maxFilesRaw = getLastFlagValue(parsed, "--max-files");
  const maxLocRaw = getLastFlagValue(parsed, "--max-loc");

  const result = await runAuditV2({
    cwd: process.cwd(),
    baseRefOrSha,
    headRefOrSha,
    ci: parsed.booleans.has("--ci"),
    requireSshsig: parsed.booleans.has("--require-sshsig") ? true : undefined,
    signersFromRef: getLastFlagValue(parsed, "--signers-from"),
    explicitScope: getLastFlagValue(parsed, "--scope"),
    maxFiles:
      maxFilesRaw !== undefined ? parsePositiveIntArg(maxFilesRaw, "--max-files") : undefined,
    maxLoc: maxLocRaw !== undefined ? parsePositiveIntArg(maxLocRaw, "--max-loc") : undefined,
  });

  if (parsed.booleans.has("--json")) {
    console.log(JSON.stringify(result, null, 2));
    return result.valid ? 0 : 1;
  }

  console.log(
    `Audit v2: ${result.commitCount} commit(s) | base=${result.baseSha.slice(0, 7)} head=${result.headSha.slice(0, 7)}`,
  );
  for (const chk of result.checks) {
    console.log(`  [${chk.passed ? "PASS" : "FAIL"}] ${chk.id} ${chk.name}`);
    for (const detail of chk.details) {
      console.log(`         - ${detail}`);
    }
  }
  for (const warn of result.warnings) {
    console.log(`  [WARN] ${warn}`);
  }
  return result.valid ? 0 : 1;
}
