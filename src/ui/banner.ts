import * as fs from "node:fs";

export interface RGB {
  r: number;
  g: number;
  b: number;
}

export type ColorMode = "auto" | "truecolor" | "256" | "none";
export type IconVariant = "mk1" | "mk2" | "mk3";

export interface BannerOptions {
  /** Geometric core variant (`'mk1' | 'mk2' | 'mk3'`, default: `'mk2'`). */
  variant?: IconVariant;
  /** Top-left frame header tag. */
  headerTag?: string;
  /** Bottom-right frame footer tag. */
  footerTag?: string;
  /** Subtitle line below the LOGNEXUS wordmark. */
  tagline?: string;
  /** Key-value metadata rows (up to 4 rows keep exact 13-row icon symmetry). */
  meta?: ReadonlyArray<readonly [label: string, value: string]>;
  /** Top gradient hex color. */
  startHex?: string;
  /** Bottom gradient hex color. */
  endHex?: string;
  /** ANSI color mode. */
  colorMode?: ColorMode;
  /** Bold `'o'` vertices inside the 25x13 ASCII icon. */
  highlightNodes?: boolean;
  /** Compact fallback when TTY width < 94 columns. */
  responsive?: boolean;
  /** Process environment override for deterministic testing. */
  env?: NodeJS.ProcessEnv;
  /** TTY override for deterministic testing. */
  isTty?: boolean;
  /** Terminal columns override. */
  columns?: number;
}

export interface SealRetainedWorktreeView {
  branch: string;
  worktreePath: string;
  state: string;
  isCurrentCandidate: boolean;
  removeCommand: string;
  deleteBranchCommand: string;
}

export interface SealResidualsView {
  retainedWorktrees: ReadonlyArray<SealRetainedWorktreeView>;
  prunableFreeBranches: readonly string[];
}

export interface SealDryRunHudInput {
  cliVersion: string;
  scopeKey: string;
  branch: string;
  baseBranch: string;
  prRef: string;
  tipSha: string;
  taskId: string;
  plannedBy: readonly string[];
  authors: readonly string[];
  reviewer: string;
  configuredGate?: string;
  enforcedGate?: string;
  observedPairing?: string;
  pendingMetadataDrift?: boolean;
  pendingDriftWarnings?: readonly string[];
  callerOnBaseBranch?: boolean;
  mainWorktreePath?: string | null;
  signer: string;
  requireSshsig: boolean;
  linkedWorktreeHeld: boolean;
  heldWorktreePath?: string | null;
  heldWorktreeState?: string | null;
  residuals?: SealResidualsView;
  commitCount: number;
  commitSubjects: readonly string[];
  changedFiles: readonly string[];
  asciiGraph: string;
}

export const ICON_VARIANTS: Record<IconVariant, readonly string[]> = {
  mk1: [
    "      o-----o-----o      ",
    String.raw`     / \    |    / \     `,
    "    /   o---o---o   \\    ",
    String.raw`   /   / o     o \   \   `,
    String.raw`  /   /  |\    |  \   \  `,
    String.raw` /   /   | \   |   \   \ `,
    "o---o----|  o  |----o---o",
    String.raw` \   \   |   \ |   /   / `,
    String.raw`  \   \  |    \|  /   /  `,
    String.raw`   \   \ o     o /   /   `,
    String.raw`    \   o---o---o   /    `,
    String.raw`     \ /    |    \ /     `,
    "      o-----o-----o      ",
  ],
  mk2: [
    "     o--o-------o--o     ",
    String.raw`    /  /         \  \    `,
    String.raw`   /  /  o-----o  \  \   `,
    String.raw`  /  /  /       \  \  \  `,
    String.raw` /  /  /  o   o  \  \  \ `,
    String.raw`o--o  /   |\  |   \  o--o`,
    "     o----| o |----o     ",
    String.raw`o--o  \   |  \|   /  o--o`,
    String.raw` \  \  \  o   o  /  /  / `,
    String.raw`  \  \  \       /  /  /  `,
    String.raw`   \  \  o-----o  /  /   `,
    String.raw`    \  \         /  /    `,
    "     o--o-------o--o     ",
  ],
  mk3: [
    "     o--o---o---o--o     ",
    String.raw`    /  /    |    \  \    `,
    String.raw`   /  /  o--o--o  \  \   `,
    String.raw`  /  /  /   |   \  \  \  `,
    String.raw` /  /  o  o   o  o  \  \ `,
    String.raw`o--o   |  |\  |  |   o--o`,
    "|  |---o--|-o-|--o---|  |",
    String.raw`o--o   |  |  \|  |   o--o`,
    String.raw` \  \  o  o   o  o  /  / `,
    String.raw`  \  \  \   |   /  /  /  `,
    String.raw`   \  \  o--o--o  /  /   `,
    String.raw`    \  \    |    /  /    `,
    "     o--o---o---o--o     ",
  ],
};

