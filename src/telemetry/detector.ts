import { execFileSync } from "node:child_process";
import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { validateGitReference } from "../git/safe.js";
import { trimSlashes } from "../utils/slash-trim.js";
import type { DiffCategory } from "./schema.js";

export interface DiffStatItem {
  ext: string;
  category: DiffCategory;
  linesAdded: number;
  linesDeleted: number;
}

const TEST_PATH_PREFIXES = ["tests/", "test/", "__tests__/"];

const DOC_EXTENSIONS = new Set([".md", ".mdx", ".txt", ".rst"]);

const DOC_BASENAMES = new Set(["license", "notice", "changelog", "readme"]);

const CONFIG_EXTENSIONS = new Set([
  ".json",
  ".yml",
  ".yaml",
  ".toml",
  ".ini",
  ".lock",
  ".gitignore",
  ".geminiignore",
  ".aiexclude",
  ".cursorignore",
  ".rooignore",
  ".codeiumignore",
  ".aiderignore",
]);

const CONFIG_PATH_PREFIXES = [
  ".github/",
  ".claude/",
  ".claude-plugin/",
  ".lognexus/",
  ".agents/",
  ".cursor/",
];

const GOVERNANCE_DOC_BASENAMES = new Set(["claude.md", "agents.md", "gemini.md"]);

const SERIALIZED_ASSET_EXTENSIONS = new Set([
  ".uasset",
  ".umap",
  ".uproject",
  ".uplugin",
  ".po",
  ".pot",
  ".locres",
  ".upk",
  ".unity",
  ".prefab",
  ".tscn",
  ".tres",
  ".csv",
]);

/**
 * Buckets a changed file into a diff category without recording its path anywhere.
 *
 * Test lines are priced like source lines because they carry the same authoring effort,
 * while docs, config, and serialized engine/bulk data assets are kept out of source LOC.
 */
export function classifyFileCategory(filePath: string): DiffCategory {
  const normalized = filePath.trim().replace(/\\/g, "/").toLowerCase();
  if (normalized === "") return "source";

  const segments = normalized.split("/");
  const base = segments[segments.length - 1] ?? "";
  const baseWithoutExt = base.includes(".") ? base.slice(0, base.lastIndexOf(".")) : base;
  const ext = base.includes(".") ? base.slice(base.lastIndexOf(".")) : "";

  if (SERIALIZED_ASSET_EXTENSIONS.has(ext)) return "serialized-asset";

  if (TEST_PATH_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return "test";
  if (normalized.includes(".test.") || normalized.includes(".spec.")) return "test";

  if (DOC_EXTENSIONS.has(ext)) return "docs";
  if (normalized.startsWith("docs/")) return "docs";
  if (DOC_BASENAMES.has(base) || DOC_BASENAMES.has(baseWithoutExt)) return "docs";

  if (CONFIG_EXTENSIONS.has(ext)) return "config";
  if (CONFIG_PATH_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return "config";

  return "source";
}

/**
 * Identifies the surfaces a Tier-1 orchestrator legitimately edits without owning the
 * issue's task tier: governance markdown, templates, CI workflows and configuration.
 */
export function isGovernanceOrConfigSurface(filePath: string): boolean {
  const normalized = filePath.trim().replace(/\\/g, "/").toLowerCase();

  const category = classifyFileCategory(normalized);
  if (category === "docs" || category === "config") return true;

  return GOVERNANCE_DOC_BASENAMES.has(normalized);
}

const SHELL_STACK_EXTENSIONS: Record<string, string> = {
  ".ps1": "powershell",
  ".psm1": "powershell",
  ".psd1": "powershell",
  ".bat": "batch",
  ".cmd": "batch",
  ".lua": "lua",
  ".toc": "lua",
  ".scp": "spherescript",
};

const SHELL_SCAN_MAX_DEPTH = 2;

const SHELL_SCAN_IGNORED_DIRS = new Set([".git", "node_modules", "dist", ".lognexus"]);

const MANIFEST_SCAN_IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  "dist-pypi",
  "build",
  "coverage",
  "target",
  "venv",
  "__pycache__",
  "playwright-report",
  "test-results",
]);

const WORKSPACE_CONTAINER_DIRS = new Set([
  "apps",
  "packages",
  "services",
  "libs",
  "crates",
  "modules",
]);

/**
 * Walks the project tree up to two levels deep looking for shell scripts, so projects whose
 * PowerShell/Batch automation lives in subdirectories are still classified correctly.
 */
function detectShellStacks(targetDir: string, stacks: Set<string>, depth = 0): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(targetDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const stack = SHELL_STACK_EXTENSIONS[extname(entry.name).toLowerCase()];
    if (stack === undefined) continue;

    // Symlinks are skipped to avoid cycles and reads outside the scanned project.
    if (entry.isFile() && !entry.isSymbolicLink()) {
      stacks.add(stack);
    }
  }

  if (depth >= SHELL_SCAN_MAX_DEPTH) return;

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (SHELL_SCAN_IGNORED_DIRS.has(entry.name)) continue;

    detectShellStacks(join(targetDir, entry.name), stacks, depth + 1);
  }
}

