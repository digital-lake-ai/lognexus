import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentEcosystemId, detectAgentEcosystems } from "./routing/profile.js";

export type TokenShieldMode = "strict" | "types";

export interface TokenShieldModeChange {
  from: TokenShieldMode;
  to: TokenShieldMode;
}

export interface InitResult {
  created: string[];
  skipped: string[];
  tokenShieldModeChange?: TokenShieldModeChange;
}

export const DEFAULT_ROUTING_TEMPLATE = `# Model-Tier Routing Configuration

# Modes: confirm (pause and prompt) | warn (banner only) | off (silent)
routing: confirm

# Orchestration: auto (native swarm/subagent) | swarm | subagent | off
orchestration: auto

# Review Gate: auto | cross-vendor | intra-fleet | advisory | off
review_gate: auto
implementer: auto
reviewer: auto

# Tip: Cross-family review is recommended for critical milestones, while intra-fleet review (e.g. Fable/Opus -> Sonnet, GPT-6.3 Astra -> Sol/Luna in ChatGPT/Codex, Carbon/Neon -> Hydrogen/Flash) works out of the box for single-provider teams. Cross-vendor review is never forced: review_gate: auto uses intra-fleet, and single-session ChatGPT/solo workflows may set review_gate: advisory or off.

# Operational Tier Taxonomy (Empirical recommendations across Gemini, Claude, OpenAI, DeepSeek, Kimi — Dec 2026)
# tier-1 (Reasoning / Arch / Review Gate): Gemini 4 Carbon, Gemini 4 Neon, Claude Fable 5.2 / Mythos 5.2 / Opus 5.5 / 5.6, OpenAI GPT-6.3 Astra (incl. law/healthcare) / GPT-6-Cyber / GPT-6.2 Cyber / GPT-6 Rosalind, DeepSeek R1 / V4-Pro, Grok 4.7, GLM-5.4, Qwen4 Max
# tier-2 (Orchestration / Large Context >500 lines): Gemini 4 Hydrogen, Gemini Helium, Gemini 3.8 Flash High, Claude Sonnet 5.5 / 5.6, OpenAI GPT-6.2 Sol / GPT-6.1 Terra / Codex
# tier-3 (Scoped Execution / Focused Modules <500 lines): Gemini Flash, DeepSeek Flash / V3 (Chat), GLM-5.3-Flash, Kimi Code / Kimi K3, Claude Haiku 5.5, OpenAI GPT-6 Luna

# Native Assistant Autonomy & Contract Execution Governance
# max_subtask_files: 6
# max_subtask_loc: 1200
# rust_verification_cmd: Emit cargo test --lib only when [lib] or src/lib.rs exists; otherwise use cargo test --bins, cargo test --workspace, cargo test, or cargo test --manifest-path src-tauri/Cargo.toml [--bins|--lib]
# assistant_autonomy: Operate freely with native IDE/assistant capabilities during conversation, analysis, and exploration
# contract_governance: When executing an active subtask contract (.lognexus/state.json), strictly obey allowedFiles, forbiddenFiles, decisionBudget, and verificationCmd
`;

/** Ephemeral runtime state written by the framework itself. */
export const LOGNEXUS_GITIGNORE_ENTRIES = [
  ".lognexus/state.json",
  ".lognexus/state.json.bak",
  ".lognexus/handoff.md",
  ".lognexus/telemetry.json",
  ".lognexus/snapshot-v2.json",
  ".lognexus/telemetry*.md",
  ".lognexus/cohort*.json",
  ".lognexus/cohort*.md",
  ".lognexus/update-check.json",
  ".lognexus/terms-consent.json",
  ".lognexus/**/*.jsonl",
] as const;

const GITIGNORE_HEADER = "# LogNexus ephemeral runtime state";

export interface InitOptions {
  protectTokens?: boolean | TokenShieldMode;
}

/** Parses a CLI `--protect-tokens` mode value using strict lowercase matching. */
export function parseTokenShieldMode(raw: string): TokenShieldMode | null {
  if (raw === "strict" || raw === "types") return raw;
  return null;
}

export const TOKEN_SHIELD_PATTERNS = [
  "# LogNexus Multi-Model Token Shield — prevent accidental token burn on lockfiles & build outputs",
  "node_modules/",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "composer.lock",
  "Gemfile.lock",
  ".venv/",
  "venv/",
  "__pycache__/",
  "*.egg-info/",
  "dist/",
  "dist-pypi/",
  "build/",
  "coverage/",
  ".next/",
  ".nuxt/",
  ".output/",
  ".svelte-kit/",
  ".tanstack/",
  ".astro/",
  ".turbo/",
  ".vercel/",
  ".netlify/",
  ".wrangler/",
  ".cache/",
  "playwright-report/",
  "test-results/",
  "target/",
  ".lognexus/*.json",
  ".lognexus/**/*.jsonl",
] as const;

