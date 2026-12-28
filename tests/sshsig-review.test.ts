import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCanonicalReviewPayload,
  classifyReviewPairing,
  parseRoutingGatePolicy,
  prepareTaskReview,
  REVIEW_DEV_TELEMETRY_MAX_LENGTH,
  type ReviewAttestationV1,
  readPendingReview,
  readRangeCommits,
  resolveEnforcedGateFromRef,
  resolveLatestPendingReview,
  sanitizeReviewDevTelemetryField,
  signTaskReview,
  TEST_TTY_BYPASS_SYMBOL,
  verifyAttestationSignature,
  verifyBranchReviews,
} from "../src/audit/sshsig-review.js";
import { handleReviewCli } from "../src/cli-v17.js";
import {
  appendCanonicalNote,
  REVIEWS_NOTES_REF,
  readCommitNotes,
  readCommitNotesBatch,
} from "../src/notes/ndjson-notes.js";
import {
  bindWorktreeToScope,
  detectBranchRangeDrift,
  gcOrphanScopes,
  initializeScopeState,
  resolveGitWorkspace,
  resolveScope,
} from "../src/state/split-scope.js";
import { SplitScopeError } from "../src/utils/ntfs-io.js";
import {
  cleanupFixtureDirs,
  createGitFixture,
  getCachedEd25519Keypair,
  makeTempDir,
} from "./helpers/git-fixture.js";

const { git, initRepo } = createGitFixture({ name: "Test Bot", email: "test@example.com" });

/** Cached per-worker keypair (`slot` 1 is a distinct foreign signer) as an allowed_signers line. */
function cachedKeypair(
  slot: number,
  principal = "reviewer@example.com",
): { keyPath: string; allowedSignersContent: string } {
  const { keyPath, publicKey } = getCachedEd25519Keypair(slot);
  return { keyPath, allowedSignersContent: `${principal} ${publicKey}\n` };
}

async function setupReviewFixtureRepo(): Promise<{
  repo: string;
  keyPath: string;
  otherKeyAllowedSigners: string;
  baseSha: string;
}> {
  const repo = await makeTempDir("lognexus-sshsig-repo-");
  const { keyPath, allowedSignersContent } = cachedKeypair(0, "reviewer@example.com");
  const { allowedSignersContent: otherKeyAllowedSigners } = cachedKeypair(
    1,
    "reviewer@example.com",
  );

  initRepo(repo);

  await fsp.mkdir(path.join(repo, ".lognexus"), { recursive: true });
  await fsp.writeFile(
    path.join(repo, ".lognexus", "routing.md"),
    "routing: auto\nreview_gate: auto\n",
    "utf8",
  );
  await fsp.writeFile(
    path.join(repo, ".lognexus", "allowed_signers"),
    allowedSignersContent,
    "utf8",
  );
  await fsp.writeFile(path.join(repo, "README.md"), "# seed\n", "utf8");
  git(["add", ".lognexus/routing.md", ".lognexus/allowed_signers", "README.md"], repo);
  git(["commit", "-m", "chore: seed base governance"], repo);
  const baseSha = git(["rev-parse", "HEAD"], repo);

  git(["checkout", "-b", "issue/125-sshsig-engine"], repo);
  await initializeScopeState({
    cwd: repo,
    branch: "issue/125-sshsig-engine",
    baseRefOrSha: baseSha,
    linkedIssueId: 125,
    plannedBy: "gemini/carbon",
  });

  await fsp.mkdir(path.join(repo, "src"), { recursive: true });
  await fsp.writeFile(path.join(repo, "src", "feature.ts"), "export const x = 1;\n", "utf8");
  git(["add", "src/feature.ts"], repo);
  git(
    [
      "commit",
      "-m",
      "feat(#125/T1): implement feature",
      "-m",
      "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
    ],
    repo,
  );

  return { repo, keyPath, otherKeyAllowedSigners, baseSha };
}

