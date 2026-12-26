import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareTaskReview, TEST_TTY_BYPASS_SYMBOL } from "../src/audit/sshsig-review.js";
import { attachNote } from "../src/notes/notes.js";
import { buildPrMergeTrailersBody, executeSafePrMerge } from "../src/pr/merge.js";
import {
  discoverSealCandidate,
  executeSafeSeal,
  formatSealDryRunHud,
  listActiveScopes,
} from "../src/pr/seal.js";
import { initializeScopeState, resolveGitWorkspace } from "../src/state/split-scope.js";
import { enableTelemetry, loadTelemetry } from "../src/telemetry/collector.js";
import { SplitScopeError } from "../src/utils/ntfs-io.js";
import {
  cleanupFixtureDirs,
  createGitFixture,
  getCachedEd25519Keypair,
  makeTempDir,
  writeRepoIdentity,
} from "./helpers/git-fixture.js";

const { git, initRepo } = createGitFixture({
  name: "Maintainer",
  email: "maintainer@example.com",
});
const GITHUB_IDENTITY = { name: "GitHub", email: "gh@example.com" };
const { git: ghGit } = createGitFixture(GITHUB_IDENTITY);

async function setupSealFixture(opts: { withAllowedSigners?: boolean; routing?: string } = {}) {
  const root = await makeTempDir("lognexus-seal-");
  const bareOrigin = path.join(root, "origin.git");
  const mainRepo = path.join(root, "main-checkout");
  const worktreeDir = path.join(root, "feature-wt");

  initRepo(bareOrigin, { bare: true });
  initRepo(mainRepo);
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
    const cached = getCachedEd25519Keypair();
    keyPath = cached.keyPath;
    const pub = cached.publicKey;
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

afterEach(cleanupFixtureDirs);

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
        ghGit(["clone", "--branch", "main", fx.bareOrigin, simClone], fx.root);
        writeRepoIdentity(simClone, GITHUB_IDENTITY);
        ghGit(["fetch", "origin", branch], simClone);
        ghGit(["merge", "--no-ff", "-m", "Merge PR #126", `origin/${branch}`], simClone);
        ghGit(["push", "origin", "main"], simClone);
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
        ghGit(["clone", "--branch", "main", fx.bareOrigin, simClone], fx.root);
        writeRepoIdentity(simClone, GITHUB_IDENTITY);
        ghGit(["fetch", "origin", branch], simClone);
        ghGit(["merge", "--no-ff", "-m", "Merge PR #128", `origin/${branch}`], simClone);
        ghGit(["push", "origin", "main"], simClone);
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

  it("requires explicit --scope in discoverSealCandidate when >= 2 live unmerged scopes exist, while filtering merged scopes", async () => {
    const fx = await setupSealFixture({ withAllowedSigners: false });
    const branchA = "issue/140-seal-a";
    const branchB = "issue/141-seal-b";
    const wtB = `${fx.worktreeDir}-b`;

    git(["branch", branchA, fx.baseSha], fx.mainRepo);
    git(["worktree", "add", fx.worktreeDir, branchA], fx.mainRepo);
    await initializeScopeState({
      cwd: fx.worktreeDir,
      branch: branchA,
      baseRefOrSha: fx.baseSha,
    });
    await fsp.mkdir(path.join(fx.worktreeDir, "src"), { recursive: true });
    await fsp.writeFile(path.join(fx.worktreeDir, "src", "a.ts"), "export const a = 1;\n", "utf8");
    git(["add", "src/a.ts"], fx.worktreeDir);
    git(
      [
        "commit",
        "-m",
        "feat(#140/T1): scope A commit",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      fx.worktreeDir,
    );
    await prepareTaskReview({
      cwd: fx.worktreeDir,
      taskId: "T1",
      verdict: "APPROVED",
      summary: "Approved A",
      reviewer: "anthropic/claude-opus-4-6 (claude-code)",
    });

    // Scope B is live & unmerged with NO pending review yet
    git(["branch", branchB, fx.baseSha], fx.mainRepo);
    git(["worktree", "add", wtB, branchB], fx.mainRepo);
    await initializeScopeState({
      cwd: wtB,
      branch: branchB,
      baseRefOrSha: fx.baseSha,
    });
    await fsp.mkdir(path.join(wtB, "src"), { recursive: true });
    await fsp.writeFile(path.join(wtB, "src", "b.ts"), "export const b = 1;\n", "utf8");
    git(["add", "src/b.ts"], wtB);
    git(
      [
        "commit",
        "-m",
        "feat(#141/T1): scope B commit",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      wtB,
    );

    const ws = resolveGitWorkspace(fx.mainRepo);

    // Omitting explicitScope must throw INVALID_SCOPE_KEY listing both scopes, branches, and review statuses
    let capturedErr: unknown;
    try {
      await discoverSealCandidate(ws, undefined, "main");
    } catch (err) {
      capturedErr = err;
    }
    expect(capturedErr).toBeInstanceOf(SplitScopeError);
    expect((capturedErr as SplitScopeError).code).toBe("INVALID_SCOPE_KEY");
    const msg = (capturedErr as SplitScopeError).message;
    expect(msg).toContain("issue__140-seal-a");
    expect(msg).toContain(branchA);
    expect(msg).toContain("APPROVED");
    expect(msg).toContain("issue__141-seal-b");
    expect(msg).toContain(branchB);
    expect(msg).toContain("NONE");

    // Passing explicitScope disambiguates cleanly
    const explicit = await discoverSealCandidate(ws, "issue__140-seal-a", "main");
    expect(explicit.scopeKey).toBe("issue__140-seal-a");

    // Merging scope B into main filters it out so auto-discovery selects scope A
    git(["merge", "--no-ff", "-m", "Merge PR #141", branchB], fx.mainRepo);
    const autoAfterMerge = await discoverSealCandidate(ws, undefined, "main");
    expect(autoAfterMerge.scopeKey).toBe("issue__140-seal-a");
  }, 120_000);

  it("omits --delete-branch and deletes remote branch via git push --delete when branch is held by another worktree", async () => {
    const fx = await setupSealFixture({ withAllowedSigners: false });
    const branch = "issue/142-held-merge";
    git(["branch", branch, fx.baseSha], fx.mainRepo);
    git(["worktree", "add", fx.worktreeDir, branch], fx.mainRepo);

    await fsp.mkdir(path.join(fx.worktreeDir, "src"), { recursive: true });
    await fsp.writeFile(
      path.join(fx.worktreeDir, "src", "held.ts"),
      "export const held = true;\n",
      "utf8",
    );
    git(["add", "src/held.ts"], fx.worktreeDir);
    git(
      [
        "commit",
        "-m",
        "feat(#142/T1): held branch commit",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      fx.worktreeDir,
    );
    git(["push", "-u", "origin", branch], fx.worktreeDir);
    const tipSha = git(["rev-parse", "HEAD"], fx.worktreeDir);

    // Dry-run from mainRepo while branch is held by fx.worktreeDir omits --delete-branch
    const dryHeld = await executeSafePrMerge({
      cwd: fx.mainRepo,
      prRef: "142",
      baseRef: "main",
      headRef: branch,
      dryRun: true,
      bootstrapReviewers: ["anthropic/claude-opus-4-6 (claude-code)"],
      [TEST_TTY_BYPASS_SYMBOL]: true,
      isTty: true,
    });
    expect(dryHeld.ghArgs).not.toContain("--delete-branch");

    // Dry-run from inside fx.worktreeDir (not held by *another* worktree) retains --delete-branch
    const drySelf = await executeSafePrMerge({
      cwd: fx.worktreeDir,
      prRef: "142",
      baseRef: "main",
      dryRun: true,
      bootstrapReviewers: ["anthropic/claude-opus-4-6 (claude-code)"],
      [TEST_TTY_BYPASS_SYMBOL]: true,
      isTty: true,
    });
    expect(drySelf.ghArgs).toContain("--delete-branch");

    // Live run from mainRepo omits --delete-branch and deletes remote branch via git push origin --delete
    let recordedArgs: string[] = [];
    const liveHeld = await executeSafePrMerge({
      cwd: fx.mainRepo,
      prRef: "142",
      baseRef: "main",
      headRef: tipSha,
      bootstrapReviewers: ["anthropic/claude-opus-4-6 (claude-code)"],
      inspectRemotePrFn: () => ({
        number: 142,
        state: "OPEN",
        headRefOid: tipSha,
        headRefName: branch,
        baseRefName: "main",
      }),
      ghMergeExecFn: (args) => {
        recordedArgs = args;
      },
      [TEST_TTY_BYPASS_SYMBOL]: true,
      isTty: true,
    });
    expect(liveHeld.merged).toBe(true);
    expect(recordedArgs).not.toContain("--delete-branch");
    expect(git(["ls-remote", "--heads", "origin", branch], fx.mainRepo)).toBe("");
  }, 120_000);

  it("prunes stale missing worktrees in seal residuals and cleans merged lognexus/* + policy custom/* branches under 5-condition guards", async () => {
    const fx = await setupSealFixture({ withAllowedSigners: false });
    await fsp.writeFile(
      path.join(fx.mainRepo, ".lognexus", "policy.json"),
      JSON.stringify({ extraBranchPrefixes: ["custom"] }, null, 2),
      "utf8",
    );
    git(["add", ".lognexus/policy.json"], fx.mainRepo);
    git(["commit", "-m", "chore(#0/T0): allow custom branch prefix"], fx.mainRepo);
    git(["push", "origin", "main"], fx.mainRepo);
    const policyBaseSha = git(["rev-parse", "HEAD"], fx.mainRepo);

    const branch = "issue/157-seal-residuals";
    git(["branch", branch, policyBaseSha], fx.mainRepo);
    git(["worktree", "add", fx.worktreeDir, branch], fx.mainRepo);
    await initializeScopeState({
      cwd: fx.worktreeDir,
      branch,
      baseRefOrSha: policyBaseSha,
      linkedIssueId: 157,
    });
    await fsp.mkdir(path.join(fx.worktreeDir, "src"), { recursive: true });
    await fsp.writeFile(
      path.join(fx.worktreeDir, "src", "feature.ts"),
      "export const feature = 1;\n",
      "utf8",
    );
    git(["add", "src/feature.ts"], fx.worktreeDir);
    git(
      [
        "commit",
        "-m",
        "feat(#157/T1): implement seal residual target",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      fx.worktreeDir,
    );
    git(["push", "-u", "origin", branch], fx.worktreeDir);
    const tipSha = git(["rev-parse", "HEAD"], fx.worktreeDir);

    await prepareTaskReview({
      cwd: fx.worktreeDir,
      taskId: "T1",
      verdict: "APPROVED",
      summary: "Approved for seal residual verification",
      reviewer: "google/gemini-4-neon-high (antigravity)",
    });

    // Stale missing worktree on lognexus/* must be pruned by git worktree prune before listing residuals
    const staleWt = path.join(fx.root, "stale-scratch-wt");
    git(
      ["worktree", "add", "-b", "lognexus/scratch-stale-seal", staleWt, policyBaseSha],
      fx.mainRepo,
    );
    await fsp.rm(staleWt, { recursive: true, force: true });

    // Eligible local custom/* branch from policy.json
    git(["branch", "custom/merged-seal-free", policyBaseSha], fx.mainRepo);

    // Preserved (e): local scratch branch with remote ref
    git(["branch", "lognexus/scratch-remote-seal", policyBaseSha], fx.mainRepo);
    git(["push", "-u", "origin", "lognexus/scratch-remote-seal"], fx.mainRepo);

    // Preserved (d): freshly initialized 0-commit scope branch
    git(["branch", "issue/158-zero-seal", policyBaseSha], fx.mainRepo);
    await initializeScopeState({
      cwd: fx.mainRepo,
      branch: "issue/158-zero-seal",
      baseRefOrSha: policyBaseSha,
      linkedIssueId: 158,
    });

    // Preserved (c): live linked worktree holding merged scratch branch
    const liveWt = path.join(fx.root, "live-scratch-wt");
    git(
      ["worktree", "add", "-b", "lognexus/scratch-live-seal", liveWt, policyBaseSha],
      fx.mainRepo,
    );

    const dryRes = await executeSafeSeal({
      cwd: fx.mainRepo,
      explicitScope: "issue__157-seal-residuals",
      dryRun: true,
      prRef: "157",
      inspectRemotePrFn: () => ({
        number: 157,
        state: "OPEN",
        headRefOid: tipSha,
        headRefName: branch,
        baseRefName: "main",
      }),
      [TEST_TTY_BYPASS_SYMBOL]: true,
      isTty: true,
    });
    expect(dryRes.residuals?.prunableFreeBranches).toEqual(
      expect.arrayContaining(["custom/merged-seal-free", "lognexus/scratch-stale-seal"]),
    );
    expect(dryRes.residuals?.prunableFreeBranches).not.toContain("lognexus/scratch-remote-seal");
    expect(dryRes.residuals?.prunableFreeBranches).not.toContain("issue/158-zero-seal");
    expect(dryRes.residuals?.prunableFreeBranches).not.toContain("lognexus/scratch-live-seal");
    expect(dryRes.residuals?.retainedWorktrees.map((w) => w.branch)).toContain(
      "lognexus/scratch-live-seal",
    );
    expect(dryRes.residuals?.retainedWorktrees.map((w) => w.branch)).not.toContain(
      "lognexus/scratch-stale-seal",
    );

    git(["worktree", "remove", fx.worktreeDir], fx.mainRepo);

    const liveRes = await executeSafeSeal({
      cwd: fx.mainRepo,
      explicitScope: "issue__157-seal-residuals",
      prRef: "157",
      confirmFn: async () => true,
      inspectRemotePrFn: () => ({
        number: 157,
        state: "OPEN",
        headRefOid: tipSha,
        headRefName: branch,
        baseRefName: "main",
      }),
      ghMergeExecFn: () => {
        const simClone = path.join(fx.root, "sim-gh-merge-residuals");
        ghGit(["clone", "--branch", "main", fx.bareOrigin, simClone], fx.root);
        writeRepoIdentity(simClone, GITHUB_IDENTITY);
        ghGit(["fetch", "origin", branch], simClone);
        ghGit(["merge", "--no-ff", "-m", "Merge PR #157", `origin/${branch}`], simClone);
        ghGit(["push", "origin", "main"], simClone);
      },
      [TEST_TTY_BYPASS_SYMBOL]: true,
      isTty: true,
    });

    expect(liveRes.residuals?.cleanedFreeBranches).toEqual(
      expect.arrayContaining([branch, "custom/merged-seal-free", "lognexus/scratch-stale-seal"]),
    );
    expect(liveRes.residuals?.cleanedFreeBranches).not.toContain("lognexus/scratch-remote-seal");
    expect(liveRes.residuals?.cleanedFreeBranches).not.toContain("issue/158-zero-seal");
    expect(liveRes.residuals?.cleanedFreeBranches).not.toContain("lognexus/scratch-live-seal");
    expect(git(["branch", "--list", "lognexus/scratch-stale-seal"], fx.mainRepo)).toBe("");
    expect(git(["branch", "--list", "custom/merged-seal-free"], fx.mainRepo)).toBe("");
    expect(git(["branch", "--list", "lognexus/scratch-remote-seal"], fx.mainRepo)).toContain(
      "lognexus/scratch-remote-seal",
    );
    expect(git(["branch", "--list", "issue/158-zero-seal"], fx.mainRepo)).toContain(
      "issue/158-zero-seal",
    );
    expect(git(["branch", "--list", "lognexus/scratch-live-seal"], fx.mainRepo)).toContain(
      "lognexus/scratch-live-seal",
    );
  }, 240_000);

  it("auto-ratifies protected blobs with ratifyProtected before confirmFn, rejects conflicting explicit --ratify, enforces TTY, and refreshes telemetry after seal", async () => {
    const fx = await setupSealFixture({ withAllowedSigners: true });
    await fsp.writeFile(path.join(fx.mainRepo, ".gitignore"), ".lognexus/telemetry.json\n", "utf8");
    git(["add", ".gitignore"], fx.mainRepo);
    git(["commit", "-m", "chore(#0/T0): ignore local telemetry"], fx.mainRepo);
    git(["push", "origin", "main"], fx.mainRepo);
    const updatedBaseSha = git(["rev-parse", "HEAD"], fx.mainRepo);

    const branch = "issue/163-ratify-and-telemetry";
    git(["branch", branch, updatedBaseSha], fx.mainRepo);
    git(["worktree", "add", fx.worktreeDir, branch], fx.mainRepo);
    await initializeScopeState({
      cwd: fx.worktreeDir,
      branch,
      baseRefOrSha: updatedBaseSha,
      linkedIssueId: 163,
    });

    await fsp.mkdir(path.join(fx.worktreeDir, ".lognexus"), { recursive: true });
    await fsp.writeFile(
      path.join(fx.worktreeDir, ".lognexus", "policy.json"),
      JSON.stringify({ protectedPatterns: [".lognexus/policy.json"] }, null, 2),
      "utf8",
    );
    git(["add", ".lognexus/policy.json"], fx.worktreeDir);
    git(
      [
        "commit",
        "-m",
        "chore(#163/T1): update protected policy",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      fx.worktreeDir,
    );
    const tipSha = git(["rev-parse", "HEAD"], fx.worktreeDir);
    const expectedOid = git(["rev-parse", `${tipSha}:.lognexus/policy.json`], fx.worktreeDir);
    attachNote(
      JSON.stringify({
        issue: { id: 163, title: "seal-telemetry", tier: "tier-2" },
        subtask: { id: "T1", title: "policy", status: "completed" },
        tier: "tier-2",
        author: "google/gemini-4-hydrogen-high (antigravity)",
      }),
      tipSha,
      { cwd: fx.worktreeDir },
    );
    git(["push", "-u", "origin", branch], fx.worktreeDir);

    await prepareTaskReview({
      cwd: fx.worktreeDir,
      taskId: "T1",
      verdict: "APPROVED",
      summary: "Approved protected policy update",
      reviewer: "anthropic/claude-opus-4-6 (claude-code)",
    });

    // Non-TTY / agent environment fails closed with REVIEW_NONINTERACTIVE_FORBIDDEN
    await expect(
      executeSafeSeal({
        cwd: fx.mainRepo,
        explicitScope: "issue__163-ratify-and-telemetry",
        prRef: "163",
        keyPath: fx.keyPath,
        signer: fx.signer,
        ratifyProtected: true,
        isTty: false,
        env: { ...process.env, LOGNEXUS_NONINTERACTIVE: "1" },
        inspectRemotePrFn: () => ({
          number: 163,
          state: "OPEN",
          headRefOid: tipSha,
          headRefName: branch,
          baseRefName: "main",
        }),
      }),
    ).rejects.toMatchObject({ code: "REVIEW_NONINTERACTIVE_FORBIDDEN" });

    // Conflicting explicit --ratify fails BEFORE confirmFn runs
    let confirmCalled = false;
    await expect(
      executeSafeSeal({
        cwd: fx.mainRepo,
        explicitScope: "issue__163-ratify-and-telemetry",
        prRef: "163",
        keyPath: fx.keyPath,
        signer: fx.signer,
        ratifyProtected: true,
        ratifiedBlobs: { ".lognexus/policy.json": "0".repeat(40) },
        confirmFn: async () => {
          confirmCalled = true;
          return true;
        },
        inspectRemotePrFn: () => ({
          number: 163,
          state: "OPEN",
          headRefOid: tipSha,
          headRefName: branch,
          baseRefName: "main",
        }),
        [TEST_TTY_BYPASS_SYMBOL]: true,
        isTty: true,
      }),
    ).rejects.toMatchObject({ code: "REVIEW_INVALID_STATE" });
    expect(confirmCalled).toBe(false);

    // Enable local telemetry on main checkout before live seal
    enableTelemetry({ cwd: fx.mainRepo, acceptTerms: true });
    expect(loadTelemetry(fx.mainRepo).summary.totalCommits).toBe(0);

    git(["worktree", "remove", fx.worktreeDir], fx.mainRepo);

    let seenConfirmPayload = "";
    const sealed = await executeSafeSeal({
      cwd: fx.mainRepo,
      explicitScope: "issue__163-ratify-and-telemetry",
      prRef: "163",
      keyPath: fx.keyPath,
      signer: fx.signer,
      ratifyProtected: true,
      confirmFn: async (payload) => {
        seenConfirmPayload = payload;
        return true;
      },
      inspectRemotePrFn: () => ({
        number: 163,
        state: "OPEN",
        headRefOid: tipSha,
        headRefName: branch,
        baseRefName: "main",
      }),
      ghMergeExecFn: () => {
        const simClone = path.join(fx.root, "sim-gh-merge-telemetry");
        ghGit(["clone", "--branch", "main", fx.bareOrigin, simClone], fx.root);
        writeRepoIdentity(simClone, GITHUB_IDENTITY);
        ghGit(["fetch", "origin", branch], simClone);
        ghGit(["merge", "--no-ff", "-m", "Merge PR #163", `origin/${branch}`], simClone);
        ghGit(["push", "origin", "main"], simClone);
      },
      [TEST_TTY_BYPASS_SYMBOL]: true,
      isTty: true,
    });

    expect(sealed.merged).toBe(true);
    expect(sealed.signed).toBe(true);
    expect(seenConfirmPayload).toContain(`".lognexus/policy.json":"${expectedOid.toLowerCase()}"`);
    // Telemetry store was refreshed silently after pull --ff-only and gc
    expect(loadTelemetry(fx.mainRepo).summary.totalCommits).toBeGreaterThanOrEqual(2);
  }, 240_000);
});
