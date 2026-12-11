import { execFileSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendCanonicalNote, LOGNEXUS_NOTES_REF } from "../src/notes/ndjson-notes.js";
import {
  evaluateCleanCycleForStar,
  LOGNEXUS_GITHUB_URL,
  maybePromptGitHubStar,
  readUserPrefs,
  STAR_SNOOZE_CLEAN_CYCLES,
  STAR_SNOOZE_COOLDOWN_MS,
} from "../src/ui/star-prompt.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
  }).trim();
}

async function commitGovernedBranch(
  repo: string,
  options: {
    branch: string;
    issueId: number;
    filePrefix: string;
    commits: ReadonlyArray<{ message: string; author: string; withNote: boolean }>;
    mergeIntoMain?: boolean;
  },
) {
  git(["checkout", "-b", options.branch], repo);
  let idx = 0;
  for (const spec of options.commits) {
    idx += 1;
    const relFile = `${options.filePrefix}-${idx}.ts`;
    await fsp.writeFile(path.join(repo, relFile), `export const v${idx} = ${idx};\n`, "utf8");
    git(["add", relFile], repo);
    git(["commit", "-m", spec.message, "-m", `Authored-by: ${spec.author}`], repo);
    if (spec.withNote) {
      const sha = git(["rev-parse", "HEAD"], repo);
      await appendCanonicalNote(
        repo,
        sha,
        {
          schemaVersion: "1.0.0",
          issue: { id: options.issueId },
          subtask: {
            id: `T${idx}`,
            tier: "tier-2",
            contract: {
              allowedFiles: [relFile],
              forbiddenFiles: [],
              decisionBudget: "narrow",
            },
          },
          author: spec.author,
        },
        LOGNEXUS_NOTES_REF,
      );
    }
  }
  const tipSha = git(["rev-parse", "HEAD"], repo);
  if (options.mergeIntoMain) {
    git(["checkout", "main"], repo);
    git(["merge", "--no-ff", "-m", `Merge ${options.branch}`, options.branch], repo);
  }
  return tipSha;
}

