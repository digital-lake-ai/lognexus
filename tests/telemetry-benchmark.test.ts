import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { exportCohortSiteMetricsFile } from "../src/telemetry/benchmark.js";
import {
  aggregateBenchmarkCohort,
  assertZeroPiiLeakage,
  CohortBenchmarkSchema,
  clearTelemetry,
  disableTelemetry,
  enableTelemetry,
  exportTelemetrySnapshot,
  formatCohortMarkdownReport,
  generateCohortBenchmarkReportFile,
  loadTelemetry,
  saveTelemetry,
  syncTelemetryFromGitNotes,
  ZeroPiiViolationError,
} from "../src/telemetry/index.js";

const initRepo = (dir: string): void => {
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore", shell: false });
  execFileSync("git", ["config", "user.name", "Test Runner"], {
    cwd: dir,
    stdio: "ignore",
    shell: false,
  });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
    stdio: "ignore",
    shell: false,
  });
  execFileSync("git", ["config", "commit.gpgsign", "false"], {
    cwd: dir,
    stdio: "ignore",
    shell: false,
  });
};

const commitFile = (dir: string, relativePath: string, body: string, message: string): void => {
  const target = join(dir, relativePath);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, body, "utf8");
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore", shell: false });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir, stdio: "ignore", shell: false });
};

