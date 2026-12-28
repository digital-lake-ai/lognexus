import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { rejectNotesReference, verifyCommitish } from "../git/safe.js";

export const IMMUTABLE_PROTECTED_FLOOR = [
  ".lognexus/**",
  ".github/workflows/**",
  ".gitattributes",
] as const;

export const AuditSeveritySchema = z.enum(["error", "warn"]);
export type AuditSeverity = z.infer<typeof AuditSeveritySchema>;

export const AuditProfileNameSchema = z.enum(["default", "strict", "incremental"]);
export type AuditProfileName = z.infer<typeof AuditProfileNameSchema>;

export const OVERRIDABLE_AUDIT_RULES = [
  "authored-by-trailer",
  "git-note-presence",
  "commit-format",
  "contract-files",
  "tier-routing-violation",
] as const;

export const NON_OVERRIDABLE_AUDIT_RULES = [
  "invalid-identity",
  "review-gate-separation",
  "base-branch-range",
] as const;

export type AuditRuleName =
  | (typeof OVERRIDABLE_AUDIT_RULES)[number]
  | (typeof NON_OVERRIDABLE_AUDIT_RULES)[number]
  | "invalid-policy";

const RESERVED_BRANCH_PREFIXES = new Set(["issue", "security", "main", "master", "head", "refs"]);
const SAFE_BRANCH_PREFIX_REGEX = /^[a-z][a-z0-9-]*$/;
const SAFE_REF_PREFIX_REGEX = /^refs\/[a-z0-9][a-z0-9/_-]*\/?$/;
const WILDCARD_CHARS_REGEX = /[*?[\]{}\\]/;
const RECOMMENDED_VERSION_REGEX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const RecommendedVersionSchema = z
  .string()
  .regex(
    RECOMMENDED_VERSION_REGEX,
    "recommendedVersion must be a valid SemVer string (e.g. '1.9.0')",
  );

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const ProtectedPatternSchema = z
  .string()
  .trim()
  .min(1, "Protected pattern cannot be empty")
  .refine(
    (value) => !value.startsWith("!"),
    "Negated protected patterns ('!...') cannot weaken the immutable floor",
  )
  .refine(
    (value) => !hasControlChars(value),
    "Protected pattern cannot contain control characters",
  );

const ExtraBranchPrefixSchema = z
  .string()
  .trim()
  .min(1, "Branch prefix cannot be empty")
  .refine(
    (value) => !WILDCARD_CHARS_REGEX.test(value) && !value.includes(".."),
    "Branch prefix cannot contain wildcards or revision operators",
  )
  .refine(
    (value) => SAFE_BRANCH_PREFIX_REGEX.test(value),
    "Branch prefix must be a lowercase alphanumeric/hyphen segment (e.g. 'custom')",
  )
  .refine(
    (value) => !RESERVED_BRANCH_PREFIXES.has(value),
    "Branch prefix cannot collide with built-in or reserved branch namespaces",
  );

const IgnoredRefPrefixSchema = z
  .string()
  .trim()
  .min(1, "Ignored ref prefix cannot be empty")
  .refine(
    (value) => !WILDCARD_CHARS_REGEX.test(value) && !value.includes("..") && !value.includes("//"),
    "Ignored ref prefix cannot contain wildcards, '..' or '//'",
  )
  .refine(
    (value) => SAFE_REF_PREFIX_REGEX.test(value),
    "Ignored ref prefix must start with 'refs/<namespace>' using lowercase safe characters",
  )
  .refine((value) => {
    const lower = value.toLowerCase();
    return (
      lower !== "refs/heads" &&
      !lower.startsWith("refs/heads/") &&
      lower !== "refs/tags" &&
      !lower.startsWith("refs/tags/") &&
      lower !== "refs/notes" &&
      !lower.startsWith("refs/notes/")
    );
  }, "Ignored ref prefix cannot match protected namespaces refs/heads/, refs/tags/, or refs/notes/");

