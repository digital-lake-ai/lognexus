import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SplitScopeError } from "../utils/ntfs-io.js";

export interface GitExecOptions {
  cwd?: string;
  allowNonZero?: boolean;
  trimOutput?: boolean;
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

/** Returns a verified empty user-owned directory for `core.hooksPath` (never `NUL` or `/dev/null`). */
export function getSafeNullHooksPath(): string {
  const emptyHooksDir =
    process.platform === "win32"
      ? path.join(process.env.LOCALAPPDATA || os.tmpdir(), "lognexus", "empty-hooks")
      : path.join(
          process.env.XDG_RUNTIME_DIR || os.tmpdir(),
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

/** Runs Git hermetically with optional locks, hooksPath, fsmonitor, and replace-objects neutralized. */
export function execGitSafe(
  args: string[],
  options: GitExecOptions = {},
): { exitCode: number; stdout: string; stderr: string } {
  const cwd = options.cwd ?? process.cwd();
  const fullArgs = [
    "--no-optional-locks",
    "-c",
    `core.hooksPath=${getSafeNullHooksPath()}`,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "gc.auto=0",
    "-c",
    "maintenance.auto=false",
    ...args,
  ];
  const safeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_EDITOR: "true",
    GCM_INTERACTIVE: "never",
  };

  try {
    const rawOut = execFileSync("git", fullArgs, {
      cwd,
      env: safeEnv,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      shell: false,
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
