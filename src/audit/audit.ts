import { execFileSync } from "node:child_process";
import { execGitSafe } from "../git/git-safe.js";
import { rejectNotesReference, validateGitReference } from "../git/safe.js";
import { parseNoteRecords } from "../notes/ndjson-notes.js";
import { getNote } from "../notes/notes.js";
import {
  type EffectiveReviewGateMode,
  parseRoutingConfigContent,
  type ReviewGateMode as RoutingReviewGateMode,
  resolveRoutingProfile,
} from "../routing/profile.js";
import { inferTierFromAuthor, isGovernanceOrConfigSurface } from "../telemetry/detector.js";
import { getJourneyTimeline, type TimelineItem } from "../timeline/timeline.js";
import {
  type AuditPolicyConfig,
  AuditPolicySchema,
  type AuditProfileName,
  AuditProfileNameSchema,
  type AuditRuleName,
  type AuditSeverity,
  AuditSeveritySchema,
  type LoadedAuditPolicy,
  loadAuditPolicy,
  NON_OVERRIDABLE_AUDIT_RULES,
  resolveAuditRuleSeverity,
} from "./policy.js";

export type AuditRule = AuditRuleName;
export {
  type AuditPolicyConfig,
  AuditPolicySchema,
  type AuditProfileName,
  AuditProfileNameSchema,
  type AuditSeverity,
  AuditSeveritySchema,
  type LoadedAuditPolicy,
  loadAuditPolicy,
  NON_OVERRIDABLE_AUDIT_RULES,
  resolveAuditRuleSeverity,
};

export interface AuditViolation {
  commitSha: string;
  shortSha: string;
  rule: AuditRule;
  message: string;
  severity: AuditSeverity;
}

export interface AuditResult {
  passed: boolean;
  commitCount: number;
  violations: AuditViolation[];
  summary: {
    errors: number;
    warnings: number;
  };
}

const VALID_TYPES = "feat, fix, docs, refactor, test, chore, style, perf, ci, build, security";
export const TICKET_PATTERN_SOURCE = "(?:#\\d+|[A-Z][A-Z0-9]*-\\d+)";
export const SUBTASK_PATTERN_SOURCE = "T\\d+(?:-[a-zA-Z0-9]+)?";
export const COMMIT_FORMAT_PATTERN = new RegExp(
  `^(feat|fix|docs|refactor|test|chore|style|perf|ci|build|security)\\(${TICKET_PATTERN_SOURCE}(\\/${SUBTASK_PATTERN_SOURCE})?\\): \\S+`,
);
export const SUBJECT_TASK_PATTERN = new RegExp(
  `\\(${TICKET_PATTERN_SOURCE}\\/(${SUBTASK_PATTERN_SOURCE})\\)`,
  "i",
);
const FAMILY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_. -]+$/;

interface NoteContract {
  allowedFiles?: unknown;
  forbiddenFiles?: unknown;
}

interface NotePayload {
  issue?: { tier?: unknown } | null;
  subtask?: { contract?: NoteContract | null } | null;
  tier?: unknown;
  escalated?: unknown;
}

export interface Identity {
  full: string;
  family: string;
}

/**
 * Strips matched outer parenthesis pairs (`((...))` -> `...`) in a single linear pass
 * without removing sibling groups such as `(a) (b)`.
 */
export function unwrapOuterBalancedParens(input: string): string {
  const trimmed = input.trim();
  if (trimmed.length < 2 || trimmed[0] !== "(" || trimmed[trimmed.length - 1] !== ")") {
    return trimmed;
  }

  const matchClose = new Int32Array(trimmed.length).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed.charCodeAt(i);
    if (ch === 40) {
      stack.push(i);
    } else if (ch === 41) {
      const openIdx = stack.pop();
      if (openIdx !== undefined) {
        matchClose[openIdx] = i;
      }
    }
  }

  let left = 0;
  let right = trimmed.length - 1;
  while (left < right && matchClose[left] === right) {
    left += 1;
    right -= 1;
    while (left <= right && trimmed.charCodeAt(left) <= 32) left += 1;
    while (right >= left && trimmed.charCodeAt(right) <= 32) right -= 1;
  }

  return left > right ? "" : trimmed.slice(left, right + 1);
}

function stripStrayOuterParens(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "(") start += 1;
  while (end > start && value[end - 1] === ")") end -= 1;
  return value.slice(start, end);
}

function extractBalancedParenthetical(value: string, openIdx: number): string {
  let depth = 0;
  for (let i = openIdx; i < value.length; i += 1) {
    if (value[i] === "(") {
      depth += 1;
    } else if (value[i] === ")") {
      depth -= 1;
      if (depth === 0) {
        return value.slice(openIdx + 1, i).trim();
      }
    }
  }
  return value.slice(openIdx + 1).trim();
}

const INVALID_PLACEHOLDER_HEADS = new Set(["auto", "unknown", "unknown/other"]);

const GEMINI_VENDOR_TOKENS = new Set([
  "antigravity",
  "agy",
  "google",
  "gemini",
  "vertex",
  "vertexai",
]);

const ROLE_CLIENT_TOKENS = new Set([
  "orchestrator",
  "orchestration",
  "lead",
  "architect",
  "agent",
  "subagent",
  "sub",
  "role",
  "worker",
  "reviewer",
  "review",
  "gate",
  "cli",
  "ide",
  "code",
  "assist",
  "assistant",
  "ai",
  "bot",
  "master",
  "co",
  "security",
  "architecture",
  "implementation",
  "verifier",
  "swarm",
  "coordinator",
  "planner",
  "implementer",
  "author",
]);

const UNRESOLVED_MODIFIER_TOKENS = new Set([
  "effort",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "extra",
  "xhigh",
  "xtrahigh",
  "max",
  "fast",
  "ultrafast",
  "light",
  "thinking",
  "reasoning",
  "tier",
  "t1",
  "t2",
  "t3",
  "auto",
  "default",
  "studio",
  "cloud",
  "api",
  "desktop",
  "vscode",
  "vs",
  "4",
  "4.0",
  "3",
  "3.0",
  "3.1",
  "3.5",
  "3.8",
  "2",
  "2.0",
  "2.5",
  "1.5",
  "preview",
  "cursor",
  "windsurf",
  "zed",
  "roo",
  "aider",
  "copilot",
  "codex",
]);

const MULTI_VENDOR_HARNESS_TOKENS = new Set([
  "cursor",
  "windsurf",
  "zed",
  "codex",
  "copilot",
  "vscode",
  "vs",
  "aider",
  "roo",
]);

const MODEL_NAME_PRESERVED_MODIFIERS = new Set(["max", "thinking", "reasoning"]);
const NON_NUMERIC_UNRESOLVED_MODIFIERS = new Set(
  Array.from(UNRESOLVED_MODIFIER_TOKENS).filter(
    (token) => !/^\d+(?:\.\d+)?$/.test(token) && !MODEL_NAME_PRESERVED_MODIFIERS.has(token),
  ),
);

const NON_GEMINI_VENDOR_GROUPS: ReadonlyArray<{
  provider: string;
  vendorTokens: ReadonlySet<string>;
}> = [
  { provider: "claude", vendorTokens: new Set(["claude", "anthropic"]) },
  { provider: "openai", vendorTokens: new Set(["openai", "chatgpt"]) },
  { provider: "deepseek", vendorTokens: new Set(["deepseek"]) },
  { provider: "qwen", vendorTokens: new Set(["qwen", "alibaba", "dashscope"]) },
  { provider: "kimi", vendorTokens: new Set(["kimi", "moonshot"]) },
  { provider: "xai", vendorTokens: new Set(["xai"]) },
  { provider: "zai", vendorTokens: new Set(["zai"]) },
];

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function hasIdentityControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 32 || code === 127) {
      return true;
    }
  }
  return false;
}

