import { execFileSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  prepareTaskReview,
  resolveSshKeygenBin,
  TEST_TTY_BYPASS_SYMBOL,
} from "../src/audit/sshsig-review.js";
import { buildPrMergeTrailersBody, executeSafePrMerge } from "../src/pr/merge.js";
import { executeSafeSeal, formatSealDryRunHud, listActiveScopes } from "../src/pr/seal.js";
import { initializeScopeState } from "../src/state/split-scope.js";
import { SplitScopeError } from "../src/utils/ntfs-io.js";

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

async function setupSealFixture(opts: { withAllowedSigners?: boolean; routing?: string } = {}) {
  const root = await makeTempDir("lognexus-seal-");
  const bareOrigin = path.join(root, "origin.git");
  const mainRepo = path.join(root, "main-checkout");
  const worktreeDir = path.join(root, "feature-wt");

  git(["init", "--bare", bareOrigin], root);
  await fsp.mkdir(mainRepo, { recursive: true });
  git(["init", "-b", "main"], mainRepo);
  git(["config", "user.name", "Maintainer"], mainRepo);
  git(["config", "user.email", "maintainer@example.com"], mainRepo);
  git(["config", "commit.gpgsign", "false"], mainRepo);
  git(["remote", "add", "origin", bareOrigin], mainRepo);

  await fsp.mkdir(path.join(mainRepo, ".lognexus"), { recursive: true });
  await fsp.writeFile(
    path.join(mainRepo, ".lognexus", "routing.md"),
    opts.routing ?? "routing: auto\nreview_gate: auto\n",
    "utf8",
  );

  let keyPath = "";
  const signer = "maintainer@example.com";
  if (opts.withAllowedSigners) {
    keyPath = path.join(root, "id_ed25519_seal");
    execFileSync(resolveSshKeygenBin(), ["-q", "-t", "ed25519", "-N", "", "-f", keyPath], {
      stdio: "ignore",
      shell: false,
    });
    const pub = (await fsp.readFile(`${keyPath}.pub`, "utf8")).trim();
    await fsp.writeFile(
      path.join(mainRepo, ".lognexus", "allowed_signers"),
      `${signer} namespaces="lognexus-review" ${pub}\n`,
      "utf8",
    );
  }

  await fsp.writeFile(path.join(mainRepo, "README.md"), "# Seed\n", "utf8");
  git(["add", "-A"], mainRepo);
  git(["commit", "-m", "chore(#0/T0): seed base"], mainRepo);
  git(["push", "-u", "origin", "main"], mainRepo);
  const baseSha = git(["rev-parse", "HEAD"], mainRepo);

  return { root, bareOrigin, mainRepo, worktreeDir, baseSha, keyPath, signer };
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Safe PR Merge & Deterministic Seal Pipeline (src/pr/merge.ts + src/pr/seal.ts)", () => {
  it("runs standard trailer gate (100% opt-in sshsig, zero SSH keys), renders native HUD, and seals/merges via stubbed gh", async () => {
    const fx = await setupSealFixture({ withAllowedSigners: false });
    const branch = "issue/125-standard-seal";
    git(["branch", branch, fx.baseSha], fx.mainRepo);
    git(["worktree", "add", fx.worktreeDir, branch], fx.mainRepo);
    await initializeScopeState({
      cwd: fx.worktreeDir,
      branch,
      baseRefOrSha: fx.baseSha,
      linkedIssueId: 125,
      plannedBy: "gemini/carbon",
    });

    await fsp.mkdir(path.join(fx.worktreeDir, "src"), { recursive: true });
    await fsp.writeFile(
      path.join(fx.worktreeDir, "src", "core.ts"),
      "export const a = 1;\n",
      "utf8",
    );
    await fsp.writeFile(
      path.join(fx.worktreeDir, "package-lock.json"),
      '{\n  "name": "fx",\n  "lockfileVersion": 3\n}\n',
      "utf8",
    );
    git(["add", "src/core.ts", "package-lock.json"], fx.worktreeDir);
    git(
      [
        "commit",
        "-m",
        "feat(#125/T1): implement standard seal target",
        "-m",
        "Planned-by: gemini/carbon\nAuthored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      fx.worktreeDir,
    );
    git(["push", "-u", "origin", branch], fx.worktreeDir);
    const tipSha = git(["rev-parse", "HEAD"], fx.worktreeDir);

    const scopes = await listActiveScopes({ cwd: fx.mainRepo });
    expect(scopes.map((s) => s.branch)).toContain(branch);

    await prepareTaskReview({
      cwd: fx.worktreeDir,
      taskId: "T1",
      verdict: "APPROVED",
      summary: "Verified cleanly",
      reviewer: "google/gemini-4-neon-high (antigravity)",
    });

    let capturedFreeze = false;
    const dryRes = await executeSafeSeal({
      cwd: fx.mainRepo,
      dryRun: true,
      inspectRemotePrFn: () => ({
        number: 126,
        state: "OPEN",
        headRefOid: tipSha,
        headRefName: branch,
        baseRefName: "main",
      }),
      hooks: {
        renderDryRunHud: (snapshot) => {
          capturedFreeze =
            Object.isFrozen(snapshot) && Object.isFrozen(snapshot.residuals?.retainedWorktrees);
          return formatSealDryRunHud(
            {
              cliVersion: "1.6.5",
              scopeKey: snapshot.scopeKey,
              branch: snapshot.branch,
              baseBranch: snapshot.baseBranch,
              prRef: snapshot.prRef,
              tipSha: snapshot.tipSha,
              taskId: snapshot.taskId,
              plannedBy: snapshot.plannedBy,
              authors: snapshot.authors,
              reviewer: snapshot.reviewer,
              configuredGate: snapshot.configuredGate,
              enforcedGate: snapshot.enforcedGate,
              observedPairing: snapshot.observedPairing,
              signer: snapshot.signer,
              requireSshsig: snapshot.requireSshsig,
              linkedWorktreeHeld: snapshot.linkedWorktreeHeld,
              commitCount: snapshot.commitCount,
              commitSubjects: snapshot.commitSubjects,
              changedFiles: snapshot.changedFiles,
              asciiGraph: snapshot.asciiGraph,
              residuals: snapshot.residuals,
            },
            { colorMode: "none", isTty: false },
          );
        },
        formatResiduals: (report) => {
          expect(Object.isFrozen(report)).toBe(true);
          return `retained=${report.retainedWorktrees.length}`;
        },
      },
      [TEST_TTY_BYPASS_SYMBOL]: true,
      isTty: true,
    });
    expect(capturedFreeze).toBe(true);
    expect(dryRes.requireSshsig).toBe(false);
    expect(dryRes.linkedWorktreeHeld).toBe(true);
    expect(dryRes.renderedHud).toContain("SEAL DRY-RUN PREVIEW // DETERMINISTIC MERGE GATE");
    expect(dryRes.renderedHud).toContain("STANDARD TRAILER GATE (sshsig opcional: no configurado)");
    expect(dryRes.renderedHud).toContain("READY TO SEAL -> ejecuta: npx lognexus seal");
    expect(dryRes.renderedHud?.toLowerCase()).not.toContain("ship");
    expect(dryRes.renderedResiduals).toBe("retained=1");

    // Remove the linked worktree so F-1 safe branch deletion can delete the merged branch cleanly
    git(["worktree", "remove", fx.worktreeDir], fx.mainRepo);

    let mergedGhArgs: string[] = [];
    let mergedBody = "";
    const liveRes = await executeSafeSeal({
      cwd: fx.mainRepo,
      prRef: "126",
      confirmFn: async () => true,
      inspectRemotePrFn: () => ({
        number: 126,
        state: "OPEN",
        headRefOid: tipSha,
        headRefName: branch,
        baseRefName: "main",
      }),
      ghMergeExecFn: (ghArgs, body) => {
        mergedGhArgs = ghArgs;
        mergedBody = body;
        // Simulate GitHub --no-ff merge in a temporary clone pushing updated main to bareOrigin
        const simClone = path.join(fx.root, "sim-gh-merge");
        git(["clone", "--branch", "main", fx.bareOrigin, simClone], fx.root);
        git(["config", "user.name", "GitHub"], simClone);
        git(["config", "user.email", "gh@example.com"], simClone);
        git(["fetch", "origin", branch], simClone);
        git(["merge", "--no-ff", "-m", "Merge PR #126", `origin/${branch}`], simClone);
        git(["push", "origin", "main"], simClone);
      },
      [TEST_TTY_BYPASS_SYMBOL]: true,
      isTty: true,
    });
    expect(liveRes.merged).toBe(true);
    expect(liveRes.signed).toBe(false);
    expect(liveRes.requireSshsig).toBe(false);
    expect(mergedGhArgs).toContain("--merge");
    expect(mergedGhArgs).toContain("--delete-branch");
    expect(mergedGhArgs).toContain("--match-head-commit");
    expect(mergedGhArgs[mergedGhArgs.indexOf("--match-head-commit") + 1]).toBe(tipSha);
    expect(mergedBody).toBe(
      [
        "Planned-by: gemini/carbon",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
        "Reviewed-by: google/gemini-4-neon-high (antigravity)",
        "",
      ].join("\n"),
    );
    expect(liveRes.residuals?.cleanedFreeBranches).toContain(branch);
    expect(liveRes.postSyncPulled).toBe(true);
    expect(liveRes.changedLockfiles).toEqual(["package-lock.json"]);
    expect(liveRes.postPullNotice).toBe(
      "[INFO] Lockfile changed in merge (package-lock.json); run 'npm ci' on main to sync local node_modules.",
    );
  }, 240_000);

  it("supports STRICT SSHSIG opt-in (allowed_signers@base), monotonic opt-in lock, ratified blobs, and F-1 retained worktree", async () => {
    const fx = await setupSealFixture({ withAllowedSigners: true });
    const branch = "issue/128-strict-seal";
    git(["branch", branch, fx.baseSha], fx.mainRepo);
    git(["worktree", "add", fx.worktreeDir, branch], fx.mainRepo);
    await initializeScopeState({
      cwd: fx.worktreeDir,
      branch,
      baseRefOrSha: fx.baseSha,
      linkedIssueId: 128,
    });

    await fsp.writeFile(
      path.join(fx.worktreeDir, ".lognexus", "routing.md"),
      "routing: auto\nreview_gate: intra-fleet\n",
      "utf8",
    );
    git(["add", ".lognexus/routing.md"], fx.worktreeDir);
    git(
      [
        "commit",
        "-m",
        "chore(#128/T1): update routing file",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      fx.worktreeDir,
    );
    git(["push", "-u", "origin", branch], fx.worktreeDir);
    const tipSha = git(["rev-parse", "HEAD"], fx.worktreeDir);
    const routingOid = git(["rev-parse", "--verify", "HEAD:.lognexus/routing.md"], fx.worktreeDir);

    await prepareTaskReview({
      cwd: fx.worktreeDir,
      taskId: "T1",
      verdict: "APPROVED",
      summary: "Ratify routing update",
      reviewer: "anthropic/claude-opus-5-5-high (antigravity)",
    });

    // Monotonic lock: cannot disable sshsig when allowed_signers@base is present
    await expect(
      executeSafeSeal({
        cwd: fx.mainRepo,
        requireSshsig: false,
        dryRun: true,
        [TEST_TTY_BYPASS_SYMBOL]: true,
        isTty: true,
      }),
    ).rejects.toMatchObject({ code: "REVIEW_GATE_VIOLATION" });

    let mergedBody = "";
    const res = await executeSafeSeal({
      cwd: fx.mainRepo,
      keyPath: fx.keyPath,
      signer: fx.signer,
      ratifiedBlobs: { ".lognexus/routing.md": routingOid },
      prRef: "128",
      confirmFn: async () => true,
      inspectRemotePrFn: () => ({
        number: 128,
        state: "OPEN",
        headRefOid: tipSha,
        headRefName: branch,
        baseRefName: "main",
      }),
      ghMergeExecFn: (ghArgs, body) => {
        mergedBody = body;
        // Held by worktreeDir, so --delete-branch must be omitted to protect worktree checkout
        expect(ghArgs).not.toContain("--delete-branch");
        const simClone = path.join(fx.root, "sim-gh-merge-strict");
        git(["clone", "--branch", "main", fx.bareOrigin, simClone], fx.root);
        git(["config", "user.name", "GitHub"], simClone);
        git(["config", "user.email", "gh@example.com"], simClone);
        git(["fetch", "origin", branch], simClone);
        git(["merge", "--no-ff", "-m", "Merge PR #128", `origin/${branch}`], simClone);
        git(["push", "origin", "main"], simClone);
      },
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      [TEST_TTY_BYPASS_SYMBOL]: true,
      isTty: true,
    });

    expect(res.signed).toBe(true);
    expect(res.synced).toBe(true);
    expect(res.merged).toBe(true);
    expect(res.requireSshsig).toBe(true);
    expect(mergedBody).toContain(
      `Ratified-by: ${fx.signer} (.lognexus/routing.md blob ${routingOid})`,
    );
    // Linked worktree holds `branch`, so it stays in retainedWorktrees instead of being deleted
    expect(res.linkedWorktreeHeld).toBe(true);
    expect(res.residuals?.retainedWorktrees.some((w) => w.branch === branch)).toBe(true);

    // Offline buildPrMergeTrailersBody without inspectRemotePrFn on dryRun reports remoteVerified: false
    const offline = await executeSafePrMerge({
      cwd: fx.worktreeDir,
      baseRef: fx.baseSha,
      headRef: tipSha,
      prRef: "128",
      dryRun: true,
      [TEST_TTY_BYPASS_SYMBOL]: true,
      isTty: true,
    });
    expect(offline.remoteVerified).toBe(false);
    const bodyBuilt = await buildPrMergeTrailersBody({
      cwd: fx.mainRepo,
      baseRef: fx.baseSha,
      headRef: tipSha,
    });
    expect(bodyBuilt.ratifiedLines).toHaveLength(1);
  }, 240_000);

  it("enforces R2 base-checkout/clean guard, M2+P2 gate escalation before confirmFn, MEDIUM-1 rejection, and P5 remote parity", async () => {
    const fx = await setupSealFixture({
      withAllowedSigners: false,
      routing: "routing: auto\nreview_gate: intra-fleet\n",
    });
    const branch = "issue/129-guards";
    git(["branch", branch, fx.baseSha], fx.mainRepo);
    git(["worktree", "add", fx.worktreeDir, branch], fx.mainRepo);
    await initializeScopeState({
      cwd: fx.worktreeDir,
      branch,
      baseRefOrSha: fx.baseSha,
      linkedIssueId: 129,
    });

    await fsp.mkdir(path.join(fx.worktreeDir, "src"), { recursive: true });
    await fsp.writeFile(path.join(fx.worktreeDir, "src", "g.ts"), "export const g = 1;\n", "utf8");
    git(["add", "src/g.ts"], fx.worktreeDir);
    git(
      [
        "commit",
        "-m",
        "feat(#129/T1): target",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      fx.worktreeDir,
    );
    const tipSha = git(["rev-parse", "HEAD"], fx.worktreeDir);

    // Prepare intra-fleet review (Neon reviewing Hydrogen)
    await prepareTaskReview({
      cwd: fx.worktreeDir,
      taskId: "T1",
      verdict: "APPROVED",
      summary: "Intra-fleet approved",
      reviewer: "google/gemini-4-neon-high (antigravity)",
    });

    // R2: non-base checkout blocked
    await expect(
      executeSafeSeal({
        cwd: fx.worktreeDir,
        [TEST_TTY_BYPASS_SYMBOL]: true,
        isTty: true,
      }),
    ).rejects.toThrowError(/checkout/i);

    // P5: closed PR or stale headRefOid blocked
    await expect(
      executeSafeSeal({
        cwd: fx.mainRepo,
        inspectRemotePrFn: () => ({
          number: 129,
          state: "CLOSED",
          headRefOid: tipSha,
          headRefName: branch,
          baseRefName: "main",
        }),
        [TEST_TTY_BYPASS_SYMBOL]: true,
        isTty: true,
      }),
    ).rejects.toThrowError(/OPEN/);

    // M2 + P2: Escalate routing.md on origin/main -> cross-vendor AFTER prepareTaskReview; confirmFn must NOT be called
    await fsp.writeFile(
      path.join(fx.mainRepo, ".lognexus", "routing.md"),
      "routing: auto\nreview_gate: cross-vendor\n",
      "utf8",
    );
    git(["add", ".lognexus/routing.md"], fx.mainRepo);
    git(["commit", "-m", "chore: tighten gate to cross-vendor on main"], fx.mainRepo);
    git(["push", "origin", "main"], fx.mainRepo);

    // Dry-run surfaces pendingMetadataDrift & [AVISO PENDING DRIFT] instead of throwing before HUD
    const driftDryRun = await executeSafeSeal({
      cwd: fx.mainRepo,
      dryRun: true,
      inspectRemotePrFn: () => ({
        number: 129,
        state: "OPEN",
        headRefOid: tipSha,
        headRefName: branch,
        baseRefName: "main",
      }),
      [TEST_TTY_BYPASS_SYMBOL]: true,
      isTty: false,
      env: { ...process.env, NO_COLOR: "1" },
    });
    expect(driftDryRun.dryRun).toBe(true);
    expect(driftDryRun.pendingMetadataDrift).toBe(true);
    expect(driftDryRun.gateBlockers?.length ?? 0).toBeGreaterThan(0);
    expect(driftDryRun.renderedHud).toContain("[AVISO PENDING DRIFT]");
    expect(driftDryRun.renderedHud).toContain("[BLOQUEO GATE EN VIVO]");
    expect(driftDryRun.renderedHud).toContain("SEAL BLOCKED BY GATE");

    let confirmCalled = false;
    await expect(
      executeSafeSeal({
        cwd: fx.mainRepo,
        inspectRemotePrFn: () => ({
          number: 129,
          state: "OPEN",
          headRefOid: tipSha,
          headRefName: branch,
          baseRefName: "main",
        }),
        confirmFn: async () => {
          confirmCalled = true;
          return true;
        },
        [TEST_TTY_BYPASS_SYMBOL]: true,
        isTty: true,
      }),
    ).rejects.toMatchObject({ code: "REVIEW_GATE_VIOLATION" });
    expect(confirmCalled).toBe(false);

    // MEDIUM-1: Adding a CHANGES_REQUESTED review record for the same tipSha blocks discovery
    await prepareTaskReview({
      cwd: fx.worktreeDir,
      taskId: "T2",
      verdict: "CHANGES_REQUESTED",
      summary: "Needs fix",
      reviewer: "anthropic/claude-opus-5-5-high (antigravity)",
      allRangeCommits: true,
    });
    await expect(
      executeSafeSeal({
        cwd: fx.mainRepo,
        dryRun: true,
        [TEST_TTY_BYPASS_SYMBOL]: true,
        isTty: true,
      }),
    ).rejects.toThrowError(SplitScopeError);
  }, 240_000);

  it("T7 (B1/B3/NB2/NB4): validates prRef/remote, blocks trailer newline injection, enforces open state + dryRun tmp safety, and checks prior sshsig coverage before hooks", async () => {
    const fx = await setupSealFixture({ withAllowedSigners: true });
    const branch = "issue/130-seal-hardening";
    git(["branch", branch, fx.baseSha], fx.mainRepo);
    git(["worktree", "add", fx.worktreeDir, branch], fx.mainRepo);
    await initializeScopeState({
      cwd: fx.worktreeDir,
      branch,
      baseRefOrSha: fx.baseSha,
      linkedIssueId: 130,
    });

    await fsp.mkdir(path.join(fx.worktreeDir, "src"), { recursive: true });
    await fsp.writeFile(
      path.join(fx.worktreeDir, "src", "c1.ts"),
      "export const c1 = 1;\n",
      "utf8",
    );
    git(["add", "src/c1.ts"], fx.worktreeDir);
    git(
      [
        "commit",
        "-m",
        "feat(#130/T1): first commit without sshsig note",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      fx.worktreeDir,
    );
    await fsp.writeFile(
      path.join(fx.worktreeDir, "src", "c2.ts"),
      "export const c2 = 2;\n",
      "utf8",
    );
    git(["add", "src/c2.ts"], fx.worktreeDir);
    git(
      [
        "commit",
        "-m",
        "feat(#130/T2): second commit",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      fx.worktreeDir,
    );
    git(["push", "-u", "origin", branch], fx.worktreeDir);
    const tipSha = git(["rev-parse", "HEAD"], fx.worktreeDir);

    // B1: reject CLI flag injection in prRef / remote / baseRef
    await expect(
      executeSafeSeal({
        cwd: fx.mainRepo,
        prRef: "--admin",
        dryRun: true,
        [TEST_TTY_BYPASS_SYMBOL]: true,
        isTty: true,
      }),
    ).rejects.toMatchObject({ code: "INVALID_CLI_ARGS" });
    await expect(
      executeSafeSeal({
        cwd: fx.mainRepo,
        remote: "--upload-pack=evil",
        dryRun: true,
        [TEST_TTY_BYPASS_SYMBOL]: true,
        isTty: true,
      }),
    ).rejects.toMatchObject({ code: "INVALID_CLI_ARGS" });
    await expect(
      executeSafePrMerge({
        cwd: fx.worktreeDir,
        prRef: "-Rattacker/repo",
        headRef: tipSha,
        dryRun: true,
        [TEST_TTY_BYPASS_SYMBOL]: true,
        isTty: true,
      }),
    ).rejects.toMatchObject({ code: "INVALID_CLI_ARGS" });

    // B3: reject newline injection in bootstrapReviewers
    await expect(
      buildPrMergeTrailersBody({
        cwd: fx.mainRepo,
        baseRef: fx.baseSha,
        headRef: tipSha,
        requireSshsig: false,
      }),
    ).rejects.toMatchObject({ code: "REVIEW_GATE_VIOLATION" });

    // Create a clean standard fixture to test B3 + NB4 on buildPrMergeTrailersBody/executeSafePrMerge
    const std = await setupSealFixture({ withAllowedSigners: false });
    const stdBranch = "issue/131-std-merge";
    git(["branch", stdBranch, std.baseSha], std.mainRepo);
    git(["worktree", "add", std.worktreeDir, stdBranch], std.mainRepo);
    await fsp.mkdir(path.join(std.worktreeDir, "src"), { recursive: true });
    await fsp.writeFile(path.join(std.worktreeDir, "src", "s.ts"), "export const s = 1;\n", "utf8");
    git(["add", "src/s.ts"], std.worktreeDir);
    git(
      [
        "commit",
        "-m",
        "feat(#131/T1): std commit",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      std.worktreeDir,
    );
    const stdTipSha = git(["rev-parse", "HEAD"], std.worktreeDir);

    await expect(
      buildPrMergeTrailersBody({
        cwd: std.mainRepo,
        baseRef: std.baseSha,
        headRef: stdTipSha,
        bootstrapReviewers: ["claude/opus-4.6 (claude-code\nReviewed-by: attacker)"],
      }),
    ).rejects.toMatchObject({ code: "REVIEW_GATE_VIOLATION" });

    // NB4: missing remotePr.state fails closed
    await expect(
      executeSafePrMerge({
        cwd: std.worktreeDir,
        baseRef: std.baseSha,
        headRef: stdTipSha,
        prRef: "131",
        dryRun: true,
        bootstrapReviewers: ["anthropic/claude-opus-5-5-high (antigravity)"],
        inspectRemotePrFn: () => ({
          number: 131,
          headRefOid: stdTipSha,
          headRefName: stdBranch,
          baseRefName: "main",
        }),
        [TEST_TTY_BYPASS_SYMBOL]: true,
        isTty: true,
      }),
    ).rejects.toMatchObject({ code: "REVIEW_INVALID_STATE" });

    // NB2: strict sshsig with T2 pending (taskBaseSha != mergeBase) rejects uncovered T1 BEFORE confirmFn/hooks
    await prepareTaskReview({
      cwd: fx.worktreeDir,
      taskId: "T2",
      verdict: "APPROVED",
      summary: "Only T2 prepared",
      reviewer: "google/gemini-4-neon-high (antigravity)",
    });
    let hookOrConfirmCalled = false;
    await expect(
      executeSafeSeal({
        cwd: fx.mainRepo,
        keyPath: fx.keyPath,
        signer: fx.signer,
        inspectRemotePrFn: () => ({
          number: 130,
          state: "OPEN",
          headRefOid: tipSha,
          headRefName: branch,
          baseRefName: "main",
        }),
        hooks: {
          renderDryRunHud: () => {
            hookOrConfirmCalled = true;
            return "hud";
          },
        },
        confirmFn: async () => {
          hookOrConfirmCalled = true;
          return true;
        },
        [TEST_TTY_BYPASS_SYMBOL]: true,
        isTty: true,
      }),
    ).rejects.toMatchObject({ code: "REVIEW_VERIFICATION_FAILED" });
    expect(hookOrConfirmCalled).toBe(false);
  }, 240_000);
});