export const CLAUDE_DENY_RULES = [
  "Read(**/node_modules/**)",
  "Read(/package-lock.json)",
  "Read(/npm-shrinkwrap.json)",
  "Read(/pnpm-lock.yaml)",
  "Read(/yarn.lock)",
  "Read(/bun.lock)",
  "Read(/bun.lockb)",
  "Read(/Cargo.lock)",
  "Read(/poetry.lock)",
  "Read(/uv.lock)",
  "Read(/composer.lock)",
  "Read(/Gemfile.lock)",
  "Read(/.venv/**)",
  "Read(/venv/**)",
  "Read(/__pycache__/**)",
  "Read(/**/*.egg-info/**)",
  "Read(/dist/**)",
  "Read(/dist-pypi/**)",
  "Read(/build/**)",
  "Read(/coverage/**)",
  "Read(/.next/**)",
  "Read(/.nuxt/**)",
  "Read(/.output/**)",
  "Read(/.svelte-kit/**)",
  "Read(/.tanstack/**)",
  "Read(/.astro/**)",
  "Read(/.turbo/**)",
  "Read(/.vercel/**)",
  "Read(/.netlify/**)",
  "Read(/.wrangler/**)",
  "Read(/.cache/**)",
  "Read(/playwright-report/**)",
  "Read(/test-results/**)",
  "Read(/target/**)",
  "Read(/.lognexus/*.json)",
  "Read(/.lognexus/**/*.jsonl)",
] as const;

const STRICT_NODE_MODULES_RULE = "Read(**/node_modules/**)";

export const CLAUDE_NODE_MODULES_TYPES_RULES = [
  "Edit(**/node_modules/**)",
  "Read(**/node_modules/**/*.js)",
  "Read(**/node_modules/**/*.mjs)",
  "Read(**/node_modules/**/*.cjs)",
  "Read(**/node_modules/**/*.map)",
  "Read(**/node_modules/**/*.wasm)",
  "Read(**/node_modules/**/*.node)",
  "Read(**/node_modules/.cache/**)",
  "Read(**/node_modules/.vite/**)",
  "Read(**/node_modules/.package-lock.json)",
  "Read(**/node_modules/.pnpm/lock.yaml)",
  "Read(**/node_modules/.yarn-state.yml)",
] as const;

const TYPES_RULE_SET = new Set<string>(CLAUDE_NODE_MODULES_TYPES_RULES);

const LEGACY_STRICT_NODE_MODULES_RULE = "Read(./node_modules/**)";

const LEGACY_CLAUDE_TYPES_RULES = [
  "Edit(./node_modules/**)",
  "Read(./node_modules/**/*.js)",
  "Read(./node_modules/**/*.mjs)",
  "Read(./node_modules/**/*.cjs)",
  "Read(./node_modules/**/*.map)",
  "Read(./node_modules/**/*.wasm)",
  "Read(./node_modules/**/*.node)",
  "Read(./node_modules/.cache/**)",
  "Read(./node_modules/.vite/**)",
  "Read(./node_modules/.package-lock.json)",
  "Read(./node_modules/.pnpm/lock.yaml)",
  "Read(./node_modules/.yarn-state.yml)",
] as const;

const LEGACY_TYPES_RULE_SET = new Set<string>(LEGACY_CLAUDE_TYPES_RULES);

/** Returns true if `.claude/settings.json` contains legacy 1.6.0–1.6.2 Token Shield deny rules. */
export function hasLegacyClaudeDenyRules(targetDir: string = process.cwd()): boolean {
  const settingsPath = join(targetDir, ".claude", "settings.json");
  if (!existsSync(settingsPath)) return false;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    return false;
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }

  const deny = (parsed as ClaudeSettings).permissions?.deny;
  if (!Array.isArray(deny)) return false;

  return deny.some((rule) => LEGACY_CLAUDE_MANAGED_RULES.has(String(rule)));
}