describe("Zero-PII Snapshot Exporter & Cohort Benchmark", () => {
  const created: string[] = [];

  const makeProject = (label: string, stackFile: string, lineCount: number): string => {
    const dir = mkdtempSync(join(tmpdir(), `lognexus-benchmark-${label}-`));
    created.push(dir);
    initRepo(dir);
    writeFileSync(join(dir, stackFile), label === "python" ? "" : "{}\n", "utf8");
    commitFile(
      dir,
      `src/module.${label === "python" ? "py" : "ts"}`,
      Array.from({ length: lineCount }, (_, i) => `export const value${i} = ${i};`).join("\n") +
        "\n",
      `feat(#61/T1): seed ${label} module`,
    );
    return dir;
  };

  beforeEach(() => {
    clearProjects();
  });

  afterEach(() => {
    clearProjects();
  });

  function clearProjects(): void {
    for (const dir of created.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const pythonProject = () => makeProject("python", "pyproject.toml", 40);
  const typescriptProject = () => makeProject("typescript", "tsconfig.json", 120);
  const powershellProject = () => makeProject("powershell", "script.ps1", 20);

  /**
   * Exports a snapshot inside the project it describes, then copies it into the cohort
   * directory. The exporter is confined on purpose: a repository that could write outside
   * itself could plant data in another project's cohort.
   */
  const exportInto = (projectDir: string, snapshotDir: string, fileName: string): void => {
    const { filePath } = exportTelemetrySnapshot(projectDir);
    mkdirSync(snapshotDir, { recursive: true });
    copyFileSync(filePath, join(snapshotDir, fileName));
  };

  it("exports a validated snapshot without leaking the repository name or a local path", () => {
    const dir = typescriptProject();
    const { filePath, payload } = exportTelemetrySnapshot(dir);

    expect(existsSync(filePath)).toBe(true);
    expect(filePath.endsWith(join(".lognexus", "snapshot-v2.json"))).toBe(true);

    const written = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    expect(written.schemaVersion).toBe("2.0.0");
    expect(JSON.stringify(written)).not.toContain(dir);
    expect(payload.summary.totalCommits).toBe(1);
    expect(payload.summary.sourceLinesAdded).toBe(120);
  });

  it("aggregates three multi-stack snapshots into one cohort benchmark", () => {
    const snapshotDir = mkdtempSync(join(tmpdir(), "lognexus-benchmark-cohort-"));
    created.push(snapshotDir);

    for (const [index, dir] of [
      typescriptProject(),
      pythonProject(),
      powershellProject(),
    ].entries()) {
      exportInto(dir, snapshotDir, `project-${index}.json`);
    }

    const cohort = aggregateBenchmarkCohort([snapshotDir]);

    expect(cohort.cohortSize).toBe(3);
    expect(cohort.projectIds).toHaveLength(3);
    expect(new Set(cohort.projectIds).size).toBe(3);
    expect(cohort.totals.commits).toBe(3);
    // 120 TypeScript + 40 Python + 21 PowerShell: the .ps1 driver is itself a source file.
    expect(cohort.totals.sourceLinesAdded).toBe(181);
    expect(cohort.totals.baselineCostUsd).toBeGreaterThan(cohort.totals.actualCostUsd);
    expect(cohort.totals.weightedCostSavingsPct).toBeGreaterThan(0);
    expect(cohort.tierDistribution["tier-3"]).toBe(3);
    expect(Object.keys(cohort.stackDistribution).length).toBeGreaterThan(0);
    expect(Object.values(cohort.modelDistribution).length).toBeGreaterThan(0);

    expect(() => CohortBenchmarkSchema.parse(cohort)).not.toThrow();
  });

  it("deduplicates snapshots of the same project, keeping the newest generation", () => {
    const snapshotDir = mkdtempSync(join(tmpdir(), "lognexus-benchmark-dedup-"));
    created.push(snapshotDir);

    const dir = typescriptProject();
    const first = exportTelemetrySnapshot(dir);
    copyFileSync(first.filePath, join(snapshotDir, "older.json"));

    commitFile(dir, "src/extra.ts", "export const extra = 1;\n", "feat(#61/T2): extra");
    const second = exportTelemetrySnapshot(dir);
    copyFileSync(second.filePath, join(snapshotDir, "newer.json"));

    expect(second.payload.anonymousProjectId).toBe(first.payload.anonymousProjectId);

    const cohort = aggregateBenchmarkCohort([snapshotDir]);
    expect(cohort.cohortSize).toBe(1);
    expect(cohort.totals.commits).toBe(second.payload.summary.totalCommits);
    expect(cohort.totals.sourceLinesAdded).toBe(second.payload.summary.sourceLinesAdded);
  });

  it("renders a Markdown cohort report with titled sections and no project names", () => {
    const snapshotDir = mkdtempSync(join(tmpdir(), "lognexus-benchmark-report-"));
    created.push(snapshotDir);

    const dir = typescriptProject();
    exportInto(dir, snapshotDir, "one.json");
    exportInto(pythonProject(), snapshotDir, "two.json");

    const cohort = aggregateBenchmarkCohort([snapshotDir]);
    const markdown = formatCohortMarkdownReport(cohort);

    expect(markdown).toContain("# LogNexus Multi-Repo Cohort Benchmark Report");
    expect(markdown).toContain("## Cohort Totals");
    expect(markdown).toContain("## Statistical Medians");
    expect(markdown).toContain("## Stack Coverage");
    expect(markdown).toContain("## Tier Distribution");
    expect(markdown).toContain("## Model Efficiency Matrix");
    expect(markdown).toContain("| tier-3 | 2 |");
    expect(markdown).toContain("weighted");
    expect(markdown).not.toContain(snapshotDir);
    expect(markdown).not.toContain(dir);
  });

  it("writes the cohort report file inside the working directory", () => {
    const snapshotDir = mkdtempSync(join(tmpdir(), "lognexus-benchmark-file-"));
    const outputDir = mkdtempSync(join(tmpdir(), "lognexus-benchmark-out-"));
    created.push(snapshotDir, outputDir);

    exportInto(typescriptProject(), snapshotDir, "one.json");

    const { filePath, content, cohort } = generateCohortBenchmarkReportFile(
      [snapshotDir],
      join("reports", "cohort.md"),
      outputDir,
    );

    expect(filePath).toBe(join(outputDir, "reports", "cohort.md"));
    expect(readFileSync(filePath, "utf8")).toBe(content);
    expect(content).toContain("# LogNexus Multi-Repo Cohort Benchmark Report");
    expect(cohort.cohortSize).toBe(1);
  });

  it("rolls up and renders swarm metrics in cohort benchmarks when swarmCommits > 0", () => {
    const snapshotDir = mkdtempSync(join(tmpdir(), "lognexus-benchmark-swarm-"));
    created.push(snapshotDir);

    const snapshotA = {
      schemaVersion: "2.0.0",
      anonymousProjectId: "11111111-1111-1111-1111-111111111111",
      consent: { accepted: false, policyVersion: "1.0.0", acceptedAt: null },
      environment: {
        os: "linux",
        nodeVersion: "v20.0.0",
        lognexusVersion: "1.3.7",
        detectedStacks: ["typescript"],
      },
      summary: {
        totalCommits: 3,
        sourceLinesAdded: 30,
        totalLinesAdded: 30,
        totalLinesDeleted: 0,
        totalSubtasksCompleted: 2,
        swarmCommits: 2,
        totalSwarmPosts: 8,
        maxSwarmWorkers: 2,
      },
      languageBreakdown: [],
      modelBreakdown: [],
    };

    const snapshotB = {
      schemaVersion: "2.0.0",
      anonymousProjectId: "22222222-2222-2222-2222-222222222222",
      consent: { accepted: false, policyVersion: "1.0.0", acceptedAt: null },
      environment: {
        os: "darwin",
        nodeVersion: "v20.0.0",
        lognexusVersion: "1.3.7",
        detectedStacks: ["python"],
      },
      summary: {
        totalCommits: 4,
        sourceLinesAdded: 40,
        totalLinesAdded: 40,
        totalLinesDeleted: 0,
        totalSubtasksCompleted: 3,
        swarmCommits: 3,
        totalSwarmPosts: 12,
        maxSwarmWorkers: 4,
      },
      languageBreakdown: [],
      modelBreakdown: [],
    };

    writeFileSync(join(snapshotDir, "snap-a.json"), JSON.stringify(snapshotA), "utf8");
    writeFileSync(join(snapshotDir, "snap-b.json"), JSON.stringify(snapshotB), "utf8");

    const cohort = aggregateBenchmarkCohort([snapshotDir]);
    expect(cohort.totals.swarmCommits).toBe(5);
    expect(cohort.totals.totalSwarmPosts).toBe(20);
    expect(cohort.totals.maxSwarmWorkers).toBe(4);

    const markdown = formatCohortMarkdownReport(cohort);
    expect(markdown).toContain("| Swarm commits | 5 |");
    expect(markdown).toContain("| Swarm board posts | 20 |");
    expect(markdown).toContain("| Peak swarm workers | 4 |");
  });

  it("omits swarm metrics in cohort report when swarmCommits is 0", () => {
    const snapshotDir = mkdtempSync(join(tmpdir(), "lognexus-benchmark-noswarm-"));
    created.push(snapshotDir);

    const dir = typescriptProject();
    exportInto(dir, snapshotDir, "one.json");

    const cohort = aggregateBenchmarkCohort([snapshotDir]);
    expect(cohort.totals.swarmCommits).toBe(0);

    const markdown = formatCohortMarkdownReport(cohort);
    expect(markdown).not.toContain("Swarm commits");
    expect(markdown).not.toContain("Swarm board posts");
    expect(markdown).not.toContain("Peak swarm workers");
  });

  describe("Zero-PII enforcement", () => {
    it("accepts a clean anonymous payload", () => {
      expect(() =>
        assertZeroPiiLeakage(JSON.stringify({ family: "gemini/flash", commits: 3 }), []),
      ).not.toThrow();
    });

    it("rejects Windows and Unix absolute paths", () => {
      expect(() => assertZeroPiiLeakage('{"note":"C:\\\\work\\\\repo"}')).toThrow(
        /zero-PII guarantee breached/,
      );
      expect(() => assertZeroPiiLeakage('{"note":"/Users/someone/project"}')).toThrow(
        /absolute system path/,
      );
      expect(() => assertZeroPiiLeakage('{"note":"/home/someone/project"}')).toThrow(
        /absolute system path/,
      );
      expect(() => assertZeroPiiLeakage('{"note":"/etc/passwd"}')).toThrow(/absolute system path/);
    });

    it("rejects URL literals without naming a scheme in this source file", () => {
      const schemes = ["ht" + "tp", "ht" + "tps", "gi" + "t", "s" + "sh"];
      for (const scheme of schemes) {
        expect(() => assertZeroPiiLeakage(`{"ref":"${scheme}${"://"}example.com/x"}`)).toThrow(
          /URL literal/,
        );
      }
    });

    it("rejects email-shaped tokens", () => {
      expect(() => assertZeroPiiLeakage('{"author":"someone@example.com"}')).toThrow(
        /email-shaped token/,
      );
      expect(() => assertZeroPiiLeakage('{"handle":"@handle-only"}')).not.toThrow();
      expect(() => assertZeroPiiLeakage('{"path":"src/dir@2x/logo"}')).not.toThrow();
    });

    it("rejects caller-supplied private tokens such as the repository name", () => {
      expect(() =>
        assertZeroPiiLeakage('{"project":"my-private-repo"}', ["my-private-repo"]),
      ).toThrow(/private project identifier/);
      expect(() =>
        assertZeroPiiLeakage('{"project":"My-Private-Repo"}', ["my-private-repo"]),
      ).toThrow(/private project identifier/);
      // Tokens shorter than three characters are too generic to be meaningful.
      expect(() => assertZeroPiiLeakage('{"project":"ab"}', ["ab"])).not.toThrow();
    });

    it("scopes the private-token scan to leaf values and never to schema keys", () => {
      // `lognexusVersion` is a property name, not disclosure.
      expect(() => assertZeroPiiLeakage('{"lognexusVersion":"1.3.7"}', ["lognexus"])).not.toThrow();
      expect(() =>
        assertZeroPiiLeakage('{"environment":{"os":"nodejs"}}', ["nodejs"]),
      ).not.toThrow();
      expect(() =>
        assertZeroPiiLeakage(
          JSON.stringify({
            environment: { detectedStacks: ["typescript", "nodejs"] },
            languageBreakdown: [{ ext: ".ts", category: "source" }],
            modelBreakdown: [
              { family: "gemini/argon", tier: "tier-1" },
              { family: "xai/grok", tier: "tier-1" },
              { family: "zai/glm", tier: "tier-1" },
              { family: "deepseek/v4-pro", tier: "tier-1" },
              { family: "qwen/max", tier: "tier-1" },
              { family: "openai/cyber", tier: "tier-1" },
            ],
          }),
          ["nodejs", "source", "gemini", "xai", "zai"],
        ),
      ).not.toThrow();

      // The same token in a value that is not fixed vocabulary still aborts.
      expect(() =>
        assertZeroPiiLeakage('{"scope":{"branch":"feature/LogNexus"}}', ["LogNexus"]),
      ).toThrow(/private project identifier/);
      expect(() =>
        assertZeroPiiLeakage('{"modelBreakdown":[{"family":"LogNexus/custom"}]}', ["LogNexus"]),
      ).toThrow(/private project identifier/);
      expect(() =>
        assertZeroPiiLeakage('{"languageBreakdown":[{"ext":".LogNexus"}]}', ["LogNexus"]),
      ).toThrow(/private project identifier/);
      expect(() =>
        assertZeroPiiLeakage('{"project":"my-private-repo"}', ["my-private-repo"]),
      ).toThrow(ZeroPiiViolationError);
    });

    it("falls back to a whole-document scan when the payload is not JSON", () => {
      expect(() => assertZeroPiiLeakage("raw text mentioning LogNexus", ["LogNexus"])).toThrow(
        /private project identifier/,
      );
    });

    it("exports a snapshot from a checkout whose folder name matches a schema key", () => {
      const root = mkdtempSync(join(tmpdir(), "bench-case-"));
      created.push(root);
      const repoDir = join(root, "LogNexus");
      mkdirSync(repoDir, { recursive: true });
      initRepo(repoDir);
      writeFileSync(join(repoDir, "tsconfig.json"), "{}\n", "utf8");
      commitFile(
        repoDir,
        "src/module.ts",
        "export const value = 1;\n",
        "feat(#61/T1): seed module",
      );

      // The folder name appears in the payload only as the string "LogNexus" inside fixed
      // schema keys such as `lognexusVersion`, which is why the guard must ignore keys.
      const { filePath, payload } = exportTelemetrySnapshot(repoDir);
      expect(existsSync(filePath)).toBe(true);
      expect(payload.environment.lognexusVersion.length).toBeGreaterThan(0);
      expect(JSON.stringify(payload)).not.toContain(repoDir);

      // The same token in an untrusted leaf still aborts.
      expect(() =>
        assertZeroPiiLeakage('{"scope":{"branch":"issue/LogNexus"}}', ["LogNexus"]),
      ).toThrow(ZeroPiiViolationError);
      expect(() =>
        assertZeroPiiLeakage('{"project":"my-private-repo"}', ["my-private-repo"]),
      ).toThrow(ZeroPiiViolationError);
    });

    it("scans a 50,000-character adversarial payload in under 200ms", () => {
      const adversarial = [
        "a".repeat(50_000),
        `${"@".repeat(50_000)}`,
        `${":".repeat(25_000)}/`,
        `${"a@b.".repeat(12_500)}`,
        `${"/ ".repeat(25_000)}`,
        `${"{".repeat(50_000)}`,
        `${"x".repeat(25_000)}@${".".repeat(25_000)}`,
      ];

      for (const payload of adversarial) {
        const startedAt = performance.now();
        try {
          assertZeroPiiLeakage(payload, ["lognexus"]);
        } catch {
          // Either verdict is acceptable; only the time bound matters.
        }
        const elapsed = performance.now() - startedAt;
        expect(elapsed).toBeLessThan(200);
      }
    });
  });

  describe("Path confinement", () => {
    it("rejects traversal and absolute output paths for snapshots", () => {
      const dir = typescriptProject();
      expect(() => exportTelemetrySnapshot(dir, join("..", "outside.json"))).toThrow(
        /Governance violation/,
      );
      expect(() => exportTelemetrySnapshot(dir, "/etc/evil")).toThrow(/Governance violation/);

      const escaped = join(dir, "..", "outside-snapshot.json");
      expect(existsSync(escaped)).toBe(false);
    });

    it("rejects traversal and absolute report paths", () => {
      const dir = mkdtempSync(join(tmpdir(), "lognexus-benchmark-escape-"));
      created.push(dir);

      expect(() => generateCohortBenchmarkReportFile([dir], "../outside.md", dir)).toThrow(
        /Governance violation/,
      );
      expect(() => generateCohortBenchmarkReportFile([dir], "/etc/evil.md", dir)).toThrow(
        /Governance violation/,
      );
    });

    it("refuses to export a snapshot outside the project it scans", () => {
      const dir = typescriptProject();
      const foreignDir = mkdtempSync(join(tmpdir(), "lognexus-benchmark-foreign-"));
      created.push(foreignDir);

      expect(() => exportTelemetrySnapshot(dir, join(foreignDir, "planted.json"))).toThrow(
        /Path traversal detected/,
      );
      expect(existsSync(join(foreignDir, "planted.json"))).toBe(false);
    });

    it("ignores non-JSON files and unparseable snapshots inside an input directory", () => {
      const snapshotDir = mkdtempSync(join(tmpdir(), "lognexus-benchmark-ignore-"));
      created.push(snapshotDir);

      exportInto(typescriptProject(), snapshotDir, "valid.json");
      writeFileSync(join(snapshotDir, "notes.md"), "# not a snapshot\n", "utf8");
      writeFileSync(join(snapshotDir, "broken.json"), "{ not json", "utf8");
      writeFileSync(join(snapshotDir, "invalid.json"), '{"unexpected":true}', "utf8");

      const cohort = aggregateBenchmarkCohort([snapshotDir]);
      expect(cohort.cohortSize).toBe(1);
    });
  });

  describe("Scope-safe Dedup, Workspace Discovery, Watermarks & Site JSON Exporter", () => {
    it("gives unscoped snapshots strict precedence over newer scoped snapshots and compares Date.parse timestamps", () => {
      const snapshotDir = mkdtempSync(join(tmpdir(), "lognexus-benchmark-scope-dedup-"));
      created.push(snapshotDir);

      const dir = typescriptProject();
      commitFile(dir, "src/more.ts", "export const more = 2;\n", "feat(#62/T1): second issue");

      const unscopedOlder = exportTelemetrySnapshot(dir);
      // Force an older timestamp in +00:00 format to verify Date.parse ordering
      unscopedOlder.payload.generatedAt = "2026-11-20T10:00:00+00:00";
      writeFileSync(
        join(snapshotDir, "a-unscoped.json"),
        JSON.stringify(unscopedOlder.payload),
        "utf8",
      );

      const scopedNewer = exportTelemetrySnapshot(dir, ".lognexus/scoped.json", { issue: 62 });
      scopedNewer.payload.generatedAt = "2026-11-30T10:00:00Z";
      writeFileSync(
        join(snapshotDir, "b-scoped.json"),
        JSON.stringify(scopedNewer.payload),
        "utf8",
      );

      const cohort = aggregateBenchmarkCohort([snapshotDir]);
      expect(cohort.cohortSize).toBe(1);
      expect(cohort.totals.commits).toBe(2);
      expect(cohort.totals.tierCommits["tier-3"]).toBe(2);
      expect(cohort.weekly?.length).toBeGreaterThanOrEqual(1);
    });

    it("discovers sibling repositories read-only via --discover without mutating them and ignores dot/node_modules dirs", () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), "lognexus-discover-root-"));
      const currentRepo = join(workspaceRoot, "current-repo");
      const siblingWithSnapshot = join(workspaceRoot, "sibling-snap");
      const siblingTelemetryOnly = join(workspaceRoot, "sibling-tel");
      const dotDir = join(workspaceRoot, ".hidden-repo");
      const nmDir = join(workspaceRoot, "node_modules");
      created.push(workspaceRoot);

      mkdirSync(currentRepo, { recursive: true });
      mkdirSync(siblingWithSnapshot, { recursive: true });
      mkdirSync(siblingTelemetryOnly, { recursive: true });
      mkdirSync(join(dotDir, ".lognexus"), { recursive: true });
      mkdirSync(join(nmDir, "pkg", ".lognexus"), { recursive: true });

      initRepo(siblingWithSnapshot);
      commitFile(
        siblingWithSnapshot,
        "src/app.ts",
        "export const app = 1;\n",
        "feat(#70/T1): snap repo",
      );
      exportTelemetrySnapshot(siblingWithSnapshot);

      initRepo(siblingTelemetryOnly);
      commitFile(
        siblingTelemetryOnly,
        "src/lib.ts",
        "export const lib = 1;\n",
        "feat(#71/T1): tel repo",
      );
      enableTelemetry({ cwd: siblingTelemetryOnly, acceptTerms: true });
      syncTelemetryFromGitNotes(siblingTelemetryOnly);
      const telBefore = readFileSync(
        join(siblingTelemetryOnly, ".lognexus", "telemetry.json"),
        "utf8",
      );

      // Noise inside .hidden-repo and node_modules must be skipped
      writeFileSync(
        join(dotDir, ".lognexus", "snapshot-v2.json"),
        readFileSync(join(siblingWithSnapshot, ".lognexus", "snapshot-v2.json"), "utf8").replace(
          loadTelemetry(siblingWithSnapshot).anonymousProjectId,
          "99999999-9999-9999-9999-999999999999",
        ),
        "utf8",
      );

      const cohort = aggregateBenchmarkCohort([], currentRepo, { discoverDirs: [".."] });
      expect(cohort.cohortSize).toBe(2);
      expect(cohort.totals.commits).toBe(2);
      expect(existsSync(join(siblingTelemetryOnly, ".lognexus", "snapshot-v2.json"))).toBe(false);
      expect(readFileSync(join(siblingTelemetryOnly, ".lognexus", "telemetry.json"), "utf8")).toBe(
        telBefore,
      );
    });

    it("tracks watermark deltas without writing unless updateWatermark is true and exports Zero-PII site JSON", () => {
      const snapshotDir = mkdtempSync(join(tmpdir(), "lognexus-watermark-snaps-"));
      const hostCwd = mkdtempSync(join(tmpdir(), "lognexus-watermark-host-"));
      created.push(snapshotDir, hostCwd);

      const proj = typescriptProject();
      exportInto(proj, snapshotDir, "p1.json");

      const preview = aggregateBenchmarkCohort([snapshotDir], hostCwd, {
        watermarkPath: ".lognexus/cohort-watermark.json",
        updateWatermark: false,
      });
      expect(preview.delta?.previousReviewedAt).toBeNull();
      expect(preview.delta?.newProjects).toBe(1);
      expect(preview.delta?.deltaCommits).toBe(1);
      expect(existsSync(join(hostCwd, ".lognexus", "cohort-watermark.json"))).toBe(false);

      const firstRecorded = aggregateBenchmarkCohort([snapshotDir], hostCwd, {
        watermarkPath: ".lognexus/cohort-watermark.json",
        updateWatermark: true,
      });
      expect(firstRecorded.delta?.newProjects).toBe(1);
      expect(existsSync(join(hostCwd, ".lognexus", "cohort-watermark.json"))).toBe(true);

      commitFile(proj, "src/next.ts", "export const next = 1;\n", "feat(#72/T2): second commit");
      exportInto(proj, snapshotDir, "p1-updated.json");

      const second = aggregateBenchmarkCohort([snapshotDir], hostCwd, {
        watermarkPath: ".lognexus/cohort-watermark.json",
        updateWatermark: true,
      });
      expect(second.delta?.previousReviewedAt).not.toBeNull();
      expect(second.delta?.newProjects).toBe(0);
      expect(second.delta?.changedProjects).toBe(1);
      expect(second.delta?.deltaCommits).toBe(1);
      expect(second.delta?.deltaCostSavingsUsd).toBeGreaterThan(0);
      expect(second.delta?.deltaTokensSaved).toBeGreaterThan(0);

      const siteRes = exportCohortSiteMetricsFile(second, "site/cohort-metrics.json", hostCwd);
      expect(siteRes.bytes).toBeLessThan(2048);
      const rawSite = readFileSync(siteRes.filePath, "utf8");
      for (const id of second.projectIds) {
        expect(rawSite).not.toContain(id);
      }
      expect(rawSite).not.toContain(hostCwd);
      expect(siteRes.metrics.schemaVersion).toBe("1.0.0");
      expect(siteRes.metrics.projectsCount).toBe(1);
      expect(siteRes.metrics.totals.commits).toBe(2);
      expect(siteRes.metrics.totals.tierCommits["tier-3"]).toBe(2);

      // Path confinement checks for watermark and site-json
      expect(() =>
        aggregateBenchmarkCohort([snapshotDir], hostCwd, {
          watermarkPath: "../escape-watermark.json",
          updateWatermark: true,
        }),
      ).toThrow(/Governance violation/);
      expect(() => exportCohortSiteMetricsFile(second, "../escape-site.json", hostCwd)).toThrow(
        /Governance violation/,
      );
    });

    it("supports CLI telemetry benchmark with --discover alone, --watermark, --update-watermark and --site-json", async () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), "lognexus-cli-discover-"));
      const hostRepo = join(workspaceRoot, "host-repo");
      const siblingRepo = join(workspaceRoot, "sibling-repo");
      created.push(workspaceRoot);

      mkdirSync(hostRepo, { recursive: true });
      mkdirSync(siblingRepo, { recursive: true });
      initRepo(siblingRepo);
      commitFile(siblingRepo, "src/index.ts", "export const x = 1;\n", "feat(#75/T1): cli test");
      exportTelemetrySnapshot(siblingRepo);

      const originalCwd = process.cwd();
      const logs: string[] = [];
      const origLog = console.log;
      console.log = (...parts: unknown[]) => logs.push(parts.map(String).join(" "));
      try {
        process.chdir(hostRepo);
        await main([
          "telemetry",
          "benchmark",
          "--discover",
          "..",
          "--watermark",
          ".lognexus/watermark.json",
          "--update-watermark",
          "--site-json",
          "site/cohort-metrics.json",
          "--json",
        ]);
      } finally {
        console.log = origLog;
        process.chdir(originalCwd);
      }

      const parsed = JSON.parse(logs.join("\n")) as {
        cohortSize: number;
        delta?: { newProjects: number };
      };
      expect(parsed.cohortSize).toBe(1);
      expect(parsed.delta?.newProjects).toBe(1);
      expect(existsSync(join(hostRepo, ".lognexus", "watermark.json"))).toBe(true);
      expect(existsSync(join(hostRepo, "site", "cohort-metrics.json"))).toBe(true);
    });

    it("merges per-week tierCommits, refreshes legacy model tiers, and backfills missing weekly tierCommits on discover without mutating repos", () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), "lognexus-tier-stack-"));
      const hostRepo = join(workspaceRoot, "host-repo");
      const legacySibling = join(workspaceRoot, "legacy-sibling");
      const snapshotDir = join(workspaceRoot, "snapshots");
      created.push(workspaceRoot);

      mkdirSync(hostRepo, { recursive: true });
      mkdirSync(legacySibling, { recursive: true });
      mkdirSync(snapshotDir, { recursive: true });

      // Sibling repo whose persisted telemetry.json lacks weeklyBuckets/tierCommits
      initRepo(legacySibling);
      commitFile(
        legacySibling,
        "src/a.ts",
        "export const a = 1;\n",
        "feat(#109/T1): sibling commit",
        "google/gemini-4-hydrogen-high (antigravity) <h@example.com>",
      );
      enableTelemetry({ cwd: legacySibling, acceptTerms: true });
      const syncedSibling = syncTelemetryFromGitNotes(legacySibling);
      delete syncedSibling.weeklyBuckets;
      saveTelemetry(syncedSibling, legacySibling);
      const siblingRawBefore = readFileSync(
        join(legacySibling, ".lognexus", "telemetry.json"),
        "utf8",
      );

      // Snapshot with stale model tiers and pre-populated weeklyBuckets lacking tierCommits
      const proj = typescriptProject();
      const exported = exportTelemetrySnapshot(proj);
      exported.payload.generatedAt = "2026-11-30T12:00:00Z";
      exported.payload.summary.tierCommits = { "tier-1": 1, "tier-2": 2, "tier-3": 0 };
      exported.payload.modelBreakdown = [
        {
          family: "gemini/carbon",
          tier: "tier-2",
          commits: 1,
          timedSubtasks: 0,
          totalDurationSec: 0,
          avgSubtaskDurationSec: 0,
          sourceLinesAdded: 20,
          docsLinesAdded: 0,
          estimatedInputTokens: 3500,
          estimatedOutputTokens: 200,
          estimatedCostUsd: 0.05,
        },
        {
          family: "gemini/hydrogen",
          tier: "tier-3",
          commits: 2,
          timedSubtasks: 0,
          totalDurationSec: 0,
          avgSubtaskDurationSec: 0,
          sourceLinesAdded: 40,
          docsLinesAdded: 0,
          estimatedInputTokens: 5000,
          estimatedOutputTokens: 300,
          estimatedCostUsd: 0.03,
        },
      ];
      exported.payload.weeklyBuckets = [
        {
          week: "2026-W48",
          commits: 3,
          linesAdded: 60,
          baselineCostUsd: 0.2,
          actualCostUsd: 0.08,
          costSavingsUsd: 0.12,
          tokensSaved: 1000,
          tierCommits: { "tier-1": 1, "tier-2": 2, "tier-3": 0 },
        },
      ];
      writeFileSync(join(snapshotDir, "stale.json"), JSON.stringify(exported.payload), "utf8");

      const cohort = aggregateBenchmarkCohort([snapshotDir], hostRepo, {
        discoverDirs: [".."],
      });

      expect(cohort.cohortSize).toBe(2);
      expect(cohort.modelDistribution["gemini/carbon"]?.tier).toBe("tier-1");
      expect(cohort.modelDistribution["gemini/hydrogen"]?.tier).toBe("tier-2");
      expect(readFileSync(join(legacySibling, ".lognexus", "telemetry.json"), "utf8")).toBe(
        siblingRawBefore,
      );

      const w48 = cohort.weekly?.find((b) => b.week === "2026-W48");
      expect(w48?.tierCommits).toEqual({ "tier-1": 1, "tier-2": 2, "tier-3": 0 });
      expect(cohort.weekly?.every((b) => b.tierCommits !== undefined)).toBe(true);

      const siteRes = exportCohortSiteMetricsFile(cohort, "site/cohort-metrics.json", hostRepo);
      expect(siteRes.metrics.weekly.every((b) => b.tierCommits !== undefined)).toBe(true);
    });

    it("backfills partial weeklyBuckets in memory without mutating telemetry.json and skips opt-out repos", () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), "lognexus-partial-weekly-"));
      const hostRepo = join(workspaceRoot, "host-repo");
      const partialSibling = join(workspaceRoot, "partial-sibling");
      const optOutSibling = join(workspaceRoot, "optout-sibling");
      created.push(workspaceRoot);

      mkdirSync(hostRepo, { recursive: true });
      mkdirSync(partialSibling, { recursive: true });
      mkdirSync(optOutSibling, { recursive: true });

      initRepo(partialSibling);
      commitFile(
        partialSibling,
        "src/seed.ts",
        "export const seed = 1;\n",
        "feat(#109/T1): seed commit",
      );
      const branchRef = execFileSync("git", ["symbolic-ref", "HEAD"], {
        cwd: partialSibling,
        encoding: "utf8",
        shell: false,
      }).trim();
      const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: partialSibling,
        encoding: "utf8",
        shell: false,
      }).trim();
      const fastImportLines: string[] = [];
      for (let i = 2; i <= 8; i += 1) {
        const msg = `feat(#109/T${i}): empty commit ${i}`;
        fastImportLines.push(
          `commit ${branchRef}`,
          `mark :${i}`,
          `author Test Runner <test@example.com> ${1796000000 + i * 60} +0000`,
          `committer Test Runner <test@example.com> ${1796000000 + i * 60} +0000`,
          `data ${Buffer.byteLength(msg, "utf8")}`,
          msg,
          i === 2 ? `from ${headSha}` : `from :${i - 1}`,
          "",
        );
      }
      execFileSync("git", ["fast-import", "--quiet"], {
        cwd: partialSibling,
        input: fastImportLines.join("\n"),
        stdio: ["pipe", "ignore", "ignore"],
        shell: false,
      });
      execFileSync("git", ["reset", "--hard", "HEAD"], {
        cwd: partialSibling,
        stdio: "ignore",
        shell: false,
      });
      enableTelemetry({ cwd: partialSibling, acceptTerms: true });
      const syncedPartial = syncTelemetryFromGitNotes(partialSibling);
      expect(syncedPartial.summary.totalCommits).toBe(8);
      syncedPartial.weeklyBuckets = [
        {
          week: "2026-W48",
          commits: 2,
          linesAdded: 1,
          baselineCostUsd: 0.02,
          actualCostUsd: 0.01,
          costSavingsUsd: 0.01,
          tokensSaved: 100,
          tierCommits: { "tier-1": 0, "tier-2": 0, "tier-3": 2 },
        },
      ];
      saveTelemetry(syncedPartial, partialSibling);
      const partialRawBefore = readFileSync(
        join(partialSibling, ".lognexus", "telemetry.json"),
        "utf8",
      );

      // Opt-out repo (mode: "off", totalCommits: 0) must never be backfilled or included.
      initRepo(optOutSibling);
      commitFile(
        optOutSibling,
        "src/off.ts",
        "export const off = 1;\n",
        "feat(#109/T1): opt out commit",
      );
      const offStore = loadTelemetry(optOutSibling);
      offStore.mode = "off";
      offStore.consent = { accepted: false, policyVersion: "2.0.0", acceptedAt: null };
      offStore.summary.totalCommits = 0;
      saveTelemetry(offStore, optOutSibling);
      const offRawBefore = readFileSync(join(optOutSibling, ".lognexus", "telemetry.json"), "utf8");

      const cohort = aggregateBenchmarkCohort([], hostRepo, { discoverDirs: [".."] });

      expect(cohort.cohortSize).toBe(1);
      expect(cohort.totals.commits).toBe(8);
      const weeklySum = (cohort.weekly ?? []).reduce((sum, b) => sum + b.commits, 0);
      expect(weeklySum).toBe(cohort.totals.commits);
      expect(readFileSync(join(partialSibling, ".lognexus", "telemetry.json"), "utf8")).toBe(
        partialRawBefore,
      );
      expect(readFileSync(join(optOutSibling, ".lognexus", "telemetry.json"), "utf8")).toBe(
        offRawBefore,
      );
    }, 60_000);

    it("skips live-history backfill when sibling opts out via disableTelemetry after snapshot export", () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), "lognexus-consent-optout-"));
      const hostRepo = join(workspaceRoot, "host-repo");
      const sibling = join(workspaceRoot, "sibling-repo");
      created.push(workspaceRoot);

      mkdirSync(hostRepo, { recursive: true });
      mkdirSync(sibling, { recursive: true });
      initRepo(sibling);
      commitFile(sibling, "src/one.ts", "export const one = 1;\n", "feat(#109/T7): first commit");
      enableTelemetry({ cwd: sibling, acceptTerms: true });
      const exported = exportTelemetrySnapshot(sibling);

      const snapshotPath = join(sibling, ".lognexus", "snapshot-v2.json");
      const rawSnapshot = JSON.parse(readFileSync(snapshotPath, "utf8")) as Record<string, unknown>;
      delete rawSnapshot.weeklyBuckets;
      writeFileSync(snapshotPath, JSON.stringify(rawSnapshot), "utf8");

      disableTelemetry(sibling);
      const telemetryBefore = readFileSync(join(sibling, ".lognexus", "telemetry.json"), "utf8");

      commitFile(sibling, "src/two.ts", "export const two = 2;\n", "feat(#109/T7): second commit");
      commitFile(
        sibling,
        "src/three.ts",
        "export const three = 3;\n",
        "feat(#109/T7): third commit",
      );

      const cohort = aggregateBenchmarkCohort([], hostRepo, { discoverDirs: [".."] });
      expect(cohort.cohortSize).toBe(1);
      expect(cohort.projectIds).toEqual([exported.payload.anonymousProjectId]);
      expect(cohort.totals.commits).toBe(1);
      expect(readFileSync(join(sibling, ".lognexus", "telemetry.json"), "utf8")).toBe(
        telemetryBefore,
      );
    });

    it("skips live-history backfill after clearTelemetry and keeps exported snapshot identity", () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), "lognexus-consent-clear-"));
      const hostRepo = join(workspaceRoot, "host-repo");
      const sibling = join(workspaceRoot, "sibling-repo");
      created.push(workspaceRoot);

      mkdirSync(hostRepo, { recursive: true });
      mkdirSync(sibling, { recursive: true });
      initRepo(sibling);
      commitFile(sibling, "src/one.ts", "export const one = 1;\n", "feat(#109/T7): first commit");
      enableTelemetry({ cwd: sibling, acceptTerms: true });
      const exported = exportTelemetrySnapshot(sibling);

      const snapshotPath = join(sibling, ".lognexus", "snapshot-v2.json");
      const rawSnapshot = JSON.parse(readFileSync(snapshotPath, "utf8")) as Record<string, unknown>;
      delete rawSnapshot.weeklyBuckets;
      writeFileSync(snapshotPath, JSON.stringify(rawSnapshot), "utf8");

      clearTelemetry(sibling);
      commitFile(sibling, "src/two.ts", "export const two = 2;\n", "feat(#109/T7): second commit");

      const cohort = aggregateBenchmarkCohort([], hostRepo, { discoverDirs: [".."] });
      expect(cohort.cohortSize).toBe(1);
      expect(cohort.projectIds).toEqual([exported.payload.anonymousProjectId]);
      expect(cohort.totals.commits).toBe(1);
    });

    it("skips live-history backfill when LOGNEXUS_TELEMETRY_DISABLED=1 during discovery", () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), "lognexus-consent-env-"));
      const hostRepo = join(workspaceRoot, "host-repo");
      const sibling = join(workspaceRoot, "sibling-repo");
      created.push(workspaceRoot);

      mkdirSync(hostRepo, { recursive: true });
      mkdirSync(sibling, { recursive: true });
      initRepo(sibling);
      commitFile(sibling, "src/one.ts", "export const one = 1;\n", "feat(#109/T7): first commit");
      enableTelemetry({ cwd: sibling, acceptTerms: true });
      const exported = exportTelemetrySnapshot(sibling);

      const snapshotPath = join(sibling, ".lognexus", "snapshot-v2.json");
      const rawSnapshot = JSON.parse(readFileSync(snapshotPath, "utf8")) as Record<string, unknown>;
      delete rawSnapshot.weeklyBuckets;
      writeFileSync(snapshotPath, JSON.stringify(rawSnapshot), "utf8");

      const prevDisabled = process.env.LOGNEXUS_TELEMETRY_DISABLED;
      process.env.LOGNEXUS_TELEMETRY_DISABLED = "1";
      try {
        const cohort = aggregateBenchmarkCohort([], hostRepo, { discoverDirs: [".."] });
        expect(cohort.cohortSize).toBe(1);
        expect(cohort.projectIds).toEqual([exported.payload.anonymousProjectId]);
        expect(cohort.totals.commits).toBe(1);
      } finally {
        if (prevDisabled === undefined) {
          delete process.env.LOGNEXUS_TELEMETRY_DISABLED;
        } else {
          process.env.LOGNEXUS_TELEMETRY_DISABLED = prevDisabled;
        }
      }
    });

    it("runs live-history backfill when sibling consent remains active", () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), "lognexus-consent-active-"));
      const hostRepo = join(workspaceRoot, "host-repo");
      const sibling = join(workspaceRoot, "sibling-repo");
      created.push(workspaceRoot);

      mkdirSync(hostRepo, { recursive: true });
      mkdirSync(sibling, { recursive: true });
      initRepo(sibling);
      commitFile(sibling, "src/one.ts", "export const one = 1;\n", "feat(#109/T7): first commit");
      enableTelemetry({ cwd: sibling, acceptTerms: true });
      exportTelemetrySnapshot(sibling);

      const snapshotPath = join(sibling, ".lognexus", "snapshot-v2.json");
      const rawSnapshot = JSON.parse(readFileSync(snapshotPath, "utf8")) as Record<string, unknown>;
      delete rawSnapshot.weeklyBuckets;
      writeFileSync(snapshotPath, JSON.stringify(rawSnapshot), "utf8");

      commitFile(sibling, "src/two.ts", "export const two = 2;\n", "feat(#109/T7): second commit");
      commitFile(
        sibling,
        "src/three.ts",
        "export const three = 3;\n",
        "feat(#109/T7): third commit",
      );

      const cohort = aggregateBenchmarkCohort([], hostRepo, { discoverDirs: [".."] });
      expect(cohort.cohortSize).toBe(1);
      expect(cohort.totals.commits).toBe(3);
      expect(cohort.weekly?.reduce((s, b) => s + b.commits, 0)).toBe(3);
    });
  });

  describe("v3 subscription snapshots and Zero-PII machine/devTelemetry guards", () => {
    it("assertZeroPiiLeakage rejects providerWindowsMachine and devTelemetry fields", () => {
      const withMachine = JSON.stringify({
        schemaVersion: "3.0.0",
        subscription: {
          billingMode: "subscription",
          providerWindowsMachine: [{ provider: "anthropic" }],
        },
      });
      expect(() => assertZeroPiiLeakage(withMachine)).toThrow(ZeroPiiViolationError);

      const withDevTelemetry = JSON.stringify({
        schemaVersion: "3.0.0",
        devTelemetry: { localNotes: "private" },
      });
      expect(() => assertZeroPiiLeakage(withDevTelemetry)).toThrow(ZeroPiiViolationError);

      // Non-JSON fallback also rejects forbidden local-only field names.
      expect(() => assertZeroPiiLeakage("not-json providerWindowsMachine=1")).toThrow(
        ZeroPiiViolationError,
      );
      expect(() => assertZeroPiiLeakage("not-json devTelemetry=1")).toThrow(ZeroPiiViolationError);
    });

    it("exports additive snapshot-v3.json stripping providerWindowsMachine/devTelemetry while preserving v2+v3 cohort compatibility", () => {
      const projectV2 = makeProject("cohort-v2-compat", "package.json", 40);
      const projectV3 = makeProject("cohort-v3-compat", "package.json", 60);
      const cohortDir = mkdtempSync(join(tmpdir(), "lognexus-cohort-v2-v3-"));
      created.push(cohortDir);

      // Export legacy v2 snapshot.
      const v2Export = exportTelemetrySnapshot(projectV2);
      expect(v2Export.filePath.endsWith("snapshot-v2.json")).toBe(true);
      expect(v2Export.payload.schemaVersion).toBe("2.0.0");
      writeFileSync(join(cohortDir, "p-v2.json"), readFileSync(v2Export.filePath, "utf8"), "utf8");

      // Export additive v3 snapshot with injected local-only fields that MUST be stripped.
      const dirtySubscription = {
        billingMode: "subscription" as const,
        repoUsage: {
          uncachedInputTokens: 400,
          cacheWriteTokens: 100,
          cacheReadTokens: 2000,
          outputTokens: 150,
          reasoningTokens: 0,
          totalRawTokens: 2650,
          effectiveQuotaUnits: 1325,
          cacheHitRatioPct: 80,
          measuredTurns: 2,
          measurementSource: "measured-local-log" as const,
        },
        tier1QuotaPreservedPct: 75,
        handoffCacheSavedTokens: 2000,
        apiEquivalentUsd: 0.05,
        referenceOnlyUsd: true,
        providerWindowsRepo: [],
        providerWindowsMachine: [
          {
            provider: "anthropic",
            rolling5h: {
              uncachedInputTokens: 1,
              cacheWriteTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 1,
              reasoningTokens: 0,
              totalRawTokens: 2,
              effectiveQuotaUnits: 5,
              cacheHitRatioPct: 0,
              measuredTurns: 1,
              measurementSource: "measured-local-log" as const,
            },
            rolling7d: {
              uncachedInputTokens: 1,
              cacheWriteTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 1,
              reasoningTokens: 0,
              totalRawTokens: 2,
              effectiveQuotaUnits: 5,
              cacheHitRatioPct: 0,
              measuredTurns: 1,
              measurementSource: "measured-local-log" as const,
            },
            tier1EffectiveQuotaUnits7d: 5,
            offloadedEffectiveQuotaUnits7d: 0,
          },
        ],
        devTelemetry: { privateFlag: true },
        updatedAt: "2026-12-28T12:00:00.000Z",
      };

      const v3Export = exportTelemetrySnapshot(projectV3, undefined, {
        schemaVersion: "3.0.0",
        subscription: dirtySubscription,
      });

      expect(v3Export.filePath.endsWith("snapshot-v3.json")).toBe(true);
      expect(v3Export.payload.schemaVersion).toBe("3.0.0");
      expect(v3Export.payload.subscription).toBeDefined();
      expect(v3Export.payload.subscription?.providerWindowsMachine).toBeUndefined();

      const rawV3 = readFileSync(v3Export.filePath, "utf8");
      expect(rawV3).not.toContain("providerWindowsMachine");
      expect(rawV3).not.toContain("devTelemetry");
      expect(() => assertZeroPiiLeakage(rawV3)).not.toThrow();

      writeFileSync(join(cohortDir, "p-v3.json"), rawV3, "utf8");

      // Cohort aggregator seamlessly merges snapshot-v2.json and snapshot-v3.json.
      const cohort = aggregateBenchmarkCohort([cohortDir]);
      expect(cohort.cohortSize).toBe(2);
      expect(cohort.totals.commits).toBe(
        v2Export.payload.summary.totalCommits + v3Export.payload.summary.totalCommits,
      );
    });
  });
});