function scanDirManifests(dir: string, stacks: Set<string>): Dirent[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const files = new Set<string>();
  for (const entry of entries) {
    if (entry.isFile() && !entry.isSymbolicLink()) {
      files.add(entry.name);
    }
  }

  const hasPackageJson = files.has("package.json");
  const hasTsconfig = files.has("tsconfig.json");
  if (hasPackageJson) {
    stacks.add("nodejs");
    if (hasTsconfig) {
      stacks.add("typescript");
    } else {
      stacks.add("javascript");
    }
  } else if (hasTsconfig) {
    stacks.add("typescript");
  }

  if (files.has("bun.lock") || files.has("bun.lockb") || files.has("bunfig.toml")) {
    stacks.add("bun");
    stacks.add("nodejs");
  }

  if (files.has("pyproject.toml") || files.has("requirements.txt") || files.has("setup.py")) {
    stacks.add("python");
  }

  if (files.has("Cargo.toml")) {
    stacks.add("rust");
  }

  if (files.has("go.mod")) {
    stacks.add("go");
  }

  let hasGradle = files.has("build.gradle") || files.has("build.gradle.kts");
  if (!hasGradle) {
    for (const file of files) {
      if (file.startsWith("build.gradle")) {
        hasGradle = true;
        break;
      }
    }
  }
  if (files.has("pom.xml") || hasGradle) {
    stacks.add("java");
  }

  if (files.has("CMakeLists.txt") || files.has("Makefile")) {
    stacks.add("c/cpp");
  }

  if (
    files.has("astro.config.mjs") ||
    files.has("astro.config.ts") ||
    files.has("astro.config.js") ||
    files.has("astro.config.cjs")
  ) {
    stacks.add("astro");
  }

  return entries;
}

function shouldSkipManifestDir(entry: Dirent): boolean {
  if (!entry.isDirectory() || entry.isSymbolicLink()) return true;
  if (entry.name.startsWith(".")) return true;
  return MANIFEST_SCAN_IGNORED_DIRS.has(entry.name);
}

export function detectProjectStacks(targetDir: string = process.cwd()): string[] {
  const stacks = new Set<string>();

  try {
    const rootEntries = scanDirManifests(targetDir, stacks);

    for (const entry of rootEntries) {
      if (shouldSkipManifestDir(entry)) continue;
      const subDir = join(targetDir, entry.name);
      const subEntries = scanDirManifests(subDir, stacks);

      if (WORKSPACE_CONTAINER_DIRS.has(entry.name.toLowerCase())) {
        for (const childEntry of subEntries) {
          if (shouldSkipManifestDir(childEntry)) continue;
          scanDirManifests(join(subDir, childEntry.name), stacks);
        }
      }
    }

    detectShellStacks(targetDir, stacks);
  } catch {
    // Ignore read errors
  }

  return Array.from(stacks).sort();
}

interface CargoTomlInfo {
  hasWorkspace: boolean;
  hasPackage: boolean;
  hasLibSection: boolean;
  hasBinSection: boolean;
}

/** Parses `Cargo.toml` section headers in a single linear O(N) pass without regex backtracking. */
function inspectCargoToml(content: string): CargoTomlInfo {
  let hasWorkspace = false;
  let hasPackage = false;
  let hasLibSection = false;
  let hasBinSection = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || !line.startsWith("[")) continue;
    const isArrayTable = line.startsWith("[[");
    const closeToken = isArrayTable ? "]]" : "]";
    const closeIdx = line.indexOf(closeToken, isArrayTable ? 2 : 1);
    if (closeIdx === -1) continue;

    const header = line.slice(isArrayTable ? 2 : 1, closeIdx).trim();
    if (!isArrayTable && header === "workspace") {
      hasWorkspace = true;
    } else if (!isArrayTable && header === "package") {
      hasPackage = true;
    } else if (!isArrayTable && header === "lib") {
      hasLibSection = true;
    } else if (isArrayTable && header === "bin") {
      hasBinSection = true;
    }
  }

  return { hasWorkspace, hasPackage, hasLibSection, hasBinSection };
}

