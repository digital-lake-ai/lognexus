import { rejectNotesReference } from "../git/safe.js";
import { SplitScopeError } from "../utils/ntfs-io.js";

export interface BundleAuditorAnchor {
  mode: "bundle";
  /** POSIX repository-relative path to the committed auditor bundle (e.g. `.lognexus/auditor/cli.cjs`). */
  bundlePath: string;
}

export interface NpmAuditorAnchor {
  mode: "npm";
  /** Exact npm package name (defaults to `@digital-lake/lognexus`). */
  packageName?: string;
  /** Exact SemVer release version (no ranges, no `latest`). */
  version: string;
  /** Mandatory SRI SHA-512 digest (`sha512-<86 base64 chars>==`). */
  integrity: string;
}

export type AuditorAnchorConfig = BundleAuditorAnchor | NpmAuditorAnchor;

export interface BuildIsolatedAuditWorkflowOptions {
  workflowName?: string;
  baseBranch?: string;
  nodeVersion?: string;
  /** GitHub checkout action (`<owner>/<repo>@<ref>`). Defaults to `"actions/checkout@v7"`. */
  checkoutAction?: string;
  /** GitHub Node.js setup action (`<owner>/<repo>@<ref>`). Defaults to `"actions/setup-node@v7"`. */
  setupNodeAction?: string;
  /** Emits the `test:` job before `audit-v2:` when `true`. Set `false` for standalone `audit-v2:` with no `needs:`. */
  includeTestJob?: boolean;
  anchor: AuditorAnchorConfig;
}

const DEFAULT_WORKFLOW_NAME = "LogNexus Audit v2";
const DEFAULT_BASE_BRANCH = "main";
const DEFAULT_NODE_VERSION = "22";
const DEFAULT_CHECKOUT_ACTION = "actions/checkout@v7";
const DEFAULT_SETUP_NODE_ACTION = "actions/setup-node@v7";
const DEFAULT_NPM_PACKAGE = "@digital-lake/lognexus";

const SAFE_BRANCH_REGEX = /^[A-Za-z0-9._/][A-Za-z0-9._/-]*$/;
const SAFE_BUNDLE_PATH_REGEX = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;
const SAFE_NODE_VERSION_REGEX = /^[0-9]+(?:\.[0-9]+)*$/;
const SAFE_GITHUB_ACTION_REGEX = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+$/;
const SAFE_NPM_PACKAGE_REGEX = /^(?:@[a-z0-9~][a-z0-9-._~]*\/)?[a-z0-9~][a-z0-9-._~]*$/;

function stripControlChars(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 32 && code !== 127) {
      out += raw[i];
    } else if (code === 9 || code === 10 || code === 13) {
      out += " ";
    }
  }
  return out;
}
const GHA_PR_HEAD_SHA = ["$", "{{ github.event.pull_request.head.sha }}"].join("");
const GHA_TARGET_REF = [
  "$",
  "{{ github.event_name == 'pull_request' && github.event.pull_request.head.sha || github.sha }}",
].join("");
const GHA_BEFORE_SHA = ["$", "{{ github.event.before }}"].join("");
const GHA_AFTER_SHA = ["$", "{{ github.sha }}"].join("");
const SH_C = ["$", "{C}"].join("");
const SH_BEFORE = ["$", "{BEFORE_SHA}"].join("");
const SH_AFTER = ["$", "{AFTER_SHA}"].join("");

const EXACT_SEMVER_REGEX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA512_INTEGRITY_REGEX = /^sha512-[A-Za-z0-9+/]{86}==$/;

function validateBundlePath(rawPath: string): string {
  const normalized = rawPath.trim().replace(/\\/g, "/");
  const segments = normalized.split("/");
  if (
    normalized === "" ||
    normalized.startsWith("-") ||
    normalized.startsWith("/") ||
    normalized.endsWith("/") ||
    normalized.includes("//") ||
    segments.includes("..") ||
    segments.includes(".") ||
    segments.some((seg) => seg.startsWith("-")) ||
    !SAFE_BUNDLE_PATH_REGEX.test(normalized)
  ) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      `Invalid auditor bundle path "${rawPath}". Supply a clean repository-relative POSIX path.`,
    );
  }
  return normalized;
}

