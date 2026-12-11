import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

let cachedCliVersion: string | null = null;

/**
 * Resolves the active `@digital-lake/lognexus` package version without importing CLI handlers.
 */
export function getCliVersion(): string {
  if (cachedCliVersion !== null) {
    return cachedCliVersion;
  }
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
      if (typeof pkg.version === "string") {
        const trimmed = pkg.version.trim();
        if (trimmed.length > 0) {
          cachedCliVersion = trimmed;
          return cachedCliVersion;
        }
      }
    }
  } catch {
    // Fall back to the static release version synced by scripts/sync-version.mjs.
  }
  return "1.7.1";
}

/**
 * True only when `moduleUrl` and `argv1` resolve via `realpathSync` to the exact same file.
 *
 * Unresolvable paths and third-party scripts (including foreign `lognexus`, `cli.js`,
 * `cli.cjs`, `cli.mjs`, or `cli.ts`) always return `false`.
 */
export function isDirectModuleExecution(
  moduleUrl: string,
  argv1: string | undefined = process.argv[1],
): boolean {
  if (!argv1) {
    return false;
  }

  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(resolve(argv1));
  } catch {
    return false;
  }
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