export const AuditPolicySchema = z
  .object({
    profile: AuditProfileNameSchema.optional(),
    rules: z
      .object({
        "authored-by-trailer": AuditSeveritySchema.optional(),
        "git-note-presence": AuditSeveritySchema.optional(),
        "commit-format": AuditSeveritySchema.optional(),
        "contract-files": AuditSeveritySchema.optional(),
        "tier-routing-violation": AuditSeveritySchema.optional(),
        "invalid-identity": z.literal("error").optional(),
        "review-gate-separation": z.literal("error").optional(),
        "base-branch-range": z.literal("error").optional(),
      })
      .strict()
      .optional(),
    protectedPatterns: z.array(ProtectedPatternSchema).optional(),
    requireSshsig: z.boolean().optional(),
    extraBranchPrefixes: z.array(ExtraBranchPrefixSchema).optional(),
    ignoredRefPrefixes: z.array(IgnoredRefPrefixSchema).optional(),
    recommendedVersion: RecommendedVersionSchema.optional(),
  })
  .strict();

export type AuditPolicyConfig = z.infer<typeof AuditPolicySchema>;

export interface LoadedAuditPolicy {
  exists: boolean;
  valid: boolean;
  profile: AuditProfileName;
  rules: Partial<Record<AuditRuleName, AuditSeverity>>;
  errors: string[];
  protectedPatterns?: string[];
  requireSshsig?: boolean;
  extraBranchPrefixes?: string[];
  ignoredRefPrefixes?: string[];
  recommendedVersion?: string;
}

const OVERRIDABLE_RULE_SET = new Set<string>(OVERRIDABLE_AUDIT_RULES);

function defaultMissingPolicy(): LoadedAuditPolicy {
  return {
    exists: false,
    valid: true,
    profile: "default",
    rules: {},
    errors: [],
  };
}

function parseAuditPolicyContent(content: string): LoadedAuditPolicy {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      exists: true,
      valid: false,
      profile: "default",
      rules: {},
      errors: [`Invalid JSON in .lognexus/policy.json: ${message}`],
    };
  }

  const parsed = AuditPolicySchema.safeParse(raw);
  if (!parsed.success) {
    const errors = parsed.error.issues.map((issue) => {
      const pathStr = issue.path.length > 0 ? issue.path.map(String).join(".") : "<root>";
      return `${pathStr}: ${issue.message}`;
    });
    return {
      exists: true,
      valid: false,
      profile: "default",
      rules: {},
      errors: errors.length > 0 ? errors : [parsed.error.message],
    };
  }

  const result: LoadedAuditPolicy = {
    exists: true,
    valid: true,
    profile: parsed.data.profile ?? "default",
    rules: parsed.data.rules ?? {},
    errors: [],
  };

  if (parsed.data.protectedPatterns !== undefined) {
    result.protectedPatterns = parsed.data.protectedPatterns;
  }
  if (parsed.data.requireSshsig !== undefined) {
    result.requireSshsig = parsed.data.requireSshsig;
  }
  if (parsed.data.extraBranchPrefixes !== undefined) {
    result.extraBranchPrefixes = parsed.data.extraBranchPrefixes;
  }
  if (parsed.data.ignoredRefPrefixes !== undefined) {
    result.ignoredRefPrefixes = parsed.data.ignoredRefPrefixes;
  }
  if (parsed.data.recommendedVersion !== undefined) {
    result.recommendedVersion = parsed.data.recommendedVersion;
  }

  return result;
}

const NUMERIC_SEGMENT_REGEX = /^\d+$/;

function parseSemverParts(
  version: string,
): { core: [number, number, number]; pre: string[] } | null {
  const normalized = version.trim().replace(/^v/, "");
  if (!RECOMMENDED_VERSION_REGEX.test(normalized)) {
    return null;
  }
  const hyphenIdx = normalized.indexOf("-");
  const coreStr = hyphenIdx === -1 ? normalized : normalized.slice(0, hyphenIdx);
  const preStr = hyphenIdx === -1 ? "" : normalized.slice(hyphenIdx + 1);
  const [major, minor, patch] = coreStr.split(".").map((n) => Number.parseInt(n, 10));
  return {
    core: [major, minor, patch],
    pre: preStr.length > 0 ? preStr.split(".") : [],
  };
}