function hasRustBinTargetsDir(binDir: string): boolean {
  if (!existsSync(binDir)) return false;
  try {
    const entries = readdirSync(binDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile() && entry.name.endsWith(".rs")) return true;
      if (entry.isDirectory() && existsSync(join(binDir, entry.name, "main.rs"))) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function resolveCargoTestCommand(
  crateDir: string,
  manifestContent: string,
  manifestPrefix: string,
): string {
  const info = inspectCargoToml(manifestContent);
  if (info.hasWorkspace) {
    return `${manifestPrefix} --workspace`;
  }
  const hasLib = info.hasLibSection || existsSync(join(crateDir, "src", "lib.rs"));
  const hasBin =
    info.hasBinSection ||
    existsSync(join(crateDir, "src", "main.rs")) ||
    hasRustBinTargetsDir(join(crateDir, "src", "bin"));

  if (hasLib && !hasBin) return `${manifestPrefix} --lib`;
  if (!hasLib && hasBin) return `${manifestPrefix} --bins`;
  return manifestPrefix;
}

/**
 * Determines the safe `cargo test` verification command for root and `src-tauri/` Rust crates
 * in linear O(N) time. Emits `--lib` only when `[lib]` or `src/lib.rs` is present, preventing
 * false failures on binary-only and Tauri desktop crates.
 */
export function detectRustVerificationCommand(targetDir: string = process.cwd()): string | null {
  const rootCargoPath = join(targetDir, "Cargo.toml");
  if (existsSync(rootCargoPath)) {
    try {
      const content = readFileSync(rootCargoPath, "utf8");
      return resolveCargoTestCommand(targetDir, content, "cargo test");
    } catch {
      return null;
    }
  }

  const tauriDir = join(targetDir, "src-tauri");
  const tauriCargoPath = join(tauriDir, "Cargo.toml");
  if (existsSync(tauriCargoPath)) {
    try {
      const content = readFileSync(tauriCargoPath, "utf8");
      return resolveCargoTestCommand(
        tauriDir,
        content,
        "cargo test --manifest-path src-tauri/Cargo.toml",
      );
    } catch {
      return null;
    }
  }

  return null;
}

function stripSurroundingQuotes(value: string): string {
  let s = value.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

/**
 * Unquotes and normalizes a raw `git diff-tree` path (including `{old => new}` and `old => new`
 * rename forms) so extensions and contract file comparisons never retain surrounding quotes.
 */
export function normalizeDiffTreePath(rawPath: string): string {
  let p = rawPath.trim();
  if (!p.includes('" =>') && !p.includes('"=>')) {
    p = stripSurroundingQuotes(p);
  }

  const braceStart = p.indexOf("{");
  const braceEnd = braceStart !== -1 ? p.indexOf("}", braceStart + 1) : -1;
  if (braceStart !== -1 && braceEnd !== -1) {
    const inner = p.slice(braceStart + 1, braceEnd);
    if (inner.includes("=>")) {
      const arrowIdx = inner.indexOf("=>");
      const newSegment = inner.slice(arrowIdx + 2).trim();
      const prefix = p.slice(0, braceStart);
      const suffix = p.slice(braceEnd + 1);
      p = `${prefix}${newSegment}${suffix}`.replace(/\/{2,}/g, "/").replace(/^\//, "");
    }
  } else if (p.includes("=>")) {
    const arrowIdx = p.indexOf("=>");
    p = p.slice(arrowIdx + 2).trim();
  }

  return stripSurroundingQuotes(p);
}

/**
 * Extracts line change metrics by extension and diff category from a Git commit SHA
 * without storing any file names or paths.
 */
export function extractCommitDiffStats(
  sha: string,
  targetDir: string = process.cwd(),
): DiffStatItem[] {
  const extensionMap = new Map<string, DiffStatItem>();

  try {
    const sanitizedSha = validateGitReference(sha);

    // `--root` makes a parentless commit report its files instead of an empty diff, so the
    // first commit of a repository is priced like every other one.
    const raw = execFileSync(
      "git",
      [
        "-c",
        "core.quotePath=false",
        "diff-tree",
        "--root",
        "--numstat",
        "--no-commit-id",
        "-r",
        sanitizedSha,
      ],
      {
        cwd: targetDir,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
      },
    );

    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      let addedStr: string;
      let deletedStr: string;
      let rawFilePath: string;
      const tabParts = trimmed.split("\t");
      if (tabParts.length >= 3) {
        addedStr = tabParts[0];
        deletedStr = tabParts[1];
        rawFilePath = tabParts.slice(2).join("\t");
      } else {
        const parts = trimmed.split(/\s+/);
        if (parts.length < 3) continue;
        addedStr = parts[0];
        deletedStr = parts[1];
        rawFilePath = parts.slice(2).join(" ");
      }

      const added = Number.parseInt(addedStr, 10);
      const deleted = Number.parseInt(deletedStr, 10);
      const filePath = normalizeDiffTreePath(rawFilePath);
      if (!filePath) continue;

      // Ignore binary files where numstat outputs '-'
      const linesAdded = Number.isNaN(added) ? 0 : added;
      const linesDeleted = Number.isNaN(deleted) ? 0 : deleted;

      // Extract ONLY extension (e.g. '.ts', '.py', '.md') and category. Zero path or filename is recorded.
      const rawExt = extname(filePath).toLowerCase();
      const ext = rawExt === "" ? "(no-ext)" : rawExt;
      const category = classifyFileCategory(filePath);

      // Keyed by extension AND category so `.ts` in `src/` and `.ts` in `tests/` stay separate.
      const key = `${ext}\u0000${category}`;
      const existing: DiffStatItem = extensionMap.get(key) ?? {
        ext,
        category,
        linesAdded: 0,
        linesDeleted: 0,
      };
      existing.linesAdded += linesAdded;
      existing.linesDeleted += linesDeleted;
      extensionMap.set(key, existing);
    }
  } catch {
    // Non-git or commit without parents
  }

  return Array.from(extensionMap.values());
}

const CARBON_MARKER_PATTERN = /(?:^|[^a-z0-9])carbon(?:$|[^a-z0-9])/;
const ARGON_MARKER_PATTERN = /(?:^|[^a-z0-9])argon(?:$|[^a-z0-9])/;
const NEON_MARKER_PATTERN = /(?:^|[^a-z0-9])neon(?:$|[^a-z0-9])/;
const HYDROGEN_MARKER_PATTERN = /(?:^|[^a-z0-9])hydrogen(?:$|[^a-z0-9])/;
const HELIUM_MARKER_PATTERN = /(?:^|[^a-z0-9])helium(?:$|[^a-z0-9])/;

function isLowerAlphaNum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122);
}

/**
 * Matches `marker` only when bounded by start/end or non-alphanumeric delimiters in O(n),
 * preventing substring false positives such as `"console"` or `"solver"` matching `"sol"`.
 */
function hasDelimitedMarker(lowerText: string, marker: string): boolean {
  let pos = 0;
  while (pos <= lowerText.length - marker.length) {
    const idx = lowerText.indexOf(marker, pos);
    if (idx === -1) return false;
    const beforeOk = idx === 0 || !isLowerAlphaNum(lowerText.charCodeAt(idx - 1));
    const afterIdx = idx + marker.length;
    const afterOk =
      afterIdx === lowerText.length || !isLowerAlphaNum(lowerText.charCodeAt(afterIdx));
    if (beforeOk && afterOk) return true;
    pos = idx + 1;
  }
  return false;
}

/**
 * Normalizes author/reviewer strings into generic model family categories (e.g. 'gemini/flash', 'claude/sonnet').
 *
 * Client qualifiers may contain spaces (`deepseek/VS Code (kimi-code)`), so the identity is
 * compacted before the slash check: `deepseek/VS Code` resolves to the `deepseek/v3` family
 * instead of the truncated `deepseek/vs` segment.
 */
/**
 * Unwraps leading `Orchestrator <Vendor Model>` and `<client>/orchestrator-<vendor-model>`
 * prefixes before provider/family classification so wrapped cross-vendor or Gemini orchestrators
 * do not collapse into a hardcoded `gemini/carbon` client fallback.
 */
export function unwrapOrchestratorIdentity(cleaned: string): {
  unwrapped: string;
  hadOrchestratorPrefix: boolean;
  clientPrefix: string | null;
} {
  let current = cleaned.trim();
  let hadOrchestratorPrefix = false;
  let clientPrefix: string | null = null;

  for (let i = 0; i < 4; i += 1) {
    const lower = current.toLowerCase();
    if (lower.startsWith("orchestrator") && current.length > "orchestrator".length) {
      const nextCh = lower["orchestrator".length];
      if (nextCh === " " || nextCh === "\t" || nextCh === ":" || nextCh === "-" || nextCh === "/") {
        const rest = current
          .slice("orchestrator".length)
          .replace(/^[\s:/-]+/, "")
          .trim();
        if (rest !== "") {
          current = rest;
          hadOrchestratorPrefix = true;
          continue;
        }
      }
    }

    const parenIdx = current.indexOf("(");
    const head = (parenIdx === -1 ? current : current.slice(0, parenIdx)).trim();
    const tail = parenIdx === -1 ? "" : current.slice(parenIdx).trim();
    const slashIdx = head.indexOf("/");
    if (slashIdx > 0) {
      const clientPart = head.slice(0, slashIdx).trim();
      const afterSlash = head.slice(slashIdx + 1).trim();
      const afterSlashLower = afterSlash.toLowerCase();
      if (
        !clientPart.includes(" ") &&
        (afterSlashLower.startsWith("orchestrator-") || afterSlashLower.startsWith("orchestrator_"))
      ) {
        const rest = afterSlash.slice("orchestrator-".length).trim();
        if (rest !== "") {
          current = tail ? `${rest} ${tail}` : rest;
          hadOrchestratorPrefix = true;
          clientPrefix = clientPrefix ?? clientPart.toLowerCase();
          continue;
        }
      }
    }
    break;
  }

  return { unwrapped: current, hadOrchestratorPrefix, clientPrefix };
}

function extractModelFamilyCategoryInternal(
  identityStr: string | null | undefined,
  depth: number,
): string {
  if (!identityStr) return "unknown/other";

  const cleaned = stripAngleBracketEmails(identityStr);
  if (cleaned === "") return "unknown/other";

  const trimmed = cleaned.trim().toLowerCase();

  if (depth < 8) {
    const parenQualifier = extractOrchestratorQualifier(trimmed);
    if (parenQualifier !== null && parenQualifier !== "") {
      const qualifierCategory = extractModelFamilyCategoryInternal(parenQualifier, depth + 1);
      if (qualifierCategory !== "unknown/other") {
        return qualifierCategory;
      }
    }

    const { unwrapped, hadOrchestratorPrefix, clientPrefix } = unwrapOrchestratorIdentity(cleaned);
    if (hadOrchestratorPrefix) {
      const unwrappedCategory = extractModelFamilyCategoryInternal(unwrapped, depth + 1);
      if (unwrappedCategory !== "unknown/other") {
        return unwrappedCategory;
      }
      if (
        (clientPrefix === "antigravity" || clientPrefix === "agy") &&
        (hasDelimitedMarker(unwrapped.toLowerCase(), "flash") ||
          hasDelimitedMarker(unwrapped.toLowerCase(), "pro") ||
          hasDelimitedMarker(unwrapped.toLowerCase(), "ultra"))
      ) {
        const geminiPrefixed = extractModelFamilyCategoryInternal(`gemini-${unwrapped}`, depth + 1);
        if (geminiPrefixed !== "unknown/other") {
          return geminiPrefixed;
        }
      }
    }
  }

  const headBeforeParens = trimmed.split("(")[0].trim();

  // Explicit flagship Gemini 4 identities take precedence over generic client-role fallbacks.
  const hasGeminiVendor =
    trimmed.includes("gemini") || trimmed.includes("antigravity") || trimmed.includes("google/");
  if (hasGeminiVendor && CARBON_MARKER_PATTERN.test(trimmed)) return "gemini/carbon";
  if (hasGeminiVendor && ARGON_MARKER_PATTERN.test(trimmed)) return "gemini/argon";
  if (hasGeminiVendor && NEON_MARKER_PATTERN.test(trimmed)) return "gemini/neon";
  if (hasGeminiVendor && HYDROGEN_MARKER_PATTERN.test(trimmed)) return "gemini/hydrogen";
  if (hasGeminiVendor && HELIUM_MARKER_PATTERN.test(trimmed)) return "gemini/helium";

  // Antigravity Orchestrator (Carbon/Argon/Neon) display & slug forms and Flash worker-agy forms.
  if (
    trimmed === "orchestrator (neon)" ||
    (trimmed.includes("orchestrator") && NEON_MARKER_PATTERN.test(trimmed)) ||
    trimmed.includes("gemini-pro-orchestrator-neon")
  ) {
    return "gemini/neon";
  }
  if (
    trimmed === "orchestrator (carbon)" ||
    (trimmed.includes("orchestrator") && CARBON_MARKER_PATTERN.test(trimmed)) ||
    (trimmed.includes("gemini-pro-orchestrator") &&
      !ARGON_MARKER_PATTERN.test(trimmed) &&
      !NEON_MARKER_PATTERN.test(trimmed))
  ) {
    return "gemini/carbon";
  }
  if (
    trimmed === "orchestrator (argon)" ||
    (trimmed.includes("orchestrator") && ARGON_MARKER_PATTERN.test(trimmed)) ||
    trimmed.includes("gemini-pro-orchestrator-argon")
  ) {
    return "gemini/argon";
  }
  if (
    trimmed === "orchestrator (helium)" ||
    (trimmed.includes("orchestrator") && HELIUM_MARKER_PATTERN.test(trimmed))
  ) {
    return "gemini/helium";
  }
  if (trimmed.includes("gemini-flash-worker-agy") || trimmed.includes("flash-worker-agy")) {
    return "gemini/flash";
  }

  // The Antigravity orchestrator drives the plan from an isolated window; classify unnamed
  // Antigravity orchestrators as the architecture family before generic Gemini checks claim them.
  if (
    trimmed.includes("antigravity") &&
    (trimmed.includes("lead") || trimmed.includes("orchestrator") || trimmed.includes("architect"))
  ) {
    return "gemini/carbon";
  }

  // Well-known model family heuristics
  if (trimmed.includes("gemini") && hasDelimitedMarker(trimmed, "ultra")) return "gemini/ultra";
  if (trimmed.includes("gemini") && trimmed.includes("pro")) return "gemini/pro";
  if (trimmed.includes("gemini") && hasDelimitedMarker(trimmed, "flash-lite")) {
    return "gemini/flash";
  }
  if (
    trimmed.includes("gemini") &&
    (trimmed.includes("flash-high") || hasDelimitedMarker(headBeforeParens, "high"))
  ) {
    return "gemini/flash-high";
  }
  if (trimmed.includes("gemini") && trimmed.includes("flash")) return "gemini/flash";
  if (trimmed.includes("gemini")) return "gemini/generic";
  if (hasDelimitedMarker(trimmed, "fable")) return "claude/fable";
  if (hasDelimitedMarker(trimmed, "mythos")) return "claude/mythos";
  if (
    (trimmed.includes("claude") || trimmed.includes("anthropic/")) &&
    trimmed.includes("sonnet")
  ) {
    return "claude/sonnet";
  }
  if ((trimmed.includes("claude") || trimmed.includes("anthropic/")) && trimmed.includes("haiku")) {
    return "claude/haiku";
  }
  if ((trimmed.includes("claude") || trimmed.includes("anthropic/")) && trimmed.includes("opus")) {
    return "claude/opus";
  }
  if (hasDelimitedMarker(trimmed, "astra")) return "openai/astra";
  if (hasDelimitedMarker(trimmed, "sol")) return "openai/sol";
  if (hasDelimitedMarker(trimmed, "terra")) return "openai/terra";
  if (hasDelimitedMarker(trimmed, "luna")) return "openai/luna";
  if (hasDelimitedMarker(trimmed, "rosalind")) return "openai/rosalind";
  if (hasDelimitedMarker(trimmed, "gpt-oss")) return "openai/gpt-oss";
  if (hasDelimitedMarker(headBeforeParens, "codex")) return "openai/codex";
  if (hasDelimitedMarker(trimmed, "cyber")) return "openai/cyber";
  if (
    trimmed.includes("gpt") ||
    trimmed.includes("openai") ||
    hasDelimitedMarker(trimmed, "o1") ||
    hasDelimitedMarker(trimmed, "o3") ||
    hasDelimitedMarker(trimmed, "o4")
  ) {
    return "openai/gpt";
  }
  if (trimmed.includes("deepseek")) {
    if (hasDelimitedMarker(trimmed, "v4") && hasDelimitedMarker(trimmed, "pro")) {
      return "deepseek/v4-pro";
    }
    if (hasDelimitedMarker(trimmed, "v4")) {
      return "deepseek/v4";
    }
    return "deepseek/v3";
  }
  if (trimmed.includes("kimi") || trimmed.includes("moonshot")) return "moonshot/kimi";
  if (
    trimmed.includes("qwen") ||
    isAlibabaShortMaxSlug(stripEffortSuffixes(headBeforeParens.replace(/[\s_]+/g, "-")))
  ) {
    return hasDelimitedMarker(trimmed, "max") ? "qwen/max" : "qwen/coder";
  }
  if (
    trimmed.startsWith("xai/") ||
    trimmed.startsWith("x-ai/") ||
    hasDelimitedMarker(trimmed, "grok")
  ) {
    return "xai/grok";
  }
  if (
    trimmed.startsWith("zai/") ||
    trimmed.startsWith("z.ai/") ||
    trimmed.startsWith("z-ai/") ||
    hasDelimitedMarker(trimmed, "glm")
  ) {
    return "zai/glm";
  }

  // Only a `provider/model` slug survives. A bare human name — a Git `user.name` with no slash
  // and no model marker — is anonymous history, and returning its first word would publish a
  // person's name into `modelBreakdown`.
  const head = trimmed.split(/[<(]/)[0].trim();
  const compactHead = head.replace(/\s+/g, "");
  const slashMatch = compactHead.match(/^([a-z0-9_-]+\/[a-z0-9_.-]+)/i);
  if (slashMatch) {
    return slashMatch[1];
  }

  return "unknown/other";
}

export function extractModelFamilyCategory(identityStr: string | null | undefined): string {
  return extractModelFamilyCategoryInternal(identityStr, 0);
}

export type AuthorTier = "tier-1" | "tier-2" | "tier-3";

/**
 * Strips `<email>` tags in a single linear pass so Git email domains cannot masquerade as
 * model family markers.
 */
function stripAngleBracketEmails(input: string): string {
  let result = "";
  let inAngle = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "<") {
      inAngle = true;
      result += " ";
    } else if (ch === ">") {
      inAngle = false;
      result += " ";
    } else if (!inAngle) {
      result += ch;
    }
  }
  return result.trim();
}