function tokenizeIdentityAlphaNum(raw: string): string[] {
  const lower = raw.toLowerCase();
  const tokens: string[] = [];
  let start = -1;
  for (let i = 0; i < lower.length; i += 1) {
    const code = lower.charCodeAt(i);
    const isAlphaNum = (code >= 97 && code <= 122) || isAsciiDigit(code);
    const isInternalNumericDot =
      code === 46 &&
      start !== -1 &&
      i > 0 &&
      i + 1 < lower.length &&
      isAsciiDigit(lower.charCodeAt(i - 1)) &&
      isAsciiDigit(lower.charCodeAt(i + 1));
    if (isAlphaNum || isInternalNumericDot) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      tokens.push(lower.slice(start, i));
      start = -1;
    }
  }
  if (start !== -1) {
    tokens.push(lower.slice(start));
  }
  return tokens;
}

/**
 * Rejects template or placeholder agent identities (`auto`, bare `orchestrator`,
 * `unknown`, `unknown/other`, vendor-less role-only strings like `lead/orchestrator`,
 * or `<provider>/<model>` placeholders) while keeping empty/omitted strings (`false`)
 * and vendor-backed or qualified orchestrators (`Orchestrator (Carbon)`,
 * `Orchestrator (antigravity)`) distinct for ambiguity/family checking.
 */
export function isInvalidPlaceholderIdentity(raw?: string | null): boolean {
  if (raw == null) return false;
  if (hasIdentityControlChars(raw)) return true;
  let current = raw.trim().toLowerCase();
  if (current === "") return false;
  if (current.includes("<") || current.includes(">")) {
    return true;
  }

  let exitedNonOrchestrator = false;
  for (let depth = 0; depth < 16 && current !== ""; depth += 1) {
    const parenIdx = current.indexOf("(");
    const head = (parenIdx === -1 ? current : current.slice(0, parenIdx)).trim();
    if (INVALID_PLACEHOLDER_HEADS.has(head)) {
      return true;
    }
    if (head !== "orchestrator") {
      exitedNonOrchestrator = true;
      break;
    }
    if (parenIdx === -1) {
      return true;
    }
    const qualifier = extractBalancedParenthetical(current, parenIdx);
    if (qualifier === "") {
      return true;
    }
    current = qualifier;
  }
  if (!exitedNonOrchestrator) {
    return true;
  }

  const tokens = tokenizeIdentityAlphaNum(raw);
  if (tokens.length === 0) return false;
  if (
    tokens.some(
      (token) => ROLE_CLIENT_TOKENS.has(token) || MULTI_VENDOR_HARNESS_TOKENS.has(token),
    ) &&
    tokens.every(
      (token) =>
        ROLE_CLIENT_TOKENS.has(token) ||
        MULTI_VENDOR_HARNESS_TOKENS.has(token) ||
        NON_NUMERIC_UNRESOLVED_MODIFIERS.has(token),
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Client qualifiers can carry spaces (`deepseek/VS Code (kimi-code)`), so a naive
 * first-token match would truncate the family to `deepseek/vs`. The family is the
 * slash segment before the parenthetical qualifier, with inner whitespace collapsed
 * to single dashes; `deepseek/chat` keeps resolving to `deepseek/chat`.
 */
function extractFamily(value: string): string | null {
  const head = stripStrayOuterParens(value.split("(")[0].trim());
  if (FAMILY_PATTERN.test(head)) {
    return head.replace(/\s+/g, "-").toLowerCase();
  }
  for (const rawToken of value.trim().split(/\s+/)) {
    const token = stripStrayOuterParens(rawToken);
    const slashIdx = token.indexOf("/");
    if (slashIdx > 0 && slashIdx < token.length - 1) {
      return token.toLowerCase();
    }
  }
  return null;
}

/**
 * Official provider prefixes that may decorate a flagship slug.
 *
 * Stripping them is a `startsWith` probe rather than a regex alternation, so normalization
 * stays linear in the length of the identity string.
 */
const EFFORT_VARIANT_SUFFIXES = [
  "-extra-high",
  "-ultrafast",
  "-xtrahigh",
  "-minimal",
  "-medium",
  "-xhigh",
  "-extra",
  "-light",
  "-high",
  "-fast",
  "-none",
  "-low",
  "-max",
] as const;
const PROVIDER_ALIASES: ReadonlyArray<readonly [readonly string[], string]> = [
  [["google/", "vertex/", "vertexai/"], "gemini"],
  [["anthropic/"], "claude"],
  [["codex/"], "openai"],
];
const ALIBABA_PREFIXES = ["alibaba/", "dashscope/", "alibaba-", "dashscope-"] as const;
const LOCAL_RUNTIME_PREFIXES = ["ollama/", "lmstudio/", "vllm/", "llamacpp/", "localai/"] as const;
const LOCAL_QUANT_EXACT_TOKENS = new Set([
  "latest",
  "fp4",
  "fp8",
  "fp16",
  "fp32",
  "bf16",
  "f16",
  "f32",
  "int4",
  "int8",
  "nf4",
  "4bit",
  "8bit",
  "gguf",
  "ggml",
  "awq",
  "gptq",
  "exl2",
  "mlx",
  "nvfp4",
  "mxfp4",
]);
const NON_QWEN_HOSTED_MODEL_REGEX =
  /^(?:deepseek(?:[/-]|$)|glm-|zai(?:[/-]|$)|z\.ai(?:[/-]|$)|z-ai(?:[/-]|$)|kimi(?:[/-]|$)|moonshot(?:[/-]|$)|claude(?:[/-]|$)|anthropic(?:[/-]|$)|fable(?:[/-]|$)|mythos(?:[/-]|$)|openai(?:[/-]|$)|gpt-|o[134](?:[/-]|$)|codex(?:[/-]|$)|gemini(?:[/-]|$)|google(?:[/-]|$)|vertex(?:ai)?(?:[/-]|$)|grok-|xai(?:[/-]|$)|x-ai(?:[/-]|$))/;

function isAsciiDigits(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function isAsciiLetter(code: number): boolean {
  return code >= 97 && code <= 122;
}

function isPositiveDecimalToken(token: string): boolean {
  if (token.length === 0) return false;
  let seenDot = false;
  let digitsBefore = 0;
  let digitsAfter = 0;
  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i);
    if (code === 46) {
      if (seenDot) return false;
      seenDot = true;
    } else if (isAsciiDigit(code)) {
      if (seenDot) digitsAfter += 1;
      else digitsBefore += 1;
    } else {
      return false;
    }
  }
  return digitsBefore > 0 && (!seenDot || digitsAfter > 0);
}

/** Matches model size tags such as `7b`, `1.5b`, `120m`, `8x7b` in linear O(N) time. */
function isLocalSizeToken(token: string): boolean {
  if (token.length < 2) return false;
  const last = token[token.length - 1];
  if (last !== "b" && last !== "m") return false;
  const body = token.slice(0, -1);
  const xIdx = body.indexOf("x");
  if (xIdx > 0) {
    return (
      isPositiveDecimalToken(body.slice(0, xIdx)) && isPositiveDecimalToken(body.slice(xIdx + 1))
    );
  }
  return isPositiveDecimalToken(body);
}

/** Matches quantization tokens such as `latest`, `fp16`, `q4_k_m`, `q8_0`, `iq4_xs`, `ud_q4_k_xl`. */
function isLocalQuantToken(part: string): boolean {
  if (LOCAL_QUANT_EXACT_TOKENS.has(part)) return true;
  const segments = part.split("_");
  if (segments.length === 0) return false;
  let idx = 0;
  if (segments[0] === "ud" && segments.length > 1) idx = 1;
  const first = segments[idx];
  if (first === undefined) return false;
  let numStart = -1;
  if (first.startsWith("iq") && first.length > 2) numStart = 2;
  else if (first.startsWith("q") && first.length > 1) numStart = 1;
  if (numStart === -1) return false;
  const bits = first.slice(numStart);
  if (bits.length < 1 || bits.length > 2 || !isAsciiDigits(bits)) return false;
  for (let i = idx + 1; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg === "" || seg.length > 3) return false;
    for (let j = 0; j < seg.length; j += 1) {
      const code = seg.charCodeAt(j);
      if (!isAsciiDigit(code) && !isAsciiLetter(code)) return false;
    }
  }
  return true;
}

/** Detects local-runtime prefixes and `:<size|quant|latest>` tags in strictly linear O(N) time. */
function isLocalRuntimeOrQuantizedTag(cleaned: string): boolean {
  const parenIdx = cleaned.indexOf("(");
  const headLower = (parenIdx === -1 ? cleaned : cleaned.slice(0, parenIdx)).trim().toLowerCase();
  if (headLower === "") return false;
  if (LOCAL_RUNTIME_PREFIXES.some((prefix) => headLower.startsWith(prefix))) {
    return true;
  }
  const colonIdx = headLower.lastIndexOf(":");
  if (colonIdx <= 0 || colonIdx === headLower.length - 1) return false;
  if (headLower.charCodeAt(colonIdx - 1) <= 32) return false;
  const rawTag = headLower.slice(colonIdx + 1).trim();
  if (rawTag === "" || rawTag.includes(" ") || rawTag.includes("/")) return false;
  return rawTag.split("-").some((part) => isLocalSizeToken(part) || isLocalQuantToken(part));
}

function isAlibabaShortMaxSlug(slug: string): boolean {
  for (const prefix of ALIBABA_PREFIXES) {
    if (!slug.startsWith(prefix)) continue;
    const rest = slug.slice(prefix.length);
    if (!rest.endsWith("-max")) return false;
    return isPositiveDecimalToken(rest.slice(0, -"-max".length));
  }
  return false;
}

function isVersionDigitSegment(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= 2 &&
    isAsciiDigits(value) &&
    !(value.length > 1 && value.startsWith("0"))
  );
}

