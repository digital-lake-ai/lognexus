import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getMcpPrompt, MCP_PROMPT_PLAN } from "../src/mcp/prompts.js";
import { parseRoutingConfigContent } from "../src/routing/profile.js";
import {
  CLAUDE_DENY_RULES,
  CLAUDE_NODE_MODULES_TYPES_RULES,
  initProject,
  LOGNEXUS_GITIGNORE_ENTRIES,
  parseTokenShieldMode,
} from "../src/scaffold.js";
import { EPHEMERAL_LOGNEXUS_FILES } from "../src/update/gate.js";

describe("initProject", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "lognexus-scaffold-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("creates .lognexus and routing.md when initializing in clean directory", () => {
    const res = initProject(tempDir);
    expect(res.created).toContain(".lognexus/");
    expect(res.created).toContain(".lognexus/routing.md");
    expect(res.skipped).toHaveLength(0);

    const routingPath = join(tempDir, ".lognexus", "routing.md");
    expect(existsSync(routingPath)).toBe(true);

    const content = readFileSync(routingPath, "utf8");
    expect(content).toContain("routing: confirm");
  });

  it("skips existing files if already initialized", () => {
    initProject(tempDir);
    const secondRun = initProject(tempDir);

    expect(secondRun.created).toHaveLength(0);
    expect(secondRun.skipped).toContain(".lognexus/");
    expect(secondRun.skipped).toContain(".lognexus/routing.md");
    expect(secondRun.skipped).toContain(".gitignore");
  });

  it("scaffolds a .gitignore that ignores the ephemeral .lognexus runtime files", () => {
    const res = initProject(tempDir);
    expect(res.created).toContain(".gitignore");

    const content = readFileSync(join(tempDir, ".gitignore"), "utf8");
    for (const entry of LOGNEXUS_GITIGNORE_ENTRIES) {
      expect(content).toContain(entry);
    }
    expect(content).toContain(".lognexus/snapshot-v2.json");
    expect(content).toContain(".lognexus/telemetry*.md");
    expect(content).toContain(".lognexus/cohort*.json");
    expect(content).toContain(".lognexus/cohort*.md");
    expect(content).toContain(".lognexus/**/*.jsonl");
  });

  it("keeps EPHEMERAL_LOGNEXUS_FILES and LOGNEXUS_GITIGNORE_ENTRIES strictly aligned", () => {
    const gitignoreSet = new Set<string>(LOGNEXUS_GITIGNORE_ENTRIES);
    const ephemeralSet = new Set<string>(EPHEMERAL_LOGNEXUS_FILES);

    for (const entry of EPHEMERAL_LOGNEXUS_FILES) {
      expect(gitignoreSet.has(entry)).toBe(true);
    }
    for (const entry of LOGNEXUS_GITIGNORE_ENTRIES) {
      expect(ephemeralSet.has(entry)).toBe(true);
    }
  });

  it("ignores .lognexus/cohort-watermark.json and cohort reports in a git-initialized repo", () => {
    const initGit = spawnSync("git", ["init"], { cwd: tempDir, encoding: "utf8" });
    expect(initGit.status).toBe(0);

    initProject(tempDir);

    const checkWatermark = spawnSync("git", ["check-ignore", ".lognexus/cohort-watermark.json"], {
      cwd: tempDir,
      encoding: "utf8",
    });
    expect(checkWatermark.status).toBe(0);
    expect(checkWatermark.stdout.trim()).toBe(".lognexus/cohort-watermark.json");

    const checkReport = spawnSync("git", ["check-ignore", ".lognexus/cohort.md"], {
      cwd: tempDir,
      encoding: "utf8",
    });
    expect(checkReport.status).toBe(0);
    expect(checkReport.stdout.trim()).toBe(".lognexus/cohort.md");
  });

  it("appends only the missing entries to a pre-existing .gitignore", () => {
    writeFileSync(join(tempDir, ".gitignore"), "node_modules/\n.lognexus/state.json\n", "utf8");

    const res = initProject(tempDir);
    expect(res.created).toContain(".gitignore");

    const content = readFileSync(join(tempDir, ".gitignore"), "utf8");
    expect(content).toContain("node_modules/");
    expect(
      content.split(/\r?\n/).filter((line) => line.trim() === ".lognexus/state.json"),
    ).toHaveLength(1);
    expect(content).toContain(".lognexus/handoff.md");
  });

  it("documents native assistant autonomy and contract governance in routing.md", () => {
    initProject(tempDir);
    const content = readFileSync(join(tempDir, ".lognexus", "routing.md"), "utf8");

    expect(content).toContain("Native Assistant Autonomy & Contract Execution Governance");
    expect(content).toContain("assistant_autonomy:");
    expect(content).toContain("contract_governance:");
    expect(content).toContain("max_subtask_files: 6");
    expect(content).toContain("max_subtask_loc: 1200");
    expect(content).toContain("orchestration: auto");
    expect(content).toContain("review_gate: auto");
    expect(content).toContain("\nimplementer: auto");
    expect(content).toContain("\nreviewer: auto");
    expect(content).not.toContain("# implementer: auto");
    expect(content).not.toContain("# reviewer: auto");
    expect(content).toContain("Cross-family review is recommended");
    expect(content).toContain("Gemini 4 Neon");
    expect(content).toContain("Carbon/Neon -> Hydrogen/Flash");
    expect(content).not.toContain("Argon");
    expect(content).toContain("Claude Fable 5.2 / Mythos 5.2 / Opus 5.5");
    expect(content).toContain("GPT-6.3 Astra");
    expect(content).toContain("GPT-6.2 Sol");
    expect(content).toContain("GPT-6.1 Terra");
    expect(content).toContain("GPT-6 Luna");
    expect(content).toContain("GPT-6-Cyber");
    expect(content).toContain("DeepSeek R1 / V4-Pro");
    expect(content).toContain("DeepSeek Flash / V3 (Chat)");
    expect(content).toContain("Grok 4.7");
    expect(content).toContain("GLM-5.4");
    expect(content).toContain("GLM-5.3-Flash");
    expect(content).toContain("Kimi K3");
    expect(content).not.toContain("o3");
    expect(content).not.toContain("GPT-5.4");
    expect(content).not.toContain("GPT-4o-mini");
    expect(content).not.toContain("codex-mini");
    expect(content).not.toContain("Grok Code Fast");
    expect(content).not.toContain("K3 Thinking");
    expect(content).not.toContain("K2.7 Code");

    const lines = content.split(/\r?\n/);
    const tier1Line = lines.find((line) => line.startsWith("# tier-1 ")) ?? "";
    const tier2Line = lines.find((line) => line.startsWith("# tier-2 ")) ?? "";
    const tier3Line = lines.find((line) => line.startsWith("# tier-3 ")) ?? "";
    expect(tier1Line).not.toBe("");
    expect(tier2Line).not.toBe("");
    expect(tier3Line).not.toBe("");
    expect(tier1Line).toContain("Grok 4.7");
    expect(tier1Line).toContain("GLM-5.4");
    expect(tier2Line).not.toContain("Grok 4.7");
    expect(tier3Line).not.toContain("Grok 4.7");
    expect(tier1Line).not.toContain("GPT-6.1 Terra");
    expect(tier2Line).toContain("GPT-6.1 Terra");
    expect(tier2Line).toContain("Gemini 4 Hydrogen");
    expect(tier2Line).toContain("Gemini Helium");
    expect(tier3Line).not.toContain("GPT-6.1 Terra");
    expect(tier1Line).not.toContain("Gemini Helium");
    expect(tier3Line).not.toContain("Gemini Helium");
    expect(tier1Line.replace(/Kimi K3\.1 Pro/g, "")).not.toContain("Kimi K3");
    expect(tier2Line.replace(/Kimi K3\.1 Pro/g, "")).not.toContain("Kimi K3");
    expect(tier3Line).toContain("Kimi K3");
    expect(content).toContain("Cross-vendor review is never forced");
    expect(content).toContain(
      "single-session ChatGPT/solo workflows may set review_gate: advisory or off",
    );

    const parsed = parseRoutingConfigContent(content);
    expect(parsed.routingMode).toBe("confirm");
    expect(parsed.orchestrationMode).toBe("auto");
    expect(parsed.configuredReviewGate).toBe("auto");
    expect(parsed.implementer).toBeNull();
    expect(parsed.reviewer).toBeNull();
    expect(parsed.warnings).toEqual([]);

    const planPrompt = getMcpPrompt(MCP_PROMPT_PLAN, { issue: "#156" });
    const planText = planPrompt.messages[0]?.content.text ?? "";
    const promptLines = planText.split(/\r?\n/);
    const promptTier1 = promptLines.find((line) => line.startsWith("| tier-1 |")) ?? "";
    const promptTier2 = promptLines.find((line) => line.startsWith("| tier-2 |")) ?? "";
    const promptTier3 = promptLines.find((line) => line.startsWith("| tier-3 |")) ?? "";
    expect(promptTier2).toContain("Gemini 4 Hydrogen");
    expect(promptTier2).toContain("Gemini Helium");
    expect(promptTier1).not.toContain("Gemini Helium");
    expect(promptTier3).not.toContain("Gemini Helium");

    expect(tier1Line).toContain("Opus 5.5 / 5.6");
    expect(tier1Line).toContain("law/healthcare");
    expect(tier1Line).toContain("GPT-6.2 Cyber");
    expect(tier1Line).toContain("GPT-6 Rosalind");
    expect(tier2Line).toContain("Claude Sonnet 5.5 / 5.6");
    expect(content).toContain("rust_verification_cmd:");
    expect(content).toContain("cargo test --lib");
    expect(content).toContain("cargo test --manifest-path src-tauri/Cargo.toml [--bins|--lib]");
    expect(planText).toContain("cargo test --lib");
    expect(planText).toContain("cargo test --manifest-path src-tauri/Cargo.toml [--bins|--lib]");
  });
});

