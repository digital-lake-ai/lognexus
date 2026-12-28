import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type RoutingMode = "confirm" | "warn" | "off";

export type BillingMode = "subscription" | "api" | "hybrid";

export type OrchestrationMode = "auto" | "swarm" | "subagent" | "off";

export type ReviewGateMode = "auto" | "cross-vendor" | "intra-fleet" | "advisory" | "off";

export type EffectiveReviewGateMode = "cross-vendor" | "intra-fleet" | "advisory" | "off";

export type AgentEcosystemId =
  | "antigravity"
  | "claude-code"
  | "cursor"
  | "codex"
  | "copilot"
  | "kimi"
  | "vscode"
  | "zed"
  | "windsurf"
  | "roo"
  | "aider";

export interface DetectedEcosystems {
  strong: AgentEcosystemId[];
  weak: AgentEcosystemId[];
  all: AgentEcosystemId[];
  profileLabel: string;
}

export interface ParsedRoutingConfig {
  routingMode: RoutingMode;
  billingMode: BillingMode;
  orchestrationMode: OrchestrationMode;
  configuredReviewGate: ReviewGateMode;
  implementer: string | null;
  reviewer: string | null;
  warnings: string[];
}

export interface RoutingProfile extends ParsedRoutingConfig {
  effectiveReviewGate: EffectiveReviewGateMode;
  ecosystems: DetectedEcosystems;
  hasRoutingFile: boolean;
}

const ECOSYSTEM_ORDER: readonly AgentEcosystemId[] = [
  "antigravity",
  "claude-code",
  "cursor",
  "codex",
  "copilot",
  "kimi",
  "vscode",
  "zed",
  "windsurf",
  "roo",
  "aider",
];

export const ECOSYSTEM_MARKERS: Record<
  AgentEcosystemId,
  { readonly strong: readonly string[]; readonly weak: readonly string[] }
> = {
  antigravity: {
    strong: [".gemini", "GEMINI.md", ".agents"],
    weak: [".geminiignore", ".aiexclude"],
  },
  "claude-code": {
    strong: [".claude", "CLAUDE.md"],
    weak: [".claude-plugin"],
  },
  cursor: {
    strong: [".cursor", ".cursorrules"],
    weak: [".cursorignore"],
  },
  codex: {
    strong: [".codex"],
    weak: ["AGENTS.md"],
  },
  copilot: {
    strong: [".github/copilot-instructions.md"],
    weak: [],
  },
  kimi: {
    strong: [".kimi"],
    weak: [],
  },
  vscode: {
    strong: [],
    weak: [".vscode"],
  },
  zed: {
    strong: [".zed"],
    weak: [],
  },
  windsurf: {
    strong: [".windsurf"],
    weak: [".codeiumignore"],
  },
  roo: {
    strong: [".roo"],
    weak: [".rooignore"],
  },
  aider: {
    strong: [".aider.conf.yml"],
    weak: [".aiderignore"],
  },
};

const VALID_ROUTING_MODES = new Set<string>(["confirm", "warn", "off"]);
const VALID_BILLING_MODES = new Set<string>(["subscription", "api", "hybrid"]);
const VALID_ORCHESTRATION_MODES = new Set<string>(["auto", "swarm", "subagent", "off"]);
const VALID_REVIEW_GATES = new Set<string>([
  "auto",
  "cross-vendor",
  "intra-fleet",
  "advisory",
  "off",
]);

function anyMarkerExists(targetDir: string, markers: readonly string[]): boolean {
  return markers.some((marker) => existsSync(join(targetDir, marker)));
}

/**
 * Classifies `.claude/settings.json` as weak when it contains ONLY Token-Shield
 * `permissions.deny` rules, while keeping any real Claude Code markers as strong.
 */