function shouldSkipEffortSuffix(slug: string, suffix: string): boolean {
  if (suffix !== "-max") return false;
  return (
    slug.startsWith("qwen/") ||
    slug.startsWith("qwen-") ||
    slug.includes("/qwen-") ||
    isAlibabaShortMaxSlug(slug) ||
    /(?:^|[/-])qwen(?:-[0-9.]+|[0-9.]*)-max$/.test(slug) ||
    slug.endsWith("-codex-max")
  );
}

/**
 * Linearly normalizes `<major>-<minor>` dash pairs on `claude/` and `openai/` slugs
 * (e.g. `claude/fable-5-2` -> `claude/fable-5.2`, `openai/gpt-6-2-astra` -> `openai/gpt-6.2-astra`)
 * in O(n) without regex backtracking.
 */
function normalizeProviderDashVersions(slug: string): string {
  const prefix = slug.startsWith("claude/")
    ? "claude/"
    : slug.startsWith("openai/")
      ? "openai/"
      : null;
  if (prefix === null) return slug;

  const rest = slug.slice(prefix.length);
  const parts = rest.split("-");
  if (parts.length < 2) return slug;

  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const cur = parts[i];
    const next = i + 1 < parts.length ? parts[i + 1] : undefined;
    const prevIsNonEmpty = i > 0 ? parts[i - 1] !== "" : false;
    const nextAfterIsNotVersion = i + 2 >= parts.length || !isVersionDigitSegment(parts[i + 2]);
    if (
      next !== undefined &&
      (i === 0 || prevIsNonEmpty) &&
      isVersionDigitSegment(cur) &&
      isVersionDigitSegment(next) &&
      nextAfterIsNotVersion
    ) {
      out.push(`${cur}.${next}`);
      i += 1;
    } else {
      out.push(cur);
    }
  }
  return `${prefix}${out.join("-")}`;
}

const MODEL_VENDOR_SLASH_PREFIXES = new Set([
  "google",
  "vertex",
  "vertexai",
  "gemini",
  "anthropic",
  "claude",
  "openai",
  "deepseek",
  "qwen",
  "alibaba",
  "dashscope",
  "kimi",
  "moonshot",
  "xai",
  "x-ai",
  "zai",
  "z.ai",
  "z-ai",
]);

const GEMINI_ONLY_MODEL_BASENAMES = new Set([
  "4-carbon",
  "carbon",
  "pro",
  "4-pro",
  "pro-orchestrator",
  "4-argon",
  "argon",
  "pro-orchestrator-argon",
  "4-neon",
  "neon",
  "pro-orchestrator-neon",
  "4-hydrogen",
  "hydrogen",
  "4-helium",
  "helium",
  "4-helium-eap",
  "helium-eap",
  "4-live",
  "ultra",
  "4-ultra",
  "flash-worker-agy",
]);

function hasConcreteModelToken(raw: string): boolean {
  const tokens = tokenizeIdentityAlphaNum(raw);
  if (tokens.length === 0) return false;
  return !tokens.every(
    (token) =>
      ROLE_CLIENT_TOKENS.has(token) ||
      MULTI_VENDOR_HARNESS_TOKENS.has(token) ||
      UNRESOLVED_MODIFIER_TOKENS.has(token),
  );
}

function startsWithKnownVendorOrModelSlug(slug: string): boolean {
  if (slug.includes("/")) return true;
  for (const prefix of [
    "claude-",
    "anthropic-",
    "gemini-",
    "google-",
    "vertex-",
    "vertexai-",
    "openai-",
    "gpt-",
    "codex-",
    "deepseek-",
    "qwen",
    "alibaba-",
    "dashscope-",
    "kimi-",
    "moonshot-",
    "grok-",
    "xai-",
    "x-ai-",
    "glm-",
    "zai-",
    "z.ai-",
    "z-ai-",
    "fable",
    "mythos",
    "o1",
    "o3",
    "o4",
    "opus-",
    "sonnet-",
    "haiku-",
  ]) {
    if (slug.startsWith(prefix)) return true;
  }
  return GEMINI_ONLY_MODEL_BASENAMES.has(slug);
}

function unwrapOrchestratorSlugPrefix(slug: string): string {
  let current = slug;
  for (let i = 0; i < 4; i += 1) {
    if (
      (current.startsWith("orchestrator-") || current.startsWith("orchestrator/")) &&
      current.length > "orchestrator-".length
    ) {
      const rest = current.slice("orchestrator-".length);
      if (hasConcreteModelToken(rest)) {
        current = rest;
        continue;
      }
      break;
    }

    const slashIdx = current.indexOf("/");
    if (slashIdx > 0) {
      const clientPart = current.slice(0, slashIdx);
      const afterSlash = current.slice(slashIdx + 1);
      if (afterSlash.startsWith("orchestrator-") && afterSlash.length > "orchestrator-".length) {
        const rest = afterSlash.slice("orchestrator-".length);
        if (hasConcreteModelToken(rest)) {
          if (!MODEL_VENDOR_SLASH_PREFIXES.has(clientPart)) {
            if (
              (clientPart === "antigravity" || clientPart === "agy") &&
              !startsWithKnownVendorOrModelSlug(rest) &&
              !GEMINI_ONLY_MODEL_BASENAMES.has(rest)
            ) {
              // Check whether stripping effort yields a known Gemini flagship basename before assuming gemini/
              current = `gemini/${rest}`;
            } else {
              current = rest;
            }
            continue;
          }
          if (startsWithKnownVendorOrModelSlug(rest)) {
            current = rest;
            continue;
          }
          current = `${clientPart}/${rest}`;
          continue;
        }
      }
    }
    break;
  }
  return current;
}