describe("initProject token shield (--protect-tokens)", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "lognexus-token-shield-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("leaves the workspace untouched when the flag is absent", () => {
    const res = initProject(tempDir);

    expect(existsSync(join(tempDir, ".geminiignore"))).toBe(false);
    expect(existsSync(join(tempDir, ".aiexclude"))).toBe(false);
    expect(existsSync(join(tempDir, ".cursorignore"))).toBe(false);
    expect(existsSync(join(tempDir, ".claude", "settings.json"))).toBe(false);
    expect(res.created.every((f) => !f.includes("ignore") || f === ".gitignore")).toBe(true);
  });

  it("writes the universal core shield in a workspace without detected clients", () => {
    const res = initProject(tempDir, { protectTokens: true });

    expect(res.created).toContain(".geminiignore");
    expect(res.created).toContain(".aiexclude");
    expect(res.created).toContain(".cursorignore");
    expect(res.created).toContain(".claude/settings.json");

    for (const file of [".geminiignore", ".aiexclude", ".cursorignore"]) {
      const content = readFileSync(join(tempDir, file), "utf8");
      for (const pattern of [
        "package-lock.json",
        "node_modules/",
        "bun.lock",
        "composer.lock",
        "Gemfile.lock",
        "*.egg-info/",
        ".output/",
        ".tanstack/",
        ".astro/",
        "playwright-report/",
        "test-results/",
        ".lognexus/**/*.jsonl",
      ]) {
        expect(content).toContain(pattern);
      }
    }

    const settings = JSON.parse(
      readFileSync(join(tempDir, ".claude", "settings.json"), "utf8"),
    ) as {
      permissions: { deny: string[] };
    };
    expect(settings.permissions.deny.some((rule) => rule.startsWith("Grep("))).toBe(false);
    expect(settings.permissions.deny).toContain("Read(/package-lock.json)");
    expect(settings.permissions.deny).toContain("Read(**/node_modules/**)");
    for (const rule of [
      "Read(/dist-pypi/**)",
      "Read(/.next/**)",
      "Read(/bun.lock)",
      "Read(/bun.lockb)",
      "Read(/npm-shrinkwrap.json)",
      "Read(/.venv/**)",
      "Read(/venv/**)",
      "Read(/__pycache__/**)",
      "Read(/.output/**)",
      "Read(/.tanstack/**)",
      "Read(/.astro/**)",
      "Read(/playwright-report/**)",
      "Read(/test-results/**)",
      "Read(/target/**)",
      "Read(/.lognexus/*.json)",
      "Read(/.lognexus/**/*.jsonl)",
    ]) {
      expect(settings.permissions.deny).toContain(rule);
    }
  });

  it("incrementally appends missing 1.6.1 patterns onto a 1.6.0 .geminiignore without overwriting user custom lines", () => {
    const legacyIgnore = [
      "# LogNexus Multi-Model Token Shield — prevent accidental token burn on lockfiles & build outputs",
      "# custom user comment",
      "custom-secrets/",
      "node_modules/",
      "package-lock.json",
      "bun.lockb",
      ".next/",
      "target/",
      ".lognexus/*.json",
    ].join("\n");
    writeFileSync(join(tempDir, ".geminiignore"), `${legacyIgnore}\n`, "utf8");

    const res = initProject(tempDir, { protectTokens: true });
    expect(res.created).toContain(".geminiignore");

    const updated = readFileSync(join(tempDir, ".geminiignore"), "utf8");
    const lines = updated.split(/\r?\n/).map((line) => line.trim());
    expect(updated).toContain("# custom user comment");
    expect(updated).toContain("custom-secrets/");
    expect(lines).toContain("bun.lock");
    expect(lines).toContain(".output/");
    expect(lines).toContain(".tanstack/");
    expect(lines.filter((line) => line === "bun.lockb")).toHaveLength(1);
    expect(lines.filter((line) => line === "package-lock.json")).toHaveLength(1);
  });

  it("is idempotent on a second run", () => {
    initProject(tempDir, { protectTokens: true });
    const secondRun = initProject(tempDir, { protectTokens: true });

    expect(secondRun.created).toHaveLength(0);
    expect(secondRun.skipped).toContain(".geminiignore");
    expect(secondRun.skipped).toContain(".aiexclude");
    expect(secondRun.skipped).toContain(".cursorignore");
    expect(secondRun.skipped).toContain(".claude/settings.json");
  });

  it("targets the detected clients instead of the universal core", () => {
    writeFileSync(join(tempDir, "GEMINI.md"), "# rules\n", "utf8");
    mkdirSync(join(tempDir, ".roo"), { recursive: true });

    const res = initProject(tempDir, { protectTokens: true });

    expect(res.created).toContain(".geminiignore");
    expect(res.created).toContain(".aiexclude");
    expect(res.created).toContain(".rooignore");
    expect(existsSync(join(tempDir, ".cursorignore"))).toBe(false);
    expect(existsSync(join(tempDir, ".claude", "settings.json"))).toBe(false);
  });

  it("merges deny rules into existing Claude settings without dropping user config", () => {
    mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(
      join(tempDir, ".claude", "settings.json"),
      JSON.stringify(
        {
          env: { FOO: "bar" },
          permissions: { allow: ["Bash(git status)"], deny: ["Read(./.env)"] },
        },
        null,
        2,
      ),
      "utf8",
    );

    initProject(tempDir, { protectTokens: true });

    const settings = JSON.parse(
      readFileSync(join(tempDir, ".claude", "settings.json"), "utf8"),
    ) as {
      env: Record<string, string>;
      permissions: { allow: string[]; deny: string[] };
    };
    expect(settings.env.FOO).toBe("bar");
    expect(settings.permissions.allow).toContain("Bash(git status)");
    expect(settings.permissions.deny).toContain("Read(./.env)");
    expect(settings.permissions.deny).toContain("Read(/package-lock.json)");
    expect(new Set(settings.permissions.deny).size).toBe(settings.permissions.deny.length);
  });

  it("produces identical strict output for protectTokens: true and protectTokens: 'strict'", () => {
    const dirBool = mkdtempSync(join(tmpdir(), "lognexus-ts-bool-"));
    const dirStrict = mkdtempSync(join(tmpdir(), "lognexus-ts-strict-"));
    try {
      initProject(dirBool, { protectTokens: true });
      initProject(dirStrict, { protectTokens: "strict" });

      for (const rel of [
        ".geminiignore",
        ".aiexclude",
        ".cursorignore",
        join(".claude", "settings.json"),
      ]) {
        expect(readFileSync(join(dirStrict, rel), "utf8")).toBe(
          readFileSync(join(dirBool, rel), "utf8"),
        );
      }

      const settings = JSON.parse(
        readFileSync(join(dirStrict, ".claude", "settings.json"), "utf8"),
      ) as { permissions: { deny: string[] } };
      expect(settings.permissions.deny).toEqual([...CLAUDE_DENY_RULES]);
    } finally {
      rmSync(dirBool, { recursive: true, force: true });
      rmSync(dirStrict, { recursive: true, force: true });
    }
  });

  it("applies types mode by omitting Read(**/node_modules/**), adding all 12 types rules, and keeping IDE ignores untouched", () => {
    const res = initProject(tempDir, { protectTokens: "types" });

    expect(res.created).toContain(".claude/settings.json");
    expect(res.tokenShieldModeChange).toBeUndefined();

    const settings = JSON.parse(
      readFileSync(join(tempDir, ".claude", "settings.json"), "utf8"),
    ) as { permissions: { deny: string[] } };
    expect(settings.permissions.deny).not.toContain("Read(**/node_modules/**)");
    expect(settings.permissions.deny.some((rule) => rule.startsWith("Grep("))).toBe(false);
    for (const rule of CLAUDE_NODE_MODULES_TYPES_RULES) {
      expect(settings.permissions.deny).toContain(rule);
    }
    expect(settings.permissions.deny).toContain("Read(/package-lock.json)");
    expect(settings.permissions.deny).toContain("Read(/dist/**)");
    expect(settings.permissions.deny).toContain("Read(/.lognexus/**/*.jsonl)");

    for (const file of [".geminiignore", ".aiexclude", ".cursorignore"]) {
      const content = readFileSync(join(tempDir, file), "utf8");
      expect(content.split(/\r?\n/).map((l) => l.trim())).toContain("node_modules/");
    }
  });

  it("never blocks .d.ts / .ts / .mts / .cts declarations in CLAUDE_NODE_MODULES_TYPES_RULES", () => {
    expect(CLAUDE_NODE_MODULES_TYPES_RULES).toHaveLength(12);
    for (const rule of CLAUDE_NODE_MODULES_TYPES_RULES) {
      expect(rule.endsWith(".ts)")).toBe(false);
      expect(rule.endsWith(".mts)")).toBe(false);
      expect(rule.endsWith(".cts)")).toBe(false);
    }
  });

  it("supports round-trip transitions strict -> types -> strict while preserving custom rules", () => {
    mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(
      join(tempDir, ".claude", "settings.json"),
      JSON.stringify({ permissions: { deny: ["Read(./.env)"] } }, null, 2),
      "utf8",
    );

    const first = initProject(tempDir, { protectTokens: "strict" });
    expect(first.tokenShieldModeChange).toBeUndefined();

    const toTypes = initProject(tempDir, { protectTokens: "types" });
    expect(toTypes.created).toContain(".claude/settings.json");
    expect(toTypes.tokenShieldModeChange).toEqual({ from: "strict", to: "types" });

    let settings = JSON.parse(readFileSync(join(tempDir, ".claude", "settings.json"), "utf8")) as {
      permissions: { deny: string[] };
    };
    expect(settings.permissions.deny).toContain("Read(./.env)");
    expect(settings.permissions.deny).not.toContain("Read(**/node_modules/**)");
    for (const rule of CLAUDE_NODE_MODULES_TYPES_RULES) {
      expect(settings.permissions.deny).toContain(rule);
    }

    const typesIdempotent = initProject(tempDir, { protectTokens: "types" });
    expect(typesIdempotent.skipped).toContain(".claude/settings.json");
    expect(typesIdempotent.tokenShieldModeChange).toBeUndefined();

    const toStrict = initProject(tempDir, { protectTokens: "strict" });
    expect(toStrict.created).toContain(".claude/settings.json");
    expect(toStrict.tokenShieldModeChange).toEqual({ from: "types", to: "strict" });

    settings = JSON.parse(readFileSync(join(tempDir, ".claude", "settings.json"), "utf8")) as {
      permissions: { deny: string[] };
    };
    expect(settings.permissions.deny).toContain("Read(./.env)");
    expect(settings.permissions.deny).toContain("Read(**/node_modules/**)");

    const strictIdempotent = initProject(tempDir, { protectTokens: "strict" });
    expect(strictIdempotent.skipped).toContain(".claude/settings.json");
    expect(strictIdempotent.tokenShieldModeChange).toBeUndefined();
  });

  it("updates .claude/settings.json when deny length matches target length but content differs", () => {
    mkdirSync(join(tempDir, ".claude"), { recursive: true });
    // Construct a deny list whose length equals target types length, yet still contains
    // Read(**/node_modules/**) and omits the last rule of CLAUDE_NODE_MODULES_TYPES_RULES.
    const typesWithoutLast = CLAUDE_NODE_MODULES_TYPES_RULES.slice(0, -1);
    const sameLengthDifferentContent = [
      "Read(**/node_modules/**)",
      ...CLAUDE_DENY_RULES.filter((r) => r !== "Read(**/node_modules/**)"),
      ...typesWithoutLast,
    ];
    writeFileSync(
      join(tempDir, ".claude", "settings.json"),
      JSON.stringify({ permissions: { deny: sameLengthDifferentContent } }, null, 2),
      "utf8",
    );

    const res = initProject(tempDir, { protectTokens: "types" });
    expect(res.created).toContain(".claude/settings.json");
    expect(res.tokenShieldModeChange).toEqual({ from: "strict", to: "types" });

    const settings = JSON.parse(
      readFileSync(join(tempDir, ".claude", "settings.json"), "utf8"),
    ) as { permissions: { deny: string[] } };
    expect(settings.permissions.deny).not.toContain("Read(**/node_modules/**)");
    expect(settings.permissions.deny).toContain(
      CLAUDE_NODE_MODULES_TYPES_RULES[CLAUDE_NODE_MODULES_TYPES_RULES.length - 1],
    );
  });

  it("migrates 1.6.2 strict -> strict by pruning legacy ./ and Grep rules while preserving custom ./ rules", () => {
    mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(
      join(tempDir, ".claude", "settings.json"),
      JSON.stringify(
        {
          permissions: {
            deny: [
              "Read(./.env)",
              "Read(./node_modules/**)",
              "Read(./package-lock.json)",
              "Grep(./package-lock.json)",
              "Grep(./pnpm-lock.yaml)",
              "Grep(./yarn.lock)",
              "Grep(./bun.lock)",
              "Read(./dist/**)",
              "Read(./.lognexus/*.json)",
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const res = initProject(tempDir, { protectTokens: "strict" });
    expect(res.created).toContain(".claude/settings.json");
    expect(res.tokenShieldModeChange).toBeUndefined();

    const settings = JSON.parse(
      readFileSync(join(tempDir, ".claude", "settings.json"), "utf8"),
    ) as { permissions: { deny: string[] } };
    expect(settings.permissions.deny).toContain("Read(./.env)");
    expect(settings.permissions.deny).not.toContain("Read(./node_modules/**)");
    expect(settings.permissions.deny).not.toContain("Read(./package-lock.json)");
    expect(settings.permissions.deny).not.toContain("Read(./dist/**)");
    expect(settings.permissions.deny).not.toContain("Read(./.lognexus/*.json)");
    expect(settings.permissions.deny.some((rule) => rule.startsWith("Grep("))).toBe(false);
    expect(settings.permissions.deny).toContain("Read(**/node_modules/**)");
    expect(settings.permissions.deny).toContain("Read(/package-lock.json)");
    expect(settings.permissions.deny).toContain("Read(/.lognexus/**/*.jsonl)");
  });

  it("migrates 1.6.2 strict -> types by pruning legacy strict rules and firing mode change", () => {
    mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(
      join(tempDir, ".claude", "settings.json"),
      JSON.stringify(
        {
          permissions: {
            deny: [
              "Read(./.env)",
              "Read(./node_modules/**)",
              "Read(./package-lock.json)",
              "Grep(./bun.lock)",
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const res = initProject(tempDir, { protectTokens: "types" });
    expect(res.created).toContain(".claude/settings.json");
    expect(res.tokenShieldModeChange).toEqual({ from: "strict", to: "types" });

    const settings = JSON.parse(
      readFileSync(join(tempDir, ".claude", "settings.json"), "utf8"),
    ) as { permissions: { deny: string[] } };
    expect(settings.permissions.deny).toContain("Read(./.env)");
    expect(settings.permissions.deny).not.toContain("Read(./node_modules/**)");
    expect(settings.permissions.deny).not.toContain("Read(**/node_modules/**)");
    expect(settings.permissions.deny).not.toContain("Read(./package-lock.json)");
    expect(settings.permissions.deny.some((rule) => rule.startsWith("Grep("))).toBe(false);
    for (const rule of CLAUDE_NODE_MODULES_TYPES_RULES) {
      expect(settings.permissions.deny).toContain(rule);
    }
  });

  it("migrates 1.6.2 types -> strict by pruning legacy ./node_modules/... rules and firing mode change", () => {
    mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(
      join(tempDir, ".claude", "settings.json"),
      JSON.stringify(
        {
          permissions: {
            deny: [
              "Read(./.env)",
              "Edit(./node_modules/**)",
              "Read(./node_modules/**/*.js)",
              "Read(./node_modules/.yarn-state.yml)",
              "Read(./package-lock.json)",
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const res = initProject(tempDir, { protectTokens: "strict" });
    expect(res.created).toContain(".claude/settings.json");
    expect(res.tokenShieldModeChange).toEqual({ from: "types", to: "strict" });

    const settings = JSON.parse(
      readFileSync(join(tempDir, ".claude", "settings.json"), "utf8"),
    ) as { permissions: { deny: string[] } };
    expect(settings.permissions.deny).toContain("Read(./.env)");
    expect(settings.permissions.deny).not.toContain("Edit(./node_modules/**)");
    expect(settings.permissions.deny).not.toContain("Read(./node_modules/**/*.js)");
    expect(settings.permissions.deny).not.toContain("Read(./node_modules/.yarn-state.yml)");
    expect(settings.permissions.deny).not.toContain("Read(./package-lock.json)");
    expect(settings.permissions.deny).toContain("Read(**/node_modules/**)");
    expect(settings.permissions.deny).toContain("Read(/package-lock.json)");
  });

  it("parses token shield modes strictly", () => {
    expect(parseTokenShieldMode("strict")).toBe("strict");
    expect(parseTokenShieldMode("types")).toBe("types");
    expect(parseTokenShieldMode("STRICT")).toBeNull();
    expect(parseTokenShieldMode("TYPES")).toBeNull();
    expect(parseTokenShieldMode(" strict")).toBeNull();
    expect(parseTokenShieldMode("")).toBeNull();
    expect(parseTokenShieldMode("loose")).toBeNull();
  });
});