const LEGACY_CLAUDE_MANAGED_RULES = new Set<string>([
  LEGACY_STRICT_NODE_MODULES_RULE,
  "Read(./package-lock.json)",
  "Grep(./package-lock.json)",
  "Read(./npm-shrinkwrap.json)",
  "Read(./pnpm-lock.yaml)",
  "Grep(./pnpm-lock.yaml)",
  "Read(./yarn.lock)",
  "Grep(./yarn.lock)",
  "Read(./bun.lock)",
  "Grep(./bun.lock)",
  "Read(./bun.lockb)",
  "Read(./Cargo.lock)",
  "Read(./poetry.lock)",
  "Read(./uv.lock)",
  "Read(./composer.lock)",
  "Read(./Gemfile.lock)",
  "Read(./.venv/**)",
  "Read(./venv/**)",
  "Read(./__pycache__/**)",
  "Read(./**/*.egg-info/**)",
  "Read(./dist/**)",
  "Read(./dist-pypi/**)",
  "Read(./build/**)",
  "Read(./coverage/**)",
  "Read(./.next/**)",
  "Read(./.nuxt/**)",
  "Read(./.output/**)",
  "Read(./.svelte-kit/**)",
  "Read(./.tanstack/**)",
  "Read(./.astro/**)",
  "Read(./.turbo/**)",
  "Read(./.vercel/**)",
  "Read(./.netlify/**)",
  "Read(./.wrangler/**)",
  "Read(./.cache/**)",
  "Read(./playwright-report/**)",
  "Read(./test-results/**)",
  "Read(./target/**)",
  "Read(./.lognexus/*.json)",
  ...LEGACY_CLAUDE_TYPES_RULES,
]);

function ensureGitignore(targetDir: string, result: InitResult): void {
  const gitignorePath = join(targetDir, ".gitignore");

  if (!existsSync(gitignorePath)) {
    writeFileSync(
      gitignorePath,
      `${GITIGNORE_HEADER}\n${LOGNEXUS_GITIGNORE_ENTRIES.join("\n")}\n`,
      "utf8",
    );
    result.created.push(".gitignore");
    return;
  }

  const existing = readFileSync(gitignorePath, "utf8");
  const present = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  const missing = LOGNEXUS_GITIGNORE_ENTRIES.filter((entry) => !present.has(entry));
  if (missing.length === 0) {
    result.skipped.push(".gitignore");
    return;
  }

  const prefix = existing.endsWith("\n") || existing === "" ? "" : "\n";
  writeFileSync(gitignorePath, `${existing}${prefix}${missing.join("\n")}\n`, "utf8");
  result.created.push(".gitignore");
}

/**
 * Merges the token shield patterns into an ignore file, creating it when absent.
 * Only non-comment entries are compared so the header never counts as a duplicate.
 */
function ensureIgnoreFile(targetDir: string, fileName: string, result: InitResult): void {
  const ignorePath = join(targetDir, fileName);
  const entries = TOKEN_SHIELD_PATTERNS.filter((line) => !line.startsWith("#"));

  if (!existsSync(ignorePath)) {
    writeFileSync(ignorePath, `${TOKEN_SHIELD_PATTERNS.join("\n")}\n`, "utf8");
    result.created.push(fileName);
    return;
  }

  const existing = readFileSync(ignorePath, "utf8");
  const present = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  const missing = entries.filter((entry) => !present.has(entry));
  if (missing.length === 0) {
    result.skipped.push(fileName);
    return;
  }

  const prefix = existing.endsWith("\n") || existing === "" ? "" : "\n";
  writeFileSync(ignorePath, `${existing}${prefix}${missing.join("\n")}\n`, "utf8");
  result.created.push(fileName);
}

interface ClaudePermissions {
  allow?: unknown;
  ask?: unknown;
  deny?: unknown;
  [key: string]: unknown;
}

interface ClaudeSettings {
  permissions?: ClaudePermissions;
  [key: string]: unknown;
}

function detectTokenShieldMode(existingDeny: string[]): TokenShieldMode | null {
  if (
    existingDeny.includes(STRICT_NODE_MODULES_RULE) ||
    existingDeny.includes(LEGACY_STRICT_NODE_MODULES_RULE)
  ) {
    return "strict";
  }
  if (existingDeny.some((rule) => TYPES_RULE_SET.has(rule) || LEGACY_TYPES_RULE_SET.has(rule))) {
    return "types";
  }
  return null;
}

function resolveTargetDenyRules(mode: TokenShieldMode): string[] {
  if (mode === "types") {
    return [
      ...CLAUDE_DENY_RULES.filter((rule) => rule !== STRICT_NODE_MODULES_RULE),
      ...CLAUDE_NODE_MODULES_TYPES_RULES,
    ];
  }
  return [...CLAUDE_DENY_RULES];
}