function stripCanonicalDecorations(collapsed: string): string {
  let slug = unwrapOrchestratorSlugPrefix(collapsed);
  for (let i = 0; i < 2; i++) {
    const suffix = EFFORT_VARIANT_SUFFIXES.find(
      (candidate) => slug.endsWith(candidate) && !shouldSkipEffortSuffix(slug, candidate),
    );
    if (!suffix) break;
    slug = slug.slice(0, -suffix.length);
  }

  for (const prefix of ALIBABA_PREFIXES) {
    if (!slug.startsWith(prefix)) continue;
    const rest = slug.slice(prefix.length);
    const isHostedThirdParty =
      (rest.includes("/") && !rest.startsWith("qwen/")) || NON_QWEN_HOSTED_MODEL_REGEX.test(rest);
    if (isHostedThirdParty) {
      slug = rest;
    } else {
      slug = rest.startsWith("qwen/") ? rest : `qwen/${rest}`;
    }
    break;
  }

  for (const [prefixes, target] of PROVIDER_ALIASES) {
    const prefix = prefixes.find((p) => slug.startsWith(p));
    if (!prefix) continue;
    const rest = slug.slice(prefix.length);
    if (rest.startsWith(`${target}-`)) slug = `${target}/${rest.slice(target.length + 1)}`;
    else slug = rest.startsWith(`${target}/`) ? rest : `${target}/${rest}`;
    break;
  }
  if (slug.startsWith("anthropic-")) {
    const rest = slug.slice("anthropic-".length);
    slug = rest.startsWith("claude-") ? `claude/${rest.slice("claude-".length)}` : `claude/${rest}`;
  }
  if (slug.startsWith("openai-")) slug = `openai/${slug.slice("openai-".length)}`;
  if (slug.startsWith("gemini-")) slug = `gemini/${slug.slice("gemini-".length)}`;
  if (slug.startsWith("claude-")) slug = `claude/${slug.slice("claude-".length)}`;
  if (slug.startsWith("x-ai/")) slug = `xai/${slug.slice("x-ai/".length)}`;
  else if (slug.startsWith("x-ai-")) slug = `xai/${slug.slice("x-ai-".length)}`;
  else if (slug.startsWith("xai-")) slug = `xai/${slug.slice("xai-".length)}`;
  if (slug.startsWith("grok-")) slug = `xai/${slug}`;
  if (slug.startsWith("z.ai/")) slug = `zai/${slug.slice("z.ai/".length)}`;
  else if (slug.startsWith("z-ai/")) slug = `zai/${slug.slice("z-ai/".length)}`;
  else if (slug.startsWith("z.ai-")) slug = `zai/${slug.slice("z.ai-".length)}`;
  else if (slug.startsWith("z-ai-")) slug = `zai/${slug.slice("z-ai-".length)}`;
  else if (slug.startsWith("zai-")) slug = `zai/${slug.slice("zai-".length)}`;
  if (slug.startsWith("glm-")) slug = `zai/${slug}`;
  if (slug.startsWith("moonshot/")) {
    const rest = slug.slice("moonshot/".length);
    if (rest.startsWith("kimi/")) slug = rest;
    else if (rest.startsWith("kimi-")) slug = `kimi/${rest.slice("kimi-".length)}`;
    else slug = `kimi/${rest}`;
  } else if (slug.startsWith("moonshot-")) {
    const rest = slug.slice("moonshot-".length);
    slug = rest.startsWith("kimi-") ? `kimi/${rest.slice("kimi-".length)}` : `kimi/${rest}`;
  } else if (slug.startsWith("kimi-")) {
    slug = `kimi/${slug.slice("kimi-".length)}`;
  }
  if (slug.startsWith("deepseek-")) slug = `deepseek/${slug.slice("deepseek-".length)}`;
  if (/^qwen(?:[-0-9.]|$)/.test(slug)) slug = `qwen/${slug}`;
  if (slug.startsWith("qwen/qwen-") && slug.length > 10 && isAsciiDigit(slug.charCodeAt(10))) {
    slug = `qwen/qwen${slug.slice(10)}`;
  }
  if (slug === "fable" || slug.startsWith("fable-")) slug = `claude/${slug}`;
  if (slug === "mythos" || slug.startsWith("mythos-")) slug = `claude/${slug}`;
  if (
    slug.startsWith("gpt-") ||
    slug === "o1" ||
    slug.startsWith("o1-") ||
    slug === "o3" ||
    slug.startsWith("o3-") ||
    slug === "o4" ||
    slug.startsWith("o4-") ||
    slug.startsWith("codex-")
  ) {
    slug = `openai/${slug}`;
  }
  if (slug.startsWith("antigravity/gemini-")) {
    slug = `gemini/${slug.slice("antigravity/gemini-".length)}`;
  } else if (slug.startsWith("agy/gemini-")) {
    slug = `gemini/${slug.slice("agy/gemini-".length)}`;
  }
  if (slug.startsWith("gemini/gemini-")) slug = `gemini/${slug.slice("gemini/gemini-".length)}`;
  else if (slug.startsWith("claude/claude-"))
    slug = `claude/${slug.slice("claude/claude-".length)}`;
  else if (slug.startsWith("openai/openai-"))
    slug = `openai/${slug.slice("openai/openai-".length)}`;
  else if (slug.startsWith("deepseek/deepseek-")) {
    slug = `deepseek/${slug.slice("deepseek/deepseek-".length)}`;
  }
  slug = normalizeProviderDashVersions(slug);
  return slug;
}

function canonicalBasename(slug: string): string {
  let base = slug;
  for (const prefix of ["gemini/", "gemini-", "antigravity/", "antigravity-", "agy/", "agy-"]) {
    if (base.startsWith(prefix)) {
      base = base.slice(prefix.length);
      break;
    }
  }
  if (base.startsWith("gemini-") || base.startsWith("gemini/")) {
    base = base.slice(7);
  }
  return base;
}

/**
 * Normalizes display names, provider prefixes, dash/dot versions, and effort suffixes onto a
 * canonical family identifier so formatting or reasoning-effort differences cannot bypass review gates.
 */
function normalizeCanonicalFamily(raw: string): string {
  const collapsed = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
  const slug = stripCanonicalDecorations(collapsed);
  const mappedStem = SEGMENT_TO_FAMILY_STEM.get(slug);
  if (mappedStem !== undefined) {
    return mappedStem;
  }
  const basename = canonicalBasename(slug);

  return CANONICAL_FLAGSHIP_BASENAMES.get(basename) ?? slug;
}

/**
 * Provider-prefixed short stems mapped onto their canonical family identifiers
 * (ModelCanon v0.4.5 offline parity). Includes both raw provider names and their
 * post-alias normalized prefixes (`anthropic/` -> `claude/`, `google/` -> `gemini/`,
 * `moonshot/` -> `kimi/`, `alibaba/` -> `qwen/`).
 */