afterEach(cleanupFixtureDirs);

describe("Opt-In sshsig Review Attestation Engine (src/audit/sshsig-review.ts)", () => {
  it("resolves routing policy from base ref, classifies pairings, and enforces builder/gate blocks", async () => {
    const { repo, baseSha } = await setupReviewFixtureRepo();

    expect(parseRoutingGatePolicy("review_gate: auto\n")).toEqual({
      configuredGate: "auto",
      enforcedGate: "intra-fleet",
    });
    expect(resolveEnforcedGateFromRef(repo, baseSha)).toEqual({
      configuredGate: "auto",
      enforcedGate: "intra-fleet",
    });
    expect(
      classifyReviewPairing(
        ["google/gemini-4-hydrogen-high (antigravity)"],
        "google/gemini-4-neon-high (antigravity)",
      ),
    ).toBe("intra-fleet");
    expect(
      classifyReviewPairing(
        ["google/gemini-4-hydrogen-high (antigravity)"],
        "anthropic/claude-opus-5-5-high (antigravity)",
      ),
    ).toBe("cross-vendor");

    await expect(
      prepareTaskReview({
        cwd: repo,
        taskId: "T1",
        verdict: "APPROVED",
        summary: "Builder blocked",
        reviewer: "google/gemini-4-neon-high (antigravity)",
        env: { LOGNEXUS_ROLE: "builder" },
      }),
    ).rejects.toMatchObject({ code: "REVIEW_ROLE_FORBIDDEN" });

    await expect(
      prepareTaskReview({
        cwd: repo,
        taskId: "T1",
        verdict: "APPROVED",
        summary: "Same family blocked",
        reviewer: "google/gemini-4-hydrogen-high (antigravity)",
        env: {},
      }),
    ).rejects.toMatchObject({ code: "REVIEW_GATE_VIOLATION" });

    await expect(
      prepareTaskReview({
        cwd: repo,
        taskId: "T1",
        verdict: "APPROVED",
        summary: "Unresolved identity blocked",
        reviewer: "Gemini 3 (antigravity)",
        env: {},
      }),
    ).rejects.toMatchObject({ code: "REVIEW_GATE_VIOLATION" });
  });

  it("completes prepare -> sign -> verify flow, blocks tampered signatures/keys, and rejects non-ancestor signersFromRef", async () => {
    const { repo, keyPath, otherKeyAllowedSigners, baseSha } = await setupReviewFixtureRepo();
    const resolved = await resolveScope({ cwd: repo });
    expect(resolved.kind).toBe("SCOPED");

    const pending = await prepareTaskReview({
      cwd: repo,
      taskId: "T1",
      verdict: "APPROVED",
      summary: "T1 verified cleanly",
      reviewer: "google/gemini-4-neon-high (antigravity)",
      env: {},
    });
    expect(pending.observedPairing).toBe("intra-fleet");
    const reread = await readPendingReview({ cwd: repo, taskId: "T1" });
    expect(reread?.tipSha).toBe(pending.tipSha);

    // Non-interactive environment without bypass symbol must reject
    await expect(
      signTaskReview({
        cwd: repo,
        taskId: "T1",
        keyPath,
        signer: "reviewer@example.com",
        env: { LOGNEXUS_NONINTERACTIVE: "1" },
      }),
    ).rejects.toMatchObject({ code: "REVIEW_NONINTERACTIVE_FORBIDDEN" });

    const attestation = await signTaskReview({
      cwd: repo,
      taskId: "T1",
      keyPath,
      signer: "reviewer@example.com",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      [TEST_TTY_BYPASS_SYMBOL]: true,
    });
    expect(attestation.sig).toContain("BEGIN SSH SIGNATURE");
    expect(attestation.cliVersion).not.toBe("0.1.0");

    const storedNotes = readCommitNotes(repo, pending.tipSha, REVIEWS_NOTES_REF);
    expect(storedNotes.records).toHaveLength(1);

    const verified = await verifyBranchReviews({
      cwd: repo,
      baseRefOrSha: "main",
      headRefOrSha: "HEAD",
      signersFromRef: "main",
    });
    expect(verified.valid).toBe(true);
    expect(verified.headAttested).toBe(true);
    expect(verified.uncoveredCommits).toEqual([]);

    // Tampered summary must fail signature verification
    const tamperedCheck = await verifyAttestationSignature(
      { ...attestation, summary: "tampered" },
      fs.readFileSync(path.join(repo, ".lognexus", "allowed_signers"), "utf8"),
    );
    expect(tamperedCheck.valid).toBe(false);

    // Unauthorized signer key must fail branch verification
    const wrongSignerVerify = await verifyBranchReviews({
      cwd: repo,
      baseRefOrSha: "main",
      headRefOrSha: "HEAD",
      signersFromRef: "main",
      allowedSignersContent: otherKeyAllowedSigners,
    });
    expect(wrongSignerVerify.valid).toBe(false);
    expect(wrongSignerVerify.errors.some((e) => e.includes("Invalid sshsig"))).toBe(true);

    // MINOR-R2-2: signersFromRef pointing to feature HEAD (not an ancestor of base) must fail closed
    const nonAncestor = await verifyBranchReviews({
      cwd: repo,
      baseRefOrSha: baseSha,
      headRefOrSha: "HEAD",
      signersFromRef: "HEAD",
    });
    expect(nonAncestor.valid).toBe(false);
    expect(nonAncestor.errors[0]).toContain("must be an ancestor of base");
  }, 120_000);

  it("validates ratifiedBlobs (OID match, DELETED, and OID mismatch rejection)", async () => {
    const { repo, keyPath } = await setupReviewFixtureRepo();

    // Commit T2 touching protected surface (.lognexus/routing.md) + deleting deleted-file not present
    await fsp.writeFile(
      path.join(repo, ".lognexus", "routing.md"),
      "routing: auto\nreview_gate: cross-vendor\n",
      "utf8",
    );
    git(["add", ".lognexus/routing.md"], repo);
    git(
      [
        "commit",
        "-m",
        "chore(#125/T2): harden routing config",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      repo,
    );

    const routingBlobOid = git(["rev-parse", "--verify", "HEAD:.lognexus/routing.md"], repo);
    await prepareTaskReview({
      cwd: repo,
      taskId: "T2",
      verdict: "APPROVED",
      summary: "All commits + ratified blob",
      reviewer: "anthropic/claude-opus-5-5-high (antigravity)",
      allRangeCommits: true,
      env: {},
    });

    await expect(
      signTaskReview({
        cwd: repo,
        taskId: "T2",
        keyPath,
        signer: "reviewer@example.com",
        ratifiedBlobs: { ".lognexus/routing.md": "0".repeat(40) },
        [TEST_TTY_BYPASS_SYMBOL]: true,
      }),
    ).rejects.toThrowError(SplitScopeError);

    const signed = await signTaskReview({
      cwd: repo,
      taskId: "T2",
      keyPath,
      signer: "reviewer@example.com",
      ratifiedBlobs: {
        ".lognexus/routing.md": routingBlobOid,
        ".lognexus/obsolete.json": "deleted",
      },
      [TEST_TTY_BYPASS_SYMBOL]: true,
    });
    expect(signed.ratifiedBlobs).toEqual({
      ".lognexus/routing.md": routingBlobOid,
      ".lognexus/obsolete.json": "DELETED",
    });

    const verified = await verifyBranchReviews({
      cwd: repo,
      baseRefOrSha: "main",
      headRefOrSha: "HEAD",
      signersFromRef: "main",
    });
    expect(verified.valid).toBe(true);
    expect(verified.ratifiedBlobs[".lognexus/routing.md"]).toBe(routingBlobOid);
  }, 120_000);

  it("T6 (B1/B2): rejects CLI flag refs, prevents older signersFromRef from weakening base policy/gate, and isolates invalid attestation reviewers", async () => {
    const { repo, keyPath, baseSha } = await setupReviewFixtureRepo();
    await expect(
      verifyBranchReviews({
        cwd: repo,
        baseRefOrSha: "--upload-pack=evil",
        headRefOrSha: "HEAD",
      }),
    ).rejects.toMatchObject({ code: "INVALID_CLI_ARGS" });

    // Harden policy.json + cross-vendor gate on base HEAD while keeping baseSha as an older ancestor
    await fsp.writeFile(
      path.join(repo, ".lognexus", "routing.md"),
      "routing: auto\nreview_gate: cross-vendor\n",
      "utf8",
    );
    await fsp.writeFile(
      path.join(repo, ".lognexus", "policy.json"),
      JSON.stringify({ profile: "default", protectedPatterns: [".lognexus/**"] }, null, 2),
      "utf8",
    );
    git(["checkout", "main"], repo);
    git(["add", ".lognexus/routing.md", ".lognexus/policy.json"], repo);
    git(["commit", "-m", "chore(#0/T0): harden base gate and protected patterns"], repo);
    const hardenedBaseSha = git(["rev-parse", "HEAD"], repo);

    git(["checkout", "-b", "issue/126-b2-hardening", hardenedBaseSha], repo);
    await initializeScopeState({
      cwd: repo,
      branch: "issue/126-b2-hardening",
      baseRefOrSha: hardenedBaseSha,
      linkedIssueId: 126,
    });
    await fsp.writeFile(path.join(repo, "work.ts"), "export const x = 1;\n", "utf8");
    git(["add", "work.ts"], repo);
    git(
      [
        "commit",
        "-m",
        "feat(#126/T1): add work",
        "-m",
        "Authored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      repo,
    );

    // Attach an sshsig attestation signed with an unresolved reviewer identity directly in notes
    const tipSha = git(["rev-parse", "HEAD"], repo);
    const treeSha = git(["rev-parse", "--verify", "HEAD^{tree}"], repo);
    await appendCanonicalNote(
      repo,
      tipSha,
      {
        v: 1,
        scope: "issue__126-b2-hardening",
        task: "T1",
        verdict: "APPROVED",
        commits: [tipSha],
        taskBaseSha: hardenedBaseSha,
        tipSha,
        treeSha,
        authorFamily: "gemini/hydrogen",
        reviewer: "Gemini 3.8 (antigravity)",
        reviewerFamily: "gemini/unresolved",
        signer: "reviewer@example.com",
        summary: "bypass test",
        cliVersion: "1.6.5",
        ts: new Date().toISOString(),
        sig: "-----BEGIN SSH SIGNATURE-----\ninvalid\n-----END SSH SIGNATURE-----",
      },
      REVIEWS_NOTES_REF,
    );

    // Older ancestor baseSha (which lacks cross-vendor/policy.json) must NOT weaken gate or throw uncaught
    const verified = await verifyBranchReviews({
      cwd: repo,
      baseRefOrSha: hardenedBaseSha,
      headRefOrSha: "HEAD",
      signersFromRef: baseSha,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    expect(verified.valid).toBe(false);
    expect(verified.errors.length).toBeGreaterThan(0);
    expect(keyPath).toBeTruthy();
  }, 120_000);

  it("T2 (#141): extends readRangeCommits (%T + Planned-by), honors preloaded verifyBranchReviews, and resolves latest pending review in reverse natural order", async () => {
    const { repo, keyPath, baseSha } = await setupReviewFixtureRepo();

    await fsp.writeFile(path.join(repo, "mod.ts"), "export const v = 1;\n", "utf8");
    git(["add", "mod.ts"], repo);
    git(
      [
        "commit",
        "-m",
        "feat(#141/T1): seed mod",
        "-m",
        "Planned-by: google/gemini-4-carbon-high (antigravity)\nAuthored-by: google/gemini-4-hydrogen-high (antigravity)",
      ],
      repo,
    );
    const t1Sha = git(["rev-parse", "HEAD"], repo);
    const t1Tree = git(["rev-parse", "--verify", `${t1Sha}^{tree}`], repo);

    await prepareTaskReview({
      cwd: repo,
      taskId: "T1",
      verdict: "APPROVED",
      summary: "T1 signed",
      reviewer: "google/gemini-4-neon-high (antigravity)",
    });
    await signTaskReview({
      cwd: repo,
      taskId: "T1",
      keyPath,
      signer: "reviewer@example.com",
      [TEST_TTY_BYPASS_SYMBOL]: true,
    });

    const rangeCommits = readRangeCommits(repo, baseSha, t1Sha);
    expect(rangeCommits).toHaveLength(2);
    expect(rangeCommits[1]?.treeSha).toBe(t1Tree);
    expect(rangeCommits[1]?.plannedBy).toEqual(["google/gemini-4-carbon-high (antigravity)"]);

    const reviewNotes = readCommitNotesBatch(
      repo,
      rangeCommits.map((c) => c.sha),
      REVIEWS_NOTES_REF,
    );
    const ws = resolveGitWorkspace(repo);
    const branchDrift = detectBranchRangeDrift(
      ws,
      baseSha,
      t1Sha,
      { allowedFiles: ["**/*"], forbiddenFiles: [] },
      { ratifiedBlobs: {} },
    );

    const direct = await verifyBranchReviews({
      cwd: repo,
      baseRefOrSha: baseSha,
      headRefOrSha: t1Sha,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    const preloaded = await verifyBranchReviews({
      cwd: repo,
      baseRefOrSha: baseSha,
      headRefOrSha: t1Sha,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      preloaded: { rangeCommits, reviewNotes, branchDrift },
    });
    expect(preloaded.valid).toBe(true);
    expect(preloaded).toEqual(direct);

    // resolveLatestPendingReview: null before any new pending, reverse natural sort (T10 > T2 > T1), and explicit taskId delegation
    const scope = await resolveScope({ cwd: repo });
    if (scope.kind !== "SCOPED") throw new Error("expected SCOPED");
    const reviewsDir = path.join(scope.scopeDir, "reviews");
    await fsp.rm(reviewsDir, { recursive: true, force: true });
    expect(await resolveLatestPendingReview({ cwd: repo })).toBeNull();

    await fsp.mkdir(reviewsDir, { recursive: true });
    await fsp.writeFile(path.join(reviewsDir, "..bad.pending.json"), "{}", "utf8");
    await fsp.writeFile(path.join(reviewsDir, "ignored.txt"), "x", "utf8");

    const basePending = await readPendingReview({ cwd: repo, taskId: "T1" });
    expect(basePending).toBeNull();

    const makeStubPending = (task: string) => ({
      v: 1,
      scope: scope.scopeKey,
      task,
      verdict: "APPROVED",
      summary: `Summary ${task}`,
      commits: [t1Sha],
      taskBaseSha: baseSha,
      tipSha: t1Sha,
      treeSha: t1Tree,
      authorFamily: "gemini/hydrogen",
      reviewer: "google/gemini-4-neon-high (antigravity)",
      reviewerFamily: "gemini/neon",
      gateMode: "intra-fleet",
      preparedAt: new Date().toISOString(),
    });
    await fsp.writeFile(
      path.join(reviewsDir, "T2.pending.json"),
      JSON.stringify(makeStubPending("T2")),
      "utf8",
    );
    await fsp.writeFile(
      path.join(reviewsDir, "T10.pending.json"),
      JSON.stringify(makeStubPending("T10")),
      "utf8",
    );
    await fsp.writeFile(
      path.join(reviewsDir, "T1.pending.json"),
      JSON.stringify(makeStubPending("T1")),
      "utf8",
    );

    const latest = await resolveLatestPendingReview({ cwd: repo });
    expect(latest?.task).toBe("T10");
    const explicit = await resolveLatestPendingReview({ cwd: repo, taskId: "T2" });
    expect(explicit?.task).toBe("T2");
  }, 120_000);

  it("T2 (#175): sanitizes devTelemetry (500-char cap), keeps Zero OSS Note Leak, resolves archived reviews and tipSha, and tracks lastWorktreePath", async () => {
    const { repo, keyPath } = await setupReviewFixtureRepo();

    // Sanitization (C0, DEL, ANSI CSI/OSC, and C1 controls U+0080-U+009F) & 500-char cap
    expect(
      sanitizeReviewDevTelemetryField("  \u001b[31mflag\u001b[0m\x00\x07\n\tneeds   cleanup\x7f  "),
    ).toBe("flag needs cleanup");
    expect(
      sanitizeReviewDevTelemetryField(
        "c1\u0080\u0085\u008f\u0090\u009b31m-clean-\u009c\u009d\u009fend",
      ),
    ).toBe("c1-clean-end");
    expect(
      sanitizeReviewDevTelemetryField("\u001b]0;title\u0007\u001b[1;32m\u0080\u009f  \n\t\x01  "),
    ).toBeNull();
    const oversized = `prefix ${"x".repeat(600)}`;
    const capped = sanitizeReviewDevTelemetryField(oversized);
    expect(capped).not.toBeNull();
    expect(capped?.length).toBe(REVIEW_DEV_TELEMETRY_MAX_LENGTH);

    // Omitted / whitespace-only fields omit devTelemetry completely from .pending.json
    const emptyPending = await prepareTaskReview({
      cwd: repo,
      taskId: "T1",
      verdict: "APPROVED",
      summary: "No dev telemetry",
      reviewer: "google/gemini-4-neon-high (antigravity)",
      cliFriction: "  \u001b[31m\n\t\x00  ",
      env: {},
    });
    expect("devTelemetry" in emptyPending).toBe(false);

    // Non-empty devTelemetry is sanitized and persisted in .pending.json
    const pendingWithTelemetry = await prepareTaskReview({
      cwd: repo,
      taskId: "T1",
      verdict: "APPROVED",
      summary: "T1 approved with local dev telemetry",
      reviewer: "google/gemini-4-neon-high (antigravity)",
      cliFriction: "\u001b[33mExtra flag\u001b[0m\nneeded\x00 on retry",
      contractDrift: "y".repeat(620),
      templateUx: "   ",
      env: {},
    });
    expect(pendingWithTelemetry.devTelemetry).toEqual({
      cliFriction: "Extra flag needed on retry",
      contractDrift: "y".repeat(500),
      templateUx: null,
    });
    const reread = await readPendingReview({ cwd: repo, taskId: "T1" });
    expect(reread?.devTelemetry).toEqual(pendingWithTelemetry.devTelemetry);

    // CRITICAL (Zero OSS Note Leak): devTelemetry MUST be absent from ReviewAttestationV1,
    // buildCanonicalReviewPayload(), and refs/notes/lognexus-reviews
    const attestation = await signTaskReview({
      cwd: repo,
      taskId: "T1",
      keyPath,
      signer: "reviewer@example.com",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      [TEST_TTY_BYPASS_SYMBOL]: true,
    });
    expect("devTelemetry" in (attestation as unknown as Record<string, unknown>)).toBe(false);
    const canonicalPayload = buildCanonicalReviewPayload(attestation);
    expect(canonicalPayload).not.toContain("devTelemetry");
    expect(canonicalPayload).not.toContain("Extra flag needed on retry");

    // T3 (#175): injecting unsigned devTelemetry into a signed attestation must NOT verify
    const injectedAttestation = {
      ...attestation,
      ...({ devTelemetry: pendingWithTelemetry.devTelemetry } as Record<string, unknown>),
    } as ReviewAttestationV1;
    expect(buildCanonicalReviewPayload(injectedAttestation)).toContain("devTelemetry");
    const allowedSigners = fs.readFileSync(path.join(repo, ".lognexus", "allowed_signers"), "utf8");
    const injectedCheck = await verifyAttestationSignature(injectedAttestation, allowedSigners);
    expect(injectedCheck.valid).toBe(false);

    const storedNotes = readCommitNotes(repo, pendingWithTelemetry.tipSha, REVIEWS_NOTES_REF);
    expect(storedNotes.records).toHaveLength(1);
    const serializedNote = JSON.stringify(storedNotes.records[0]);
    expect(serializedNote).not.toContain("devTelemetry");
    expect(serializedNote).not.toContain("Extra flag needed on retry");
    expect(serializedNote).not.toContain("y".repeat(50));

    const verified = await verifyBranchReviews({
      cwd: repo,
      baseRefOrSha: "main",
      headRefOrSha: "HEAD",
      signersFromRef: "main",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    expect(verified.valid).toBe(true);

    // Tampered note with unsigned devTelemetry fails verifyBranchReviews fail-closed
    const tamperedReviewNotes = new Map([
      [
        pendingWithTelemetry.tipSha,
        {
          records: [injectedAttestation],
          malformedLines: [],
          isLegacyMultiline: false,
        },
      ],
    ]);
    const tamperedBranchVerify = await verifyBranchReviews({
      cwd: repo,
      baseRefOrSha: "main",
      headRefOrSha: "HEAD",
      signersFromRef: "main",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      preloaded: { reviewNotes: tamperedReviewNotes },
    });
    expect(tamperedBranchVerify.valid).toBe(false);
    expect(tamperedBranchVerify.errors.some((e) => e.includes("devTelemetry"))).toBe(true);

    // Linked worktree persists lastWorktreePath on scope state and survives archiving
    const wtParent = await makeTempDir("lognexus-review-wt-");
    const wtDir = path.join(wtParent, "wt-bind");
    git(["worktree", "add", "--detach", wtDir, "HEAD"], repo);
    try {
      const wtReal = fs.realpathSync.native(wtDir);
      await bindWorktreeToScope({
        cwd: wtDir,
        scope: "issue__125-sshsig-engine",
      });
      const afterBind = await resolveScope({
        cwd: repo,
        explicitScope: "issue__125-sshsig-engine",
      });
      expect(afterBind.kind).toBe("SCOPED");
      if (afterBind.kind === "SCOPED") {
        expect(afterBind.state?.lastWorktreePath).toBe(wtReal);
      }

      // Also verify initializeScopeState from a linked worktree sets lastWorktreePath
      git(["checkout", "-b", "issue/129-wt-init", "main"], wtDir);
      const wtInit = await initializeScopeState({
        cwd: wtDir,
        branch: "issue/129-wt-init",
        baseRefOrSha: "main",
        linkedIssueId: 129,
      });
      expect(wtInit.state?.lastWorktreePath).toBe(wtReal);
    } finally {
      git(["worktree", "remove", "--force", wtDir], repo);
    }

    // Merge branch into main and archive scope -> <gitCommonDir>/lognexus/archive/<scopeKey>__merged-.../
    const t1TipSha = pendingWithTelemetry.tipSha;
    git(["checkout", "main"], repo);
    git(["merge", "--no-ff", "issue/125-sshsig-engine", "-m", "Merge issue/125"], repo);
    const gcRes = await gcOrphanScopes({ cwd: repo, baseBranch: "main", pruneBranches: false });
    expect(gcRes.archived).toContain("issue__125-sshsig-engine");

    const ws = resolveGitWorkspace(repo);
    const archiveRoot = path.join(ws.gitCommonDir, "lognexus", "archive");
    const archiveDirs = (await fsp.readdir(archiveRoot)).filter((d) =>
      d.startsWith("issue__125-sshsig-engine__merged-"),
    );
    expect(archiveDirs.length).toBe(1);
    const archivedState = JSON.parse(
      await fsp.readFile(path.join(archiveRoot, archiveDirs[0] as string, "state.json"), "utf8"),
    ) as { lastWorktreePath?: string };
    expect(typeof archivedState.lastWorktreePath).toBe("string");

    // Without includeArchived, archived tipSha is not found
    expect(
      await resolveLatestPendingReview({ cwd: repo, tipSha: t1TipSha, includeArchived: false }),
    ).toBeNull();

    // With includeArchived: true, finds archived pending review and filters by tipSha
    const archivedFound = await resolveLatestPendingReview({
      cwd: repo,
      tipSha: t1TipSha,
      includeArchived: true,
    });
    expect(archivedFound).not.toBeNull();
    expect(archivedFound?.task).toBe("T1");
    expect(archivedFound?.tipSha).toBe(t1TipSha);
    expect(archivedFound?.devTelemetry?.cliFriction).toBe("Extra flag needed on retry");

    // Non-matching tipSha returns null even with includeArchived: true
    expect(
      await resolveLatestPendingReview({
        cwd: repo,
        tipSha: "f".repeat(40),
        includeArchived: true,
      }),
    ).toBeNull();

    // Spanning archived scopes sorts newest preparedAt first
    const newerArchiveDir = path.join(
      archiveRoot,
      "issue__130-newer__merged-2026-12-28T23-59-59-000Z",
      "reviews",
    );
    await fsp.mkdir(newerArchiveDir, { recursive: true });
    await fsp.writeFile(
      path.join(newerArchiveDir, "T2.pending.json"),
      JSON.stringify({
        ...pendingWithTelemetry,
        scope: "issue__130-newer",
        task: "T2",
        tipSha: "a".repeat(40),
        preparedAt: "2099-01-01T00:00:00.000Z",
      }),
      "utf8",
    );
    const newestArchived = await resolveLatestPendingReview({
      cwd: repo,
      includeArchived: true,
    });
    expect(newestArchived?.scope).toBe("issue__130-newer");
    expect(newestArchived?.task).toBe("T2");
    const pinnedOldByTip = await resolveLatestPendingReview({
      cwd: repo,
      tipSha: t1TipSha,
      includeArchived: true,
    });
    expect(pinnedOldByTip?.scope).toBe("issue__125-sshsig-engine");

    // CLI review prepare flags & builder role guard
    await expect(
      handleReviewCli([
        "prepare",
        "T1",
        "--verdict",
        "APPROVED",
        "--summary",
        "blocked",
        "--reviewer",
        "google/gemini-4-neon-high (antigravity)",
        "--role",
        "builder",
        "--cli-friction",
        "blocked",
      ]),
    ).rejects.toMatchObject({ code: "REVIEW_ROLE_FORBIDDEN" });

    // CLI review prepare passes --cli-friction, --contract-drift, --template-ux to prepareTaskReview
    const cliFixture = await setupReviewFixtureRepo();
    const prevCwd = process.cwd();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      process.chdir(cliFixture.repo);
      const exitCode = await handleReviewCli([
        "prepare",
        "T1",
        "--verdict",
        "APPROVED",
        "--summary",
        "CLI telemetry pass-through",
        "--reviewer",
        "google/gemini-4-neon-high (antigravity)",
        "--cli-friction",
        "\u001b[31mcli flag friction\u001b[0m",
        "--contract-drift",
        "minor\ndrift",
        "--template-ux",
        "clear\tprompt",
      ]);
      expect(exitCode).toBe(0);
      const cliPending = await readPendingReview({ cwd: cliFixture.repo, taskId: "T1" });
      expect(cliPending?.devTelemetry).toEqual({
        cliFriction: "cli flag friction",
        contractDrift: "minor drift",
        templateUx: "clear prompt",
      });
    } finally {
      process.chdir(prevCwd);
      logSpy.mockRestore();
    }
  }, 120_000);
});