/** Validates a CI auditor anchor (`bundle` at base or exact pinned `npm` version + `sha512` hash). */
export function validateAuditorAnchor(
  anchor: AuditorAnchorConfig,
):
  | { mode: "bundle"; bundlePath: string }
  | { mode: "npm"; packageName: string; version: string; integrity: string } {
  if (anchor.mode === "bundle") {
    return { mode: "bundle", bundlePath: validateBundlePath(anchor.bundlePath) };
  }

  const packageName = (anchor.packageName ?? DEFAULT_NPM_PACKAGE).trim();
  if (!SAFE_NPM_PACKAGE_REGEX.test(packageName)) {
    throw new SplitScopeError("INVALID_CLI_ARGS", `Invalid npm package name "${packageName}".`);
  }

  const version = anchor.version.trim();
  if (
    version === "" ||
    version.toLowerCase() === "latest" ||
    version.includes("@") ||
    !EXACT_SEMVER_REGEX.test(version)
  ) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      `Auditor npm version "${anchor.version}" must be an exact pinned SemVer (ranges and @latest are forbidden).`,
    );
  }

  const integrity = anchor.integrity.trim();
  if (!SHA512_INTEGRITY_REGEX.test(integrity)) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      `Auditor npm integrity "${anchor.integrity}" must be a full sha512 SRI digest ("sha512-<base64>==").`,
    );
  }

  return { mode: "npm", packageName, version, integrity };
}

function validateSafeBranch(raw: string): string {
  const trimmed = raw.trim();
  const segments = trimmed.split("/");
  if (
    trimmed === "" ||
    trimmed.startsWith("-") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.includes("..") ||
    segments.some((seg) => seg === "" || seg.startsWith("-")) ||
    !SAFE_BRANCH_REGEX.test(trimmed)
  ) {
    throw new SplitScopeError("INVALID_CLI_ARGS", `Invalid CI baseBranch "${raw}".`);
  }
  try {
    return rejectNotesReference(trimmed, "baseBranch");
  } catch (err: unknown) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      err instanceof Error ? err.message : `Invalid CI baseBranch "${raw}".`,
    );
  }
}

function validateSafeAction(raw: string, optionName: "checkoutAction" | "setupNodeAction"): string {
  if (
    typeof raw !== "string" ||
    raw !== raw.trim() ||
    raw.startsWith("-") ||
    raw.includes("..") ||
    !SAFE_GITHUB_ACTION_REGEX.test(raw)
  ) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      `Invalid CI ${optionName} "${String(raw)}". Expected "<owner>/<repo>@<ref>".`,
    );
  }
  const [, rest = ""] = raw.split("/");
  const [repo = "", ref = ""] = rest.split("@");
  if (repo.startsWith("-") || ref.startsWith("-")) {
    throw new SplitScopeError(
      "INVALID_CLI_ARGS",
      `Invalid CI ${optionName} "${raw}". Expected "<owner>/<repo>@<ref>".`,
    );
  }
  return raw;
}

/**
 * Generates an isolated GitHub Actions workflow (`test` + `audit-v2`, or standalone `audit-v2`
 * when `includeTestJob` is `false`) with zero execution of PR build scripts during audit,
 * `--no-ff` merge enforcement, and first-parent auditor deletion protection
 * (`I22-M1`, `I22-N6`, `I22-N7`, `I22-N9`, `B-m4`).
 */