const SEGMENT_TO_FAMILY_STEM = new Map<string, string>([
  ["openai/6.3-astra", "openai/gpt-6.3-astra"],
  ["openai/6.2-cyber", "openai/gpt-6.2-cyber"],
  ["openai/sol", "openai/gpt-6.2-sol"],
  ["openai/6.1-sol", "openai/gpt-6.1-sol"],
  ["openai/6.2-sol", "openai/gpt-6.2-sol"],
  ["openai/terra", "openai/gpt-6.1-terra"],
  ["openai/6.1-terra", "openai/gpt-6.1-terra"],
  ["anthropic/opus-5.6", "claude/opus-5.6"],
  ["claude/opus-5.6", "claude/opus-5.6"],
  ["anthropic/sonnet-5.6", "claude/sonnet-5.6"],
  ["claude/sonnet-5.6", "claude/sonnet-5.6"],
  ["google/4-carbon", "gemini/carbon"],
  ["gemini/4-carbon", "gemini/carbon"],
  ["google/4-neon", "gemini/neon"],
  ["gemini/4-neon", "gemini/neon"],
  ["google/4-hydrogen", "gemini/hydrogen"],
  ["gemini/4-hydrogen", "gemini/hydrogen"],
  ["google/4-helium", "gemini/helium"],
  ["gemini/4-helium", "gemini/helium"],
  ["xai/4.7", "xai/grok-4.7"],
  ["zai/5.4", "zai/glm-5.4"],
  ["moonshot/k3.1-pro", "kimi/k3.1-pro"],
  ["kimi/k3.1-pro", "kimi/k3.1-pro"],
  ["alibaba/4-max", "qwen/qwen4-max"],
  ["qwen/4-max", "qwen/qwen4-max"],
]);

/**
 * Tier-1 and tier-2 flagship basenames, keyed by the identity once provider prefix,
 * `gemini/` binder and `-high` suffix have been removed.
 */
const CANONICAL_FLAGSHIP_BASENAMES = new Map<string, string>([
  ["4-carbon", "gemini/carbon"],
  ["carbon", "gemini/carbon"],
  ["pro", "gemini/pro"],
  ["4-pro", "gemini/pro"],
  ["pro-orchestrator", "gemini/pro"],
  ["4-argon", "gemini/argon"],
  ["argon", "gemini/argon"],
  ["pro-orchestrator-argon", "gemini/argon"],
  ["4-neon", "gemini/neon"],
  ["neon", "gemini/neon"],
  ["pro-orchestrator-neon", "gemini/neon"],
  ["4-hydrogen", "gemini/hydrogen"],
  ["hydrogen", "gemini/hydrogen"],
  ["4-helium", "gemini/helium"],
  ["helium", "gemini/helium"],
  ["4-helium-eap", "gemini/helium"],
  ["helium-eap", "gemini/helium"],
  ["4-live", "gemini/4-live"],
  ["ultra", "gemini/ultra"],
  ["4-ultra", "gemini/ultra"],
  ["flash-worker-agy", "gemini/flash-worker-agy"],
]);

const TIER1_GEMINI_FAMILIES = new Set([
  "gemini/carbon",
  "gemini/neon",
  "gemini/argon",
  "gemini/ultra",
]);

function resolveAmbiguousCollision(
  firstRaw: string,
  firstFamily: string,
  secondRaw: string,
  secondFamily: string,
): readonly [string, string, string] | null {
  if (firstFamily === "local/unresolved") {
    return [firstRaw, secondRaw, secondFamily];
  }
  let unresolvedMatch = false;
  if (firstFamily.endsWith("/unresolved")) {
    const vendorPrefix = firstFamily.slice(0, -"/unresolved".length);
    unresolvedMatch = secondFamily === firstFamily || secondFamily.startsWith(`${vendorPrefix}/`);
  }
  const firstHitsSecond =
    unresolvedMatch ||
    (firstFamily === "gemini/pro" &&
      (secondFamily === "gemini/pro" || TIER1_GEMINI_FAMILIES.has(secondFamily)));
  if (firstHitsSecond) {
    return [firstRaw, secondRaw, secondFamily];
  }
  return null;
}

function parseIdentityInternal(value: string | null, depth: number): Identity | null {
  if (value === null || hasIdentityControlChars(value)) return null;

  const trimmedValue = value.trim();
  if (trimmedValue === "") return null;

  const cleaned = unwrapOuterBalancedParens(trimmedValue);
  if (cleaned === "") return null;

  if (isLocalRuntimeOrQuantizedTag(cleaned)) {
    return { full: trimmedValue.toLowerCase(), family: "local/unresolved" };
  }

  const tokens = tokenizeIdentityAlphaNum(cleaned);
  if (
    tokens.length > 0 &&
    tokens.some((token) => GEMINI_VENDOR_TOKENS.has(token)) &&
    tokens.every(
      (token) =>
        GEMINI_VENDOR_TOKENS.has(token) ||
        ROLE_CLIENT_TOKENS.has(token) ||
        UNRESOLVED_MODIFIER_TOKENS.has(token),
    )
  ) {
    return { full: trimmedValue.toLowerCase(), family: "gemini/unresolved" };
  }

  if (tokens.length > 0) {
    const matchedGroups = NON_GEMINI_VENDOR_GROUPS.filter((group) =>
      tokens.some((token) => group.vendorTokens.has(token)),
    );
    if (matchedGroups.length === 1) {
      const targetGroup = matchedGroups[0] as {
        provider: string;
        vendorTokens: ReadonlySet<string>;
      };
      if (
        tokens.every(
          (token) =>
            targetGroup.vendorTokens.has(token) ||
            ROLE_CLIENT_TOKENS.has(token) ||
            NON_NUMERIC_UNRESOLVED_MODIFIERS.has(token),
        )
      ) {
        return { full: trimmedValue.toLowerCase(), family: `${targetGroup.provider}/unresolved` };
      }
    }
  }

  const parenIdx = cleaned.indexOf("(");
  const rawHead = (parenIdx === -1 ? cleaned : cleaned.slice(0, parenIdx)).trim();
  const head = stripStrayOuterParens(rawHead);
  const collapsedHead = head.toLowerCase().replace(/[\s_]+/g, "-");
  if (
    (collapsedHead === "orchestrator" ||
      (collapsedHead.endsWith("/orchestrator") &&
        !MODEL_VENDOR_SLASH_PREFIXES.has(collapsedHead.slice(0, -"/orchestrator".length)))) &&
    parenIdx !== -1 &&
    depth < 16
  ) {
    const qualifier = extractBalancedParenthetical(cleaned, parenIdx);
    const lowerQualifier = qualifier.toLowerCase();
    if (lowerQualifier.includes("carbon")) {
      return { full: trimmedValue.toLowerCase(), family: "gemini/carbon" };
    }
    if (lowerQualifier.includes("argon")) {
      return { full: trimmedValue.toLowerCase(), family: "gemini/argon" };
    }
    if (lowerQualifier.includes("neon")) {
      return { full: trimmedValue.toLowerCase(), family: "gemini/neon" };
    }
    if (qualifier !== "" && hasConcreteModelToken(qualifier)) {
      const inner = parseIdentityInternal(qualifier, depth + 1);
      if (inner !== null) {
        return { full: trimmedValue.toLowerCase(), family: inner.family };
      }
    }
  }

  if (depth < 16) {
    const lowerCleaned = cleaned.toLowerCase();
    if (lowerCleaned.startsWith("orchestrator") && cleaned.length > "orchestrator".length) {
      const nextCh = lowerCleaned["orchestrator".length];
      if (nextCh === " " || nextCh === "\t" || nextCh === ":" || nextCh === "-" || nextCh === "/") {
        const afterPrefix = cleaned
          .slice("orchestrator".length)
          .replace(/^[\s:/-]+/, "")
          .trim();
        if (afterPrefix !== "" && hasConcreteModelToken(afterPrefix)) {
          const inner = parseIdentityInternal(afterPrefix, depth + 1);
          if (inner !== null) {
            return { full: trimmedValue.toLowerCase(), family: inner.family };
          }
        }
      }
    }

    const slashIdx = head.indexOf("/");
    if (slashIdx > 0) {
      const clientPart = head.slice(0, slashIdx).trim().toLowerCase();
      const afterSlash = head.slice(slashIdx + 1).trim();
      const afterSlashLower = afterSlash.toLowerCase();
      if (
        !clientPart.includes(" ") &&
        (afterSlashLower.startsWith("orchestrator-") || afterSlashLower.startsWith("orchestrator_"))
      ) {
        const innerModel = afterSlash.slice("orchestrator-".length).trim();
        if (innerModel !== "" && hasConcreteModelToken(innerModel)) {
          const tail = parenIdx === -1 ? "" : cleaned.slice(parenIdx).trim();
          const collapsedModel = innerModel.toLowerCase().replace(/[\s_]+/g, "-");
          const modelCandidate =
            !MODEL_VENDOR_SLASH_PREFIXES.has(clientPart) ||
            startsWithKnownVendorOrModelSlug(collapsedModel)
              ? innerModel
              : `${clientPart}/${innerModel}`;
          const unwrapped = tail ? `${modelCandidate} ${tail}` : modelCandidate;
          const inner = parseIdentityInternal(unwrapped, depth + 1);
          if (inner !== null) {
            return { full: trimmedValue.toLowerCase(), family: inner.family };
          }
        }
      }
    }
  }

  const family = extractFamily(cleaned);
  if (family === null) {
    const trimmed = head.toLowerCase();
    if (trimmed === "") {
      const strippedFull = stripStrayOuterParens(cleaned).toLowerCase();
      return {
        full: trimmedValue.toLowerCase(),
        family: normalizeCanonicalFamily(strippedFull || cleaned.toLowerCase()),
      };
    }
    return {
      full: trimmedValue.toLowerCase(),
      family: normalizeCanonicalFamily(trimmed),
    };
  }

  return { full: trimmedValue.toLowerCase(), family: normalizeCanonicalFamily(family) };
}