/**
 * Extracts the parenthetical qualifier of `Orchestrator (<qualifier>)` with balanced
 * parenthesis scanning so nested qualifiers like `Orchestrator (deepseek/VS Code (kimi-code))`
 * resolve cleanly.
 */
function extractOrchestratorQualifier(trimmedLower: string): string | null {
  if (!trimmedLower.startsWith("orchestrator")) return null;
  const afterKeyword = trimmedLower.slice("orchestrator".length);
  if (afterKeyword !== "" && !afterKeyword.startsWith("(") && !/^\s/.test(afterKeyword)) {
    return null;
  }

  const openIdx = trimmedLower.indexOf("(");
  if (openIdx === -1) return null;

  let depth = 0;
  for (let i = openIdx; i < trimmedLower.length; i += 1) {
    const ch = trimmedLower[i];
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return trimmedLower.slice(openIdx + 1, i).trim();
      }
    }
  }
  return null;
}

/**
 * Lowercases an identity, drops version numbers and folds separators into slashes, so
 * `gemini-3.8-pro`, `google/gemini-3.8-flash-high` and `Gemini 4 Argon` all compare against
 * exact slash-delimited marker boundaries without substring false positives on human names.
 */
function normalizeIdentity(identityStr: string): string {
  return trimSlashes(
    identityStr
      .trim()
      .toLowerCase()
      .replace(/\d+(?:\.\d+)*/g, "")
      .replace(/[\s_.,:;()[\]{}-]+/g, "/"),
  ).replace(/\/{2,}/g, "/");
}