/**
 * Compares two SemVer strings (`major.minor.patch[-prerelease]`).
 * Returns `-1` when `a < b`, `0` when equal, `1` when `a > b`, or `null` if either is invalid.
 */
export function compareSemver(a: string, b: string): number | null {
  const parsedA = parseSemverParts(a);
  const parsedB = parseSemverParts(b);
  if (!parsedA || !parsedB) {
    return null;
  }

  for (let i = 0; i < 3; i += 1) {
    if (parsedA.core[i] !== parsedB.core[i]) {
      return parsedA.core[i] < parsedB.core[i] ? -1 : 1;
    }
  }

  if (parsedA.pre.length === 0 && parsedB.pre.length === 0) {
    return 0;
  }
  if (parsedA.pre.length === 0) {
    return 1;
  }
  if (parsedB.pre.length === 0) {
    return -1;
  }

  const len = Math.max(parsedA.pre.length, parsedB.pre.length);
  for (let i = 0; i < len; i += 1) {
    const idA = parsedA.pre[i];
    const idB = parsedB.pre[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;

    const numA = NUMERIC_SEGMENT_REGEX.test(idA);
    const numB = NUMERIC_SEGMENT_REGEX.test(idB);
    if (numA && numB) {
      const diff = Number.parseInt(idA, 10) - Number.parseInt(idB, 10);
      if (diff !== 0) return diff < 0 ? -1 : 1;
    } else if (numA !== numB) {
      return numA ? -1 : 1;
    } else {
      return idA < idB ? -1 : 1;
    }
  }

  return 0;
}

/**
 * Returns an advisory warning string when a valid policy specifies `recommendedVersion`
 * and `currentVersion` is strictly older. Never throws and never returns a blocking error.
 */
export function getRecommendedVersionWarning(
  policy: LoadedAuditPolicy,
  currentVersion: string,
): string | undefined {
  if (!policy.exists || !policy.valid || !policy.recommendedVersion) {
    return undefined;
  }
  const cmp = compareSemver(currentVersion, policy.recommendedVersion);
  if (cmp === null || cmp >= 0) {
    return undefined;
  }
  return `Policy recommends @digital-lake/lognexus >= ${policy.recommendedVersion} (local CLI is ${currentVersion}; advisory only)`;
}

/**
 * Loads and validates `.lognexus/policy.json` from `targetDir`.
 * Missing policy files resolve cleanly to the default strict profile.
 */
export function loadAuditPolicy(targetDir: string = process.cwd()): LoadedAuditPolicy {
  const policyPath = join(targetDir, ".lognexus", "policy.json");
  if (!existsSync(policyPath)) {
    return defaultMissingPolicy();
  }

  return parseAuditPolicyContent(readFileSync(policyPath, "utf8"));
}

function resolvePolicyBaseCommit(baseRef: string, targetDir: string): string | null {
  const safeBase = rejectNotesReference(baseRef, "policy base branch");
  try {
    return verifyCommitish(safeBase, targetDir);
  } catch {
    if (!safeBase.startsWith("refs/")) {
      try {
        return verifyCommitish(`origin/${safeBase}`, targetDir);
      } catch {
        return null;
      }
    }
    return null;
  }
}

function readGitBlobAtCommit(
  commitSha: string,
  repoPath: string,
  targetDir: string,
): string | null {
  try {
    execFileSync("git", ["cat-file", "-e", `${commitSha}:${repoPath}`], {
      cwd: targetDir,
      stdio: ["ignore", "ignore", "ignore"],
      shell: false,
    });
  } catch {
    return null;
  }

  return execFileSync("git", ["show", `${commitSha}:${repoPath}`], {
    cwd: targetDir,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });
}

/**
 * Loads `.lognexus/policy.json` exclusively from the committed `baseRef` Git object store
 * (never from `--head` or the working tree), so unmerged branches cannot weaken audit rules.
 */
export function loadAuditPolicyFromGitRef(
  baseRef: string = "main",
  targetDir: string = process.cwd(),
): LoadedAuditPolicy {
  const commitSha = resolvePolicyBaseCommit(baseRef, targetDir);
  if (commitSha === null) {
    return defaultMissingPolicy();
  }

  const rawContent = readGitBlobAtCommit(commitSha, ".lognexus/policy.json", targetDir);
  if (rawContent === null) {
    return defaultMissingPolicy();
  }

  return parseAuditPolicyContent(rawContent);
}

/** Checks whether `.lognexus/allowed_signers` exists in the committed `baseRef` tree. */
export function hasAllowedSignersAtGitRef(
  baseRef: string = "main",
  targetDir: string = process.cwd(),
): boolean {
  const commitSha = resolvePolicyBaseCommit(baseRef, targetDir);
  if (commitSha === null) {
    return false;
  }
  return readGitBlobAtCommit(commitSha, ".lognexus/allowed_signers", targetDir) !== null;
}

/**
 * Resolves monotonic opt-in SSH signature enforcement: stays false in standard mode
 * unless enabled by policy@base, presence of allowed_signers@base, or an explicit flag.
 */
export function resolveEffectiveSshsigRequirement(
  params: {
    baseRef?: string;
    targetDir?: string;
    policyAtBase?: Pick<LoadedAuditPolicy, "requireSshsig"> | null;
    explicitRequireSshsig?: boolean;
  } = {},
): boolean {
  if (params.policyAtBase?.requireSshsig === true || params.explicitRequireSshsig === true) {
    return true;
  }
  return hasAllowedSignersAtGitRef(params.baseRef ?? "main", params.targetDir ?? process.cwd());
}

/**
 * Merges `IMMUTABLE_PROTECTED_FLOOR` with additive policy/caller protected patterns.
 * Built-in floor entries can never be removed.
 */
export function resolveEffectiveProtectedPatterns(
  policy?: Pick<LoadedAuditPolicy, "protectedPatterns"> | null,
  extraPatterns?: readonly string[],
): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];

  for (const list of [
    IMMUTABLE_PROTECTED_FLOOR,
    policy?.protectedPatterns ?? [],
    extraPatterns ?? [],
  ]) {
    for (const rawPattern of list) {
      const pattern = rawPattern.trim();
      if (pattern !== "" && !pattern.startsWith("!") && !seen.has(pattern)) {
        seen.add(pattern);
        merged.push(pattern);
      }
    }
  }

  return merged;
}