export function parseIdentity(value: string | null): Identity | null {
  return parseIdentityInternal(value, 0);
}

export function extractTrailers(commitBody: string): {
  author: string | null;
  reviewer: string | null;
} {
  let author: string | null = null;
  let reviewer: string | null = null;

  for (const rawLine of commitBody.split(/\r?\n/)) {
    const line = rawLine.trim();
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;

    const key = line.slice(0, colonIdx).toLowerCase();
    const value = line.slice(colonIdx + 1).trim();
    if (value === "") continue;

    if (key === "authored-by") {
      author = value;
    } else if (key === "reviewed-by") {
      reviewer = value;
    }
  }

  return { author, reviewer };
}

export interface ReviewGateCheckResult {
  violated: boolean;
  severity: "error" | "warn";
  message?: string;
}

/**
 * Derives vendor strictly from the normalized model family prefix before `/`,
 * never from parenthetical client qualifiers.
 */
export function extractVendor(identity: Identity): string {
  return identity.family.split("/")[0];
}

function isClaudeFableOrMythos(family: string): boolean {
  return family.startsWith("claude/fable") || family.startsWith("claude/mythos");
}

/**
 * Evaluates review-gate separation under the resolved `review_gate` mode.
 * Identical full identity (`author.full === reviewer.full`) is an unbreakable error floor in all modes.
 */
export function checkReviewGate(
  authorStr: string | null,
  reviewerStr: string | null,
  mode: EffectiveReviewGateMode = "intra-fleet",
): ReviewGateCheckResult {
  if (isInvalidPlaceholderIdentity(authorStr)) {
    return {
      violated: true,
      severity: "error",
      message: `Invalid placeholder author identity '${authorStr}'. Specify the exact runtime model identity (e.g. 'google/gemini-3.8-flash-high (antigravity)').`,
    };
  }
  if (
    reviewerStr !== null &&
    reviewerStr.trim() !== "" &&
    isInvalidPlaceholderIdentity(reviewerStr)
  ) {
    return {
      violated: true,
      severity: "error",
      message: `Invalid placeholder reviewer identity '${reviewerStr}'. Specify the exact runtime model identity (e.g. 'claude/opus-4.6 (claude-code)').`,
    };
  }

  const author = parseIdentity(authorStr);
  const reviewer = parseIdentity(reviewerStr);
  if (author === null || reviewer === null) {
    return { violated: false, severity: "error" };
  }

  if (author.full === reviewer.full) {
    return {
      violated: true,
      severity: "error",
      message: `Self-approval detected: author '${authorStr}' and reviewer '${reviewerStr}' share the same identity ('${author.full}').`,
    };
  }

  if (mode === "off") return { violated: false, severity: "warn" };

  const ambiguousPair =
    resolveAmbiguousCollision(
      authorStr ?? author.full,
      author.family,
      reviewerStr ?? reviewer.full,
      reviewer.family,
    ) ??
    resolveAmbiguousCollision(
      reviewerStr ?? reviewer.full,
      reviewer.family,
      authorStr ?? author.full,
      author.family,
    );
  if (ambiguousPair !== null) {
    const [ambiguousRaw, concreteRaw, concreteFamily] = ambiguousPair;
    const isLocalUnresolved =
      author.family === "local/unresolved" || reviewer.family === "local/unresolved";
    return {
      violated: true,
      severity: mode === "advisory" ? "warn" : "error",
      message: isLocalUnresolved
        ? `Unresolved local runtime identity: '${ambiguousRaw}' ('local/unresolved') cannot satisfy the review gate against '${concreteRaw}' ('${concreteFamily}'). Sign with a canonical model identity (e.g. 'google/gemini-4-neon-high (antigravity)')${mode === "advisory" ? " (advisory review_gate mode)" : ""}.`
        : `Ambiguous identity: '${ambiguousRaw}' does not name a distinct model and may be the same model as '${concreteRaw}' ('${concreteFamily}'). Sign with the exact runtime identity (e.g. 'google/gemini-4-neon-high (antigravity)')${mode === "advisory" ? " (advisory review_gate mode)" : ""}.`,
    };
  }

  if (author.family === reviewer.family) {
    return {
      violated: true,
      severity: mode === "advisory" ? "warn" : "error",
      message: `Self-approval detected: author '${authorStr}' and reviewer '${reviewerStr}' share the same model family ('${author.family}')${mode === "advisory" ? " (advisory review_gate mode)" : ""}.`,
    };
  }

  if (isClaudeFableOrMythos(author.family) && isClaudeFableOrMythos(reviewer.family)) {
    return {
      violated: true,
      severity: mode === "advisory" ? "warn" : "error",
      message: `Self-approval detected: Claude Fable and Claude Mythos share identical base model weights ('${author.family}' vs '${reviewer.family}')${mode === "advisory" ? " (advisory review_gate mode)" : ""}.`,
    };
  }

  if (mode === "cross-vendor") {
    const vendor = extractVendor(author);
    if (vendor === extractVendor(reviewer)) {
      return {
        violated: true,
        severity: "error",
        message: `Cross-vendor review-gate violation: author '${authorStr}' and reviewer '${reviewerStr}' share the same vendor ('${vendor}').`,
      };
    }
  }

  return { violated: false, severity: mode === "advisory" ? "warn" : "error" };
}

export type ObservedReviewPairing = "cross-vendor" | "intra-fleet" | "same-family";

/** Parses configured (`auto` preserved) and enforced (`auto -> intra-fleet`) `review_gate` from `.lognexus/routing.md`. */
export function parseRoutingGatePolicy(raw: string | null | undefined): {
  configuredGate: RoutingReviewGateMode;
  enforcedGate: EffectiveReviewGateMode;
} {
  if (!raw) return { configuredGate: "intra-fleet", enforcedGate: "intra-fleet" };
  const parsed = parseRoutingConfigContent(raw);
  const configuredGate = parsed.configuredReviewGate;
  const enforcedGate = configuredGate === "auto" ? "intra-fleet" : configuredGate;
  return { configuredGate, enforcedGate };
}

