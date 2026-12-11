import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Launcher shim basenames created by npm/npx/pip wrappers for LogNexus. */
export const LOGNEXUS_BIN_SHIM_REGEX = /^lognexus(?:\.cmd|\.ps1|\.exe)?$/i;

/**
 * Resolves the active `@digital-lake/lognexus` package version without importing CLI handlers.
 */
export function getCliVersion(): string {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
      if (typeof pkg.version === "string" && pkg.version.length > 0) {
        return pkg.version;
      }
    }
  } catch {
    // Fall back to the static release version synced by scripts/sync-version.mjs.
  }
  return "1.7.0";
}

/**
 * True only when `moduleUrl` is the direct Node entrypoint or invoked via a `lognexus` shim.
 *
 * When `realpathSync` does not match, third-party files such as `cli.js`, `cli.cjs`,
 * `cli.mjs`, or `cli.ts` must return `false`.
 */
export function isDirectModuleExecution(
  moduleUrl: string,
  argv1: string | undefined = process.argv[1],
): boolean {
  if (!argv1) {
    return false;
  }

  try {
    if (realpathSync(fileURLToPath(moduleUrl)) === realpathSync(resolve(argv1))) {
      return true;
    }
  } catch {
    // Unresolvable path (virtual FS or removed shim): fall through to the launcher shim check.
  }

  const base = argv1.split(/[\\/]/).pop() ?? "";
  return LOGNEXUS_BIN_SHIM_REGEX.test(base);
}

/**
 * Side-effect-free check for whether LogNexus's own CLI module is the active process entrypoint.
 */
export function isDirectCliExecution(argv1: string | undefined = process.argv[1]): boolean {
  const jsCandidate = new URL("./cli.js", import.meta.url);
  const tsCandidate = new URL("./cli.ts", import.meta.url);
  const targetUrl = existsSync(fileURLToPath(jsCandidate)) ? jsCandidate.href : tsCandidate.href;
  return isDirectModuleExecution(targetUrl, argv1);
}