/**
 * Resolves the effective severity for an audit rule under the loaded policy while
 * enforcing a non-overridable error floor for security and integrity rules.
 */
export function resolveAuditRuleSeverity(
  rule: AuditRuleName,
  defaultSeverity: AuditSeverity,
  policy: LoadedAuditPolicy,
): AuditSeverity {
  if (
    rule === "invalid-identity" ||
    rule === "base-branch-range" ||
    rule === "invalid-policy" ||
    (rule === "review-gate-separation" && defaultSeverity === "error")
  ) {
    return "error";
  }

  if (!policy.valid) {
    return defaultSeverity;
  }

  let resolved: AuditSeverity = defaultSeverity;

  if (policy.profile === "incremental") {
    if (
      rule === "authored-by-trailer" ||
      rule === "contract-files" ||
      rule === "git-note-presence" ||
      rule === "commit-format" ||
      rule === "tier-routing-violation"
    ) {
      resolved = "warn";
    }
  } else if (policy.profile === "strict") {
    if (
      rule === "git-note-presence" ||
      rule === "commit-format" ||
      rule === "tier-routing-violation" ||
      rule === "review-gate-separation"
    ) {
      resolved = "error";
    }
  }

  if (OVERRIDABLE_RULE_SET.has(rule)) {
    const override = policy.rules[rule];
    if (override !== undefined) {
      resolved = override;
    }
  } else if (policy.rules[rule] === "error") {
    resolved = "error";
  }

  return resolved;
}
