import { execFileSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { execGitBatchCatFile, validateSafeObjectId } from "../src/git/git-safe.js";
import * as publicApi from "../src/index.js";
import {
  appendCanonicalNote,
  assertReviewsNotRewritable,
  canonicalizeJson,
  configureNotesSync,
  globPatternToCaseInsensitiveRegex,
  LOGNEXUS_NOTES_REF,
  parseNoteRecords,
  REVIEWS_NOTES_REF,
  readCommitNotes,
  readCommitNotesBatch,
  syncNotes,
} from "../src/notes/ndjson-notes.js";
import { attachNote, exportNotesJsonl, getNote, searchNotesMemory } from "../src/notes/notes.js";
import { SplitScopeError } from "../src/utils/ntfs-io.js";

const tempDirs: string[] = [];

async function makeTempGitRepo(prefix = "lognexus-ndjson-"): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore", shell: false });
  execFileSync("git", ["config", "user.name", "Test Bot"], {
    cwd: dir,
    stdio: "ignore",
    shell: false,
  });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
    stdio: "ignore",
    shell: false,
  });
  await fsp.writeFile(path.join(dir, "README.md"), "# Seed\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore", shell: false });
  execFileSync("git", ["commit", "-m", "chore(#119/T1): seed commit"], {
    cwd: dir,
    stdio: "ignore",
    shell: false,
  });
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Canonical NDJSON codec and dual reader (src/notes/ndjson-notes.ts)", () => {
  it("serializes nested JSON deterministically onto a single line without undefined fields", () => {
    const a = canonicalizeJson({
      z: 1,
      a: { d: "x", b: [3, { k2: 2, k1: 1 }], drop: undefined },
      skip: undefined,
    });
    const b = canonicalizeJson({
      a: { b: [3, { k1: 1, k2: 2 }], d: "x" },
      z: 1,
    });

    expect(a).toBe(b);
    expect(a).toBe('{"a":{"b":[3,{"k1":1,"k2":2}],"d":"x"},"z":1}');
    expect(a).not.toContain("\n");
    expect(() => canonicalizeJson(undefined)).toThrowError(SplitScopeError);
  });

  it("parses empty notes, legacy multiline JSON, 1-line NDJSON, and multi-record cat_sort_uniq NDJSON", () => {
    expect(parseNoteRecords(null)).toEqual({
      records: [],
      malformedLines: [],
      isLegacyMultiline: false,
    });
    expect(parseNoteRecords("  \n\t  ")).toEqual({
      records: [],
      malformedLines: [],
      isLegacyMultiline: false,
    });

    const legacyPretty = JSON.stringify({ issue: { id: 119 }, subtask: { id: "T1" } }, null, 2);
    expect(parseNoteRecords(legacyPretty)).toEqual({
      records: [{ issue: { id: 119 }, subtask: { id: "T1" } }],
      malformedLines: [],
      isLegacyMultiline: true,
    });

    const oneLineNdjson = '{"issue":{"id":119},"subtask":{"id":"T1"}}\n';
    expect(parseNoteRecords(oneLineNdjson)).toEqual({
      records: [{ issue: { id: 119 }, subtask: { id: "T1" } }],
      malformedLines: [],
      isLegacyMultiline: false,
    });

    const multiNdjson = [
      '{"issue":{"id":119},"subtask":{"id":"T1"}}',
      "",
      '{"issue":{"id":119},"subtask":{"id":"T2"},"tier":"tier-2"}',
      "",
    ].join("\n");
    expect(parseNoteRecords(multiNdjson)).toEqual({
      records: [
        { issue: { id: 119 }, subtask: { id: "T1" } },
        { issue: { id: 119 }, subtask: { id: "T2" }, tier: "tier-2" },
      ],
      malformedLines: [],
      isLegacyMultiline: false,
    });
  });

  it("collects malformed lines non-destructively and fails closed in strict mode with NOTES_MALFORMED", () => {
    const mixed = [
      '{"issue":{"id":119},"subtask":{"id":"T1"}}',
      "not-valid-json",
      "[1, 2, 3]",
      '{"issue":{"id":119},"subtask":{"id":"T2"}}',
    ].join("\n");

    const lenient = parseNoteRecords(mixed);
    expect(lenient.isLegacyMultiline).toBe(false);
    expect(lenient.records).toHaveLength(2);
    expect(lenient.malformedLines).toEqual(["not-valid-json", "[1, 2, 3]"]);

    let caught: unknown;
    try {
      parseNoteRecords(mixed, { strict: true });
    } catch (err: unknown) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SplitScopeError);
    expect((caught as SplitScopeError).code).toBe("NOTES_MALFORMED");
  });

  it("reads multi-record NDJSON notes via readCommitNotes, searchNotesMemory, and exportNotesJsonl while keeping 1.6.5 attachNote pretty-printed", async () => {
    const repo = await makeTempGitRepo();

    const empty = readCommitNotes(repo, "HEAD", LOGNEXUS_NOTES_REF);
    expect(empty).toEqual({ records: [], malformedLines: [], isLegacyMultiline: false });

    const prettyLegacy = JSON.stringify(
      { issue: { id: 119 }, subtask: { id: "T1", title: "Legacy" }, tier: "tier-2" },
      null,
      2,
    );
    attachNote(prettyLegacy, "HEAD", { cwd: repo });
    const rawStored = getNote("HEAD", { cwd: repo });
    expect(rawStored).not.toBeNull();
    expect(rawStored).toContain("\n");
    expect(() => JSON.parse(rawStored ?? "")).not.toThrow();

    await fsp.writeFile(path.join(repo, "a.ts"), "export const a = 1;\n", "utf8");
    execFileSync("git", ["add", "a.ts"], { cwd: repo, stdio: "ignore", shell: false });
    execFileSync("git", ["commit", "-m", "feat(#120/T2): ndjson commit"], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });

    const twoRecords = [
      canonicalizeJson({
        issue: { id: 120 },
        subtask: { id: "T1", title: "First" },
        tier: "tier-3",
      }),
      canonicalizeJson({
        issue: { id: 120 },
        subtask: { id: "T2", title: "Second NDJSON" },
        tier: "tier-2",
      }),
    ].join("\n");
    attachNote(`${twoRecords}\n`, "HEAD", { cwd: repo });

    const parsed = readCommitNotes<{ subtask?: { id?: string } }>(repo, "HEAD", LOGNEXUS_NOTES_REF);
    expect(parsed.records.map((r) => r.subtask?.id)).toEqual(["T1", "T2"]);

    const searched = searchNotesMemory(repo, { issue: 120 });
    expect(searched).toHaveLength(1);
    expect(searched[0]?.subtaskId).toBe("T2");
    expect(searched[0]?.subtaskTitle).toBe("Second NDJSON");

    const exported = exportNotesJsonl(repo, { issue: "120" });
    expect(exported.count).toBe(2);
    const exportedRecords = exported.jsonl
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { note: { subtask?: { id?: string } } });
    expect(exportedRecords.map((r) => r.note.subtask?.id)).toEqual(["T1", "T2"]);
  });

  it("appendCanonicalNote writes deduplicated NDJSON and syncNotes enforces R2-m1 NOTES_LEGACY_MULTILINE before cat_sort_uniq", async () => {
    const bareRemote = await fsp.mkdtemp(path.join(os.tmpdir(), "lognexus-ndjson-remote-"));
    tempDirs.push(bareRemote);
    execFileSync("git", ["init", "--bare", bareRemote], { stdio: "ignore", shell: false });

    const repo = await makeTempGitRepo("lognexus-sync-r2m1-");
    execFileSync("git", ["remote", "add", "origin", bareRemote], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });
    await fsp.writeFile(path.join(repo, "init.txt"), "hello\n", "utf8");
    execFileSync("git", ["add", "init.txt"], { cwd: repo, stdio: "ignore", shell: false });
    execFileSync("git", ["commit", "-m", "feat(#125/T1): seed repo"], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });
    execFileSync("git", ["push", "-u", "origin", "main"], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });

    await appendCanonicalNote(repo, "HEAD", {
      issue: { id: 125 },
      subtask: { id: "T1", title: "NDJSON" },
    });
    await appendCanonicalNote(repo, "HEAD", {
      issue: { id: 125 },
      subtask: { id: "T1", title: "NDJSON" },
    });
    const dedupRead = readCommitNotes(repo, "HEAD", LOGNEXUS_NOTES_REF);
    expect(dedupRead.records).toHaveLength(1);

    // Attach legacy multiline JSON note and push raw ref before calling syncNotes without normalize
    const legacy = JSON.stringify(
      { issue: { id: 125 }, subtask: { id: "T1", title: "Legacy" } },
      null,
      2,
    );
    attachNote(legacy, "HEAD", { cwd: repo });

    expect(() => syncNotes({ cwd: repo, remote: "origin", push: false })).toThrowError(
      SplitScopeError,
    );
    try {
      syncNotes({ cwd: repo, remote: "origin", push: false });
    } catch (err) {
      expect((err as SplitScopeError).code).toBe("NOTES_LEGACY_MULTILINE");
    }

    const synced = syncNotes({ cwd: repo, remote: "origin", push: true, normalize: true });
    expect(synced.remoteExists).toBe(true);
    expect(synced.normalizedCount).toBeGreaterThanOrEqual(1);
    const afterNorm = readCommitNotes(repo, "HEAD", LOGNEXUS_NOTES_REF);
    expect(afterNorm.isLegacyMultiline).toBe(false);
    expect(afterNorm.records).toHaveLength(1);
  }, 120_000);

  it("T6 (B1/NB5): rejects CLI option injection on remote/commitRef/notesRef and aborts syncNotes before mutating git config", async () => {
    const bareRemote = await fsp.mkdtemp(path.join(os.tmpdir(), "lognexus-ndjson-r2-"));
    tempDirs.push(bareRemote);
    execFileSync("git", ["init", "--bare", bareRemote], { stdio: "ignore", shell: false });

    const repo = await makeTempGitRepo("lognexus-sync-r2-");
    execFileSync("git", ["remote", "add", "origin", bareRemote], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });
    await fsp.writeFile(path.join(repo, "a.txt"), "a\n", "utf8");
    execFileSync("git", ["add", "a.txt"], { cwd: repo, stdio: "ignore", shell: false });
    execFileSync("git", ["commit", "-m", "feat(#125/T6): seed"], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });

    expect(() => readCommitNotes(repo, "--upload-pack=evil", LOGNEXUS_NOTES_REF)).toThrowError(
      SplitScopeError,
    );
    expect(() => readCommitNotes(repo, "HEAD", "--ref=evil")).toThrowError(SplitScopeError);
    await expect(
      appendCanonicalNote(repo, "HEAD", { a: 1 }, "--upload-pack=evil"),
    ).rejects.toMatchObject({ code: "INVALID_CLI_ARGS" });
    expect(() => syncNotes({ cwd: repo, remote: "--upload-pack=evil" })).toThrowError(
      SplitScopeError,
    );

    const legacy = JSON.stringify({ issue: { id: 125 }, subtask: { id: "T1" } }, null, 2);
    attachNote(legacy, "HEAD", { cwd: repo });

    expect(() => syncNotes({ cwd: repo, remote: "origin", push: false })).toThrowError(
      SplitScopeError,
    );
    // NB5: R2-m1 guard runs BEFORE configureNotesSync mutates .git/config
    let mergeStrategyExit = 0;
    try {
      execFileSync("git", ["config", "--get", "notes.lognexus.mergeStrategy"], {
        cwd: repo,
        stdio: "ignore",
        shell: false,
      });
    } catch {
      mergeStrategyExit = 1;
    }
    expect(mergeStrategyExit).toBe(1);
  }, 120_000);

  it("blocks exact and wildmatch notes.rewriteRef / GIT_NOTES_REWRITE_REF patterns covering reviews ref", async () => {
    const repo = await makeTempGitRepo("lognexus-rewrite-guard-");
    expect(() => assertReviewsNotRewritable(repo, {})).not.toThrow();

    for (const envPattern of [
      REVIEWS_NOTES_REF,
      "refs/notes/*",
      "refs/notes/lognexus-*",
      "refs/notes/lognexus-review?",
      "refs/notes/lognexus-review[s]",
      "refs/notes/log*",
    ]) {
      expect(() =>
        assertReviewsNotRewritable(repo, {
          GIT_NOTES_REWRITE_REF: `refs/notes/other:${envPattern}`,
        }),
      ).toThrowError(SplitScopeError);
    }

    expect(() =>
      assertReviewsNotRewritable(repo, { GIT_NOTES_REWRITE_REF: "refs/notes/unrelated" }),
    ).not.toThrow();

    execFileSync("git", ["config", "notes.rewriteRef", "refs/notes/lognexus-*"], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });
    expect(() => assertReviewsNotRewritable(repo, {})).toThrowError(SplitScopeError);
  });

  it("T1 (v1.7.0): emits 1-line canonical NDJSON from attachCurrentStateToCommit and exports seal/auditV2 API without ship symbols", async () => {
    const repo = await makeTempGitRepo("lognexus-t1-api-");
    const payload = publicApi.attachCurrentStateToCommit("HEAD", {
      cwd: repo,
      tier: "tier-2",
      author: "google/gemini-4-hydrogen-high (antigravity)",
    });
    expect(payload.tier).toBe("tier-2");
    const raw = getNote("HEAD", { cwd: repo });
    expect(raw).not.toBeNull();
    expect(raw).not.toContain("\n");
    expect(JSON.parse(raw as string)).toMatchObject({ generator: "LogNexus", tier: "tier-2" });

    expect(typeof publicApi.executeSafeSeal).toBe("function");
    expect(typeof publicApi.formatSealDryRunHud).toBe("function");
    expect(typeof publicApi.runAuditV2).toBe("function");
    expect(typeof publicApi.syncNotes).toBe("function");
    expect(typeof publicApi.initializeScopeState).toBe("function");
    expect(Object.keys(publicApi).some((k) => /ship/i.test(k))).toBe(false);
  });

  it("T1 (#141): execGitBatchCatFile and readCommitNotesBatch achieve exact parity across missing, malformed, legacy multiline, and valid NDJSON notes", async () => {
    const repo = await makeTempGitRepo("lognexus-batch-notes-");

    const getHeadSha = () =>
      execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repo,
        encoding: "utf8",
        shell: false,
      }).trim();

    // Commit 1: missing note
    const missingCommit = getHeadSha();

    // Commit 2: legacy multiline JSON note
    await fsp.writeFile(path.join(repo, "f2.txt"), "2\n", "utf8");
    execFileSync("git", ["add", "f2.txt"], { cwd: repo, stdio: "ignore", shell: false });
    execFileSync("git", ["commit", "-m", "feat(#141/T1): legacy note commit"], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });
    const legacyCommit = getHeadSha();
    attachNote(
      JSON.stringify({ issue: { id: 141 }, subtask: { id: "T1" }, utf8: "áéíóú 🚀" }, null, 2),
      legacyCommit,
      { cwd: repo },
    );

    // Commit 3: malformed mixed NDJSON note
    await fsp.writeFile(path.join(repo, "f3.txt"), "3\n", "utf8");
    execFileSync("git", ["add", "f3.txt"], { cwd: repo, stdio: "ignore", shell: false });
    execFileSync("git", ["commit", "-m", "feat(#141/T1): malformed note commit"], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });
    const malformedCommit = getHeadSha();
    attachNote(
      `${canonicalizeJson({ issue: { id: 141 }, subtask: { id: "T1" } })}\n{broken-json\n[1,2]\n`,
      malformedCommit,
      { cwd: repo },
    );

    // Commit 4: valid multi-line NDJSON note
    await fsp.writeFile(path.join(repo, "f4.txt"), "4\n", "utf8");
    execFileSync("git", ["add", "f4.txt"], { cwd: repo, stdio: "ignore", shell: false });
    execFileSync("git", ["commit", "-m", "feat(#141/T1): valid ndjson commit"], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });
    const ndjsonCommit = getHeadSha();
    await appendCanonicalNote(repo, ndjsonCommit, {
      issue: { id: 141 },
      subtask: { id: "T1", title: "Alpha" },
    });
    await appendCanonicalNote(repo, ndjsonCommit, {
      issue: { id: 141 },
      subtask: { id: "T2", title: "Beta — ünicode" },
    });

    const commits = [missingCommit, legacyCommit, malformedCommit, ndjsonCommit];
    const batch = readCommitNotesBatch(repo, commits, LOGNEXUS_NOTES_REF);

    expect(batch.size).toBe(4);
    for (const sha of commits) {
      expect(batch.get(sha)).toEqual(readCommitNotes(repo, sha, LOGNEXUS_NOTES_REF));
    }

    expect(batch.get(missingCommit)).toEqual({
      records: [],
      malformedLines: [],
      isLegacyMultiline: false,
    });
    expect(batch.get(legacyCommit)?.isLegacyMultiline).toBe(true);
    expect(batch.get(malformedCommit)?.malformedLines).toEqual(["{broken-json", "[1,2]"]);
    expect(batch.get(ndjsonCommit)?.records).toHaveLength(2);

    // Verify execGitBatchCatFile handles missing OIDs, empty input, and invalid OID injection
    expect(execGitBatchCatFile([], { cwd: repo }).size).toBe(0);
    const missingOid = "0".repeat(40);
    const catMap = execGitBatchCatFile([missingOid, ndjsonCommit], { cwd: repo });
    expect(catMap.has(missingOid)).toBe(false);
    expect(catMap.get(ndjsonCommit)?.toString("utf8")).toContain("valid ndjson commit");

    expect(() => validateSafeObjectId("HEAD\n--flag")).toThrowError(SplitScopeError);
    expect(() => validateSafeObjectId("--upload-pack=evil")).toThrowError(SplitScopeError);
    expect(() => readCommitNotesBatch(repo, ["not-a-sha"], LOGNEXUS_NOTES_REF)).toThrowError(
      SplitScopeError,
    );
    expect(() => readCommitNotesBatch(repo, commits, "--ref=evil")).toThrowError(SplitScopeError);
  });

  it("T1 (#141): globPatternToCaseInsensitiveRegex runs in O(N) < 50 ms on adversarial ****...*z ReDoS patterns", () => {
    const adversarial = `${"*".repeat(64)}z`;
    const re = globPatternToCaseInsensitiveRegex(adversarial);
    expect(re.source).toBe("^.*z$");

    const nonMatching = "refs/notes/lognexus-reviews".repeat(20);
    const startMs = performance.now();
    const matched = re.test(nonMatching);
    const elapsedMs = performance.now() - startMs;

    expect(matched).toBe(false);
    expect(elapsedMs).toBeLessThan(50);

    const guardPattern = `refs/notes/unrelated-${adversarial}`;
    const guardStartMs = performance.now();
    expect(() =>
      assertReviewsNotRewritable(process.cwd(), { GIT_NOTES_REWRITE_REF: guardPattern }),
    ).not.toThrow();
    expect(performance.now() - guardStartMs).toBeLessThan(500);
  });

  it("T2 (#148): migrates legacy remote fetch refspecs to wildcard +refs/notes/lognexus* idempotently and fetches both note refs", async () => {
    const bareRemote = await fsp.mkdtemp(path.join(os.tmpdir(), "lognexus-wildcard-remote-"));
    tempDirs.push(bareRemote);
    execFileSync("git", ["init", "--bare", bareRemote], { stdio: "ignore", shell: false });

    const repo = await makeTempGitRepo("lognexus-wildcard-cfg-");
    execFileSync("git", ["remote", "add", "origin", bareRemote], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });
    execFileSync("git", ["push", "-u", "origin", "main"], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });

    // Seed legacy exact refspecs (plus a non-'+' variant and unrelated refspecs) in .git/config
    for (const refspec of [
      "+refs/notes/lognexus:refs/notes/remotes/origin/lognexus",
      "+refs/notes/lognexus-reviews:refs/notes/remotes/origin/lognexus-reviews",
      "refs/notes/lognexus:refs/notes/remotes/origin/lognexus",
      "+refs/notes/other:refs/notes/remotes/origin/other",
    ]) {
      execFileSync("git", ["config", "--add", "remote.origin.fetch", refspec], {
        cwd: repo,
        stdio: "ignore",
        shell: false,
      });
    }

    configureNotesSync(repo, "origin");

    const getFetchSpecs = () =>
      execFileSync("git", ["config", "--get-all", "remote.origin.fetch"], {
        cwd: repo,
        encoding: "utf8",
        shell: false,
      })
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

    const firstPass = getFetchSpecs();
    expect(firstPass).toContain("+refs/heads/*:refs/remotes/origin/*");
    expect(firstPass).toContain("+refs/notes/other:refs/notes/remotes/origin/other");
    expect(firstPass.filter((s) => s.includes("refs/notes/lognexus"))).toEqual([
      "+refs/notes/lognexus*:refs/notes/remotes/origin/lognexus*",
    ]);
    expect(
      execFileSync("git", ["config", "--get", "notes.lognexus.mergeStrategy"], {
        cwd: repo,
        encoding: "utf8",
        shell: false,
      }).trim(),
    ).toBe("cat_sort_uniq");
    expect(
      execFileSync("git", ["config", "--get", "notes.lognexus-reviews.mergeStrategy"], {
        cwd: repo,
        encoding: "utf8",
        shell: false,
      }).trim(),
    ).toBe("cat_sort_uniq");

    // Re-running configureNotesSync stays idempotent with zero duplicate wildcard entries
    configureNotesSync(repo, "origin");
    const secondPass = getFetchSpecs();
    expect(secondPass).toEqual(firstPass);

    // Real git fetch using the wildcard refspec pulls both lognexus and lognexus-reviews notes
    await appendCanonicalNote(
      repo,
      "HEAD",
      { issue: { id: 148 }, subtask: { id: "T1" } },
      LOGNEXUS_NOTES_REF,
    );
    await appendCanonicalNote(repo, "HEAD", { task: "T1", verdict: "APPROVED" }, REVIEWS_NOTES_REF);
    execFileSync("git", ["push", "origin", LOGNEXUS_NOTES_REF, REVIEWS_NOTES_REF], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });

    const clone = await fsp.mkdtemp(path.join(os.tmpdir(), "lognexus-wildcard-clone-"));
    tempDirs.push(clone);
    execFileSync("git", ["clone", bareRemote, clone], { stdio: "ignore", shell: false });
    configureNotesSync(clone, "origin");
    execFileSync("git", ["fetch", "origin"], { cwd: clone, stdio: "ignore", shell: false });

    const fetchedRefs = execFileSync(
      "git",
      ["for-each-ref", "--format=%(refname)", "refs/notes/remotes/origin/"],
      { cwd: clone, encoding: "utf8", shell: false },
    )
      .trim()
      .split(/\r?\n/)
      .sort();
    expect(fetchedRefs).toEqual([
      "refs/notes/remotes/origin/lognexus",
      "refs/notes/remotes/origin/lognexus-reviews",
    ]);
  }, 120_000);
});