function classifyClaudeCodeEcosystem(targetDir: string): { hasStrong: boolean; hasWeak: boolean } {
  const hasWeakMarker = anyMarkerExists(targetDir, ECOSYSTEM_MARKERS["claude-code"].weak);
  if (existsSync(join(targetDir, "CLAUDE.md"))) {
    return { hasStrong: true, hasWeak: hasWeakMarker };
  }

  const claudeDir = join(targetDir, ".claude");
  if (!existsSync(claudeDir)) {
    return { hasStrong: false, hasWeak: hasWeakMarker };
  }

  let entries: string[];
  try {
    entries = readdirSync(claudeDir);
  } catch {
    return { hasStrong: true, hasWeak: hasWeakMarker };
  }

  if (entries.length !== 1 || entries[0] !== "settings.json") {
    return { hasStrong: true, hasWeak: hasWeakMarker };
  }

  try {
    const parsed: unknown = JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const topKeys = Object.keys(parsed);
      if (topKeys.length === 1 && topKeys[0] === "permissions") {
        const permissions = (parsed as { permissions?: unknown }).permissions;
        if (
          permissions !== null &&
          typeof permissions === "object" &&
          !Array.isArray(permissions)
        ) {
          const permKeys = Object.keys(permissions);
          if (
            permKeys.length === 1 &&
            permKeys[0] === "deny" &&
            Array.isArray((permissions as { deny?: unknown }).deny)
          ) {
            return { hasStrong: false, hasWeak: true };
          }
        }
      }
    }
  } catch {
    return { hasStrong: true, hasWeak: hasWeakMarker };
  }

  return { hasStrong: true, hasWeak: hasWeakMarker };
}

/**
 * Detects configured AI client ecosystems using pure filesystem marker checks.
 * Weak/ignore-only markers are tracked separately from strong IDE/agent signals.
 */
export function detectAgentEcosystems(targetDir: string = process.cwd()): DetectedEcosystems {
  const strong: AgentEcosystemId[] = [];
  const weak: AgentEcosystemId[] = [];
  const all: AgentEcosystemId[] = [];

  for (const id of ECOSYSTEM_ORDER) {
    let hasStrong: boolean;
    let hasWeak: boolean;
    if (id === "claude-code") {
      ({ hasStrong, hasWeak } = classifyClaudeCodeEcosystem(targetDir));
    } else {
      const markers = ECOSYSTEM_MARKERS[id];
      hasStrong = anyMarkerExists(targetDir, markers.strong);
      hasWeak = anyMarkerExists(targetDir, markers.weak);
    }
    if (hasStrong) strong.push(id);
    if (hasWeak) weak.push(id);
    if (hasStrong || hasWeak) all.push(id);
  }

  const profileLabel =
    strong.length === 1
      ? `single-client (${strong[0]})`
      : strong.length > 1
        ? `multi-client (${strong.join(", ")})`
        : "generic";

  return { strong, weak, all, profileLabel };
}

function normalizeAutoIdentity(rawValue: string): string | null {
  if (rawValue === "" || rawValue.toLowerCase() === "auto") {
    return null;
  }
  return rawValue;
}

function stripInlineHashComment(line: string): string {
  for (let i = 1; i < line.length; i += 1) {
    if (line[i] === "#" && (line[i - 1] === " " || line[i - 1] === "\t")) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

function isLowerSnakeKey(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code < 97 || code > 122) && code !== 95) {
      return false;
    }
  }
  return true;
}

/**
 * Parses `.lognexus/routing.md` with line-anchored keys, skipping `#` comments,
 * HTML comments (`<!--` / `-->`), and inline `# ...` comments. Never throws.
 */
