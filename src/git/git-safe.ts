import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SplitScopeError } from "../utils/ntfs-io.js";

export interface GitExecOptions {
  cwd?: string;
  allowNonZero?: boolean;
  trimOutput?: boolean;
  /**
   * Opt in to the user's commit/tag GPG/SSH signing configuration. Defaults to `false`,
   * which forces `commit.gpgsign=false` and `tag.gpgSign=false` so a hermetic call can
   * never block on a pinentry/agent prompt or spawn a signing helper window.
   */
  allowGpgSign?: boolean;
}

export interface GitWorkspacePaths {
  worktreeRoot: string;
  gitDir: string;
  gitCommonDir: string;
  isLinkedWorktree: boolean;
  headSha: string | null;
  currentBranch: string | null;
}

const HEX_SHA_REGEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
let cachedEmptyHooksDir: string | null = null;

/** Validates that a Git object ID is a strict 40- or 64-character hex SHA with no whitespace or flags. */
export function validateSafeObjectId(objectId: string): string {
  if (typeof objectId !== "string" || !HEX_SHA_REGEX.test(objectId)) {
    throw new SplitScopeError("INVALID_CLI_ARGS", `Unsafe or invalid Git object ID "${objectId}".`);
  }
  return objectId;
}

function assertSafeEmptyHooksDir(dirPath: string): void {
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new SplitScopeError(
      "HOOKS_DIR_COMPROMISED",
      `Hooks path is not a real directory (${dirPath}).`,
    );
  }
  if (fs.readdirSync(dirPath).length > 0) {
    throw new SplitScopeError(
      "HOOKS_DIR_COMPROMISED",
      `Empty hooks directory is not empty (${dirPath}).`,
    );
  }
}

function resolveUsableXdgRuntimeDir(rawDir: string | undefined): string | null {
  const dir = rawDir?.trim();
  if (!dir) return null;
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    const expectedUid = process.getuid?.() ?? st.uid;
    if (st.uid !== expectedUid) return null;
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    return dir;
  } catch {
    return null;
  }
}

/** Returns a verified empty user-owned directory for `core.hooksPath` (never `NUL` or `/dev/null`). */
export function getSafeNullHooksPath(): string {
  const emptyHooksDir =
    process.platform === "win32"
      ? path.join(process.env.LOCALAPPDATA || os.tmpdir(), "lognexus", "empty-hooks")
      : path.join(
          resolveUsableXdgRuntimeDir(process.env.XDG_RUNTIME_DIR) ?? os.tmpdir(),
          `lognexus-empty-hooks-${process.getuid?.() ?? "user"}`,
        );

  if (cachedEmptyHooksDir === emptyHooksDir && fs.existsSync(cachedEmptyHooksDir)) {
    assertSafeEmptyHooksDir(cachedEmptyHooksDir);
    return cachedEmptyHooksDir;
  }

  fs.mkdirSync(emptyHooksDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(emptyHooksDir, 0o700);
  assertSafeEmptyHooksDir(emptyHooksDir);
  cachedEmptyHooksDir = emptyHooksDir;
  return emptyHooksDir;
}

/** @internal Exported for unit tests; builds the hermetic `-c` prefix for a Git invocation. */
export function buildHermeticGitArgs(
  args: string[],
  options?: Pick<GitExecOptions, "allowGpgSign">,
): string[] {
  const signingOverrides = options?.allowGpgSign
    ? []
    : ["-c", "commit.gpgsign=false", "-c", "tag.gpgSign=false"];
  return [
    "--no-optional-locks",
    "-c",
    `core.hooksPath=${getSafeNullHooksPath()}`,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "gc.auto=0",
    "-c",
    "maintenance.auto=false",
    ...signingOverrides,
    ...args,
  ];
}

function buildHermeticGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_EDITOR: "true",
    GCM_INTERACTIVE: "never",
  };
}