const TIER_1_MARKERS = [
  "gemini/pro",
  "gemini/ultra",
  "gemini/argon",
  "gemini/carbon",
  "gemini/neon",
  "argon",
  "carbon",
  "neon",
  "lead/orchestrator",
  "orchestrator",
  "antigravity/lead",
  "claude/fable",
  "fable",
  "claude/mythos",
  "mythos",
  "claude/opus",
  "opus",
  "openai/astra",
  "astra",
  "openai/o1",
  "openai/o3",
  "openai/o4",
];

const TIER_3_MARKERS = ["deepseek", "kimi", "moonshot", "haiku", "luna", "qwen", "flash/lite"];

const BARE_AMBIGUOUS_TIER_3_MARKERS = new Set(["kimi", "qwen"]);

const AI_COMPANION_TOKENS = new Set([
  "moonshot",
  "code",
  "coder",
  "k2",
  "k3",
  "antigravity",
  "vscode",
  "cursor",
]);

const TIER_2_MARKERS = [
  "gemini/flash/high",
  "gemini/flash",
  "gemini/hydrogen",
  "hydrogen",
  "gemini/helium",
  "helium",
  "claude/sonnet",
  "sonnet",
  "openai/sol",
  "sol",
  "openai/terra",
  "terra",
  "gpt-4o",
  "openai/gpt",
];

