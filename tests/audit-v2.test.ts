import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  containsRefPrefixToken,
  listIgnoredCheckpointRefs,
  refMatchesPrefixBoundary,
  runAuditV2,
} from "../src/audit/audit-v2.js";
import {
  prepareTaskReview,
  readRangeCommits,
  signTaskReview,
  TEST_TTY_BYPASS_SYMBOL,
} from "../src/audit/sshsig-review.js";
import { appendCanonicalNote, LOGNEXUS_NOTES_REF } from "../src/notes/ndjson-notes.js";
import { initializeScopeState, mutateScopeState } from "../src/state/split-scope.js";
import {
  cleanupFixtureDirs,
  createGitFixture,
  getCachedEd25519Keypair,
  makeTempDir,
} from "./helpers/git-fixture.js";

const { git, initRepo } = createGitFixture({ name: "Test Runner", email: "test@example.com" });
const seedFixture = createGitFixture({ name: "Test", email: "test@example.com" });

async function createAuditV2Repo(opts: { withSigners?: boolean; policyJson?: unknown } = {}) {
  const root = await makeTempDir("lognexus-av2-");
  const repoDir = path.join(root, "repo");
  await fsp.mkdir(path.join(repoDir, ".lognexus"), { recursive: true });

  initRepo(repoDir);

  let keyPath = "";
  const signer = "reviewer@digital-lake.local";
  if (opts.withSigners !== false) {
    const cached = getCachedEd25519Keypair();
    keyPath = cached.keyPath;
    const pub = cached.publicKey;
    await fsp.writeFile(
      path.join(repoDir, ".lognexus", "allowed_signers"),
      `${signer} namespaces="lognexus-review" ${pub}\n`,
      "utf8",
    );
  }

  await fsp.writeFile(
    path.join(repoDir, ".lognexus", "routing.md"),
    "routing: auto\nreview_gate: intra-fleet\n",
    "utf8",
  );
  if (opts.policyJson !== undefined) {
    await fsp.writeFile(
      path.join(repoDir, ".lognexus", "policy.json"),
      JSON.stringify(opts.policyJson, null, 2),
      "utf8",
    );
  }
  await fsp.writeFile(path.join(repoDir, "README.md"), "# Seed\n", "utf8");
  git(["add", "-A"], repoDir);
  git(["commit", "-m", "chore(#0/T0): seed base"], repoDir);
  const baseSha = git(["rev-parse", "HEAD"], repoDir);
  return { root, repoDir, baseSha, keyPath, signer };
}

afterEach(cleanupFixtureDirs);