const WORDMARK_LINES: readonly string[] = [
  " _      ___     ____   _   _   ____   __  __  _   _   ____  ",
  String.raw`| |    / _ \   / ___| | \ | | | ___|  \ \/ / | | | | / ___| `,
  String.raw`| |   | | | | | |  _  |  \| | |  _|    >  <  | | | | \___ \ `,
  String.raw`| |__ | |_| | | |_| | | |\  | | |__   / /\ \ | |_| |  ___) |`,
  String.raw`|____| \___/   \____| |_| \_| |____| /_/  \_\ \___/  |____/ `,
];

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_RESET = `${ESC}[0m`;
const ANSI_BOLD = `${ESC}[1m`;
const ANSI_NORMAL_INTENSITY = `${ESC}[22m`;

const CSI_ESCAPE_PATTERN = `${ESC}\\[[0-?]*[ -/]*[@-~]`;
const OSC_ESCAPE_PATTERN = `${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`;
const DCS_SOS_PM_APC_ESCAPE_PATTERN = `${ESC}[PX^_][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`;
const ANSI_ESCAPE_SEQUENCE_REGEX = new RegExp(
  `(?:${CSI_ESCAPE_PATTERN}|${OSC_ESCAPE_PATTERN}|${DCS_SOS_PM_APC_ESCAPE_PATTERN})`,
  "g",
);

let cachedPackageVersion: string | null = null;

function readPackageVersion(): string {
  if (cachedPackageVersion !== null) return cachedPackageVersion;
  try {
    const pkg = JSON.parse(
      fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { version?: unknown };
    if (typeof pkg.version === "string" && pkg.version.trim().length > 0) {
      cachedPackageVersion = pkg.version.trim();
      return cachedPackageVersion;
    }
  } catch {
    // Fallback when package.json cannot be read directly.
  }
  cachedPackageVersion = "1.7.0";
  return cachedPackageVersion;
}

function isBidiOrControlCode(code: number): boolean {
  if (code < 32 || (code >= 0x7f && code <= 0x9f)) return true;
  if (code === 0x061c || code === 0x200e || code === 0x200f) return true;
  if (code === 0x2028 || code === 0x2029) return true;
  if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) return true;
  return false;
}

/**
 * Strips ANSI CSI/OSC sequences, C0/DEL/C1 control codes, and Unicode Bidi overrides
 * from untrusted Git/PR text, normalizing `\t` to `" "`.
 */
export function sanitizeTerminalText(raw: string): string {
  const withoutAnsi = raw.replace(ANSI_ESCAPE_SEQUENCE_REGEX, "");
  let out = "";
  for (let i = 0; i < withoutAnsi.length; i += 1) {
    const code = withoutAnsi.charCodeAt(i);
    if (code === 9) {
      out += " ";
    } else if (!isBidiOrControlCode(code)) {
      out += withoutAnsi[i];
    }
  }
  return out;
}

function clampText(raw: string, maxLen: number): string {
  const clean = sanitizeTerminalText(raw).trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 3))}...`;
}

function hexToRgb(hex: string): RGB {
  const clean = hex.replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Invalid hex color: "${hex}"`);
  }
  return {
    r: Number.parseInt(clean.slice(0, 2), 16),
    g: Number.parseInt(clean.slice(2, 4), 16),
    b: Number.parseInt(clean.slice(4, 6), 16),
  };
}

function lerpRgb(start: RGB, end: RGB, t: number): RGB {
  const clamped = Math.max(0, Math.min(1, t));
  return {
    r: Math.round(start.r + (end.r - start.r) * clamped),
    g: Math.round(start.g + (end.g - start.g) * clamped),
    b: Math.round(start.b + (end.b - start.b) * clamped),
  };
}

function rgbToAnsi256({ r, g, b }: RGB): number {
  const r6 = Math.round((r / 255) * 5);
  const g6 = Math.round((g / 255) * 5);
  const b6 = Math.round((b / 255) * 5);
  return 16 + 36 * r6 + 6 * g6 + b6;
}

