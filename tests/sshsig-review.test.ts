import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyReviewPairing,
  parseRoutingGatePolicy,
  prepareTaskReview,
  readPendingReview,
  readRangeCommits,
  resolveEnforcedGateFromRef,
  resolveLatestPendingReview,
  resolveSshKeygenBin,
  signTaskReview,
  TEST_TTY_BYPASS_SYMBOL,
  verifyAttestationSignature,
  verifyBranchReviews,
} from "../src/audit/sshsig-review.js";
import {
  appendCanonicalNote,
  REVIEWS_NOTES_REF,
  readCommitNotes,
  readCommitNotesBatch,
} from "../src/notes/ndjson-notes.js";
import {
  detectBranchRangeDrift,
  initializeScopeState,
  resolveGitWorkspace,
  resolveScope,
} from "../src/state/split-scope.js";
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

async function generateEd25519Keypair(
  dir: string,
  principal = "reviewer@example.com",
): Promise<{ keyPath: string; allowedSignersContent: string }> {
  const keyPath = path.join(dir, "id_ed25519_test");
  const sshKeygen = resolveSshKeygenBin();
  execFileSync(sshKeygen, ["-t", "ed25519", "-N", "", "-q", "-f", keyPath], {
    stdio: "ignore",
    shell: false,
  });
  const pubKey = (await fsp.readFile(`${keyPath}.pub`, "utf8")).trim();
  return { keyPath, allowedSignersContent: `${principal} ${pubKey}\n` };
}

async function setupReviewFixtureRepo(): Promise<{
  repo: string;
  keyPath: string;
  otherKeyAllowedSigners: string;
  baseSha: string;
}> {
  const repo = await makeTempDir("lognexus-sshsig-repo-");
  const keysDir = await makeTempDir("lognexus-sshsig-keys-");
  const { keyPath, allowedSignersContent } = await generateEd25519Keypair(
    keysDir,
    "reviewer@example.com",
  );
  const { allowedSignersContent: otherKeyAllowedSigners } = await generateEd25519Keypair(
    await makeTempDir("lognexus-sshsig-otherkey-"),
    "reviewer@example.com",
  );

  git(["init", "-b", "main"], repo);
  git(["config", "user.name", "Test Bot"], repo);
  git(["config", "user.email", "test@example.com"], repo);
  git(["config", "commit.gpgsign", "false"], repo);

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

afterEach(async () => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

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
});