export function buildIsolatedAuditWorkflowYaml(options: BuildIsolatedAuditWorkflowOptions): string {
  const validatedAnchor = validateAuditorAnchor(options.anchor);
  const baseBranch = validateSafeBranch(options.baseBranch ?? DEFAULT_BASE_BRANCH);
  const nodeVersion = (options.nodeVersion ?? DEFAULT_NODE_VERSION).trim();
  if (!SAFE_NODE_VERSION_REGEX.test(nodeVersion)) {
    throw new SplitScopeError("INVALID_CLI_ARGS", `Invalid Node.js version "${nodeVersion}".`);
  }
  const checkoutAction = validateSafeAction(
    options.checkoutAction ?? DEFAULT_CHECKOUT_ACTION,
    "checkoutAction",
  );
  const setupNodeAction = validateSafeAction(
    options.setupNodeAction ?? DEFAULT_SETUP_NODE_ACTION,
    "setupNodeAction",
  );
  const includeTestJob = options.includeTestJob ?? true;
  const workflowName =
    stripControlChars(options.workflowName ?? DEFAULT_WORKFLOW_NAME).trim() ||
    DEFAULT_WORKFLOW_NAME;

  const testJobLines = includeTestJob
    ? [
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - name: Checkout repository at target commit",
        `        uses: ${checkoutAction}`,
        "        with:",
        `          ref: ${GHA_TARGET_REF}`,
        "",
        "      - name: Setup Node.js",
        `        uses: ${setupNodeAction}`,
        "        with:",
        `          node-version: "${nodeVersion}"`,
        "",
        "      - name: Install project dependencies and run tests",
        "        run: |",
        "          if [ -f package-lock.json ]; then",
        "            npm ci --no-audit --no-fund",
        "          elif [ -f package.json ]; then",
        "            npm install --no-audit --no-fund",
        "          fi",
        "          if [ -f package.json ]; then npm test; fi",
        "",
      ]
    : [];

  const headerLines = [
    `name: ${JSON.stringify(workflowName)}`,
    "",
    ...(validatedAnchor.mode === "npm"
      ? [
          `# Auditor-Anchor: npm:${validatedAnchor.packageName}@${validatedAnchor.version} (${validatedAnchor.integrity})`,
          "",
        ]
      : [
          `# Auditor-Anchor: bundle:${validatedAnchor.bundlePath} (extracted strictly from base commit)`,
          "",
        ]),
    "on:",
    "  pull_request:",
    "    branches:",
    `      - ${JSON.stringify(baseBranch)}`,
    "  push:",
    "    branches:",
    `      - ${JSON.stringify(baseBranch)}`,
    "",
    "permissions:",
    "  contents: read",
    "",
    "jobs:",
    ...testJobLines,
    "  audit-v2:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - name: Checkout repository with full history (no untrusted build/install)",
    `        uses: ${checkoutAction}`,
    "        with:",
    `          ref: ${GHA_TARGET_REF}`,
    "          fetch-depth: 0",
    "",
    "      - name: Fetch LogNexus Git Notes and base branch",
    "        run: |",
    `          git fetch --no-tags origin "+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}" "+refs/notes/lognexus*:refs/notes/lognexus*" || git fetch --no-tags origin "+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}"`,
    "",
    "      - name: Setup Node.js",
    `        uses: ${setupNodeAction}`,
    "        with:",
    `          node-version: "${nodeVersion}"`,
    "",
  ];

  if (validatedAnchor.mode === "bundle") {
    const auditorPath = validatedAnchor.bundlePath;
    return [
      ...headerLines,
      `      - name: Structural audit on open PR (auditor extracted from origin/${baseBranch})`,
      "        if: github.event_name == 'pull_request'",
      "        run: |",
      "          set -euo pipefail",
      `          git rev-parse --verify "origin/${baseBranch}^{commit}" >/dev/null`,
      `          if ! git cat-file -e "origin/${baseBranch}:${auditorPath}" 2>/dev/null; then`,
      `            EVER_HAD_AUDITOR=$(git log --first-parent --format=%H -1 "origin/${baseBranch}" -- "${auditorPath}")`,
      '            if [ -n "$EVER_HAD_AUDITOR" ]; then',
      `              echo "[ERROR] LogNexus governance bundle (${auditorPath}) was removed from origin/${baseBranch} (last touched at $EVER_HAD_AUDITOR)." >&2`,
      "              exit 1",
      "            fi",
      `            echo "[OK] Initial LogNexus onboarding PR (origin/${baseBranch} has never contained auditor bundle)."`,
      "            exit 0",
      "          fi",
      '          AUDITOR_BIN="$RUNNER_TEMP/lognexus-cli.cjs"',
      `          git show "origin/${baseBranch}:${auditorPath}" > "$AUDITOR_BIN"`,
      `          node "$AUDITOR_BIN" audit --base "origin/${baseBranch}" --head "${GHA_PR_HEAD_SHA}"`,
      "",
      `      - name: First-parent topology & gate audit on ${baseBranch} push (auditor extracted from base)`,
      "        if: github.event_name == 'push'",
      "        env:",
      `          BEFORE_SHA: ${GHA_BEFORE_SHA}`,
      `          AFTER_SHA: ${GHA_AFTER_SHA}`,
      "        run: |",
      "          set -euo pipefail",
      '          AUDITOR_BIN="$RUNNER_TEMP/lognexus-cli.cjs"',
      '          ZERO_SHA="0000000000000000000000000000000000000000"',
      '          if [ "$BEFORE_SHA" = "$ZERO_SHA" ] || [ -z "$BEFORE_SHA" ]; then',
      '            COMMITS=$(git rev-list --first-parent --reverse "$AFTER_SHA")',
      "          else",
      '            if ! git merge-base --is-ancestor "$BEFORE_SHA" "$AFTER_SHA"; then',
      `              echo "[ERROR] Non-fast-forward push to ${baseBranch} ($BEFORE_SHA -> $AFTER_SHA) is forbidden." >&2`,
      "              exit 1",
      "            fi",
      `            COMMITS=$(git rev-list --first-parent --reverse "${SH_BEFORE}..${SH_AFTER}")`,
      "          fi",
      "          for C in $COMMITS; do",
      `            if ! git rev-parse --verify --quiet "${SH_C}^1" >/dev/null; then`,
      `              if ! git cat-file -e "${SH_C}:${auditorPath}" 2>/dev/null; then`,
      `                echo "[SKIP] Pre-LogNexus root commit $C on ${baseBranch}."`,
      "                continue",
      "              fi",
      `              git show "${SH_C}:${auditorPath}" > "$AUDITOR_BIN"`,
      '              node "$AUDITOR_BIN" --version',
      `              echo "[OK] Verified foundational root commit $C on ${baseBranch}."`,
      "              continue",
      "            fi",
      `            if ! git cat-file -e "${SH_C}^1:${auditorPath}" 2>/dev/null; then`,
      `              EVER_HAD_AUDITOR=$(git log --first-parent --format=%H -1 "${SH_C}^1" -- "${auditorPath}")`,
      '              if [ -n "$EVER_HAD_AUDITOR" ]; then',
      `                echo "[ERROR] LogNexus governance bundle (${auditorPath}) was removed from ${baseBranch} at or before ${SH_C}^1 (last touched at $EVER_HAD_AUDITOR)." >&2`,
      "                exit 1",
      "              fi",
      `              if ! git cat-file -e "${SH_C}:${auditorPath}" 2>/dev/null; then`,
      `                echo "[SKIP] Pre-LogNexus historical commit $C on ${baseBranch}."`,
      "                continue",
      "              fi",
      `              if ! git rev-parse --verify --quiet "${SH_C}^2" >/dev/null; then`,
      `                echo "[ERROR] Initial LogNexus onboarding onto ${baseBranch} ($C) must be a --no-ff merge commit." >&2`,
      "                exit 1",
      "              fi",
      `              if git rev-parse --verify --quiet "${SH_C}^3" >/dev/null; then`,
      `                echo "[ERROR] Octopus merge $C on ${baseBranch} is forbidden." >&2`,
      "                exit 1",
      "              fi",
      `              git show "${SH_C}:${auditorPath}" > "$AUDITOR_BIN"`,
      '              node "$AUDITOR_BIN" --version',
      `              echo "[OK] Verified initial LogNexus onboarding merge $C onto ${baseBranch}."`,
      "              continue",
      "            fi",
      `            if ! git rev-parse --verify --quiet "${SH_C}^2" >/dev/null; then`,
      `              echo "[ERROR] Direct non-merge commit $C on ${baseBranch} is forbidden after root commit. Open a PR and run npx lognexus seal (--no-ff)." >&2`,
      "              exit 1",
      "            fi",
      `            if git rev-parse --verify --quiet "${SH_C}^3" >/dev/null; then`,
      `              echo "[ERROR] Octopus merge $C on ${baseBranch} is forbidden." >&2`,
      "              exit 1",
      "            fi",
      `            BASE_OID=$(git rev-parse --verify "${SH_C}^1^{commit}")`,
      `            HEAD_OID=$(git rev-parse --verify "${SH_C}^2^{commit}")`,
      `            git show "$BASE_OID:${auditorPath}" > "$AUDITOR_BIN"`,
      '            if git cat-file -e "$BASE_OID:.lognexus/allowed_signers" 2>/dev/null; then',
      '              node "$AUDITOR_BIN" audit --base "$BASE_OID" --head "$HEAD_OID" --ci --signers-from "$BASE_OID"',
      '              node "$AUDITOR_BIN" check-protected --base "$BASE_OID" --head "$HEAD_OID" --signers-from "$BASE_OID"',
      "            else",
      '              node "$AUDITOR_BIN" audit --base "$BASE_OID" --head "$HEAD_OID" --ci',
      "            fi",
      "          done",
      "",
    ].join("\n");
  }

  const pkgSpec = `${validatedAnchor.packageName}@${validatedAnchor.version}`;
  return [
    ...headerLines,
    "      - name: Install integrity-verified LogNexus auditor outside PR workspace",
    "        env:",
    `          AUDITOR_PKG_SPEC: "${pkgSpec}"`,
    `          AUDITOR_SHA512: "${validatedAnchor.integrity}"`,
    "        run: |",
    "          set -euo pipefail",
    '          AUDITOR_DIR="$RUNNER_TEMP/lognexus-auditor"',
    '          mkdir -p "$AUDITOR_DIR"',
    '          TARBALL=$(npm pack "$AUDITOR_PKG_SPEC" --ignore-scripts --pack-destination "$AUDITOR_DIR" --silent | tail -n 1)',
    '          case "$TARBALL" in',
    '            ""|-*|*/*)',
    '              echo "[ERROR] Invalid tarball filename returned by npm pack: $TARBALL" >&2',
    "              exit 1",
    "              ;;",
    "          esac",
    '          TARBALL_PATH="$AUDITOR_DIR/$TARBALL"',
    '          ACTUAL_SRI=$(node -e \'const fs=require("node:fs"),crypto=require("node:crypto");const d=crypto.createHash("sha512").update(fs.readFileSync(process.argv[1])).digest("base64");process.stdout.write("sha512-"+d);\' "$TARBALL_PATH")',
    '          if [ "$ACTUAL_SRI" != "$AUDITOR_SHA512" ]; then',
    '            echo "[ERROR] Auditor SRI sha512 mismatch (expected $AUDITOR_SHA512, got $ACTUAL_SRI)." >&2',
    "            exit 1",
    "          fi",
    '          tar -xzf "$TARBALL_PATH" -C "$AUDITOR_DIR"',
    '          (cd "$AUDITOR_DIR/package" && npm install --omit=dev --ignore-scripts --no-audit --no-fund --no-package-lock)',
    '          echo "AUDITOR_BIN=$AUDITOR_DIR/package/dist/cli.js" >> "$GITHUB_ENV"',
    "",
    `      - name: Structural audit on open PR (pinned npm + sha512)`,
    "        if: github.event_name == 'pull_request'",
    "        run: |",
    "          set -euo pipefail",
    `          git rev-parse --verify "origin/${baseBranch}^{commit}" >/dev/null`,
    `          node "$AUDITOR_BIN" audit --base "origin/${baseBranch}" --head "${GHA_PR_HEAD_SHA}"`,
    "",
    `      - name: First-parent topology & gate audit on ${baseBranch} push (pinned npm + sha512)`,
    "        if: github.event_name == 'push'",
    "        env:",
    `          BEFORE_SHA: ${GHA_BEFORE_SHA}`,
    `          AFTER_SHA: ${GHA_AFTER_SHA}`,
    "        run: |",
    "          set -euo pipefail",
    '          ZERO_SHA="0000000000000000000000000000000000000000"',
    '          if [ "$BEFORE_SHA" = "$ZERO_SHA" ] || [ -z "$BEFORE_SHA" ]; then',
    '            COMMITS=$(git rev-list --first-parent --reverse "$AFTER_SHA")',
    "          else",
    '            if ! git merge-base --is-ancestor "$BEFORE_SHA" "$AFTER_SHA"; then',
    `              echo "[ERROR] Non-fast-forward push to ${baseBranch} ($BEFORE_SHA -> $AFTER_SHA) is forbidden." >&2`,
    "              exit 1",
    "            fi",
    `            COMMITS=$(git rev-list --first-parent --reverse "${SH_BEFORE}..${SH_AFTER}")`,
    "          fi",
    "          for C in $COMMITS; do",
    `            if ! git rev-parse --verify --quiet "${SH_C}^1" >/dev/null; then`,
    `              echo "[OK] Foundational root commit $C on ${baseBranch}."`,
    "              continue",
    "            fi",
    `            if ! git rev-parse --verify --quiet "${SH_C}^2" >/dev/null; then`,
    `              echo "[ERROR] Direct non-merge commit $C on ${baseBranch} is forbidden after root commit. Open a PR and run npx lognexus seal (--no-ff)." >&2`,
    "              exit 1",
    "            fi",
    `            if git rev-parse --verify --quiet "${SH_C}^3" >/dev/null; then`,
    `              echo "[ERROR] Octopus merge $C on ${baseBranch} is forbidden." >&2`,
    "              exit 1",
    "            fi",
    `            BASE_OID=$(git rev-parse --verify "${SH_C}^1^{commit}")`,
    `            HEAD_OID=$(git rev-parse --verify "${SH_C}^2^{commit}")`,
    '            if git cat-file -e "$BASE_OID:.lognexus/allowed_signers" 2>/dev/null; then',
    '              node "$AUDITOR_BIN" audit --base "$BASE_OID" --head "$HEAD_OID" --ci --signers-from "$BASE_OID"',
    '              node "$AUDITOR_BIN" check-protected --base "$BASE_OID" --head "$HEAD_OID" --signers-from "$BASE_OID"',
    "            else",
    '              node "$AUDITOR_BIN" audit --base "$BASE_OID" --head "$HEAD_OID" --ci',
    "            fi",
    "          done",
    "",
  ].join("\n");
}