const EFFORT_SUFFIXES = [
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

const GPT_MINI_NANO_PATTERN = /(?:^|[\s/_-])gpt[\s_-]\d+(?:\.\d+)?[\s_-](?:mini|nano)(?:$|[\s/_-])/;
const GPT_DASH_MINI_NANO_PATTERN = /(?:^|[\s/_-])gpt[\s_-]\d+-\d+[\s_-](?:mini|nano)(?:$|[\s/_-])/;
const GPT_5_PATTERN = /(?:^|[\s/_-])gpt[\s_-]5(?:\.\d+)?(?:$|[\s/_-])/;
const GPT_6_PATTERN = /(?:^|[\s/_-])gpt[\s_-]6(?:\.\d+)?(?:$|[\s/_-])/;

function isPositiveDecimalStem(value: string): boolean {
  if (value.length === 0) return false;
  let seenDot = false;
  let digitsBefore = 0;
  let digitsAfter = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 46) {
      if (seenDot) return false;
      seenDot = true;
    } else if (code >= 48 && code <= 57) {
      if (seenDot) digitsAfter += 1;
      else digitsBefore += 1;
    } else {
      return false;
    }
  }
  return digitsBefore > 0 && (!seenDot || digitsAfter > 0);
}

function isAlibabaShortMaxSlug(head: string): boolean {
  for (const prefix of ["alibaba/", "dashscope/", "alibaba-", "dashscope-"]) {
    if (!head.startsWith(prefix)) continue;
    const rest = head.slice(prefix.length);
    if (!rest.endsWith("-max")) return false;
    return isPositiveDecimalStem(rest.slice(0, -"-max".length));
  }
  return false;
}

