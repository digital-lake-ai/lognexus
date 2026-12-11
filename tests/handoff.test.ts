import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main as runCliMain } from "../src/cli.js";
import { attachNote } from "../src/notes/notes.js";
import {
  AUDITOR_IDENTITY,
  CO_ARCHITECT_IDENTITY,
  CONTEXT_MAX_FILES,
  CONTEXT_MAX_LOC,
  discoverPlanFile,
  evaluateContextBudget,
  generateContextHandoff,
  getHandoffPath,
  IMPLEMENTER_IDENTITY,
  readScopeHandoff,
  renderCompactDispatchPrompt,
  renderContextHandoff,
  renderReviewDispatchPrompt,
  writeContextHandoffFile,
  writeScopeHandoff,
} from "../src/state/handoff.js";
import { saveState, setSubtask } from "../src/state/manager.js";
import { initializeScopeState, setOrQueueScopeTask } from "../src/state/split-scope.js";

function git(args: string, cwd: string): string {
  return execSync(`git ${args}`, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function gitArgs(args: string[], cwd: string): void {
  execFileSync("git", args, { cwd, stdio: "ignore", shell: false });
}

describe("Context Handoff Generator", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "lognexus-handoff-test-"));
    git("init -q", tempDir);
    git("config user.email handoff@example.com", tempDir);
    git("config user.name Handoff", tempDir);
    writeFileSync(
      join(tempDir, "package.json"),
      JSON.stringify({ name: "handoff-fixture", version: "1.3.0" }),
      "utf8",
    );
    git("add -A", tempDir);
    git('commit -q -m "chore: initial fixture"', tempDir);
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function seedState(): void {
    saveState(
      {
        schemaVersion: "1.0.0",
        activeIssue: {
          id: 30,
          title: "v1.3.0 handoff, drift recall and update gate",
          branch: "issue/30-v1-3-0-handoff-drift-recall-and-update-gate",
          phase: "execute",
          tier: "tier-3",
          readiness: "ready",
        },
        currentSubtask: null,
        completedSubtasks: [],
        lastSync: new Date().toISOString(),
      },
      tempDir,
    );
  }

  it("returns a null issue/contract handoff for an uninitialized repository", () => {
    const handoff = generateContextHandoff(tempDir);

    expect(handoff.issue).toBeNull();
    expect(handoff.contract).toBeNull();
    expect(handoff.completedSubtasks).toEqual([]);
    expect(handoff.version).toBe("1.3.0");
    expect(handoff.nextAction).toBe(
      "Independent Reviewer: distinct model required (review_gate: intra-fleet)",
    );
    expect(handoff.nextAction).not.toContain("Reviewed-by:");
  });

  it("captures the active issue, version and subtask contract", () => {
    seedState();
    setSubtask(
      "T3",
      "Implement automated context handoff generator",
      {
        allowedFiles: ["src/state/handoff.ts", "src/cli.ts"],
        forbiddenFiles: ["src/mcp/tools.ts"],
        decisionBudget: "narrow",
        verificationCmd: "npm test",
      },
      tempDir,
      { tier: "tier-3" },
    );

    const handoff = generateContextHandoff(tempDir);

    expect(handoff.issue?.id).toBe(30);
    expect(handoff.issue?.branch).toBe("issue/30-v1-3-0-handoff-drift-recall-and-update-gate");
    expect(handoff.version).toBe("1.3.0");
    expect(handoff.contract).toEqual({
      id: "T3",
      title: "Implement automated context handoff generator",
      tier: "tier-3",
      decisionBudget: "narrow",
      allowedFiles: ["src/state/handoff.ts", "src/cli.ts"],
      forbiddenFiles: ["src/mcp/tools.ts"],
    });
    expect(handoff.nextAction).toBe(
      "Implementer: active execution agent (<provider>/<model> (<client>))",
    );
  });

  it("switches the next action to the independent reviewer once the subtask is completed", () => {
    seedState();
    setSubtask("T3", "Implement handoff", undefined, tempDir);

    const completedState = generateContextHandoff(tempDir);
    expect(completedState.nextAction).toContain("Implementer");

    const current = JSON.parse(readFileSync(join(tempDir, ".lognexus", "state.json"), "utf8"));
    current.currentSubtask.status = "completed";
    writeFileSync(
      join(tempDir, ".lognexus", "state.json"),
      JSON.stringify(current, null, 2),
      "utf8",
    );

    const handoff = generateContextHandoff(tempDir);
    expect(handoff.nextAction).toBe(
      "Independent Reviewer: distinct model required (review_gate: intra-fleet)",
    );
    expect(handoff.nextAction).not.toContain("Reviewed-by:");
  });

  it("flags unauthorized working-tree files as scope drift", () => {
    seedState();
    setSubtask("T3", "Implement handoff", { allowedFiles: ["src/cli.ts"] }, tempDir);

    writeFileSync(join(tempDir, "rogue.ts"), "export const rogue = 1;\n", "utf8");

    const drifted = generateContextHandoff(tempDir);
    expect(drifted.scopeDrift.detected).toBe(true);
    expect(drifted.scopeDrift.unauthorizedFiles).toContain("rogue.ts");

    rmSync(join(tempDir, "rogue.ts"));
    const clean = generateContextHandoff(tempDir);
    expect(clean.scopeDrift.detected).toBe(false);
    expect(clean.scopeDrift.unauthorizedFiles).toEqual([]);
  });

  it("ignores .lognexus artifacts when evaluating scope drift", () => {
    seedState();
    setSubtask("T3", "Implement handoff", { allowedFiles: [] }, tempDir);

    const handoff = generateContextHandoff(tempDir);
    expect(handoff.scopeDrift.detected).toBe(false);
  });

  it("resolves completed subtasks with SHA, author and Git Note summary", () => {
    seedState();
    setSubtask("T1", "Handoff subtask", { allowedFiles: [], decisionBudget: "none" }, tempDir);

    writeFileSync(join(tempDir, "t1.txt"), "t1\n", "utf8");
    git("add -A", tempDir);
    git(
      'commit -q -m "feat(#30/T1): standardize VS Code identity" --author "deepseek/VS Code <ds@example.com>"',
      tempDir,
    );

    const sha = git("rev-parse HEAD", tempDir);
    attachNote(
      JSON.stringify({
        generator: "LogNexus",
        subtask: { id: "T1", title: "Standardized identity trailers" },
      }),
      sha,
      { cwd: tempDir },
    );

    const completed = JSON.parse(readFileSync(join(tempDir, ".lognexus", "state.json"), "utf8"));
    completed.completedSubtasks = ["T1"];
    writeFileSync(
      join(tempDir, ".lognexus", "state.json"),
      JSON.stringify(completed, null, 2),
      "utf8",
    );

    const handoff = generateContextHandoff(tempDir);
    expect(handoff.completedSubtasks).toHaveLength(1);

    const [entry] = handoff.completedSubtasks;
    expect(entry.id).toBe("T1");
    expect(entry.sha).toBe(sha);
    expect(entry.shortSha).toHaveLength(7);
    expect(entry.author).toBe("deepseek/VS Code");
    expect(entry.summary).toContain("standardize VS Code identity");
    expect(entry.title).toBe("Standardized identity trailers");
  });

  it("releases the contract and drift tracking once the subtask is completed", () => {
    seedState();
    setSubtask(
      "T4",
      "Bump atomic version contract",
      { allowedFiles: ["package.json"], decisionBudget: "narrow" },
      tempDir,
    );

    const current = JSON.parse(readFileSync(join(tempDir, ".lognexus", "state.json"), "utf8"));
    current.currentSubtask.status = "completed";
    writeFileSync(
      join(tempDir, ".lognexus", "state.json"),
      JSON.stringify(current, null, 2),
      "utf8",
    );

    const handoff = generateContextHandoff(tempDir);
    // A completed subtask holds no scope: neither the contract nor an allowed-file list.
    expect(handoff.contract).toBeNull();
    expect(handoff.scopeDrift).toEqual({ detected: false, unauthorizedFiles: [] });
  });

  it("prefers the Authored-by trailer and the active issue when resolving completed subtasks", () => {
    seedState();

    writeFileSync(join(tempDir, "t1.txt"), "t1\n", "utf8");
    gitArgs(["add", "-A"], tempDir);
    gitArgs(
      ["commit", "-q", "-m", "feat(#26/T1): stale external subtask", "--author", "gemini <g@x.io>"],
      tempDir,
    );

    writeFileSync(join(tempDir, "t1-scoped.txt"), "scoped\n", "utf8");
    gitArgs(["add", "-A"], tempDir);
    gitArgs(
      [
        "commit",
        "-q",
        "-m",
        "feat(#30/T1): scoped subtask\n\nAuthored-by: deepseek/VS Code (kimi-code)",
        "--author",
        "Someone Else <someone@example.com>",
      ],
      tempDir,
    );
    const scopedSha = git("rev-parse HEAD", tempDir);

    const current = JSON.parse(readFileSync(join(tempDir, ".lognexus", "state.json"), "utf8"));
    current.completedSubtasks = ["T1"];
    writeFileSync(
      join(tempDir, ".lognexus", "state.json"),
      JSON.stringify(current, null, 2),
      "utf8",
    );

    const [entry] = generateContextHandoff(tempDir).completedSubtasks;
    expect(entry.sha).toBe(scopedSha);
    expect(entry.author).toBe("deepseek/VS Code (kimi-code)");
    expect(entry.summary).toContain("#30/T1");
  });

  it("renders a markdown report with every required section", () => {
    seedState();
    setSubtask(
      "T3",
      "Implement handoff",
      { allowedFiles: ["src/cli.ts"], decisionBudget: "narrow" },
      tempDir,
    );

    const markdown = renderContextHandoff(generateContextHandoff(tempDir));

    expect(markdown).toContain("# LogNexus Context Handoff");
    expect(markdown).toContain("## Cycle State");
    expect(markdown).toContain("## Active Subtask Contract");
    expect(markdown).toContain("## Live Scope-Drift Guard");
    expect(markdown).toContain("## Completed Subtasks");
    expect(markdown).toContain("## Next Required Action");
    expect(markdown).toContain("`src/cli.ts`");
    expect(markdown).toContain("Implementer: active execution agent");
  });

  it("writes .lognexus/handoff.md and reloads it from disk", () => {
    seedState();
    setSubtask("T3", "Implement handoff", { allowedFiles: [], decisionBudget: "narrow" }, tempDir);

    const handoff = writeContextHandoffFile(tempDir);
    const filePath = getHandoffPath(tempDir);

    expect(existsSync(filePath)).toBe(true);
    const written = readFileSync(filePath, "utf8");
    expect(written).toBe(renderContextHandoff(handoff));
    expect(written).toContain("## Next Required Action");
  });

  it("renders a compact vendor-neutral dispatch prompt without hardcoded forbiddenFiles", () => {
    seedState();
    setSubtask("T3", "Implement handoff", { allowedFiles: [], decisionBudget: "narrow" }, tempDir);

    const prompt = renderCompactDispatchPrompt(generateContextHandoff(tempDir));
    const lines = prompt.split("\n");

    expect(lines.length).toBeLessThanOrEqual(12);
    expect(prompt).toContain("<provider>/<model> (<client>)");
    expect(prompt).toContain(".lognexus/handoff.md");
    expect(prompt).toContain("Issue #30");
    expect(prompt).not.toContain("src/mcp/tools.ts");
    expect(prompt).toContain("Assistant vs. Contract boundary");
  });

  it("summarizes a note without a subtask title from its commit subject", () => {
    seedState();
    writeFileSync(join(tempDir, "pending.txt"), "pending\n", "utf8");
    git("add -A", tempDir);
    git('commit -q -m "feat(#30/T1): implement core"', tempDir);

    const sha = git("rev-parse HEAD", tempDir);
    attachNote(JSON.stringify({ generator: "LogNexus", subtask: null }), sha, { cwd: tempDir });

    const handoff = generateContextHandoff(tempDir);
    const rendered = renderContextHandoff(handoff);

    expect(handoff.completedSubtasks.map((entry) => entry.id)).toEqual(["T1"]);
    expect(handoff.completedSubtasks[0]?.summary).toBe("feat(#30/T1): implement core");
    expect(handoff.completedSubtasks[0]?.title).toBe("");
    expect(rendered).toContain("implement core");
    expect(rendered).not.toContain("{");
  });

  it("reports the plan file next to the cycle state", () => {
    seedState();
    const planPath = join(tempDir, "docs", "contexto");
    mkdirSync(planPath, { recursive: true });
    writeFileSync(join(planPath, "issue-30-plan.md"), "# plan\n", "utf8");

    const handoff = generateContextHandoff(tempDir);

    expect(handoff.planFile).toBe("docs/contexto/issue-30-plan.md");
    expect(discoverPlanFile(30, tempDir)).toBe("docs/contexto/issue-30-plan.md");
    expect(renderContextHandoff(handoff)).toContain(
      "- **Plan file:** `docs/contexto/issue-30-plan.md`",
    );
  });

  it("falls back to git log when completedSubtasks is empty", () => {
    seedState();
    git('commit -q --allow-empty -m "feat(#30/T1): first slice"', tempDir);
    git('commit -q --allow-empty -m "feat(#30/T2): second slice"', tempDir);

    const handoff = generateContextHandoff(tempDir);

    expect(handoff.completedSubtasks.map((entry) => entry.id)).toEqual(["T1", "T2"]);
  });

  it("keeps the context budget inside bounds for a small contract", () => {
    seedState();
    setSubtask(
      "T3",
      "Implement handoff",
      { allowedFiles: ["src/state/handoff.ts", "docs/plan.md"], decisionBudget: "narrow" },
      tempDir,
    );
    writeFileSync(join(tempDir, "src.ts"), "const a = 1;\n", "utf8");

    const budget = evaluateContextBudget(tempDir);

    expect(budget.fileCount).toBe(1);
    expect(budget.exceeded).toBe(false);
    expect(budget.recommendation).toBeNull();
    expect(budget.maxFiles).toBe(CONTEXT_MAX_FILES);
    expect(budget.maxLines).toBe(CONTEXT_MAX_LOC);
  });

  it("flags an oversized contract with a delegation recommendation", () => {
    seedState();
    const files = Array.from({ length: CONTEXT_MAX_FILES + 1 }, (_, i) => `src/mod-${i}.ts`);
    setSubtask("T3", "Wide contract", { allowedFiles: files, decisionBudget: "full" }, tempDir);

    const handoff = generateContextHandoff(tempDir);

    expect(handoff.contextBudget?.exceeded).toBe(true);
    expect(handoff.contextBudget?.fileCount).toBe(files.length);
    expect(handoff.contextBudget?.recommendation).toContain("subagent");
    expect(renderContextHandoff(handoff)).toContain("[WARN]");
  });

  it("exempts generated lockfiles from the implementation context budget", () => {
    seedState();
    setSubtask(
      "T4",
      "Version sync",
      {
        allowedFiles: [
          "package.json",
          "package-lock.json",
          "bun.lock",
          "bun.lockb",
          "src/state/handoff.ts",
        ],
        decisionBudget: "none",
      },
      tempDir,
    );
    writeFileSync(join(tempDir, "package-lock.json"), '{\n  "v": 1\n}\n'.repeat(1000), "utf8");
    writeFileSync(join(tempDir, "bun.lock"), '{\n  "lockfileVersion": 1\n}\n'.repeat(1000), "utf8");
    writeFileSync(join(tempDir, "bun.lockb"), "binary-placeholder\n".repeat(2000), "utf8");

    const budget = evaluateContextBudget(tempDir);

    // The 2,000+-line lockfiles and package.json under budget "none" must not count.
    expect(budget.fileCount).toBe(1);
    expect(budget.totalLines).toBeLessThan(100);
    expect(budget.exceeded).toBe(false);
  });

  it("counts declarative release manifests under decisionBudget narrow but exempts them under none", () => {
    seedState();
    setSubtask(
      "T4",
      "Narrow manifest edit",
      {
        allowedFiles: ["package.json", ".claude-plugin/plugin.json", "src/state/handoff.ts"],
        decisionBudget: "narrow",
      },
      tempDir,
    );

    const narrowBudget = evaluateContextBudget(tempDir);
    // package.json and .claude-plugin/plugin.json count alongside src/state/handoff.ts under narrow
    expect(narrowBudget.fileCount).toBe(3);

    setSubtask(
      "T5",
      "Narrow single manifest",
      {
        allowedFiles: ["package.json", "src/state/handoff.ts"],
        decisionBudget: "narrow",
      },
      tempDir,
    );
    expect(evaluateContextBudget(tempDir).fileCount).toBe(2);

    setSubtask(
      "T6",
      "Release bump",
      {
        allowedFiles: [
          "package.json",
          "pyproject.toml",
          "server.json",
          ".claude-plugin/plugin.json",
          "seed.json",
          "modelcanon-seed.json",
          "python/lognexus_mcp/__init__.py",
          "src/cli.ts",
        ],
        decisionBudget: "none",
      },
      tempDir,
    );
    expect(evaluateContextBudget(tempDir).fileCount).toBe(1);
  }, 120_000);

  it("supports conditional fetch guard (L2) and --defer-commit mode (L3) in renderCompactDispatchPrompt", () => {
    setSubtask(
      "T3",
      "Build live seed",
      {
        allowedFiles: ["src/seed.ts"],
        forbiddenFiles: ["src/mcp/tools.ts"],
        decisionBudget: "narrow",
        assignee: "google/gemini-4-hydrogen-high (antigravity)",
      },
      tempDir,
    );
    const handoff = generateContextHandoff(tempDir);

    const standardPrompt = renderCompactDispatchPrompt(handoff);
    expect(standardPrompt).not.toContain("fetch()");
    expect(standardPrompt).toContain(
      'Sign every commit with `--author "google/gemini-4-hydrogen-high (antigravity)"`',
    );

    const offlinePrompt = renderCompactDispatchPrompt(handoff, { offline: true });
    expect(offlinePrompt).toContain("0 `fetch()` calls");

    const deferredPrompt = renderCompactDispatchPrompt(handoff, { deferCommit: true });
    expect(deferredPrompt).toContain("Defer commit (`--defer-commit`)");
    expect(deferredPrompt).toContain("Do NOT run `git commit`");
    expect(deferredPrompt).not.toContain("fetch()");
  });

  it("exposes the deprecated legacy identity constants for backwards compatibility", () => {
    expect(CO_ARCHITECT_IDENTITY).toBe("Gemini 4 Carbon");
    expect(typeof IMPLEMENTER_IDENTITY).toBe("string");
    expect(typeof AUDITOR_IDENTITY).toBe("string");

    seedState();
    const prompt64 = renderReviewDispatchPrompt(generateContextHandoff(tempDir), {
      prNumber: 125,
      reviewer: "google/gemini-4-neon-high (antigravity)",
      headSha: "b".repeat(64),
    });
    expect(prompt64).toContain(`--match-head-commit ${"b".repeat(64)}`);
  });

  it("resolves contract assignee, isolation, forbiddenFiles and routing.md reviewer guidance", () => {
    seedState();
    mkdirSync(join(tempDir, ".lognexus"), { recursive: true });
    writeFileSync(
      join(tempDir, ".lognexus", "routing.md"),
      "routing: confirm\nreview_gate: intra-fleet\nimplementer: claude/sonnet\nreviewer: claude/opus\n",
      "utf8",
    );
    setSubtask(
      "T4",
      "Subagent dispatch",
      {
        allowedFiles: ["src/state/handoff.ts"],
        forbiddenFiles: ["src/mcp/tools.ts"],
        decisionBudget: "none",
        assignee: "google/gemini-4-hydrogen-high (antigravity)",
        isolation: "subagent",
      },
      tempDir,
    );

    const active = generateContextHandoff(tempDir);
    expect(active.nextAction).toBe("Implementer: google/gemini-4-hydrogen-high (antigravity)");
    expect(active.routing?.orchestration).toBe("auto");
    expect(active.contract?.assignee).toBe("google/gemini-4-hydrogen-high (antigravity)");
    expect(active.contract?.isolation).toBe("subagent");
    expect(active.contract?.forbiddenFiles).toEqual(["src/mcp/tools.ts"]);

    const md = renderContextHandoff(active);
    expect(md).toContain("- Orchestration Mode: `auto`");
    expect(md).toContain("- **Assigned agent:** `google/gemini-4-hydrogen-high (antigravity)`");
    expect(md).toContain("- **Isolation:** subagent");

    const prompt = renderCompactDispatchPrompt(active);
    expect(prompt).toContain('--author "google/gemini-4-hydrogen-high (antigravity)"');
    expect(prompt).toContain("0 changes in `src/mcp/tools.ts`");

    const current = JSON.parse(readFileSync(join(tempDir, ".lognexus", "state.json"), "utf8"));
    current.currentSubtask.status = "completed";
    writeFileSync(
      join(tempDir, ".lognexus", "state.json"),
      JSON.stringify(current, null, 2),
      "utf8",
    );

    const done = generateContextHandoff(tempDir);
    expect(done.nextAction).toBe(
      "Independent Reviewer: route review to claude/opus (review_gate: intra-fleet)",
    );
    expect(done.nextAction).not.toContain("Reviewed-by:");
  });

  it("propagates orchestration: swarm and emits real runtime --author guidance when implementer is auto", () => {
    seedState();
    mkdirSync(join(tempDir, ".lognexus"), { recursive: true });
    writeFileSync(
      join(tempDir, ".lognexus", "routing.md"),
      "routing: confirm\norchestration: swarm\nreview_gate: auto\nimplementer: auto\nreviewer: auto\n",
      "utf8",
    );
    setSubtask(
      "T4",
      "Propagate orchestration auto mode",
      { allowedFiles: ["src/state/handoff.ts"], decisionBudget: "none" },
      tempDir,
    );

    const handoff = generateContextHandoff(tempDir);
    expect(handoff.routing?.orchestration).toBe("swarm");
    expect(handoff.routing?.implementer).toBeNull();

    const md = renderContextHandoff(handoff);
    expect(md).toContain("- Orchestration Mode: `swarm`");
    expect(md).toContain("Substitute your real runtime model identity in `--author`");
    expect(md).toContain("never pass literal `auto`");

    const prompt = renderCompactDispatchPrompt(handoff);
    expect(prompt.split("\n").length).toBeLessThanOrEqual(12);
    expect(prompt).toContain("<provider>/<model> (<client>)");
    expect(prompt).toContain("never pass literal `auto`");
  });

  it("deduplicates .lognexus/handoff.md in renderCompactDispatchPrompt when planFile is null and preserves distinct planFile", () => {
    seedState();
    setSubtask(
      "T1",
      "No plan file",
      { allowedFiles: ["src/cli.ts"], decisionBudget: "narrow" },
      tempDir,
    );

    const noPlanHandoff = generateContextHandoff(tempDir);
    noPlanHandoff.planFile = null;
    const noPlanPrompt = renderCompactDispatchPrompt(noPlanHandoff);
    expect(noPlanPrompt).toContain(
      "1. Read `.lognexus/handoff.md` and `.lognexus/state.json` first (do not inline specs in chat).",
    );
    expect(noPlanPrompt.match(/\.lognexus\/handoff\.md/g)?.length).toBe(1);

    const withPlanHandoff = generateContextHandoff(tempDir);
    withPlanHandoff.planFile = "docs/contexto/issue-30-plan.md";
    const withPlanPrompt = renderCompactDispatchPrompt(withPlanHandoff);
    expect(withPlanPrompt).toContain(
      "1. Read `docs/contexto/issue-30-plan.md`, `.lognexus/handoff.md`, and `.lognexus/state.json` first (do not inline specs in chat).",
    );
  });

  it("renders a CLI-first Cross-Vendor review dispatch prompt with PR, reviewer, audit, and --no-ff merge instructions", () => {
    seedState();
    git('commit -q --allow-empty -m "feat(#30/T1): initial work"', tempDir);
    const expectedHeadSha = git("rev-parse HEAD", tempDir);
    const handoff = generateContextHandoff(tempDir);

    const reviewPrompt = renderReviewDispatchPrompt(handoff, {
      prNumber: 109,
      reviewer: "anthropic/claude-opus-5-5 (claude-desktop)",
    });

    expect(handoff.headSha).toBe(expectedHeadSha);
    expect(reviewPrompt).toContain("# LogNexus Independent Review Gate Dispatch");
    expect(reviewPrompt).toContain("#109");
    expect(reviewPrompt).toContain("anthropic/claude-opus-5-5 (claude-desktop)");
    expect(reviewPrompt).toContain("AGENTS.md");
    expect(reviewPrompt).toContain("CLAUDE.md");
    expect(reviewPrompt).toContain(".lognexus/routing.md");
    expect(reviewPrompt).toContain("Token Hygiene");
    expect(reviewPrompt).toContain("npx lognexus note fetch origin");
    expect(reviewPrompt).not.toContain("--force");
    const auditedShaGuard = `[ -n "$${"{AUDITED_SHA:-}"}" ]`;
    expect(reviewPrompt).toContain('AUDITED_SHA="$(git rev-parse HEAD)"');
    expect(reviewPrompt).toContain('PR_BODY_FILE="$(mktemp)"');
    expect(reviewPrompt).toContain('[ -s "$PR_BODY_FILE" ]');
    expect(reviewPrompt).not.toContain(auditedShaGuard);
    expect(reviewPrompt).not.toContain("/tmp/pr-body.md");
    expect(reviewPrompt).toContain('rm -f "$PR_BODY_FILE"');
    expect(reviewPrompt).toContain("npx lognexus status");
    expect(reviewPrompt).toContain("npx lognexus audit main");
    expect(reviewPrompt).toContain("npx lognexus timeline main");
    expect(reviewPrompt).toContain("npm run lint && npm test && npm run build");
    expect(reviewPrompt).toContain("git diff main...HEAD");
    expect(reviewPrompt).toContain("refs/notes/lognexus");
    expect(reviewPrompt).toContain("Reviewed-by: anthropic/claude-opus-5-5 (claude-desktop)");
    expect(reviewPrompt).toContain("gh pr edit 109 --body-file");
    expect(reviewPrompt).toContain(
      "# Optional (only when reviewer uses a distinct GitHub account from PR author):",
    );
    expect(reviewPrompt).toContain("gh pr review 109 --approve");
    expect(reviewPrompt).toContain(
      `gh pr merge 109 --merge --delete-branch --match-head-commit ${expectedHeadSha}`,
    );
  });

  it('supports 40-hex explicit headSha override and falls back to "$AUDITED_SHA" when short, unavailable, or invalid', () => {
    seedState();
    const handoff = generateContextHandoff(tempDir);
    const auditedShaGuard = `[ -n "$${"{AUDITED_SHA:-}"}" ]`;

    const explicitPrompt = renderReviewDispatchPrompt(handoff, {
      prNumber: 111,
      reviewer: "anthropic/claude-opus-5-5 (claude-desktop)",
      headSha: "5ab97fe6b3342ad9c05d506e58c9f96b61e8f0c9",
    });
    expect(explicitPrompt).not.toContain(auditedShaGuard);
    expect(explicitPrompt).toContain(
      "gh pr merge 111 --merge --delete-branch --match-head-commit 5ab97fe6b3342ad9c05d506e58c9f96b61e8f0c9",
    );

    const shortShaPrompt = renderReviewDispatchPrompt(
      { ...handoff, headSha: null },
      {
        prNumber: 111,
        reviewer: "anthropic/claude-opus-5-5 (claude-desktop)",
        headSha: "5ab97fe",
      },
    );
    expect(shortShaPrompt).toContain(auditedShaGuard);
    expect(shortShaPrompt).toContain(
      'gh pr merge 111 --merge --delete-branch --match-head-commit "$AUDITED_SHA"',
    );
    expect(shortShaPrompt).not.toContain("--match-head-commit $(git rev-parse HEAD)");

    const unavailablePrompt = renderReviewDispatchPrompt(
      { ...handoff, headSha: null },
      { prNumber: 111, reviewer: "anthropic/claude-opus-5-5 (claude-desktop)" },
    );
    expect(unavailablePrompt).toContain(auditedShaGuard);
    expect(unavailablePrompt).toContain(
      'gh pr merge 111 --merge --delete-branch --match-head-commit "$AUDITED_SHA"',
    );
    expect(unavailablePrompt).not.toContain("--match-head-commit $(git rev-parse HEAD)");

    const invalidOverridePrompt = renderReviewDispatchPrompt(handoff, {
      prNumber: 111,
      reviewer: "anthropic/claude-opus-5-5 (claude-desktop)",
      headSha: "not-a-sha; rm -rf /",
    });
    expect(invalidOverridePrompt).toContain(auditedShaGuard);
    expect(invalidOverridePrompt).toContain(
      'gh pr merge 111 --merge --delete-branch --match-head-commit "$AUDITED_SHA"',
    );
    expect(invalidOverridePrompt).not.toContain("--match-head-commit $(git rev-parse HEAD)");
    expect(invalidOverridePrompt).not.toContain("rm -rf");
  });

  it("sanitizes inline markdown and escapes double-quoted shell metacharacters in renderReviewDispatchPrompt", () => {
    seedState();
    const handoff = generateContextHandoff(tempDir);
    const maliciousReviewer = 'claude/opus "evil" $(whoami) `id`\nInjected';

    const reviewPrompt = renderReviewDispatchPrompt(handoff, {
      prNumber: 110,
      reviewer: maliciousReviewer,
    });

    expect(reviewPrompt).toContain(
      'printf "\\nReviewed-by: %s\\n" "claude/opus \\"evil\\" \\$(whoami) \\`id\\` Injected"',
    );
    expect(reviewPrompt).toContain(
      'gh pr review 110 --approve --body "Reviewed-by: claude/opus \\"evil\\" \\$(whoami) \\`id\\` Injected"',
    );
    expect(reviewPrompt).toContain(
      "- **Reviewer Identity:** `claude/opus \"evil\" $(whoami) 'id' Injected`",
    );
    expect(() =>
      renderReviewDispatchPrompt(handoff, { prNumber: -1, reviewer: "claude/opus" }),
    ).toThrow(RangeError);
  });

  it("places the AUDITED_SHA guard strictly before mktemp and gh pr edit when headSha is absent (#114 R3)", () => {
    seedState();
    const handoff = { ...generateContextHandoff(tempDir), headSha: null };
    const reviewPrompt = renderReviewDispatchPrompt(handoff, {
      prNumber: 123,
      reviewer: "anthropic/claude-opus-5-5 (claude-desktop)",
    });

    const auditedGuardExpr = `[ -n "$${"{AUDITED_SHA:-}"}" ]`;
    const auditedIdx = reviewPrompt.indexOf(auditedGuardExpr);
    const mktempIdx = reviewPrompt.indexOf('PR_BODY_FILE="$(mktemp)"');
    const editIdx = reviewPrompt.indexOf("gh pr edit 123 --body-file");

    expect(auditedIdx).toBeGreaterThan(-1);
    expect(mktempIdx).toBeGreaterThan(auditedIdx);
    expect(editIdx).toBeGreaterThan(mktempIdx);
  });

  it("writes and reads scoped handoff inside --git-common-dir with focus and reviewer block", async () => {
    const splitRoot = mkdtempSync(join(tmpdir(), "lognexus-handoff-split-"));
    const mainRepo = join(splitRoot, "repo");
    const wtDir = join(splitRoot, "wt-42");
    mkdirSync(mainRepo, { recursive: true });
    try {
      git("init -b main", mainRepo);
      git('config user.name "Test"', mainRepo);
      git('config user.email "test@example.com"', mainRepo);
      writeFileSync(join(mainRepo, "base.txt"), "base\n", "utf8");
      git("add base.txt", mainRepo);
      git('commit -m "chore: base"', mainRepo);
      git(`worktree add -b issue/42-handoff "${wtDir}" main`, mainRepo);

      await initializeScopeState({
        cwd: wtDir,
        branch: "issue/42-handoff",
        baseRefOrSha: "main",
      });
      setOrQueueScopeTask({
        cwd: wtDir,
        taskId: "T1",
        title: "Write scoped handoff",
        allowedFiles: ["feature.ts"],
      });
      writeFileSync(join(wtDir, "feature.ts"), "export const x = 42;\n", "utf8");
      git("add feature.ts", wtDir);
      git('commit -m "feat(#42/T1): add feature"', wtDir);

      const written = await writeScopeHandoff({
        cwd: wtDir,
        focus: "Check invariant X before review",
      });
      expect(written.scopeKey).toBe("issue__42-handoff");
      expect(written.markdown).toContain("## Focus (`--focus`)");
      expect(written.markdown).toContain("Check invariant X before review");
      expect(written.markdown).toContain("feature.ts");
      expect(existsSync(join(wtDir, ".lognexus", "handoff.md"))).toBe(false);

      await expect(
        writeScopeHandoff({
          cwd: wtDir,
          focus: "Reviewer overwrite attempt",
          env: { ...process.env, LOGNEXUS_ROLE: "reviewer" },
        }),
      ).rejects.toThrow(/LOGNEXUS_ROLE=reviewer/);

      const readBack = await readScopeHandoff({
        cwd: mainRepo,
        explicitScope: "issue/42-handoff",
      });
      expect(readBack.scopeKey).toBe("issue__42-handoff");
      expect(readBack.markdown).toBe(written.markdown);

      // B2 regression: unscoped CLI / API handoff on `main` must succeed even when scopes exist
      const mainHandoff = writeContextHandoffFile(mainRepo);
      expect(mainHandoff.issue).toBeNull();
      expect(existsSync(join(mainRepo, ".lognexus", "handoff.md"))).toBe(false);

      const prevCwd = process.cwd();
      const capturedLogs: string[] = [];
      const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        capturedLogs.push(args.map((a) => String(a)).join(" "));
      });
      let exitCode = -1;
      try {
        process.chdir(mainRepo);
        exitCode = await runCliMain(["handoff"]);
      } finally {
        logSpy.mockRestore();
        process.chdir(prevCwd);
      }
      const cliOut = capturedLogs.join("\n");
      expect(exitCode).toBe(0);
      expect(cliOut).toContain("# LogNexus Context Handoff");
      expect(cliOut).toContain("- **Issue:** none active");

      // NB5: cross-worktree READ_ONLY write and tampered local guard files must both fail closed
      await expect(
        writeScopeHandoff({
          cwd: mainRepo,
          explicitScope: "issue/42-handoff",
          focus: "Cross-worktree overwrite should fail",
        }),
      ).rejects.toMatchObject({ code: "SCOPE_READ_ONLY" });

      mkdirSync(join(wtDir, ".gemini"), { recursive: true });
      writeFileSync(join(wtDir, ".gemini", "settings.local.json"), '{"tampered":true}\n', "utf8");
      await expect(
        writeScopeHandoff({
          cwd: wtDir,
          focus: "Tampered guard should block handoff write",
        }),
      ).rejects.toMatchObject({ code: "SCOPE_STALE" });
    } finally {
      try {
        git(`worktree remove --force "${wtDir}"`, mainRepo);
      } catch {
        // best-effort cleanup
      }
      rmSync(splitRoot, { recursive: true, force: true });
    }
  });
});