async function createGovernedRepo(options: {
  branch: string;
  commits: ReadonlyArray<{ message: string; author: string; withNote: boolean }>;
  mergeIntoMain?: boolean;
}) {
  const root = await makeTempDir("lognexus-star-");
  const repo = path.join(root, "repo");
  await fsp.mkdir(path.join(repo, ".lognexus"), { recursive: true });
  git(["init", "-b", "main"], repo);
  git(["config", "user.name", "Tester"], repo);
  git(["config", "user.email", "tester@example.com"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  await fsp.writeFile(
    path.join(repo, ".lognexus", "routing.md"),
    "routing: auto\nreview_gate: intra-fleet\n",
    "utf8",
  );
  await fsp.writeFile(path.join(repo, "README.md"), "# Base\n", "utf8");
  git(["add", "-A"], repo);
  git(["commit", "-m", "chore(#0/T0): base"], repo);

  const tipSha = await commitGovernedBranch(repo, {
    branch: options.branch,
    issueId: 10,
    filePrefix: "src-file",
    commits: options.commits,
    mergeIntoMain: options.mergeIntoMain,
  });
  return { root, repo, tipSha };
}

async function addMergedCycleBranch(repo: string, id: number) {
  git(["checkout", "main"], repo);
  const tipSha = await commitGovernedBranch(repo, {
    branch: `issue/${id}-cycle`,
    issueId: id,
    filePrefix: `src-cycle-${id}`,
    commits: [
      {
        message: `feat(#${id}/T1): part 1`,
        author: "google/gemini-4-hydrogen-high (antigravity)",
        withNote: true,
      },
      {
        message: `feat(#${id}/T2): part 2`,
        author: "google/gemini-4-hydrogen-high (antigravity)",
        withNote: true,
      },
    ],
    mergeIntoMain: true,
  });
  return { repo, tipSha };
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Earned Clean-Cycle GitHub Star Prompt (src/ui/star-prompt.ts)", () => {
  it("defers when cycle is dirty (mid-plan fix rework, missing note, < 2 commits, or CHANGES_REQUESTED)", async () => {
    const prefsDir = await makeTempDir("lognexus-prefs-");
    const prefsPath = path.join(prefsDir, "user-prefs.json");
    const env = { ...process.env, LOGNEXUS_USER_PREFS_PATH: prefsPath };

    const reworkRepo = await createGovernedRepo({
      branch: "issue/10-dirty",
      commits: [
        {
          message: "feat(#10/T1): initial work",
          author: "google/gemini-4-hydrogen-high (antigravity)",
          withNote: true,
        },
        {
          message: "fix(#10/T2): mid-plan corrective fix",
          author: "google/gemini-4-hydrogen-high (antigravity)",
          withNote: true,
        },
      ],
      mergeIntoMain: true,
    });
    let asked = false;
    const dirtyRes = await maybePromptGitHubStar({
      cwd: reworkRepo.repo,
      baseRef: "main",
      tipSha: reworkRepo.tipSha,
      branch: "issue/10-dirty",
      env,
      stdinIsTTY: true,
      stdoutIsTTY: true,
      stderrIsTTY: true,
      _testBypassEnv: true,
      askFn: async () => {
        asked = true;
        return "n";
      },
    });
    expect(dirtyRes.action).toBe("not-clean");
    expect(dirtyRes.reason).toContain("rework");
    expect(asked).toBe(false);

    const singleRepo = await createGovernedRepo({
      branch: "issue/11-single",
      commits: [
        {
          message: "feat(#11/T1): only one task",
          author: "google/gemini-4-hydrogen-high (antigravity)",
          withNote: true,
        },
      ],
    });
    const singleEval = await evaluateCleanCycleForStar({
      cwd: singleRepo.repo,
      baseRef: "main",
      tipSha: singleRepo.tipSha,
      branch: "issue/11-single",
    });
    expect(singleEval.clean).toBe(false);

    const missingNoteRepo = await createGovernedRepo({
      branch: "issue/12-nonote",
      commits: [
        {
          message: "feat(#12/T1): first",
          author: "google/gemini-4-hydrogen-high (antigravity)",
          withNote: true,
        },
        {
          message: "feat(#12/T2): second without note",
          author: "google/gemini-4-hydrogen-high (antigravity)",
          withNote: false,
        },
      ],
    });
    const noteEval = await evaluateCleanCycleForStar({
      cwd: missingNoteRepo.repo,
      baseRef: "main",
      tipSha: missingNoteRepo.tipSha,
      branch: "issue/12-nonote",
    });
    expect(noteEval.clean).toBe(false);

    const rejectedEval = await evaluateCleanCycleForStar({
      cwd: missingNoteRepo.repo,
      baseRef: "main",
      tipSha: missingNoteRepo.tipSha,
      branch: "issue/12-nonote",
      rejectedTasks: ["T1"],
    });
    expect(rejectedEval.clean).toBe(false);
  }, 180_000);

  it("blocks unconditionally in CI, agent env, DO_NOT_TRACK, LOGNEXUS_NO_PROMPT, or non-TTY", async () => {
    const prefsDir = await makeTempDir("lognexus-prefs-guards-");
    const prefsPath = path.join(prefsDir, "user-prefs.json");
    const cleanRepo = await createGovernedRepo({
      branch: "issue/20-clean",
      commits: [
        {
          message: "feat(#20/T1): first",
          author: "google/gemini-4-hydrogen-high (antigravity)",
          withNote: true,
        },
        {
          message: "docs(#20/T2): second",
          author: "google/gemini-4-hydrogen-high (antigravity)",
          withNote: true,
        },
      ],
      mergeIntoMain: true,
    });

    for (const blockedEnv of [
      { LOGNEXUS_USER_PREFS_PATH: prefsPath, CI: "true" },
      { LOGNEXUS_USER_PREFS_PATH: prefsPath, ANTIGRAVITY_CLI: "1" },
      { LOGNEXUS_USER_PREFS_PATH: prefsPath, DO_NOT_TRACK: "1" },
      { LOGNEXUS_USER_PREFS_PATH: prefsPath, LOGNEXUS_NO_PROMPT: "1" },
    ]) {
      const res = await maybePromptGitHubStar({
        cwd: cleanRepo.repo,
        baseRef: "main",
        tipSha: cleanRepo.tipSha,
        branch: "issue/20-clean",
        env: blockedEnv,
        stdinIsTTY: true,
        stdoutIsTTY: true,
        stderrIsTTY: true,
      });
      expect(res.action).toBe("skipped");
    }

    const nonTtyRes = await maybePromptGitHubStar({
      cwd: cleanRepo.repo,
      baseRef: "main",
      tipSha: cleanRepo.tipSha,
      branch: "issue/20-clean",
      env: { LOGNEXUS_USER_PREFS_PATH: prefsPath },
      stdinIsTTY: false,
      stdoutIsTTY: true,
      stderrIsTTY: true,
      _testBypassEnv: true,
    });
    expect(nonTtyRes.action).toBe("skipped");
  }, 180_000);

  it("handles dismiss [n], permanent Zero-PII persistence across repos, and anti-loop tip digest", async () => {
    const prefsDir = await makeTempDir("lognexus-prefs-dismiss-");
    const prefsPath = path.join(prefsDir, "user-prefs.json");
    const env = { LOGNEXUS_USER_PREFS_PATH: prefsPath };

    const repoA = await createGovernedRepo({
      branch: "issue/30-repo-a",
      commits: [
        {
          message: "feat(#30/T1): alpha",
          author: "google/gemini-4-hydrogen-high (antigravity)",
          withNote: true,
        },
        {
          message: "test(#30/T2): tests",
          author: "google/gemini-4-hydrogen-high (antigravity)",
          withNote: true,
        },
      ],
      mergeIntoMain: true,
    });
    const stderrChunks: string[] = [];
    const res1 = await maybePromptGitHubStar({
      cwd: repoA.repo,
      baseRef: "main",
      tipSha: repoA.tipSha,
      branch: "issue/30-repo-a",
      env,
      stdinIsTTY: true,
      stdoutIsTTY: true,
      stderrIsTTY: true,
      _testBypassEnv: true,
      writeStderrFn: (chunk) => stderrChunks.push(chunk),
      askFn: async () => "n",
    });
    expect(res1.action).toBe("dismissed");
    expect(stderrChunks.join("")).toContain("Este mensaje no se volverá a mostrar.");

    const rawPrefs = await fsp.readFile(prefsPath, "utf8");
    expect(rawPrefs).not.toContain(repoA.repo);
    expect(rawPrefs).not.toContain("issue/30-repo-a");
    expect(rawPrefs).not.toContain(repoA.tipSha);

    const repoB = await createGovernedRepo({
      branch: "issue/31-repo-b",
      commits: [
        {
          message: "feat(#31/T1): beta",
          author: "google/gemini-4-hydrogen-high (antigravity)",
          withNote: true,
        },
        {
          message: "docs(#31/T2): docs",
          author: "google/gemini-4-hydrogen-high (antigravity)",
          withNote: true,
        },
      ],
      mergeIntoMain: true,
    });
    const res2 = await maybePromptGitHubStar({
      cwd: repoB.repo,
      baseRef: "main",
      tipSha: repoB.tipSha,
      branch: "issue/31-repo-b",
      env,
      stdinIsTTY: true,
      stdoutIsTTY: true,
      stderrIsTTY: true,
      _testBypassEnv: true,
      askFn: async () => {
        throw new Error("Should never prompt again after dismiss");
      },
    });
    expect(res2.action).toBe("already-settled");
  }, 180_000);

  it("handles snooze [Enter] cooldown across cycles, auto-dismisses after max prompts, and opens URL on [o]", async () => {
    const prefsDir = await makeTempDir("lognexus-prefs-snooze-");
    const snoozePrefsPath = path.join(prefsDir, "snooze-prefs.json");
    const starPrefsPath = path.join(prefsDir, "star-prefs.json");
    const makeClean = async (id: number) =>
      createGovernedRepo({
        branch: `issue/${id}-cycle`,
        commits: [
          {
            message: `feat(#${id}/T1): part 1`,
            author: "google/gemini-4-hydrogen-high (antigravity)",
            withNote: true,
          },
          {
            message: `feat(#${id}/T2): part 2`,
            author: "google/gemini-4-hydrogen-high (antigravity)",
            withNote: true,
          },
        ],
        mergeIntoMain: true,
      });

    const c1 = await makeClean(41);
    const t0 = 1_800_000_000_000;
    const snoozeRes1 = await maybePromptGitHubStar({
      cwd: c1.repo,
      baseRef: "main",
      tipSha: c1.tipSha,
      branch: "issue/41-cycle",
      env: { LOGNEXUS_USER_PREFS_PATH: snoozePrefsPath },
      stdinIsTTY: true,
      stdoutIsTTY: true,
      stderrIsTTY: true,
      nowMs: t0,
      _testBypassEnv: true,
      writeStderrFn: () => undefined,
      askFn: async () => "",
    });
    expect(snoozeRes1.action).toBe("snoozed");

    // Re-evaluating same tipSha triggers anti-loop without decrementing snooze
    const replay = await maybePromptGitHubStar({
      cwd: c1.repo,
      baseRef: "main",
      tipSha: c1.tipSha,
      branch: "issue/41-cycle",
      env: { LOGNEXUS_USER_PREFS_PATH: snoozePrefsPath },
      stdinIsTTY: true,
      stdoutIsTTY: true,
      stderrIsTTY: true,
      nowMs: t0 + 1000,
      _testBypassEnv: true,
    });
    expect(replay.action).toBe("already-evaluated");

    // Next 2 clean cycles stay suppressed during 3-cycle + 14-day snooze
    for (let k = 0; k < STAR_SNOOZE_CLEAN_CYCLES - 1; k += 1) {
      const ck = await addMergedCycleBranch(c1.repo, 42 + k);
      const resK = await maybePromptGitHubStar({
        cwd: ck.repo,
        baseRef: "main",
        tipSha: ck.tipSha,
        branch: `issue/${42 + k}-cycle`,
        env: { LOGNEXUS_USER_PREFS_PATH: snoozePrefsPath },
        stdinIsTTY: true,
        stdoutIsTTY: true,
        stderrIsTTY: true,
        nowMs: t0 + (k + 1) * 86_400_000,
        _testBypassEnv: true,
      });
      expect(resK.action).toBe("snoozed-cooldown");
    }

    // 3rd clean cycle AFTER 14-day cooldown triggers 2nd prompt; timeout -> auto-dismissed (max prompts = 2)
    const c4 = await addMergedCycleBranch(c1.repo, 45);
    const res4 = await maybePromptGitHubStar({
      cwd: c4.repo,
      baseRef: "main",
      tipSha: c4.tipSha,
      branch: "issue/45-cycle",
      env: { LOGNEXUS_USER_PREFS_PATH: snoozePrefsPath },
      stdinIsTTY: true,
      stdoutIsTTY: true,
      stderrIsTTY: true,
      nowMs: t0 + STAR_SNOOZE_COOLDOWN_MS + 10_000,
      _testBypassEnv: true,
      writeStderrFn: () => undefined,
      askFn: async () => null,
    });
    expect(res4.action).toBe("snoozed");
    const prefsAfter2 = await readUserPrefs({ LOGNEXUS_USER_PREFS_PATH: snoozePrefsPath });
    expect(prefsAfter2.starPrompt.status).toBe("dismissed");

    // [o] Opens URL and sets starred
    let openedUrl = "";
    const starRes = await maybePromptGitHubStar({
      cwd: c1.repo,
      baseRef: "main",
      tipSha: c1.tipSha,
      branch: "issue/41-cycle",
      env: { LOGNEXUS_USER_PREFS_PATH: starPrefsPath },
      stdinIsTTY: true,
      stdoutIsTTY: true,
      stderrIsTTY: true,
      _testBypassEnv: true,
      writeStderrFn: () => undefined,
      openUrlFn: (url) => {
        openedUrl = url;
      },
      askFn: async () => "o",
    });
    expect(starRes.action).toBe("starred");
    expect(openedUrl).toBe(LOGNEXUS_GITHUB_URL);
  }, 180_000);
});