function parseProviderShortVersionPrefix(head: string, prefixes: readonly string[]): string | null {
  for (const prefix of prefixes) {
    if (!head.startsWith(prefix)) continue;
    const rest = head.slice(prefix.length);
    if (isPositiveDecimalStem(rest)) return rest;
  }
  return null;
}

function stripEffortSuffixes(rawSlug: string): string {
  let slug = rawSlug;
  for (let i = 0; i < 2; i += 1) {
    const suffix = EFFORT_SUFFIXES.find(
      (candidate) => slug.endsWith(candidate) && !shouldSkipEffortSuffix(slug, candidate),
    );
    if (!suffix) break;
    slug = slug.slice(0, -suffix.length);
  }
  return slug;
}

function shouldSkipEffortSuffix(head: string, suffix: string): boolean {
  if (suffix !== "-max") return false;
  return (
    head.startsWith("qwen/") ||
    head.startsWith("qwen-") ||
    head.includes("/qwen-") ||
    isAlibabaShortMaxSlug(head) ||
    /(?:^|[/-])qwen(?:-[0-9.]+|[0-9.]*)-max$/.test(head) ||
    head.endsWith("-codex-max")
  );
}

function matchesBoundaryMarker(
  paddedNormalized: string,
  marker: string,
  rawHead: string,
  rawTokens: Set<string>,
): boolean {
  if (!paddedNormalized.includes(`/${marker}/`)) return false;
  if (BARE_AMBIGUOUS_TIER_3_MARKERS.has(marker)) {
    return rawHead.includes("/") || [...AI_COMPANION_TOKENS].some((tok) => rawTokens.has(tok));
  }
  return true;
}

/**
 * Infers the routing tier of an author identity, so commit telemetry and the audit
 * can detect tier-1 models working outside their scope.
 */