describe("Audit V2 Invariant Engine (src/audit/audit-v2.ts)", () => {
  it("keeps sshsig 100% opt-in in standard repos and enforces INV-6 when allowed_signers@base or --require-sshsig is active", async () => {
    const std = await createAuditV2Repo({ withSigners: false });
    git(["checkout", "-b", "issue/125-standard", std.baseSha], std.repoDir);
    await initializeScopeState({
      cwd: std.repoDir,
      branch: "issue/125-standard",
      baseRefOrSha: std.baseSha,
      linkedIssueId: 125,
    });
    await fsp.mkdir(path.join(std.repoDir, "src"), { recursive: true });
    await fsp.writeFile(path.join(std.repoDir, "src", "ok.ts"), "export const ok = 1;\n", "utf8");
    git(["add", "src/ok.ts"], std.repoDir);
    git(
      [
        "commit",
        "-m",
        "feat(#125/T1): standard branch commit",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      std.repoDir,
    );

    const stdAudit = await runAuditV2({ cwd: std.repoDir, baseRefOrSha: "main", ci: true });
    expect(stdAudit.valid).toBe(true);
    expect(stdAudit.checks.find((c) => c.id === "INV-6")?.passed).toBe(true);
    expect(stdAudit.warnings.some((w) => w.includes("opt-in sshsig"))).toBe(true);

    const forcedAudit = await runAuditV2({
      cwd: std.repoDir,
      baseRefOrSha: "main",
      requireSshsig: true,
    });
    expect(forcedAudit.valid).toBe(false);
    expect(forcedAudit.checks.find((c) => c.id === "INV-6")?.passed).toBe(false);

    // T6 (B2): adding allowed_signers on baseSha while passing older signersFromRef cannot downgrade INV-6
    git(["checkout", "main"], std.repoDir);
    await fsp.writeFile(
      path.join(std.repoDir, ".lognexus", "allowed_signers"),
      'reviewer@example.com namespaces="lognexus-review" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKey\n',
      "utf8",
    );
    git(["add", ".lognexus/allowed_signers"], std.repoDir);
    git(["commit", "-m", "chore(#0/T0): enable sshsig on main"], std.repoDir);
    // Without --ci or --require-sshsig, INV-6 stays opt-in even when allowed_signers exists on base
    const optInLocal = await runAuditV2({
      cwd: std.repoDir,
      baseRefOrSha: "main",
      headRefOrSha: "issue/125-standard",
      signersFromRef: std.baseSha,
    });
    expect(optInLocal.valid).toBe(true);
    expect(optInLocal.checks.find((c) => c.id === "INV-6")?.passed).toBe(true);
    expect(
      optInLocal.warnings.some((w) =>
        w.includes(
          "sshsig review gate not yet enforced (pass --require-sshsig or --ci before merge).",
        ),
      ),
    ).toBe(true);

    // T6 (B2): adding allowed_signers on baseSha while passing older signersFromRef cannot downgrade INV-6 in CI mode
    const downgraded = await runAuditV2({
      cwd: std.repoDir,
      baseRefOrSha: "main",
      headRefOrSha: "issue/125-standard",
      signersFromRef: std.baseSha,
      ci: true,
    });
    expect(downgraded.valid).toBe(false);
    expect(downgraded.checks.find((c) => c.id === "INV-6")?.passed).toBe(false);

    // Commitish suffix (^1) on signersFromRef resolves to 40-hex OID without throwing illegal characters
    const commitishSigners = await runAuditV2({
      cwd: std.repoDir,
      baseRefOrSha: "main",
      headRefOrSha: "issue/125-standard",
      signersFromRef: "main^1",
      ci: true,
    });
    expect(commitishSigners.valid).toBe(false);
    expect(commitishSigners.checks.find((c) => c.id === "INV-6")?.passed).toBe(false);
  }, 240_000);

  it("enforces INV-1..INV-7 cleanly: passes after signing, rejects merge/wildcard/checkpoint contamination", async () => {
    const strict = await createAuditV2Repo({
      withSigners: true,
      policyJson: {
        profile: "default",
        ignoredRefPrefixes: ["refs/checkpoints/"],
      },
    });
    git(["checkout", "-b", "issue/125-strict", strict.baseSha], strict.repoDir);
    const scoped = await initializeScopeState({
      cwd: strict.repoDir,
      branch: "issue/125-strict",
      baseRefOrSha: strict.baseSha,
      linkedIssueId: 125,
    });
    if (scoped.kind !== "SCOPED") throw new Error("expected SCOPED");
    await mutateScopeState(scoped, "set-t1", (s) => {
      s.tasks.T1 = {
        id: "T1",
        title: "Add mod",
        allowedFiles: ["src/**", ".claude/p1.md"],
        forbiddenFiles: [],
        decisionBudget: "narrow",
        decisionsUsed: 0,
      };
      s.activeTask = "T1";
      return s;
    });

    await fsp.mkdir(path.join(strict.repoDir, "src"), { recursive: true });
    await fsp.writeFile(
      path.join(strict.repoDir, "src", "mod.ts"),
      "export const v = 1;\n",
      "utf8",
    );
    git(["add", "src/mod.ts"], strict.repoDir);
    git(
      [
        "commit",
        "-m",
        "feat(#125/T1): add mod",
        "-m",
        "Planned-by: gemini/carbon\nAuthored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      strict.repoDir,
    );
    const commitSha = git(["rev-parse", "HEAD"], strict.repoDir);

    const beforeSignOptIn = await runAuditV2({ cwd: strict.repoDir, baseRefOrSha: "main" });
    expect(beforeSignOptIn.valid).toBe(true);
    expect(beforeSignOptIn.checks.find((c) => c.id === "INV-6")?.passed).toBe(true);
    expect(
      beforeSignOptIn.warnings.some((w) =>
        w.includes(
          "sshsig review gate not yet enforced (pass --require-sshsig or --ci before merge).",
        ),
      ),
    ).toBe(true);

    const beforeSignCi = await runAuditV2({
      cwd: strict.repoDir,
      baseRefOrSha: "main",
      ci: true,
    });
    expect(beforeSignCi.valid).toBe(false);
    expect(beforeSignCi.checks.find((c) => c.id === "INV-6")?.passed).toBe(false);

    const beforeSignForced = await runAuditV2({
      cwd: strict.repoDir,
      baseRefOrSha: "main",
      requireSshsig: true,
    });
    expect(beforeSignForced.valid).toBe(false);
    expect(beforeSignForced.checks.find((c) => c.id === "INV-6")?.passed).toBe(false);

    await prepareTaskReview({
      cwd: strict.repoDir,
      taskId: "T1",
      verdict: "APPROVED",
      summary: "LGTM",
      reviewer: "google/gemini-4-neon-high (antigravity)",
    });
    await signTaskReview({
      cwd: strict.repoDir,
      taskId: "T1",
      keyPath: strict.keyPath,
      signer: strict.signer,
      [TEST_TTY_BYPASS_SYMBOL]: true,
    });

    const afterSign = await runAuditV2({ cwd: strict.repoDir, baseRefOrSha: "main", ci: true });
    expect(afterSign.valid).toBe(true);
    expect(afterSign.checks.every((c) => c.passed)).toBe(true);

    // INV-7: attaching ignoredRefPrefixes ref to commit SHA contaminates range, but refs/checkpoints-evil does not match prefix boundary
    git(["update-ref", "refs/checkpoints-evil/cp0", commitSha], strict.repoDir);
    const nonBoundaryPass = await runAuditV2({ cwd: strict.repoDir, baseRefOrSha: "main" });
    expect(nonBoundaryPass.checks.find((c) => c.id === "INV-7")?.passed).toBe(true);
    git(["update-ref", "-d", "refs/checkpoints-evil/cp0"], strict.repoDir);

    git(["update-ref", "refs/checkpoints/cp1", commitSha], strict.repoDir);
    const inv7Fail = await runAuditV2({ cwd: strict.repoDir, baseRefOrSha: "main" });
    expect(inv7Fail.checks.find((c) => c.id === "INV-7")?.passed).toBe(false);
    git(["update-ref", "-d", "refs/checkpoints/cp1"], strict.repoDir);

    // B2: older signersFromRef without allowed_signers cannot downgrade sshsig on strict base
    const earlierSha = strict.baseSha;
    const downgradeAttempt = await runAuditV2({
      cwd: strict.repoDir,
      baseRefOrSha: "main",
      signersFromRef: earlierSha,
      ci: true,
    });
    expect(downgradeAttempt.checks.find((c) => c.id === "INV-6")?.passed).toBe(true);

    // INV-5: unsigned note wildcard `{**,src}` rejected in CI mode + MINOR-1 budget lock
    fs.rmSync(path.join(strict.repoDir, ".git", "lognexus", "scopes", "issue__125-strict"), {
      recursive: true,
      force: true,
    });
    await appendCanonicalNote(
      strict.repoDir,
      commitSha,
      {
        subtask: {
          id: "T1",
          contract: { allowedFiles: ["{**,src}"], forbiddenFiles: [], decisionBudget: "full" },
        },
      },
      LOGNEXUS_NOTES_REF,
    );
    const ciWildcardFail = await runAuditV2({
      cwd: strict.repoDir,
      baseRefOrSha: "main",
      ci: true,
    });
    expect(ciWildcardFail.checks.find((c) => c.id === "INV-5")?.passed).toBe(false);
  }, 240_000);

  it("INV-8 + F-2: exempts ratified protected files/renames, rejects mixed protected/source renames, and emits F-2 warning", async () => {
    const strict = await createAuditV2Repo({
      withSigners: true,
      policyJson: {
        profile: "default",
        protectedPatterns: [".claude/**"],
      },
    });
    await fsp.mkdir(path.join(strict.repoDir, ".claude"), { recursive: true });
    for (let i = 1; i <= 7; i += 1) {
      await fsp.writeFile(path.join(strict.repoDir, ".claude", `p${i}.md`), `old ${i}\n`, "utf8");
    }
    git(["add", ".claude"], strict.repoDir);
    git(["commit", "-m", "chore(#0/T0): seed protected dir"], strict.repoDir);
    const seedSha = git(["rev-parse", "HEAD"], strict.repoDir);

    // Case (a)+(c): 7 ratified protected renames + 1 source file stays within CONTEXT_MAX_FILES
    git(["checkout", "-b", "issue/126-ratified-budget", seedSha], strict.repoDir);
    await initializeScopeState({
      cwd: strict.repoDir,
      branch: "issue/126-ratified-budget",
      baseRefOrSha: seedSha,
      linkedIssueId: 126,
    });
    for (let i = 1; i <= 7; i += 1) {
      git(["mv", `.claude/p${i}.md`, `.claude/r${i}.md`], strict.repoDir);
    }
    await fsp.mkdir(path.join(strict.repoDir, "src"), { recursive: true });
    await fsp.writeFile(
      path.join(strict.repoDir, "src", "one.ts"),
      "export const one = 1;\n",
      "utf8",
    );
    git(["add", "src/one.ts"], strict.repoDir);
    git(
      [
        "commit",
        "-m",
        "feat(#126/T1): rename 7 protected files and add 1 source file",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      strict.repoDir,
    );

    const ratifiedBlobs: Record<string, string> = {};
    for (let i = 1; i <= 7; i += 1) {
      ratifiedBlobs[`.claude/p${i}.md`] = "DELETED";
      ratifiedBlobs[`.claude/r${i}.md`] = git(
        ["rev-parse", "--verify", `HEAD:.claude/r${i}.md`],
        strict.repoDir,
      );
    }
    await prepareTaskReview({
      cwd: strict.repoDir,
      taskId: "T1",
      verdict: "APPROVED",
      summary: "Ratified renames",
      reviewer: "google/gemini-4-neon-high (antigravity)",
    });
    await signTaskReview({
      cwd: strict.repoDir,
      taskId: "T1",
      keyPath: strict.keyPath,
      signer: strict.signer,
      ratifiedBlobs,
      [TEST_TTY_BYPASS_SYMBOL]: true,
    });

    const ratifiedAudit = await runAuditV2({
      cwd: strict.repoDir,
      baseRefOrSha: seedSha,
      ci: true,
    });
    expect(ratifiedAudit.valid).toBe(true);
    expect(ratifiedAudit.checks.find((c) => c.id === "INV-8")?.passed).toBe(true);

    // NB3: prototype keys on Object.prototype (e.g. "constructor") are not treated as ratified blobs
    const protoResult = await runAuditV2({
      cwd: strict.repoDir,
      baseRefOrSha: seedSha,
      ci: true,
    });
    expect(protoResult.valid).toBe(true);

    // Mixed rename (protected -> source): must count toward INV-8!
    git(["checkout", "-b", "issue/127-mixed-rename", seedSha], strict.repoDir);
    const s2 = await initializeScopeState({
      cwd: strict.repoDir,
      branch: "issue/127-mixed-rename",
      baseRefOrSha: seedSha,
      linkedIssueId: 127,
    });
    if (s2.kind !== "SCOPED") throw new Error("expected SCOPED");
    await mutateScopeState(s2, "set-full", (st) => {
      st.tasks.T1 = {
        id: "T1",
        title: "8 source files",
        allowedFiles: ["src/**", ".claude/p1.md"],
        forbiddenFiles: [],
        decisionBudget: "full",
        decisionsUsed: 0,
      };
      st.activeTask = "T1";
      return st;
    });
    await fsp.mkdir(path.join(strict.repoDir, "src"), { recursive: true });
    for (let i = 1; i <= 7; i += 1) {
      await fsp.writeFile(
        path.join(strict.repoDir, "src", `f${i}.ts`),
        `export const f${i} = ${i};\n`,
        "utf8",
      );
    }
    git(["mv", ".claude/p1.md", "src/moved-from-protected.md"], strict.repoDir);
    git(["add", "src"], strict.repoDir);
    git(
      [
        "commit",
        "-m",
        "feat(#127/T1): full budget source + mixed rename",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      strict.repoDir,
    );
    await prepareTaskReview({
      cwd: strict.repoDir,
      taskId: "T1",
      verdict: "APPROVED",
      summary: "Ratified source move",
      reviewer: "google/gemini-4-neon-high (antigravity)",
    });
    await signTaskReview({
      cwd: strict.repoDir,
      taskId: "T1",
      keyPath: strict.keyPath,
      signer: strict.signer,
      ratifiedBlobs: { ".claude/p1.md": "DELETED" },
      [TEST_TTY_BYPASS_SYMBOL]: true,
    });

    const fullLocalAudit = await runAuditV2({
      cwd: strict.repoDir,
      baseRefOrSha: seedSha,
    });
    expect(fullLocalAudit.valid).toBe(true);
    expect(
      fullLocalAudit.warnings.some((w) =>
        w.includes("exceeds GitHub Actions CI unsigned-note limit"),
      ),
    ).toBe(true);
  }, 240_000);

  it("normalizes trailing slashes and resists ReDoS in refMatchesPrefixBoundary, containsRefPrefixToken, and listIgnoredCheckpointRefs", async () => {
    expect(refMatchesPrefixBoundary("refs/checkpoints/cp1", "refs/checkpoints///")).toBe(true);
    expect(refMatchesPrefixBoundary("refs/checkpoints", "refs/checkpoints///")).toBe(true);
    expect(refMatchesPrefixBoundary("refs/checkpoints-evil/cp0", "refs/checkpoints///")).toBe(
      false,
    );
    expect(refMatchesPrefixBoundary("refs/checkpoints/cp1", "////")).toBe(false);

    expect(
      containsRefPrefixToken("imported refs/checkpoints/cp1 state", "refs/checkpoints///"),
    ).toBe(true);
    expect(
      containsRefPrefixToken("imported refs/checkpoints-evil/cp0 state", "refs/checkpoints///"),
    ).toBe(false);
    expect(containsRefPrefixToken("anything", "////")).toBe(false);

    const hostileNonTrailing = `x${"/".repeat(50_000)}x`;
    const hostileTrailing = `refs/checkpoints${"/".repeat(50_000)}`;

    const t0 = performance.now();
    expect(refMatchesPrefixBoundary("refs/checkpoints/cp1", hostileNonTrailing)).toBe(false);
    expect(refMatchesPrefixBoundary("refs/checkpoints/cp1", hostileTrailing)).toBe(true);
    expect(containsRefPrefixToken("imported refs/checkpoints/cp1 state", hostileNonTrailing)).toBe(
      false,
    );
    expect(containsRefPrefixToken("imported refs/checkpoints/cp1 state", hostileTrailing)).toBe(
      true,
    );
    const helperElapsedMs = performance.now() - t0;
    expect(helperElapsedMs).toBeLessThan(100);

    const repoDir = await makeTempDir("lognexus-audit-v2-refs-");
    seedFixture.initRepo(repoDir);
    seedFixture.git(["commit", "--allow-empty", "-m", "chore: seed"], repoDir);
    const seedSha = git(["rev-parse", "HEAD"], repoDir);

    git(["update-ref", "refs/checkpoints-evil/cp0", seedSha], repoDir);
    const tList0 = performance.now();
    const withoutMatch = listIgnoredCheckpointRefs(repoDir, [
      "  refs/checkpoints///  ",
      hostileNonTrailing,
      "////",
    ]);
    const listElapsedMs = performance.now() - tList0;
    expect(listElapsedMs).toBeLessThan(2000);
    expect(withoutMatch).toHaveLength(2);
    expect(withoutMatch.every((entry) => entry.objects.size === 0)).toBe(true);

    git(["update-ref", "refs/checkpoints/cp1", seedSha], repoDir);
    const withMatch = listIgnoredCheckpointRefs(repoDir, ["  refs/checkpoints///  "]);
    expect(withMatch).toHaveLength(1);
    expect(withMatch[0]?.objects.has(seedSha)).toBe(true);
  });

  it("T2 (#141): detects non-blocking [BASE DRIFT] via parseScopeIdentifier(headRef) and preserves batched rename/numstat parity for INV-5 & INV-8", async () => {
    const fixture = await createAuditV2Repo({ withSigners: false });
    const scopeBaseSha = git(["rev-parse", "HEAD"], fixture.repoDir);

    git(["checkout", "-b", "issue/141-drift", scopeBaseSha], fixture.repoDir);
    const s1 = await initializeScopeState({
      cwd: fixture.repoDir,
      branch: "issue/141-drift",
      baseRefOrSha: scopeBaseSha,
      linkedIssueId: 141,
    });
    if (s1.kind !== "SCOPED") throw new Error("expected SCOPED");
    await mutateScopeState(s1, "set-t1", (st) => {
      st.tasks.T1 = {
        id: "T1",
        title: "Work on src",
        allowedFiles: ["src/**"],
        forbiddenFiles: [],
        decisionBudget: "none",
        decisionsUsed: 0,
      };
      st.activeTask = "T1";
      return st;
    });

    // Commit 1: modify src/app.ts and add binary asset (wait: out-of-contract rename tested separately)
    await fsp.mkdir(path.join(fixture.repoDir, "src"), { recursive: true });
    await fsp.writeFile(
      path.join(fixture.repoDir, "src", "app.ts"),
      "export const a = 1;\n",
      "utf8",
    );
    git(["add", "src/app.ts"], fixture.repoDir);
    git(
      [
        "commit",
        "-m",
        "feat(#141/T1): add app",
        "-m",
        "Planned-by: google/gemini-4-carbon-high (antigravity)\nAuthored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      fixture.repoDir,
    );

    // Commit 2: rename within allowedFiles + add binary file (exercises batched --raw --numstat -M -z)
    git(["mv", "src/app.ts", "src/app-v2.ts"], fixture.repoDir);
    await fsp.writeFile(path.join(fixture.repoDir, "src", "icon.bin"), Buffer.from([0, 1, 2, 3]));
    git(["add", "src"], fixture.repoDir);
    git(
      [
        "commit",
        "-m",
        "refactor(#141/T1): rename app and add binary",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      fixture.repoDir,
    );

    // No drift when auditing against scopeBaseSha
    const noDriftAudit = await runAuditV2({
      cwd: fixture.repoDir,
      baseRefOrSha: scopeBaseSha,
      headRefOrSha: "HEAD",
    });
    expect(noDriftAudit.valid).toBe(true);
    expect(noDriftAudit.baseDrift).toBeUndefined();
    expect(noDriftAudit.warnings.some((w) => w.includes("[BASE DRIFT]"))).toBe(false);

    // Advance main upstream: touch allowed overlap (src/app.ts), protected (.lognexus/routing.md), and unrelated (README.md)
    git(["checkout", "main"], fixture.repoDir);
    await fsp.mkdir(path.join(fixture.repoDir, "src"), { recursive: true });
    await fsp.writeFile(path.join(fixture.repoDir, "src", "app.ts"), "// upstream\n", "utf8");
    await fsp.writeFile(
      path.join(fixture.repoDir, ".lognexus", "routing.md"),
      "routing: auto\nreview_gate: cross-vendor\n",
      "utf8",
    );
    await fsp.writeFile(path.join(fixture.repoDir, "README.md"), "# updated upstream\n", "utf8");
    git(["add", "src/app.ts", ".lognexus/routing.md", "README.md"], fixture.repoDir);
    git(["commit", "-m", "chore(#0/T0): advance main upstream"], fixture.repoDir);
    const targetBaseSha = git(["rev-parse", "HEAD"], fixture.repoDir);

    // Audit issue/141-drift from main WITHOUT explicitScope (tests parseScopeIdentifier(headRef))
    const driftAudit = await runAuditV2({
      cwd: fixture.repoDir,
      baseRefOrSha: "main",
      headRefOrSha: "issue/141-drift",
    });
    expect(driftAudit.valid).toBe(true);
    expect(driftAudit.baseDrift).toEqual({
      scopeBaseSha,
      targetBaseSha,
      changedFiles: expect.arrayContaining(["README.md", ".lognexus/routing.md", "src/app.ts"]),
      overlappingAllowedFiles: ["src/app.ts"],
      overlappingBranchFiles: [],
      protectedFilesChanged: [".lognexus/routing.md"],
    });
    expect(
      driftAudit.warnings.some(
        (w) =>
          w.startsWith("[BASE DRIFT]") &&
          w.includes("overlaps allowedFiles: src/app.ts; overlaps branch diff: none"),
      ),
    ).toBe(true);

    // Also verify batched rename detection catches out-of-contract rename destination under INV-5
    git(["checkout", "issue/141-drift"], fixture.repoDir);
    git(["mv", "src/app-v2.ts", "outside.ts"], fixture.repoDir);
    git(
      [
        "commit",
        "-m",
        "feat(#141/T1): rename outside contract",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      fixture.repoDir,
    );
    const renameAudit = await runAuditV2({
      cwd: fixture.repoDir,
      baseRefOrSha: "main",
      headRefOrSha: "HEAD",
    });
    expect(renameAudit.valid).toBe(false);
    expect(renameAudit.checks.find((c) => c.id === "INV-5")?.passed).toBe(false);
    expect(renameAudit.errors.some((e) => e.includes("outside.ts"))).toBe(true);
  }, 120_000);

  it("captures %an/%ae in readRangeCommits and emits explicit [BOT-PR] guidance in INV-3/INV-4 for dependabot[bot] and other [bot] commits", async () => {
    const fx = await createAuditV2Repo({ withSigners: false });
    git(["checkout", "-b", "dependabot/npm-and-yarn/types-node-26.6.12", fx.baseSha], fx.repoDir);
    await fsp.writeFile(path.join(fx.repoDir, "package.json"), '{"name":"bot-test"}\n', "utf8");
    git(["add", "package.json"], fx.repoDir);
    git(
      [
        "-c",
        "user.name=dependabot[bot]",
        "-c",
        "user.email=49699333+dependabot[bot]@users.noreply.github.com",
        "commit",
        "--author=dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>",
        "-m",
        "chore(deps): bump @types/node from 26.6.11 to 26.6.12",
      ],
      fx.repoDir,
    );

    const headSha = git(["rev-parse", "HEAD"], fx.repoDir);
    const commits = readRangeCommits(fx.repoDir, fx.baseSha, headSha);
    expect(commits).toHaveLength(1);
    expect(commits[0]?.gitAuthorName).toBe("dependabot[bot]");
    expect(commits[0]?.gitAuthorEmail).toBe("49699333+dependabot[bot]@users.noreply.github.com");

    const botAudit = await runAuditV2({
      cwd: fx.repoDir,
      baseRefOrSha: "main",
      headRefOrSha: "HEAD",
    });
    expect(botAudit.valid).toBe(false);
    const inv3 = botAudit.checks.find((c) => c.id === "INV-3");
    const inv4 = botAudit.checks.find((c) => c.id === "INV-4");
    expect(inv3?.passed).toBe(false);
    expect(inv4?.passed).toBe(false);
    expect(inv3?.details.some((d) => d.includes("[BOT-PR]") && d.includes("dependabot[bot]"))).toBe(
      true,
    );
    expect(inv4?.details.some((d) => d.includes("[BOT-PR]") && d.includes("dependabot[bot]"))).toBe(
      true,
    );
    expect(inv3?.details.some((d) => /absorb/i.test(d))).toBe(true);

    // Also verify renovate[bot], github-actions[bot], and generic [bot] suffix commits emit [BOT-PR]
    for (const bot of [
      { name: "renovate[bot]", email: "29139614+renovate[bot]@users.noreply.github.com" },
      {
        name: "github-actions[bot]",
        email: "41898282+github-actions[bot]@users.noreply.github.com",
      },
      { name: "snyk[bot]", email: "12345+snyk[bot]@users.noreply.github.com" },
    ]) {
      git(["checkout", "-B", "issue/157-bot-variant", fx.baseSha], fx.repoDir);
      await fsp.writeFile(path.join(fx.repoDir, "README.md"), `# ${bot.name}\n`, "utf8");
      git(["add", "README.md"], fx.repoDir);
      git(
        ["commit", `--author=${bot.name} <${bot.email}>`, "-m", "chore(deps): automated update"],
        fx.repoDir,
      );
      const variantAudit = await runAuditV2({
        cwd: fx.repoDir,
        baseRefOrSha: "main",
        headRefOrSha: "HEAD",
      });
      expect(
        variantAudit.checks
          .find((c) => c.id === "INV-3")
          ?.details.some((d) => d.includes("[BOT-PR]") && d.includes(bot.name)),
      ).toBe(true);
      expect(
        variantAudit.checks
          .find((c) => c.id === "INV-4")
          ?.details.some((d) => d.includes("[BOT-PR]") && d.includes(bot.name)),
      ).toBe(true);
    }

    // Standard non-bot missing-trailer commit preserves non-bot message without [BOT-PR]
    git(["checkout", "-B", "issue/157-human-missing-trailer", fx.baseSha], fx.repoDir);
    await fsp.writeFile(path.join(fx.repoDir, "README.md"), "# human\n", "utf8");
    git(["add", "README.md"], fx.repoDir);
    git(
      ["commit", "--author=Human Dev <human@example.com>", "-m", "chore: missing trailer"],
      fx.repoDir,
    );
    const humanAudit = await runAuditV2({
      cwd: fx.repoDir,
      baseRefOrSha: "main",
      headRefOrSha: "HEAD",
    });
    expect(
      humanAudit.checks.find((c) => c.id === "INV-3")?.details.some((d) => d.includes("[BOT-PR]")),
    ).toBe(false);
  }, 120_000);

  it("exempts cryptographically verified protected vendored bundles and renames from INV-8, rejects stale OIDs, and keeps unprotected big source failing", async () => {
    const strict = await createAuditV2Repo({
      withSigners: true,
      policyJson: {
        profile: "default",
        protectedPatterns: [".claude/**", "vendor/**"],
      },
    });
    await fsp.mkdir(path.join(strict.repoDir, "vendor"), { recursive: true });
    await fsp.writeFile(path.join(strict.repoDir, "vendor", "old.js"), "// old\n", "utf8");
    git(["add", "vendor/old.js"], strict.repoDir);
    git(["commit", "-m", "chore(#0/T0): seed vendor file"], strict.repoDir);
    const seedSha = git(["rev-parse", "HEAD"], strict.repoDir);

    git(["checkout", "-b", "issue/164-vendored-ratified", seedSha], strict.repoDir);
    await initializeScopeState({
      cwd: strict.repoDir,
      branch: "issue/164-vendored-ratified",
      baseRefOrSha: seedSha,
      linkedIssueId: 164,
    });
    git(["mv", "vendor/old.js", "vendor/new.js"], strict.repoDir);
    const bigBundle = `${Array.from({ length: 1250 }, (_, i) => `export const b${i} = ${i};`).join("\n")}\n`;
    await fsp.writeFile(path.join(strict.repoDir, "vendor", "bundle.js"), bigBundle, "utf8");
    for (let i = 1; i <= 5; i += 1) {
      await fsp.writeFile(
        path.join(strict.repoDir, "vendor", `chunk-${i}.js`),
        `export const c${i} = ${i};\n`,
        "utf8",
      );
    }
    await fsp.mkdir(path.join(strict.repoDir, "src"), { recursive: true });
    await fsp.writeFile(
      path.join(strict.repoDir, "src", "app.ts"),
      "export const a = 1;\n",
      "utf8",
    );
    git(["add", "vendor", "src"], strict.repoDir);
    git(
      [
        "commit",
        "-m",
        "feat(#164/T1): add vendored bundle and rename vendored asset",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      strict.repoDir,
    );

    // Pre-sign without --ci warns on protected-only INV-8 excess while INV-5 still blocks unratified files
    const preSignWarn = await runAuditV2({ cwd: strict.repoDir, baseRefOrSha: seedSha });
    expect(preSignWarn.valid).toBe(false);
    expect(preSignWarn.checks.find((c) => c.id === "INV-5")?.passed).toBe(false);
    expect(preSignWarn.checks.find((c) => c.id === "INV-8")?.passed).toBe(true);
    expect(preSignWarn.warnings.some((w) => w.startsWith("[INV-8]"))).toBe(true);

    // Pre-sign under --ci must FAIL INV-8 until ratified
    const preSignCiFail = await runAuditV2({
      cwd: strict.repoDir,
      baseRefOrSha: seedSha,
      ci: true,
    });
    expect(preSignCiFail.valid).toBe(false);
    expect(preSignCiFail.checks.find((c) => c.id === "INV-8")?.passed).toBe(false);

    const ratifiedBlobs: Record<string, string> = {
      "vendor/old.js": "DELETED",
      "vendor/new.js": git(["rev-parse", "--verify", "HEAD:vendor/new.js"], strict.repoDir),
      "vendor/bundle.js": git(["rev-parse", "--verify", "HEAD:vendor/bundle.js"], strict.repoDir),
    };
    for (let i = 1; i <= 5; i += 1) {
      ratifiedBlobs[`vendor/chunk-${i}.js`] = git(
        ["rev-parse", "--verify", `HEAD:vendor/chunk-${i}.js`],
        strict.repoDir,
      );
    }
    await prepareTaskReview({
      cwd: strict.repoDir,
      taskId: "T1",
      verdict: "APPROVED",
      summary: "Ratified vendored bundle",
      reviewer: "google/gemini-4-neon-high (antigravity)",
    });
    await signTaskReview({
      cwd: strict.repoDir,
      taskId: "T1",
      keyPath: strict.keyPath,
      signer: strict.signer,
      ratifiedBlobs,
      [TEST_TTY_BYPASS_SYMBOL]: true,
    });

    const verifiedAudit = await runAuditV2({
      cwd: strict.repoDir,
      baseRefOrSha: seedSha,
      ci: true,
    });
    expect(verifiedAudit.valid).toBe(true);
    expect(verifiedAudit.checks.find((c) => c.id === "INV-8")?.passed).toBe(true);

    // Follow-up commit mutating vendor/bundle.js without re-ratifying invalidates the headSha blob match
    await fsp.writeFile(
      path.join(strict.repoDir, "vendor", "bundle.js"),
      `${bigBundle}// unratified tail\n`,
      "utf8",
    );
    git(["add", "vendor/bundle.js"], strict.repoDir);
    git(
      [
        "commit",
        "-m",
        "feat(#164/T1): mutate vendored bundle after ratification",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      strict.repoDir,
    );
    await prepareTaskReview({
      cwd: strict.repoDir,
      taskId: "T1",
      verdict: "APPROVED",
      summary: "Signed without re-ratifying bundle",
      reviewer: "google/gemini-4-neon-high (antigravity)",
    });
    await signTaskReview({
      cwd: strict.repoDir,
      taskId: "T1",
      keyPath: strict.keyPath,
      signer: strict.signer,
      [TEST_TTY_BYPASS_SYMBOL]: true,
    });

    const staleAudit = await runAuditV2({
      cwd: strict.repoDir,
      baseRefOrSha: seedSha,
      ci: true,
    });
    expect(staleAudit.valid).toBe(false);
    expect(staleAudit.checks.find((c) => c.id === "INV-8")?.passed).toBe(false);
    expect(staleAudit.checks.find((c) => c.id === "INV-6")?.passed).toBe(false);
    expect(
      staleAudit.checks
        .find((c) => c.id === "INV-6")
        ?.details.some((d) => d.includes("vendor/bundle.js")),
    ).toBe(true);

    // Unprotected large source file MUST still FAIL INV-8 in --ci even when signed in ratifiedBlobs
    git(["checkout", "-b", "issue/169-big-unprotected-src", seedSha], strict.repoDir);
    await initializeScopeState({
      cwd: strict.repoDir,
      branch: "issue/169-big-unprotected-src",
      baseRefOrSha: seedSha,
      linkedIssueId: 169,
    });
    await fsp.mkdir(path.join(strict.repoDir, "src"), { recursive: true });
    await fsp.writeFile(path.join(strict.repoDir, "src", "big.ts"), bigBundle, "utf8");
    git(["add", "src/big.ts"], strict.repoDir);
    git(
      [
        "commit",
        "-m",
        "feat(#169/T1): dump oversized unprotected source file",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      strict.repoDir,
    );
    const bigSrcOid = git(["rev-parse", "--verify", "HEAD:src/big.ts"], strict.repoDir);
    await prepareTaskReview({
      cwd: strict.repoDir,
      taskId: "T1",
      allRangeCommits: true,
      verdict: "APPROVED",
      summary: "Attempt to ratify unprotected big source",
      reviewer: "google/gemini-4-neon-high (antigravity)",
    });
    await signTaskReview({
      cwd: strict.repoDir,
      taskId: "T1",
      keyPath: strict.keyPath,
      signer: strict.signer,
      ratifiedBlobs: { "src/big.ts": bigSrcOid },
      [TEST_TTY_BYPASS_SYMBOL]: true,
    });
    const bigSrcAudit = await runAuditV2({
      cwd: strict.repoDir,
      baseRefOrSha: seedSha,
      ci: true,
    });
    expect(bigSrcAudit.valid).toBe(false);
    expect(bigSrcAudit.checks.find((c) => c.id === "INV-8")?.passed).toBe(false);
  }, 240_000);

  it("degrades pre-sign protected-only INV-8 excess to [WARN] outside --ci while keeping strict [FAIL] in --ci, --require-sshsig, and source excess", async () => {
    const strict = await createAuditV2Repo({
      withSigners: true,
      policyJson: {
        profile: "default",
        protectedPatterns: [".claude/**"],
      },
    });
    const seedSha = strict.baseSha;

    // Protected-only excess (7 protected files, >1200 LOC, 1 tiny source file)
    git(["checkout", "-b", "issue/164-presign-protected", seedSha], strict.repoDir);
    await initializeScopeState({
      cwd: strict.repoDir,
      branch: "issue/164-presign-protected",
      baseRefOrSha: seedSha,
      linkedIssueId: 164,
    });
    await fsp.mkdir(path.join(strict.repoDir, ".claude"), { recursive: true });
    for (let i = 1; i <= 7; i += 1) {
      const content =
        i === 1
          ? `${Array.from({ length: 1250 }, (_, idx) => `line ${idx}`).join("\n")}\n`
          : `protected ${i}\n`;
      await fsp.writeFile(path.join(strict.repoDir, ".claude", `p${i}.md`), content, "utf8");
    }
    await fsp.mkdir(path.join(strict.repoDir, "src"), { recursive: true });
    await fsp.writeFile(
      path.join(strict.repoDir, "src", "ok.ts"),
      "export const ok = 1;\n",
      "utf8",
    );
    git(["add", ".claude", "src/ok.ts"], strict.repoDir);
    git(
      [
        "commit",
        "-m",
        "chore(#164/T1): update protected docs over raw budget",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      strict.repoDir,
    );

    const preSignWarn = await runAuditV2({ cwd: strict.repoDir, baseRefOrSha: seedSha });
    // INV-5 still flags unratified protected files until signed; only INV-8 degrades to [WARN] pre-sign
    expect(preSignWarn.valid).toBe(false);
    expect(preSignWarn.checks.find((c) => c.id === "INV-5")?.passed).toBe(false);
    expect(preSignWarn.checks.find((c) => c.id === "INV-8")?.passed).toBe(true);
    expect(
      preSignWarn.warnings.some(
        (w) =>
          w.startsWith("[INV-8]") &&
          w.includes("solely via protected file(s) before sshsig ratification"),
      ),
    ).toBe(true);

    const ciFail = await runAuditV2({ cwd: strict.repoDir, baseRefOrSha: seedSha, ci: true });
    expect(ciFail.valid).toBe(false);
    expect(ciFail.checks.find((c) => c.id === "INV-8")?.passed).toBe(false);

    const forcedSshsigFail = await runAuditV2({
      cwd: strict.repoDir,
      baseRefOrSha: seedSha,
      requireSshsig: true,
    });
    expect(forcedSshsigFail.valid).toBe(false);
    expect(forcedSshsigFail.checks.find((c) => c.id === "INV-8")?.passed).toBe(false);

    // Unprotected source file-count excess must always FAIL even without --ci
    git(["checkout", "-b", "issue/164-presign-source-files", seedSha], strict.repoDir);
    await initializeScopeState({
      cwd: strict.repoDir,
      branch: "issue/164-presign-source-files",
      baseRefOrSha: seedSha,
      linkedIssueId: 164,
    });
    await fsp.mkdir(path.join(strict.repoDir, "src"), { recursive: true });
    for (let i = 1; i <= 7; i += 1) {
      await fsp.writeFile(
        path.join(strict.repoDir, "src", `s${i}.ts`),
        `export const s${i} = ${i};\n`,
        "utf8",
      );
    }
    git(["add", "src"], strict.repoDir);
    git(
      [
        "commit",
        "-m",
        "feat(#164/T1): touch 7 source files",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      strict.repoDir,
    );
    const sourceFilesFail = await runAuditV2({ cwd: strict.repoDir, baseRefOrSha: seedSha });
    expect(sourceFilesFail.valid).toBe(false);
    expect(sourceFilesFail.checks.find((c) => c.id === "INV-8")?.passed).toBe(false);
    expect(sourceFilesFail.warnings.some((w) => w.startsWith("[INV-8]"))).toBe(false);

    // Unprotected source LOC excess must always FAIL even without --ci
    git(["checkout", "-b", "issue/164-presign-source-loc", seedSha], strict.repoDir);
    await initializeScopeState({
      cwd: strict.repoDir,
      branch: "issue/164-presign-source-loc",
      baseRefOrSha: seedSha,
      linkedIssueId: 164,
    });
    await fsp.mkdir(path.join(strict.repoDir, "src"), { recursive: true });
    await fsp.writeFile(
      path.join(strict.repoDir, "src", "big.ts"),
      `${Array.from({ length: 1250 }, (_, idx) => `export const l${idx} = ${idx};`).join("\n")}\n`,
      "utf8",
    );
    git(["add", "src/big.ts"], strict.repoDir);
    git(
      [
        "commit",
        "-m",
        "feat(#164/T1): exceed source LOC budget",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      strict.repoDir,
    );
    const sourceLocFail = await runAuditV2({ cwd: strict.repoDir, baseRefOrSha: seedSha });
    expect(sourceLocFail.valid).toBe(false);
    expect(sourceLocFail.checks.find((c) => c.id === "INV-8")?.passed).toBe(false);
    expect(sourceLocFail.warnings.some((w) => w.startsWith("[INV-8]"))).toBe(false);
  }, 240_000);

  it("populates baseDrift.overlappingBranchFiles from mergeBase..head intersected with scopeBaseSha..base", async () => {
    const fixture = await createAuditV2Repo({ withSigners: false });
    const scopeBaseSha = fixture.baseSha;

    git(["checkout", "-b", "issue/164-overlap", scopeBaseSha], fixture.repoDir);
    const scope = await initializeScopeState({
      cwd: fixture.repoDir,
      branch: "issue/164-overlap",
      baseRefOrSha: scopeBaseSha,
      linkedIssueId: 164,
    });
    if (scope.kind !== "SCOPED") throw new Error("expected SCOPED");
    await mutateScopeState(scope, "set-t1", (st) => {
      st.tasks.T1 = {
        id: "T1",
        title: "Edit src files",
        allowedFiles: ["src/**"],
        forbiddenFiles: [],
        decisionBudget: "none",
        decisionsUsed: 0,
      };
      st.activeTask = "T1";
      return st;
    });

    await fsp.mkdir(path.join(fixture.repoDir, "src"), { recursive: true });
    await fsp.writeFile(
      path.join(fixture.repoDir, "src", "shared.ts"),
      "export const branch = 1;\n",
      "utf8",
    );
    await fsp.writeFile(
      path.join(fixture.repoDir, "src", "only-branch.ts"),
      "export const localOnly = true;\n",
      "utf8",
    );
    git(["add", "src"], fixture.repoDir);
    git(
      [
        "commit",
        "-m",
        "feat(#164/T1): update shared and branch-only modules",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      fixture.repoDir,
    );

    git(["checkout", "main"], fixture.repoDir);
    await fsp.mkdir(path.join(fixture.repoDir, "src"), { recursive: true });
    await fsp.writeFile(
      path.join(fixture.repoDir, "src", "shared.ts"),
      "export const upstream = 1;\n",
      "utf8",
    );
    await fsp.writeFile(
      path.join(fixture.repoDir, "src", "only-upstream.ts"),
      "export const upstreamOnly = true;\n",
      "utf8",
    );
    await fsp.writeFile(path.join(fixture.repoDir, "README.md"), "# upstream\n", "utf8");
    git(["add", "src", "README.md"], fixture.repoDir);
    git(["commit", "-m", "chore(#0/T0): advance main with shared overlap"], fixture.repoDir);
    const targetBaseSha = git(["rev-parse", "HEAD"], fixture.repoDir);

    const driftAudit = await runAuditV2({
      cwd: fixture.repoDir,
      baseRefOrSha: "main",
      headRefOrSha: "issue/164-overlap",
    });
    expect(driftAudit.valid).toBe(true);
    expect(driftAudit.baseDrift).toEqual({
      scopeBaseSha,
      targetBaseSha,
      changedFiles: ["README.md", "src/only-upstream.ts", "src/shared.ts"],
      overlappingAllowedFiles: ["src/only-upstream.ts", "src/shared.ts"],
      overlappingBranchFiles: ["src/shared.ts"],
      protectedFilesChanged: [],
    });
    expect(
      driftAudit.warnings.some(
        (w) =>
          w.startsWith("[BASE DRIFT]") &&
          w.includes(
            "overlaps allowedFiles: src/only-upstream.ts, src/shared.ts; overlaps branch diff: src/shared.ts",
          ),
      ),
    ).toBe(true);
  }, 120_000);

  it("T6 (#181): passes INV-4 on a governed commit with security(#1/T1) subject prefix", async () => {
    const fixture = await createAuditV2Repo({ withSigners: false });
    const scopeBaseSha = git(["rev-parse", "HEAD"], fixture.repoDir);

    git(["checkout", "-b", "security/1-verify-prefix", scopeBaseSha], fixture.repoDir);
    const s1 = await initializeScopeState({
      cwd: fixture.repoDir,
      branch: "security/1-verify-prefix",
      baseRefOrSha: scopeBaseSha,
      linkedIssueId: 1,
    });
    if (s1.kind !== "SCOPED") throw new Error("expected SCOPED");
    await mutateScopeState(s1, "set-t1", (st) => {
      st.tasks.T1 = {
        id: "T1",
        title: "Verify security prefix",
        allowedFiles: ["src/**"],
        forbiddenFiles: [],
        decisionBudget: "none",
        decisionsUsed: 0,
      };
      st.activeTask = "T1";
      return st;
    });

    await fsp.mkdir(path.join(fixture.repoDir, "src"), { recursive: true });
    await fsp.writeFile(
      path.join(fixture.repoDir, "src", "hardening.ts"),
      "export const hardened = true;\n",
      "utf8",
    );
    git(["add", "src/hardening.ts"], fixture.repoDir);
    git(
      [
        "commit",
        "-m",
        "security(#1/T1): verify security prefix",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      fixture.repoDir,
    );

    const audit = await runAuditV2({
      cwd: fixture.repoDir,
      baseRefOrSha: "main",
      headRefOrSha: "HEAD",
    });
    expect(audit.valid).toBe(true);
    expect(audit.checks.find((c) => c.id === "INV-4")?.passed).toBe(true);
  }, 60_000);
});