/** Reads `configuredGate` and `enforcedGate` strictly from an immutable Git ref/SHA (never from worktree). */
export function resolveEnforcedGateFromRef(
  worktreeRoot: string,
  refOrSha: string,
  override?: EffectiveReviewGateMode,
): { configuredGate: RoutingReviewGateMode; enforcedGate: EffectiveReviewGateMode } {
  if (override) return { configuredGate: override, enforcedGate: override };
  const safeRef = validateGitReference(refOrSha);
  const shown = execGitSafe(["show", `${safeRef}:.lognexus/routing.md`], {
    cwd: worktreeRoot,
    allowNonZero: true,
  });
  return shown.exitCode === 0
    ? parseRoutingGatePolicy(shown.stdout)
    : { configuredGate: "intra-fleet", enforcedGate: "intra-fleet" };
}

/**
 * Classifies observed reviewer/author pairing across a range via `checkReviewGate`,
 * returning the weakest relationship (`same-family` < `intra-fleet` < `cross-vendor`).
 */
export function classifyReviewPairing(
  authorIdentities: readonly string[],
  reviewerIdentity: string,
): ObservedReviewPairing {
  const cleanedAuthors = authorIdentities
    .map((a) => a.trim())
    .filter((a) => a.length > 0 && !isInvalidPlaceholderIdentity(a));
  if (cleanedAuthors.length === 0) return "intra-fleet";

  let weakest: ObservedReviewPairing = "cross-vendor";
  for (const authorRaw of cleanedAuthors) {
    if (checkReviewGate(authorRaw, reviewerIdentity, "intra-fleet").violated) {
      return "same-family";
    }
    if (checkReviewGate(authorRaw, reviewerIdentity, "cross-vendor").violated) {
      weakest = "intra-fleet";
    }
  }
  return weakest;
}

export function checkSelfApproval(
  authorStr: string | null,
  reviewerStr: string | null,
): { isSelfApproval: boolean; message?: string } {
  const res = checkReviewGate(authorStr, reviewerStr, "intra-fleet");
  return res.violated ? { isSelfApproval: true, message: res.message } : { isSelfApproval: false };
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

function toStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string").map(normalizePath);
}

function matchSegment(segment: string, pattern: string): boolean {
  if (pattern === "*" || pattern === "**") return true;
  if (!pattern.includes("*")) return segment === pattern;

  const parts = pattern.split("*");
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (!segment.startsWith(first)) return false;
  if (last !== "" && !segment.endsWith(last)) return false;

  let pos = first.length;
  const limit = segment.length - last.length;
  if (pos > limit) return false;

  for (let i = 1; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (part === "") continue;
    const idx = segment.indexOf(part, pos);
    if (idx === -1 || idx + part.length > limit) return false;
    pos = idx + part.length;
  }
  return true;
}

/**
 * Matches a normalized repository path against a contract rule (`dir/`, exact path,
 * intra-segment `*` wildcards, or `**` directory-crossing segments) in deterministic
 * linear time without `new RegExp`.
 */
export function matchesPath(file: string, rule: string): boolean {
  const normFile = normalizePath(file);
  const normRule = normalizePath(rule);
  if (normFile === "" || normRule === "") return false;
  if (normRule.endsWith("/") && !normRule.includes("*")) {
    return normFile.startsWith(normRule);
  }
  if (!normRule.includes("*")) return normFile === normRule;

  const fileSegments = normFile.split("/");
  let ruleSegments: string[];
  if (normRule.endsWith("/")) {
    let dirPrefix = normRule;
    while (dirPrefix.endsWith("/")) {
      dirPrefix = dirPrefix.slice(0, -1);
    }
    if (dirPrefix === "") return false;
    ruleSegments = [...dirPrefix.split("/"), "*", "**"];
  } else {
    ruleSegments = normRule.split("/");
  }
  let fi = 0;
  let ri = 0;
  let starRi = -1;
  let matchFi = 0;

  while (fi < fileSegments.length) {
    if (ri < ruleSegments.length && ruleSegments[ri] === "**") {
      starRi = ri;
      matchFi = fi;
      ri += 1;
    } else if (ri < ruleSegments.length && matchSegment(fileSegments[fi], ruleSegments[ri])) {
      fi += 1;
      ri += 1;
    } else if (starRi !== -1) {
      matchFi += 1;
      fi = matchFi;
      ri = starRi + 1;
    } else {
      return false;
    }
  }

  while (ri < ruleSegments.length && ruleSegments[ri] === "**") {
    ri += 1;
  }
  return ri === ruleSegments.length;
}

function listCommitFiles(sha: string, targetDir: string): string[] {
  try {
    const safeSha = validateGitReference(sha);
    const output = execFileSync(
      "git",
      ["diff-tree", "--no-commit-id", "--name-only", "-r", safeSha],
      {
        cwd: targetDir,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
      },
    );
    return output
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((line) => normalizePath(line))
      .filter((line) => line !== "");
  } catch {
    return [];
  }
}

function readContract(note: string | null): NoteContract | null {
  if (note === null) return null;
  const parsed = parseNoteRecords<NotePayload>(note);
  if (parsed.malformedLines.length > 0 || parsed.records.length === 0) {
    return null;
  }
  for (let i = parsed.records.length - 1; i >= 0; i -= 1) {
    const contract = parsed.records[i]?.subtask?.contract;
    if (contract) return contract;
  }
  return null;
}

function isEscalationAcknowledged(note: string | null, subject: string): boolean {
  if (/\[escalated\]/i.test(subject)) return true;
  if (note === null) return false;
  const parsed = parseNoteRecords<NotePayload>(note);
  if (parsed.malformedLines.length > 0) return false;
  return parsed.records.some((record) => record?.escalated === true);
}

/**
 * A tier-1 issue declares its subtasks as orchestrator work, so a tier-1 author editing
 * implementation files there is inside its scope and needs no escalation acknowledgement.
 */
function isTierOneIssue(note: string | null): boolean {
  if (note === null) return false;
  const parsed = parseNoteRecords<NotePayload>(note);
  if (parsed.malformedLines.length > 0) return false;
  return parsed.records.some((record) => record?.issue?.tier === "tier-1");
}

function isImplementationFile(file: string): boolean {
  return !isGovernanceOrConfigSurface(file) && !file.startsWith(".lognexus/");
}

/**
 * Framework bookkeeping (`state.json`, plan files) is rewritten by the CLI on the
 * agent's behalf and never describes the delivered change, so it must not count
 * as scope drift against a subtask contract.
 */
function isBookkeepingFile(file: string): boolean {
  return file.startsWith(".lognexus/") || file.startsWith("docs/contexto/");
}

const GATE_STRICTNESS: Record<EffectiveReviewGateMode, number> = {
  off: 0,
  advisory: 1,
  "intra-fleet": 2,
  "cross-vendor": 3,
};

