import { execFileSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildIsolatedAuditWorkflowYaml,
  validateAuditorAnchor,
} from "../src/ci/workflow-template.js";
import {
  formatSealDryRunHud,
  ICON_VARIANTS,
  renderLogNexusBanner,
  sanitizeTerminalText,
} from "../src/ui/banner.js";
import { SplitScopeError } from "../src/utils/ntfs-io.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function findBashBin(): string | null {
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Git\\bin\\bash.exe",
          "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
          "bash",
        ]
      : ["bash"];
  for (const bin of candidates) {
    try {
      execFileSync(bin, ["--version"], { stdio: "ignore", shell: false });
      return bin;
    } catch {
      // try next candidate
    }
  }
  return null;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Native ANSI Seal Banner/HUD (src/ui/banner.ts) & 2-Job CI Template (src/ci/workflow-template.ts)", () => {
  it("sanitizes ANSI CSI/OSC/DCS/APC escapes, control codes, U+2028/U+2029, and Unicode Bidi overrides", () => {
    const dirty =
      "\u001b[31mred\u001b[0m\u001b]0;evil-title\u0007\u001bP1$r0m\u001b\\\u001b_apc-hidden\u0007\u202espoof\u2028\u2029\u0000\tclean\u009b31m";
    expect(sanitizeTerminalText(dirty)).toBe("redspoof clean31m");
  });

  it("renders gradient ANSI banner in truecolor/256, plain under NO_COLOR, and compact under <94 columns", () => {
    const plain = renderLogNexusBanner({
      colorMode: "auto",
      isTty: true,
      env: { NO_COLOR: "1" },
    });
    expect(plain).not.toContain("\u001b[");
    expect(plain).toContain("LOGNEXUS");
    expect(plain).toContain("@digital-lake/lognexus");
    expect(ICON_VARIANTS.mk2.length).toBe(13);

    const truecolor = renderLogNexusBanner({
      colorMode: "truecolor",
      isTty: true,
      columns: 120,
    });
    expect(truecolor).toContain("\u001b[38;2;");

    const ansi256 = renderLogNexusBanner({
      colorMode: "256",
      isTty: true,
      columns: 120,
    });
    expect(ansi256).toContain("\u001b[38;5;");

    const compact = renderLogNexusBanner({
      colorMode: "none",
      isTty: true,
      columns: 78,
    });
    expect(compact.split("\n").length).toBeLessThan(8);
    expect(compact).toContain("DETERMINISTIC GOVERNANCE & MERGE ENGINE");
  });

  it("formatSealDryRunHud renders native seal HUD in standard and opt-in sshsig modes with zero ship/external leaks", () => {
    const baseInput = {
      cliVersion: "1.6.5",
      scopeKey: "issue__125-seal-engine",
      branch: "issue/125-seal-engine",
      baseBranch: "main",
      prRef: "125",
      tipSha: "a".repeat(40),
      taskId: "T1",
      plannedBy: ["gemini/carbon"],
      authors: ["google/gemini-4-hydrogen-high (antigravity)"],
      reviewer: "google/gemini-4-neon-high (antigravity)",
      configuredGate: "auto",
      enforcedGate: "intra-fleet",
      observedPairing: "intra-fleet",
      callerOnBaseBranch: true,
      signer: "",
      requireSshsig: false,
      linkedWorktreeHeld: false,
      residuals: {
        retainedWorktrees: [],
        prunableFreeBranches: [],
      },
      commitCount: 2,
      commitSubjects: ["feat(#125/T1): core"],
      changedFiles: ["src/pr/seal.ts"],
      asciiGraph: "* aaaaaaa feat(#125/T1): core\n* bbbbbbb main",
    };

    const standardHud = formatSealDryRunHud(baseInput, { colorMode: "none", isTty: false });
    expect(standardHud).toContain("SEAL DRY-RUN PREVIEW // DETERMINISTIC MERGE GATE");
    expect(standardHud).toContain("STANDARD TRAILER GATE (sshsig opcional: no configurado)");
    expect(standardHud).toContain("READY TO SEAL -> ejecuta: npx lognexus seal");
    expect(standardHud).not.toContain("Firmante    (SSH Signer)");
    expect(standardHud.toLowerCase()).not.toContain("ship");

    const strictHud = formatSealDryRunHud(
      {
        ...baseInput,
        signer: "maintainer@example.com",
        requireSshsig: true,
        callerOnBaseBranch: false,
        mainWorktreePath: "/repo/main",
      },
      { colorMode: "none", isTty: false },
    );
    expect(strictHud).toContain("STRICT SSHSIG (.lognexus/allowed_signers @ main)");
    expect(strictHud).toContain("Firmante    (SSH Signer)  : maintainer@example.com");
    expect(strictHud).toContain("[AVISO R2]");
    expect(strictHud).toContain("npx lognexus seal");
  });

  it("B-m4: validates CI auditor anchors strictly (forbids @latest, ranges, weak digests, and path traversal)", () => {
    expect(() => validateAuditorAnchor({ mode: "bundle", bundlePath: "../evil.cjs" })).toThrowError(
      SplitScopeError,
    );
    expect(() =>
      validateAuditorAnchor({ mode: "bundle", bundlePath: "/abs/path.cjs" }),
    ).toThrowError(SplitScopeError);
    expect(() =>
      validateAuditorAnchor({
        mode: "npm",
        version: "latest",
        integrity: `sha512-${"A".repeat(86)}==`,
      }),
    ).toThrowError(SplitScopeError);
    expect(() =>
      validateAuditorAnchor({
        mode: "npm",
        version: "^1.7.0",
        integrity: `sha512-${"A".repeat(86)}==`,
      }),
    ).toThrowError(SplitScopeError);
    expect(() =>
      validateAuditorAnchor({
        mode: "npm",
        version: "1.7.0",
        integrity: "sha256-weak",
      }),
    ).toThrowError(SplitScopeError);

    const npmYaml = buildIsolatedAuditWorkflowYaml({
      anchor: {
        mode: "npm",
        version: "1.7.0",
        integrity: `sha512-${"A".repeat(86)}==`,
      },
    });
    expect(npmYaml).toContain("@digital-lake/lognexus@1.7.0");
    expect(npmYaml).toContain(`sha512-${"A".repeat(86)}==`);
    expect(npmYaml).toContain("npx lognexus seal (--no-ff)");
    expect(npmYaml).not.toContain("npm run ship");

    const prMatch =
      /Structural audit on open PR[\s\S]*?run: \|\n([\s\S]*?)\n\s+- name: First-parent/.exec(
        npmYaml,
      );
    expect(prMatch).not.toBeNull();
    const prHeadShaExpr = ["$", "{{ github.event.pull_request.head.sha }}"].join("");
    const npmPrScript = prMatch?.[1] ?? "";
    expect(npmPrScript).toContain(
      `node "$AUDITOR_BIN" audit --base "origin/main" --head "${prHeadShaExpr}"`,
    );
    expect(npmPrScript).not.toContain("--ci");
    expect(npmPrScript).not.toContain("--signers-from");
    expect(npmPrScript).not.toContain("check-protected");

    const shC = ["$", "{C}"].join("");
    expect(npmYaml).toContain(
      `node "$AUDITOR_BIN" audit --base "${shC}^1" --head "${shC}^2" --ci --signers-from "${shC}^1"`,
    );
    expect(npmYaml).toContain(
      `node "$AUDITOR_BIN" check-protected --base "${shC}^1" --head "${shC}^2" --signers-from "${shC}^1"`,
    );
  });

  it("I22-M1/N6/N7/N9: bundle-mode CI template detects deleted auditor on PR and enforces --no-ff push topology", async () => {
    const bundleYaml = buildIsolatedAuditWorkflowYaml({
      anchor: { mode: "bundle", bundlePath: ".lognexus/auditor/cli.cjs" },
    });
    expect(bundleYaml).toContain("last touched at $EVER_HAD_AUDITOR");
    expect(bundleYaml).toContain("EVER_HAD_AUDITOR");
    const shC = ["$", "{C}"].join("");
    expect(bundleYaml).toContain(`git rev-parse --verify --quiet "${shC}^2"`);
    expect(bundleYaml).toContain(`git rev-parse --verify --quiet "${shC}^3"`);

    const bashBin = findBashBin();
    if (!bashBin) return;

    const match =
      /Structural audit on open PR[\s\S]*?run: \|\n([\s\S]*?)\n\n\s+- name: First-parent/.exec(
        bundleYaml,
      );
    expect(match).not.toBeNull();
    const prHeadShaExpr = ["$", "{{ github.event.pull_request.head.sha }}"].join("");
    const prScript = (match?.[1] ?? "").replace(/^ {10}/gm, "");
    expect(prScript).toContain(
      `node "$AUDITOR_BIN" audit --base "origin/main" --head "${prHeadShaExpr}"`,
    );
    expect(prScript).not.toContain("--ci");
    expect(prScript).not.toContain("--signers-from");
    expect(prScript).not.toContain("check-protected");
    expect(bundleYaml).toContain(
      `node "$AUDITOR_BIN" audit --base "${shC}^1" --head "${shC}^2" --ci --signers-from "${shC}^1"`,
    );
    expect(bundleYaml).toContain(
      `node "$AUDITOR_BIN" check-protected --base "${shC}^1" --head "${shC}^2" --signers-from "${shC}^1"`,
    );

    const repo = await makeTempDir("lognexus-ci-bash-");
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore", shell: false });
    execFileSync("git", ["config", "user.name", "Bot"], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });
    execFileSync("git", ["config", "user.email", "bot@example.com"], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });
    await fsp.mkdir(path.join(repo, ".lognexus", "auditor"), { recursive: true });
    await fsp.writeFile(
      path.join(repo, ".lognexus", "auditor", "cli.cjs"),
      "console.log('auditor');\n",
      "utf8",
    );
    execFileSync("git", ["add", "-A"], { cwd: repo, stdio: "ignore", shell: false });
    execFileSync("git", ["commit", "-m", "chore: add auditor"], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });

    // Remove the auditor bundle on main so EVER_HAD_AUDITOR triggers I22-M1/N7
    await fsp.rm(path.join(repo, ".lognexus", "auditor", "cli.cjs"));
    execFileSync("git", ["add", "-A"], { cwd: repo, stdio: "ignore", shell: false });
    execFileSync("git", ["commit", "-m", "chore: remove auditor"], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repo,
      encoding: "utf8",
      shell: false,
    }).trim();
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", headSha], {
      cwd: repo,
      stdio: "ignore",
      shell: false,
    });

    const runnerTemp = await makeTempDir("lognexus-ci-temp-");
    let stderr = "";
    const prHeadExpr = ["$", "{{ github.event.pull_request.head.sha }}"].join("");
    try {
      execFileSync(bashBin, ["-c", prScript.replaceAll(prHeadExpr, headSha)], {
        cwd: repo,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, RUNNER_TEMP: runnerTemp, MSYS_NO_PATHCONV: "1" },
        shell: false,
      });
    } catch (err: unknown) {
      const e = err as { stderr?: Buffer | string };
      stderr =
        typeof e.stderr === "string"
          ? e.stderr
          : Buffer.isBuffer(e.stderr)
            ? e.stderr.toString("utf8")
            : "";
    }
    expect(stderr).toContain("last touched at");
  });

  it("T7 (B6): rejects leading-dash inputs, quotes YAML name/branches safely, and installs npm runtime deps with --ignore-scripts", () => {
    expect(() => validateAuditorAnchor({ mode: "bundle", bundlePath: "-evil.cjs" })).toThrowError(
      SplitScopeError,
    );
    expect(() =>
      validateAuditorAnchor({ mode: "bundle", bundlePath: "dir/-evil.cjs" }),
    ).toThrowError(SplitScopeError);
    expect(() =>
      validateAuditorAnchor({
        mode: "npm",
        packageName: "-bad-pkg",
        version: "1.7.0",
        integrity: `sha512-${"A".repeat(86)}==`,
      }),
    ).toThrowError(SplitScopeError);
    expect(() =>
      buildIsolatedAuditWorkflowYaml({
        baseBranch: "-main",
        anchor: { mode: "bundle", bundlePath: ".lognexus/auditor/cli.cjs" },
      }),
    ).toThrowError(SplitScopeError);

    const yaml = buildIsolatedAuditWorkflowYaml({
      workflowName: "Audit: evil # [1]\ninjected: true",
      baseBranch: "on",
      anchor: {
        mode: "npm",
        version: "1.7.0",
        integrity: `sha512-${"A".repeat(86)}==`,
      },
    });
    expect(yaml).toContain('name: "Audit: evil # [1] injected: true"');
    expect(yaml).toContain('- "on"');
    expect(yaml).toContain(
      '(cd "$AUDITOR_DIR/package" && npm install --omit=dev --ignore-scripts --no-audit --no-fund --no-package-lock)',
    );
    expect(yaml.indexOf("ACTUAL_SRI")).toBeLessThan(yaml.indexOf("tar -xzf"));
    expect(yaml.indexOf("tar -xzf")).toBeLessThan(yaml.indexOf("npm install --omit=dev"));
  });
});