function detectColorMode(
  requested: ColorMode,
  env: NodeJS.ProcessEnv,
  isTty: boolean,
): Exclude<ColorMode, "auto"> {
  if (requested !== "auto") return requested;
  if ("NO_COLOR" in env || env.FORCE_COLOR === "0" || env.TERM === "dumb" || !isTty) {
    return "none";
  }
  const colorTerm = (env.COLORTERM ?? "").toLowerCase();
  const termProgram = env.TERM_PROGRAM ?? "";
  if (
    colorTerm.includes("truecolor") ||
    colorTerm.includes("24bit") ||
    env.WT_SESSION ||
    termProgram === "vscode" ||
    termProgram === "iTerm.app" ||
    termProgram === "Apple_Terminal"
  ) {
    return "truecolor";
  }
  return "256";
}

function colorPrefix(rgb: RGB, mode: Exclude<ColorMode, "auto">): string {
  if (mode === "truecolor") return `${ESC}[38;2;${rgb.r};${rgb.g};${rgb.b}m`;
  if (mode === "256") return `${ESC}[38;5;${rgbToAnsi256(rgb)}m`;
  return "";
}

function buildCompactFrame(options: BannerOptions, defaultHeader: string): string[] {
  const headerTag = clampText(options.headerTag ?? defaultHeader, 72);
  const tagline = clampText(options.tagline ?? "DETERMINISTIC GOVERNANCE & MERGE ENGINE", 76);
  const compactHero = "o--o // LOGNEXUS // DIGITAL LAKE (@digital-lake/lognexus)";
  const width = Math.max(64, headerTag.length + 8, tagline.length + 4, compactHero.length + 4);
  const topPrefix = `+-[ ${headerTag} ]`;
  const top = `${topPrefix}${"-".repeat(Math.max(1, width - 1 - topPrefix.length))}+`;
  const bot = `+${"-".repeat(width - 2)}+`;
  return [
    top,
    `| ${compactHero.padEnd(width - 4, " ")} |`,
    `| ${tagline.padEnd(width - 4, " ")} |`,
    bot,
  ];
}

function buildFullFrame(
  options: BannerOptions,
  defaultHeader: string,
  pkgVersion: string,
): {
  lines: string[];
  iconBounds: { startRow: number; endRow: number; startCol: number; endCol: number };
} {
  const variant = options.variant ?? "mk2";
  const iconLines = ICON_VARIANTS[variant];
  const tagline = clampText(options.tagline ?? "DETERMINISTIC GOVERNANCE & MERGE ENGINE", 60);
  const meta =
    options.meta ??
    ([
      ["Package", "@digital-lake/lognexus"],
      ["Version", `v${pkgVersion}`],
      ["Gate Mode", "STANDARD TRAILER GATE (sshsig opt-in)"],
    ] as const);

  const maxLabelLen = meta.reduce(
    (max, [label]) => Math.max(max, sanitizeTerminalText(label).length),
    0,
  );
  const formattedMeta = meta.map(
    ([label, value]) =>
      `> ${sanitizeTerminalText(label).padEnd(maxLabelLen, " ")} : ${clampText(value, Math.max(20, 60 - maxLabelLen - 5))}`,
  );

  const rightWidth = Math.max(60, tagline.length, ...formattedMeta.map((line) => line.length));
  const blankRight = " ".repeat(rightWidth);
  const rightColumn: string[] = [
    blankRight,
    ...WORDMARK_LINES.map((l) => l.padEnd(rightWidth, " ")),
    blankRight,
    tagline.padEnd(rightWidth, " "),
    "-".repeat(rightWidth),
    ...formattedMeta.map((l) => l.padEnd(rightWidth, " ")),
    ...(formattedMeta.length < 4 ? [blankRight] : []),
  ];

  const totalBodyRows = Math.max(iconLines.length, rightColumn.length);
  const iconWidth = (iconLines[0] ?? "").length;
  const padX = "  ";
  const gutter = "   ";
  const innerWidth = padX.length + iconWidth + gutter.length + rightWidth + padX.length;

  const headerTag = clampText(options.headerTag ?? defaultHeader, Math.max(20, innerWidth - 6));
  const footerTag = clampText(
    options.footerTag ?? "DIGITAL LAKE // @digital-lake/lognexus",
    Math.max(10, innerWidth - 8),
  );
  const topPrefix = `+-[ ${headerTag} ]`;
  const topBorder = `${topPrefix}${"-".repeat(Math.max(1, innerWidth + 1 - topPrefix.length))}+`;
  const bottomSuffix = `[ ${footerTag} ]--+`;
  const bottomBorder = `+${"-".repeat(Math.max(1, innerWidth + 1 - bottomSuffix.length))}${bottomSuffix}`;
  const emptyRow = `|${" ".repeat(innerWidth)}|`;

  const bodyRows: string[] = [];
  for (let i = 0; i < totalBodyRows; i += 1) {
    const iconPart = iconLines[i] ?? " ".repeat(iconWidth);
    const rightPart = rightColumn[i] ?? blankRight;
    bodyRows.push(`|${padX}${iconPart}${gutter}${rightPart}${padX}|`);
  }

  return {
    lines: [topBorder, emptyRow, ...bodyRows, emptyRow, bottomBorder],
    iconBounds: {
      startRow: 2,
      endRow: 2 + iconLines.length - 1,
      startCol: 1 + padX.length,
      endCol: 1 + padX.length + iconWidth,
    },
  };
}