function mergeDenyRules(settings: ClaudeSettings, mode: TokenShieldMode): string[] {
  const permissions = settings.permissions ?? {};
  const existing = Array.isArray(permissions.deny)
    ? (permissions.deny as unknown[]).map(String)
    : [];
  const base = existing.filter((rule) => {
    if (LEGACY_CLAUDE_MANAGED_RULES.has(rule)) return false;
    if (mode === "types" && rule === STRICT_NODE_MODULES_RULE) return false;
    return true;
  });

  const merged = [...base];
  for (const rule of resolveTargetDenyRules(mode)) {
    if (!merged.includes(rule)) merged.push(rule);
  }
  return merged;
}

/** Adds read-deny rules for lockfiles and build output to `.claude/settings.json`. */
function ensureClaudeDenySettings(
  targetDir: string,
  result: InitResult,
  mode: TokenShieldMode,
): void {
  const claudeDir = join(targetDir, ".claude");
  const settingsPath = join(claudeDir, "settings.json");
  const relativePath = ".claude/settings.json";

  if (!existsSync(settingsPath)) {
    mkdirSync(claudeDir, { recursive: true });
    const payload = { permissions: { deny: resolveTargetDenyRules(mode) } };
    writeFileSync(
      settingsPath,
      `${JSON.stringify(payload, null, 2)}
`,
      "utf8",
    );
    result.created.push(relativePath);
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    result.skipped.push(relativePath);
    return;
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    result.skipped.push(relativePath);
    return;
  }

  const settings = parsed as ClaudeSettings;
  const current = settings.permissions?.deny;
  const existingDeny = Array.isArray(current) ? current.map(String) : [];
  const previousMode = detectTokenShieldMode(existingDeny);
  const deny = mergeDenyRules(settings, mode);
  const alreadyPresent =
    Array.isArray(current) &&
    deny.length === current.length &&
    deny.every((rule, i) => String(current[i]) === rule);
  if (alreadyPresent) {
    result.skipped.push(relativePath);
    return;
  }

  const permissions: ClaudePermissions = { ...(settings.permissions ?? {}), deny };
  const next: ClaudeSettings = { ...settings, permissions };
  writeFileSync(
    settingsPath,
    `${JSON.stringify(next, null, 2)}
`,
    "utf8",
  );
  result.created.push(relativePath);
  if (previousMode !== null && previousMode !== mode) {
    result.tokenShieldModeChange = { from: previousMode, to: mode };
  }
}

/**
 * Detects which agent ecosystems the repository already uses and scaffolds only the
 * matching exclusion files. A greenfield repository gets the universal core so the
 * protection is in place before any agent marker appears.
 */
function scaffoldTokenShield(targetDir: string, result: InitResult, mode: TokenShieldMode): void {
  const detectedSet = new Set<AgentEcosystemId>(detectAgentEcosystems(targetDir).all);
  const gemini = detectedSet.has("antigravity");
  const claude = detectedSet.has("claude-code");
  const cursor = detectedSet.has("cursor");
  const roo = detectedSet.has("roo");
  const windsurf = detectedSet.has("windsurf");
  const aider = detectedSet.has("aider");
  const detected = gemini || claude || cursor || roo || windsurf || aider;

  if (gemini || !detected) {
    ensureIgnoreFile(targetDir, ".geminiignore", result);
    ensureIgnoreFile(targetDir, ".aiexclude", result);
  }
  if (claude || !detected) ensureClaudeDenySettings(targetDir, result, mode);
  if (cursor || !detected) ensureIgnoreFile(targetDir, ".cursorignore", result);
  if (roo) ensureIgnoreFile(targetDir, ".rooignore", result);
  if (windsurf) ensureIgnoreFile(targetDir, ".codeiumignore", result);
  if (aider) ensureIgnoreFile(targetDir, ".aiderignore", result);
}

export function initProject(
  targetDir: string = process.cwd(),
  options: InitOptions = {},
): InitResult {
  const result: InitResult = { created: [], skipped: [] };
  const lognexusDir = join(targetDir, ".lognexus");

  if (!existsSync(lognexusDir)) {
    mkdirSync(lognexusDir, { recursive: true });
    result.created.push(".lognexus/");
  } else {
    result.skipped.push(".lognexus/");
  }

  const routingPath = join(lognexusDir, "routing.md");
  if (!existsSync(routingPath)) {
    writeFileSync(routingPath, DEFAULT_ROUTING_TEMPLATE, "utf8");
    result.created.push(".lognexus/routing.md");
  } else {
    result.skipped.push(".lognexus/routing.md");
  }

  ensureGitignore(targetDir, result);

  const tokenShieldMode: TokenShieldMode | null =
    options.protectTokens === true || options.protectTokens === "strict"
      ? "strict"
      : options.protectTokens === "types"
        ? "types"
        : null;

  if (tokenShieldMode !== null) {
    scaffoldTokenShield(targetDir, result, tokenShieldMode);
  }

  return result;
}