function readGitFileAtRef(ref: string, filePath: string, targetDir: string): string | null {
  try {
    const safeRef = validateGitReference(ref);
    return execFileSync("git", ["show", `${safeRef}:${filePath}`], {
      cwd: targetDir,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
  } catch {
    return null;
  }
}

function parseEffectiveGate(content: string): EffectiveReviewGateMode {
  const { configuredReviewGate } = parseRoutingConfigContent(content);
  return configuredReviewGate === "auto" ? "intra-fleet" : configuredReviewGate;
}

function auditCommit(
  item: TimelineItem,
  targetDir: string,
  gateMode: EffectiveReviewGateMode,
  policy: LoadedAuditPolicy,
): AuditViolation[] {
  const violations: AuditViolation[] = [];
  const base = { commitSha: item.sha, shortSha: item.shortSha };

  if (item.author === null) {
    violations.push({
      ...base,
      rule: "authored-by-trailer",
      message: `Missing 'Authored-by:' trailer in commit body (got: ${item.subject}).`,
      severity: "error",
    });
  }

  const hasInvalidAuthor = isInvalidPlaceholderIdentity(item.author);
  const hasInvalidReviewer = isInvalidPlaceholderIdentity(item.reviewer);
  if (hasInvalidAuthor) {
    violations.push({
      ...base,
      rule: "invalid-identity",
      message: `Invalid placeholder Authored-by identity '${item.author}'. Specify the exact runtime model identity (e.g. 'google/gemini-3.8-flash-high (antigravity)').`,
      severity: "error",
    });
  }
  if (hasInvalidReviewer) {
    violations.push({
      ...base,
      rule: "invalid-identity",
      message: `Invalid placeholder Reviewed-by identity '${item.reviewer}'. Specify the exact runtime model identity (e.g. 'claude/opus-4.6 (claude-code)').`,
      severity: "error",
    });
  }

  if (!hasInvalidAuthor && !hasInvalidReviewer) {
    const gateCheck = checkReviewGate(item.author, item.reviewer, gateMode);
    if (gateCheck.violated) {
      violations.push({
        ...base,
        rule: "review-gate-separation",
        message:
          gateCheck.message ??
          `Self-approval detected: author '${item.author}' and reviewer '${item.reviewer}' share the same identity.`,
        severity: gateCheck.severity,
      });
    }
  }

  const changedFiles = listCommitFiles(item.sha, targetDir);
  if (changedFiles.includes(".lognexus/routing.md")) {
    const commitRouting = readGitFileAtRef(item.sha, ".lognexus/routing.md", targetDir);
    if (commitRouting !== null) {
      const commitGate = parseEffectiveGate(commitRouting);
      if (GATE_STRICTNESS[commitGate] < GATE_STRICTNESS[gateMode]) {
        violations.push({
          ...base,
          rule: "review-gate-separation",
          message: `Commit modifies .lognexus/routing.md and weakens review_gate from '${gateMode}' to '${commitGate}'; base branch gate '${gateMode}' remains enforced.`,
          severity: "warn",
        });
      }
    }
  }

  const note = getNote(item.sha, { cwd: targetDir });
  if (note === null) {
    violations.push({
      ...base,
      rule: "git-note-presence",
      message: "No Git Note found under refs/notes/lognexus (run 'lognexus note attach <sha>').",
      severity: "warn",
    });
  }

  if (!COMMIT_FORMAT_PATTERN.test(item.subject)) {
    violations.push({
      ...base,
      rule: "commit-format",
      message: `Subject does not match '<type>(#<issue>/T<n>): <description>' with a valid type (${VALID_TYPES}).`,
      severity: "warn",
    });
  } else if (!SUBJECT_TASK_PATTERN.test(item.subject)) {
    violations.push({
      ...base,
      rule: "commit-format",
      message: "Subject lacks a subtask tag 'T<n>' (e.g. 'feat(#9/T1): ...').",
      severity: "warn",
    });
  }

  const contract = readContract(note);
  if (contract !== null) {
    const allowedFiles = toStringList(contract.allowedFiles);
    const forbiddenFiles = toStringList(contract.forbiddenFiles);

    const forbidden = changedFiles.filter((file) =>
      forbiddenFiles.some((rule) => matchesPath(file, rule)),
    );
    if (forbidden.length > 0) {
      violations.push({
        ...base,
        rule: "contract-files",
        message: `Commit touches forbidden file(s): ${forbidden.join(", ")}.`,
        severity: "error",
      });
    }

    if (allowedFiles.length > 0) {
      const outside = changedFiles.filter(
        (file) => !isBookkeepingFile(file) && !allowedFiles.some((rule) => matchesPath(file, rule)),
      );
      if (outside.length > 0) {
        violations.push({
          ...base,
          rule: "contract-files",
          message: `Commit touches file(s) outside the allowed set: ${outside.join(", ")}.`,
          severity: "error",
        });
      }
    }

    if (
      inferTierFromAuthor(item.author) === "tier-1" &&
      !isTierOneIssue(note) &&
      !isEscalationAcknowledged(note, item.subject)
    ) {
      const implementationFiles = changedFiles.filter(isImplementationFile);
      if (implementationFiles.length > 0) {
        violations.push({
          ...base,
          rule: "tier-routing-violation",
          message: `Tier-1 author '${item.author}' modified implementation file(s) on a contracted subtask without an escalation acknowledgement: ${implementationFiles.join(", ")}.`,
          severity: "warn",
        });
      }
    }
  }

  return violations.map((violation) => ({
    ...violation,
    severity: resolveAuditRuleSeverity(violation.rule, violation.severity, policy),
  }));
}

export function auditBranch(
  baseBranch: string = "main",
  targetDir: string = process.cwd(),
  options?: { reviewGateMode?: EffectiveReviewGateMode; policy?: LoadedAuditPolicy },
): AuditResult {
  const safeBase = rejectNotesReference(baseBranch, "audit base branch");
  const baseRoutingRaw = readGitFileAtRef(safeBase, ".lognexus/routing.md", targetDir);
  const gateMode: EffectiveReviewGateMode =
    options?.reviewGateMode ??
    (baseRoutingRaw !== null
      ? parseEffectiveGate(baseRoutingRaw)
      : resolveRoutingProfile(targetDir).effectiveReviewGate);

  const loadedPolicy = options?.policy ?? loadAuditPolicy(targetDir);
  const effectivePolicy: LoadedAuditPolicy = loadedPolicy.valid
    ? loadedPolicy
    : {
        exists: loadedPolicy.exists,
        valid: true,
        profile: "default",
        rules: {},
        errors: [],
      };

  const timeline = getJourneyTimeline(safeBase, targetDir);
  const violations: AuditViolation[] = [];

  if (!loadedPolicy.valid) {
    violations.push({
      commitSha: "policy",
      shortSha: "policy",
      rule: "invalid-policy",
      message: `Invalid .lognexus/policy.json: ${loadedPolicy.errors.join("; ")}`,
      severity: resolveAuditRuleSeverity("invalid-policy", "error", effectivePolicy),
    });
  }

  violations.push(
    ...timeline.items.flatMap((item) => auditCommit(item, targetDir, gateMode, effectivePolicy)),
  );

  const normalizedCurrent = timeline.branch.replace(/^refs\/heads\//, "");
  const normalizedBase = safeBase.replace(/^refs\/heads\//, "").replace(/^origin\//, "");
  if (normalizedCurrent === normalizedBase && timeline.commitCount === 0) {
    violations.push({
      commitSha: "HEAD",
      shortSha: "HEAD",
      rule: "base-branch-range",
      message: `Auditing base branch '${safeBase}' directly: 0 commits in range ${safeBase}..${timeline.branch}. Run from a feature branch or specify a base commit/range.`,
      severity: resolveAuditRuleSeverity("base-branch-range", "error", effectivePolicy),
    });
  }

  const errors = violations.filter((violation) => violation.severity === "error").length;
  const warnings = violations.length - errors;

  return {
    passed: errors === 0,
    commitCount: timeline.commitCount,
    violations,
    summary: { errors, warnings },
  };
}

export function formatAuditResult(result: AuditResult): string {
  if (result.violations.length === 0) {
    return "[PASS] All traceability checks passed";
  }

  return result.violations
    .map((violation) => {
      const tag = violation.severity === "error" ? "[ERROR]" : "[WARN] ";
      return `${tag} ${violation.shortSha} ${violation.rule}: ${violation.message}`;
    })
    .join("\n");
}