/** Renders the native LogNexus ANSI banner with truecolor/256/plain fallback and terminal sanitization. */
export function renderLogNexusBanner(options: BannerOptions = {}): string {
  const env = options.env ?? process.env;
  const isTty = options.isTty ?? Boolean(process.stdout.isTTY);
  const pkgVersion = readPackageVersion();
  const defaultHeader = `LOGNEXUS v${pkgVersion} // DETERMINISTIC GOVERNANCE & MERGE ENGINE`;

  const startRgb = hexToRgb(options.startHex ?? "#00E68C");
  const endRgb = hexToRgb(options.endHex ?? "#0099FF");
  const mode = detectColorMode(options.colorMode ?? "auto", env, isTty);
  const highlightNodes = options.highlightNodes ?? true;
  const responsive = options.responsive ?? true;

  const cols = options.columns ?? process.stdout.columns ?? 120;
  const useCompact = responsive && isTty && cols < 94;

  const frame = useCompact ? null : buildFullFrame(options, defaultHeader, pkgVersion);
  const lines = frame ? frame.lines : buildCompactFrame(options, defaultHeader);

  if (mode === "none") {
    return lines.join("\n");
  }

  const total = lines.length;
  return lines
    .map((line, rowIdx) => {
      const t = total <= 1 ? 0 : rowIdx / (total - 1);
      const prefix = colorPrefix(lerpRgb(startRgb, endRgb, t), mode);
      if (
        !frame ||
        !highlightNodes ||
        rowIdx < frame.iconBounds.startRow ||
        rowIdx > frame.iconBounds.endRow
      ) {
        return `${prefix}${line}${ANSI_RESET}`;
      }
      const before = line.slice(0, frame.iconBounds.startCol);
      const iconSlice = line
        .slice(frame.iconBounds.startCol, frame.iconBounds.endCol)
        .replaceAll("o", `${ANSI_BOLD}o${ANSI_NORMAL_INTENSITY}`);
      const after = line.slice(frame.iconBounds.endCol);
      return `${prefix}${before}${iconSlice}${after}${ANSI_RESET}`;
    })
    .join("\n");
}