export function parseRoutingConfigContent(content: string): ParsedRoutingConfig {
  let routingMode: RoutingMode = "confirm";
  let billingMode: BillingMode = "subscription";
  let orchestrationMode: OrchestrationMode = "auto";
  let configuredReviewGate: ReviewGateMode = "auto";
  let implementer: string | null = null;
  let reviewer: string | null = null;
  const warnings: string[] = [];

  let inHtmlComment = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();

    if (inHtmlComment) {
      if (trimmed.includes("-->")) {
        inHtmlComment = false;
      }
      continue;
    }

    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("-->")) {
      continue;
    }

    if (trimmed.startsWith("<!--")) {
      if (!trimmed.includes("-->")) {
        inHtmlComment = true;
      }
      continue;
    }

    const uncommented = stripInlineHashComment(trimmed).trim();
    const colonIdx = uncommented.indexOf(":");
    if (colonIdx <= 0) {
      continue;
    }

    const key = uncommented.slice(0, colonIdx).trim();
    if (!isLowerSnakeKey(key)) {
      continue;
    }
    const value = uncommented.slice(colonIdx + 1).trim();

    switch (key) {
      case "routing": {
        const normalized = value.toLowerCase();
        if (VALID_ROUTING_MODES.has(normalized)) {
          routingMode = normalized as RoutingMode;
        } else {
          warnings.push(
            `Invalid routing value '${value}' in .lognexus/routing.md; defaulting to 'confirm'`,
          );
        }
        break;
      }
      case "billing_mode": {
        const normalized = value.toLowerCase();
        if (VALID_BILLING_MODES.has(normalized)) {
          billingMode = normalized as BillingMode;
        } else {
          warnings.push(
            `Invalid billing_mode value '${value}' in .lognexus/routing.md; defaulting to 'subscription'`,
          );
        }
        break;
      }
      case "orchestration": {
        const normalized = value.toLowerCase();
        if (VALID_ORCHESTRATION_MODES.has(normalized)) {
          orchestrationMode = normalized as OrchestrationMode;
        } else {
          warnings.push(
            `Invalid orchestration value '${value}' in .lognexus/routing.md; defaulting to 'auto'`,
          );
        }
        break;
      }
      case "review_gate": {
        const normalized = value.toLowerCase();
        if (VALID_REVIEW_GATES.has(normalized)) {
          configuredReviewGate = normalized as ReviewGateMode;
        } else {
          warnings.push(
            `Invalid review_gate value '${value}' in .lognexus/routing.md; defaulting to 'auto'`,
          );
        }
        break;
      }
      case "implementer":
        implementer = normalizeAutoIdentity(value);
        break;
      case "reviewer":
        reviewer = normalizeAutoIdentity(value);
        break;
      default:
        warnings.push(`Unknown routing key '${key}' in .lognexus/routing.md`);
        break;
    }
  }

  return {
    routingMode,
    billingMode,
    orchestrationMode,
    configuredReviewGate,
    implementer,
    reviewer,
    warnings,
  };
}

/**
 * Resolves the effective routing profile for a repository.
 * `review_gate: auto` always resolves to `"intra-fleet"` regardless of detected folder count.
 */
export function resolveRoutingProfile(targetDir: string = process.cwd()): RoutingProfile {
  const ecosystems = detectAgentEcosystems(targetDir);
  const routingPath = join(targetDir, ".lognexus", "routing.md");

  if (!existsSync(routingPath)) {
    return {
      routingMode: "confirm",
      billingMode: "subscription",
      orchestrationMode: "auto",
      configuredReviewGate: "auto",
      effectiveReviewGate: "intra-fleet",
      implementer: null,
      reviewer: null,
      ecosystems,
      warnings: [],
      hasRoutingFile: false,
    };
  }

  let content = "";
  try {
    content = readFileSync(routingPath, "utf8");
  } catch {
    return {
      routingMode: "confirm",
      billingMode: "subscription",
      orchestrationMode: "auto",
      configuredReviewGate: "auto",
      effectiveReviewGate: "intra-fleet",
      implementer: null,
      reviewer: null,
      ecosystems,
      warnings: ["Unable to read .lognexus/routing.md; using defaults"],
      hasRoutingFile: true,
    };
  }

  const parsed = parseRoutingConfigContent(content);
  const effectiveReviewGate: EffectiveReviewGateMode =
    parsed.configuredReviewGate === "auto" ? "intra-fleet" : parsed.configuredReviewGate;

  return {
    ...parsed,
    effectiveReviewGate,
    ecosystems,
    hasRoutingFile: true,
  };
}