function inferTierFromAuthorInternal(
  identityStr: string | null | undefined,
  depth: number,
): AuthorTier | null {
  if (!identityStr) return null;

  const cleaned = stripAngleBracketEmails(identityStr);
  if (cleaned === "") return null;

  const trimmedLower = cleaned.toLowerCase();
  if (depth < 8) {
    const orchestratorQualifier = extractOrchestratorQualifier(trimmedLower);
    if (orchestratorQualifier !== null) {
      return (
        (orchestratorQualifier === ""
          ? null
          : inferTierFromAuthorInternal(orchestratorQualifier, depth + 1)) ?? "tier-1"
      );
    }

    const { unwrapped, hadOrchestratorPrefix } = unwrapOrchestratorIdentity(cleaned);
    if (hadOrchestratorPrefix) {
      return inferTierFromAuthorInternal(unwrapped, depth + 1) ?? "tier-1";
    }
  }

  const rawHead = cleaned.split("(")[0].trim().toLowerCase();
  let head = rawHead.replace(/[\s_]+/g, "-");
  for (let i = 0; i < 2; i++) {
    const suffix = EFFORT_SUFFIXES.find(
      (candidate) => head.endsWith(candidate) && !shouldSkipEffortSuffix(head, candidate),
    );
    if (!suffix) break;
    head = head.slice(0, -suffix.length);
  }

  // Check Grok on rawHead before effort stripping so `grok-code-fast` stays tier-3.
  if (hasDelimitedMarker(rawHead, "grok")) {
    if (hasDelimitedMarker(rawHead, "mini") || hasDelimitedMarker(rawHead, "grok-code-fast")) {
      return "tier-3";
    }
    if (
      hasDelimitedMarker(head, "grok-4") ||
      hasDelimitedMarker(head, "grok-3") ||
      hasDelimitedMarker(head, "grok 4") ||
      hasDelimitedMarker(head, "grok 3")
    ) {
      return "tier-1";
    }
    return "tier-2";
  }

  if (hasDelimitedMarker(head, "glm")) {
    if (
      hasDelimitedMarker(head, "flash") ||
      hasDelimitedMarker(head, "flashx") ||
      hasDelimitedMarker(head, "air") ||
      hasDelimitedMarker(head, "airx") ||
      hasDelimitedMarker(head, "mini") ||
      hasDelimitedMarker(head, "lite")
    ) {
      return "tier-3";
    }
    if (hasDelimitedMarker(head, "glm-5") || hasDelimitedMarker(head, "glm 5")) {
      return "tier-1";
    }
    return "tier-2";
  }

  if (head.includes("deepseek") && hasDelimitedMarker(head, "v4")) {
    if (hasDelimitedMarker(head, "flash")) {
      return "tier-3";
    }
    if (hasDelimitedMarker(head, "pro")) {
      return "tier-1";
    }
    return "tier-2";
  }

  // Tier-3 fast checks must run before Tier-1 gpt-5/o4 and generic Tier-2 openai/gpt.
  if (head.includes("flash-worker-agy") || head.includes("worker-agy")) {
    return "tier-3";
  }
  if (
    GPT_MINI_NANO_PATTERN.test(head) ||
    GPT_DASH_MINI_NANO_PATTERN.test(head) ||
    hasDelimitedMarker(head, "gpt-4o-mini") ||
    hasDelimitedMarker(head, "codex-mini") ||
    hasDelimitedMarker(head, "o4-mini") ||
    hasDelimitedMarker(head, "flash-lite") ||
    (head.includes("qwen") &&
      (hasDelimitedMarker(head, "flash") ||
        hasDelimitedMarker(head, "coder") ||
        hasDelimitedMarker(head, "plus") ||
        hasDelimitedMarker(head, "lite"))) ||
    hasDelimitedMarker(head, "luna") ||
    hasDelimitedMarker(head, "haiku")
  ) {
    return "tier-3";
  }

  // Short provider stems (`xai/4.7`, `zai/5.4`, `alibaba/4-max`, `moonshot/k3.1-pro`).
  const xaiShortVersion = parseProviderShortVersionPrefix(head, ["xai/", "x-ai/"]);
  if (xaiShortVersion !== null) {
    return xaiShortVersion.startsWith("4") || xaiShortVersion.startsWith("3") ? "tier-1" : "tier-2";
  }
  const zaiShortVersion = parseProviderShortVersionPrefix(head, ["zai/", "z.ai/", "z-ai/"]);
  if (zaiShortVersion !== null) {
    return zaiShortVersion.startsWith("5") ? "tier-1" : "tier-2";
  }

  // Tier-1 fast checks must precede Tier-2 (e.g. astra/gpt-5/gpt-6 before generic openai/gpt).
  const hasO1Mini = hasDelimitedMarker(head, "o1-mini");
  const hasO3Mini = hasDelimitedMarker(head, "o3-mini");
  const isGpt6Tier2Or3 =
    hasDelimitedMarker(head, "sol") ||
    hasDelimitedMarker(head, "terra") ||
    hasDelimitedMarker(head, "codex") ||
    hasDelimitedMarker(head, "luna");
  if (
    hasDelimitedMarker(head, "fable") ||
    hasDelimitedMarker(head, "mythos") ||
    hasDelimitedMarker(head, "astra") ||
    hasDelimitedMarker(head, "cyber") ||
    hasDelimitedMarker(head, "rosalind") ||
    (head.includes("gemini") && hasDelimitedMarker(head, "ultra")) ||
    (!hasO1Mini && hasDelimitedMarker(head, "o1")) ||
    (!hasO3Mini && hasDelimitedMarker(head, "o3")) ||
    hasDelimitedMarker(head, "o4") ||
    GPT_5_PATTERN.test(head) ||
    (GPT_6_PATTERN.test(head) && !isGpt6Tier2Or3) ||
    isAlibabaShortMaxSlug(head) ||
    (/(?:^|[^a-z0-9])qwen[0-9.]*(?:$|[^a-z0-9])/.test(head) && hasDelimitedMarker(head, "max")) ||
    ((hasDelimitedMarker(head, "kimi") || hasDelimitedMarker(head, "moonshot")) &&
      (hasDelimitedMarker(head, "thinking") || hasDelimitedMarker(head, "pro"))) ||
    (head.includes("deepseek") &&
      (hasDelimitedMarker(head, "r1") || hasDelimitedMarker(head, "reasoner")))
  ) {
    return "tier-1";
  }

  // Tier-2 fast checks before generic normalized marker matching.
  if (
    hasO1Mini ||
    hasO3Mini ||
    hasDelimitedMarker(head, "gpt-4o") ||
    hasDelimitedMarker(head, "sol") ||
    hasDelimitedMarker(head, "terra") ||
    hasDelimitedMarker(head, "gpt-oss") ||
    hasDelimitedMarker(head, "codex") ||
    (head.includes("qwen") &&
      (hasDelimitedMarker(head, "35b") || hasDelimitedMarker(head, "qwen4-35b-a3b")))
  ) {
    return "tier-2";
  }

  // Collapse slug separators so 'gemini-3.8-pro' matches the '/gemini/pro/' boundary.
  const normalized = normalizeIdentity(cleaned);
  if (normalized === "") return null;

  const paddedNormalized = `/${normalized}/`;
  const rawTokens = new Set(trimmedLower.split(/[^a-z0-9]+/).filter((token) => token !== ""));

  // tier-3 markers win over tier-2 so 'gemini/flash-lite' never escalates to tier-2
  if (
    TIER_3_MARKERS.some((marker) =>
      matchesBoundaryMarker(paddedNormalized, marker, rawHead, rawTokens),
    )
  ) {
    return "tier-3";
  }
  if (
    TIER_1_MARKERS.some((marker) =>
      matchesBoundaryMarker(paddedNormalized, marker, rawHead, rawTokens),
    )
  ) {
    return "tier-1";
  }
  if (
    TIER_2_MARKERS.some((marker) =>
      matchesBoundaryMarker(paddedNormalized, marker, rawHead, rawTokens),
    )
  ) {
    return "tier-2";
  }

  return null;
}

/**
 * Infers the routing tier of an author identity, so commit telemetry and the audit
 * can detect tier-1 models working outside their scope.
 */
export function inferTierFromAuthor(identityStr?: string | null): AuthorTier | null {
  return inferTierFromAuthorInternal(identityStr, 0);
}