/** Renders the native `lognexus seal --dry-run` HUD, custody chain, ASCII topology, and safe worktree cleanup. */
export function formatSealDryRunHud(
  input: SealDryRunHudInput,
  bannerOptions: BannerOptions = {},
): string {
  const cliVer = sanitizeTerminalText(input.cliVersion);
  const headerTag = `LOGNEXUS v${cliVer} // DETERMINISTIC GOVERNANCE & MERGE ENGINE`;
  const orchestratorDisplay =
    input.plannedBy.length > 0 ? input.plannedBy.join(", ") : "(no Planned-by trailer)";
  const authorsDisplay = input.authors.length > 0 ? input.authors.join(", ") : "(none)";
  const gateLabel = input.requireSshsig
    ? `STRICT SSHSIG (.lognexus/allowed_signers @ ${sanitizeTerminalText(input.baseBranch)})`
    : "STANDARD TRAILER GATE (sshsig opcional: no configurado)";
  const pairingLabel = input.observedPairing
    ? `${input.observedPairing.toUpperCase()} (enforced: ${input.enforcedGate ?? "intra-fleet"}, routing: ${input.configuredGate ?? "auto"})`
    : undefined;

  const banner = renderLogNexusBanner({
    variant: "mk2",
    headerTag,
    footerTag: "DIGITAL LAKE // @digital-lake/lognexus",
    tagline: "SEAL DRY-RUN PREVIEW // DETERMINISTIC MERGE GATE",
    meta: [
      ["Pull Request", `#${input.prRef} [OPEN] ${input.branch} -> ${input.baseBranch}`],
      ["Orchestrator", orchestratorDisplay],
      ["Auditor", `${input.reviewer} [APPROVED ${input.taskId}]`],
      [
        "Gate Mode",
        input.requireSshsig ? "STRICT SSHSIG (opt-in)" : "STANDARD GATE (or STRICT SSHSIG opt-in)",
      ],
    ],
    ...bannerOptions,
  });

  const graphLines = input.asciiGraph
    .split(/\r?\n/)
    .map((l) => sanitizeTerminalText(l))
    .filter((l) => l.trim() !== "");

  const wtStatusText = input.linkedWorktreeHeld
    ? `si (${sanitizeTerminalText(input.heldWorktreeState ?? "safe mode")})`
    : "no";
  const residualLines: string[] = [];
  if (input.residuals) {
    residualLines.push(
      "",
      "+-[ 3. WORKTREES Y LIMPIEZA SEGURA ]-------------------------------------------------------+",
    );
    if (input.residuals.retainedWorktrees.length === 0) {
      residualLines.push("  Worktrees Retenidos       : (ninguno)");
    } else {
      for (const wt of input.residuals.retainedWorktrees) {
        const tag = wt.isCurrentCandidate ? "PR actual" : "residual";
        residualLines.push(
          `  Worktree Retenido [${sanitizeTerminalText(wt.state)}] : ${sanitizeTerminalText(wt.worktreePath)} (${sanitizeTerminalText(wt.branch)}, ${tag})`,
        );
        residualLines.push(
          `  Limpieza Manual           : ${sanitizeTerminalText(wt.removeCommand)}`,
        );
        residualLines.push(
          `                            : ${sanitizeTerminalText(wt.deleteBranchCommand)}`,
        );
      }
    }
    residualLines.push(
      `  Ramas Libres (branch -d)  : ${
        input.residuals.prunableFreeBranches.length > 0
          ? input.residuals.prunableFreeBranches.map(sanitizeTerminalText).join(", ")
          : "(ninguna)"
      }`,
    );
  }

  const sections: string[] = [
    banner,
    "",
    "+-[ 1. VERSIONES Y CADENA DE CUSTODIA ]----------------------------------------------------+",
    `  Motor Core                : @digital-lake/lognexus v${cliVer}`,
    `  Orquestador (Planned-by)  : ${sanitizeTerminalText(orchestratorDisplay)}`,
    `  Constructor (Authored-by) : ${sanitizeTerminalText(authorsDisplay)}`,
    `  Auditor     (Reviewed-by) : ${sanitizeTerminalText(input.reviewer)} [APPROVED: ${sanitizeTerminalText(input.taskId)}]`,
    ...(pairingLabel
      ? [`  Relacion de Revision      : ${sanitizeTerminalText(pairingLabel)}`]
      : []),
    ...(input.pendingMetadataDrift && (input.pendingDriftWarnings?.length ?? 0) > 0
      ? [
          `  [AVISO PENDING DRIFT]     : Recalculado desde ${sanitizeTerminalText(input.baseBranch)}: ${sanitizeTerminalText((input.pendingDriftWarnings ?? []).join("; "))}`,
        ]
      : []),
    ...(input.requireSshsig || input.signer.trim() !== ""
      ? [`  Firmante    (SSH Signer)  : ${sanitizeTerminalText(input.signer)}`]
      : []),
    `  Modo de Puerta            : ${gateLabel}`,
    `  Scope / Tip Verificado    : ${sanitizeTerminalText(input.scopeKey)} @ ${sanitizeTerminalText(input.tipSha)}`,
    `  Alcance del Rango         : ${input.commitCount} commit(s), ${input.changedFiles.length} archivo(s) | worktree retenido: ${wtStatusText}`,
    ...(input.callerOnBaseBranch === false
      ? [
          input.mainWorktreePath
            ? `  [AVISO R2]                : Ejecuta 'npx lognexus seal' desde el checkout '${sanitizeTerminalText(input.baseBranch)}' en '${sanitizeTerminalText(input.mainWorktreePath)}'.`
            : `  [AVISO R2]                : Ejecuta 'git checkout ${sanitizeTerminalText(input.baseBranch)}' antes de lanzar 'npx lognexus seal'.`,
        ]
      : []),
    "",
    "+-[ 2. TOPOLOGIA ASCII RECIENTE (RAMA ACTIVA + ULTIMOS 2 CICLOS EN BASE) ]-----------------+",
    ...(graphLines.length > 0 ? graphLines.map((l) => `  ${l}`) : ["  (sin historial disponible)"]),
    ...residualLines,
    "",
    "+-[ READY TO SEAL -> ejecuta: npx lognexus seal  (JSON: npx lognexus seal --dry-run --json) ]+",
  ];

  return sections.join("\n");
}