/** Runs Git hermetically with optional locks, hooksPath, fsmonitor, and replace-objects neutralized. */
export function execGitSafe(
  args: string[],
  options: GitExecOptions = {},
): { exitCode: number; stdout: string; stderr: string } {
  const cwd = options.cwd ?? process.cwd();
  const fullArgs = buildHermeticGitArgs(args, options);
  const safeEnv = buildHermeticGitEnv();

  try {
    const rawOut = execFileSync("git", fullArgs, {
      cwd,
      env: safeEnv,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    return {
      exitCode: 0,
      stdout: options.trimOutput === false ? rawOut : rawOut.trim(),
      stderr: "",
    };
  } catch (err: unknown) {
    const e = err as {
      status?: number | null;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
    };
    const exitCode = typeof e.status === "number" ? e.status : 1;
    const toText = (v?: string | Buffer) =>
      typeof v === "string" ? v : Buffer.isBuffer(v) ? v.toString("utf8") : "";
    const stdoutStr = toText(e.stdout);
    const stderrStr = toText(e.stderr) || e.message || "Unknown git execution error";
    if (options.allowNonZero) {
      return {
        exitCode,
        stdout: options.trimOutput === false ? stdoutStr : stdoutStr.trim(),
        stderr: stderrStr.trim(),
      };
    }
    throw new SplitScopeError(
      "GIT_EXEC_FAILED",
      `git ${args.join(" ")} failed (${exitCode}): ${stderrStr.trim()}`,
    );
  }
}

/** Resolves top-level, private `--git-dir`, shared `--git-common-dir`, HEAD SHA, and branch. */
export function resolveGitWorkspace(cwd: string = process.cwd()): GitWorkspacePaths {
  const revParse = execGitSafe(["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"], {
    cwd,
    allowNonZero: true,
  });
  if (revParse.exitCode !== 0) {
    throw new SplitScopeError("NOT_A_GIT_REPO", `"${cwd}" is not inside a Git working tree.`);
  }
  const [rawTop, rawGitDir, rawCommonDir] = revParse.stdout.split(/\r?\n/);
  if (!rawTop || !rawGitDir || !rawCommonDir) {
    throw new SplitScopeError("NOT_A_GIT_REPO", `Incomplete git rev-parse output in "${cwd}".`);
  }

  const worktreeRoot = fs.realpathSync.native(path.resolve(cwd, rawTop));
  const gitDir = fs.realpathSync.native(path.resolve(cwd, rawGitDir));
  const gitCommonDir = fs.realpathSync.native(path.resolve(cwd, rawCommonDir));
  const isLinkedWorktree =
    process.platform === "win32"
      ? gitDir.toLowerCase() !== gitCommonDir.toLowerCase()
      : gitDir !== gitCommonDir;

  const headRes = execGitSafe(["rev-parse", "--verify", "HEAD"], {
    cwd: worktreeRoot,
    allowNonZero: true,
  });
  const headSha =
    headRes.exitCode === 0 && HEX_SHA_REGEX.test(headRes.stdout) ? headRes.stdout : null;
  const symRef = execGitSafe(["symbolic-ref", "-q", "HEAD"], {
    cwd: worktreeRoot,
    allowNonZero: true,
  });
  const currentBranch =
    symRef.exitCode === 0 && symRef.stdout.startsWith("refs/heads/")
      ? symRef.stdout.slice(11)
      : null;

  return { worktreeRoot, gitDir, gitCommonDir, isLinkedWorktree, headSha, currentBranch };
}

/**
 * Reads multiple Git objects in a single `git cat-file --batch` invocation using Buffer stdin
 * and exact byte-length payload framing. Missing objects are omitted from the returned map.
 */
export function execGitBatchCatFile(
  objectIds: readonly string[],
  options: GitExecOptions = {},
): Map<string, Buffer> {
  const result = new Map<string, Buffer>();
  if (objectIds.length === 0) return result;

  const requestedByLower = new Map<string, string>();
  for (const rawId of objectIds) {
    const safeId = validateSafeObjectId(rawId);
    const lower = safeId.toLowerCase();
    if (!requestedByLower.has(lower)) {
      requestedByLower.set(lower, safeId);
    }
  }
  const uniqueIds = Array.from(requestedByLower.values());

  const cwd = options.cwd ?? process.cwd();
  const fullArgs = buildHermeticGitArgs(["cat-file", "--batch"], options);
  const safeEnv = buildHermeticGitEnv();
  const stdinBuffer = Buffer.from(`${uniqueIds.join("\n")}\n`, "utf8");

  let stdout: Buffer;
  try {
    stdout = execFileSync("git", fullArgs, {
      cwd,
      env: safeEnv,
      input: stdinBuffer,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err: unknown) {
    const e = err as {
      status?: number | null;
      stderr?: string | Buffer;
      message?: string;
    };
    const exitCode = typeof e.status === "number" ? e.status : 1;
    const stderrStr =
      typeof e.stderr === "string"
        ? e.stderr
        : Buffer.isBuffer(e.stderr)
          ? e.stderr.toString("utf8")
          : e.message || "Unknown git cat-file --batch error";
    if (options.allowNonZero) {
      return result;
    }
    throw new SplitScopeError(
      "GIT_EXEC_FAILED",
      `git cat-file --batch failed (${exitCode}): ${stderrStr.trim()}`,
    );
  }

  let offset = 0;
  while (offset < stdout.length) {
    const newlineIdx = stdout.indexOf(0x0a, offset);
    if (newlineIdx === -1) {
      throw new SplitScopeError("GIT_EXEC_FAILED", "Truncated git cat-file --batch header.");
    }
    const header = stdout.subarray(offset, newlineIdx).toString("utf8");
    offset = newlineIdx + 1;

    const parts = header.split(" ");
    if (parts.length === 2 && parts[1] === "missing") {
      continue;
    }
    if (parts.length !== 3) {
      throw new SplitScopeError(
        "GIT_EXEC_FAILED",
        `Unexpected git cat-file --batch header: "${header}".`,
      );
    }

    const oid = parts[0] ?? "";
    const size = Number(parts[2]);
    if (!Number.isInteger(size) || size < 0 || offset + size > stdout.length) {
      throw new SplitScopeError(
        "GIT_EXEC_FAILED",
        `Invalid or truncated git cat-file --batch payload for ${oid}.`,
      );
    }

    const payload = Buffer.from(stdout.subarray(offset, offset + size));
    offset += size;
    if (offset >= stdout.length || stdout[offset] !== 0x0a) {
      throw new SplitScopeError(
        "GIT_EXEC_FAILED",
        `Missing trailing LF after git cat-file --batch payload for ${oid}.`,
      );
    }
    offset += 1;

    const key = requestedByLower.get(oid.toLowerCase()) ?? oid;
    result.set(key, payload);
  }

  return result;
}
