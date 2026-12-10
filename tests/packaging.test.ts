import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkVersionParity, readVersionSurfaces } from "../scripts/sync-version.mjs";
import { listMcpTools } from "../src/mcp/tools.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function readRepoFile(relativePath: string): string {
  return readFileSync(join(repoRoot, relativePath), "utf8");
}

interface RegistryPackage {
  registryType: string;
  identifier: string;
  version: string;
}

interface ServerManifest {
  $schema: string;
  name: string;
  version: string;
  packages: RegistryPackage[];
}

describe("MCP Registry manifest (server.json)", () => {
  it("declares the official schema, the server name and both package registries", () => {
    expect(existsSync(join(repoRoot, "server.json"))).toBe(true);

    const server = JSON.parse(readRepoFile("server.json")) as ServerManifest;

    expect(server.$schema).toBe(
      "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
    );
    expect(server.name).toBe("io.github.digital-lake-ai/lognexus");

    const npmPackage = server.packages.find((entry) => entry.registryType === "npm");
    const pypiPackage = server.packages.find((entry) => entry.registryType === "pypi");

    expect(npmPackage?.identifier).toBe("@digital-lake/lognexus");
    expect(pypiPackage?.identifier).toBe("lognexus-mcp");
    expect(npmPackage?.version).toBe(server.version);
    expect(pypiPackage?.version).toBe(server.version);
  });

  it("keeps server.json, pyproject.toml and the Python launcher on the same version", () => {
    const server = JSON.parse(readRepoFile("server.json")) as ServerManifest;
    const pyproject = readRepoFile("pyproject.toml");
    const launcher = readRepoFile("python/lognexus_mcp/__init__.py");

    expect(pyproject).toMatch(/^name = "lognexus-mcp"$/m);
    expect(pyproject).toMatch(new RegExp(`^version = "${server.version}"$`, "m"));
    expect(launcher).toContain(`__version__ = "${server.version}"`);
  });

  it("keeps all 7 version surfaces and minCriticalVersion in parity with package.json", () => {
    const pkg = JSON.parse(readRepoFile("package.json")) as {
      version: string;
      lognexusPolicy?: { minCriticalVersion?: string };
    };
    const surfaces = readVersionSurfaces(repoRoot);
    const parity = checkVersionParity(repoRoot);

    expect(parity.ok).toBe(true);
    expect(parity.mismatches).toEqual([]);
    expect(surfaces.packageJson.version).toBe(pkg.version);
    expect(surfaces.packageJson.minCriticalVersion).toBe("0.0.0");
    expect(surfaces.packageLock.present).toBe(true);
    expect(surfaces.packageLock.version).toBe(pkg.version);
    expect(surfaces.packageLock.rootPackageVersion).toBe(pkg.version);
    expect(surfaces.claudePlugin.version).toBe(pkg.version);
    expect(surfaces.serverJson.version).toBe(pkg.version);
    expect(surfaces.serverJson.packageVersions.length).toBeGreaterThanOrEqual(2);
    for (const entry of surfaces.serverJson.packageVersions) {
      expect(entry.version).toBe(pkg.version);
    }
    expect(surfaces.pyprojectToml.version).toBe(pkg.version);
    expect(surfaces.pythonInit.version).toBe(pkg.version);
    expect(surfaces.cliFallback.version).toBe(pkg.version);
  });
});

describe("PyPI package metadata (pyproject.toml)", () => {
  it("declares lognexus-mcp with classifiers for Linux, macOS and Windows", () => {
    expect(existsSync(join(repoRoot, "pyproject.toml"))).toBe(true);

    const pyproject = readRepoFile("pyproject.toml");

    expect(pyproject).toContain("Operating System :: MacOS");
    expect(pyproject).toContain("Operating System :: Microsoft :: Windows");
    expect(pyproject).toContain("Operating System :: POSIX :: Linux");
  });

  it("declares PEP 639 license metadata with setuptools>=77.0.3 and omits deprecated license classifiers", () => {
    const pyproject = readRepoFile("pyproject.toml");

    expect(pyproject).toContain('requires = ["setuptools>=77.0.3"]');
    expect(pyproject).toMatch(/^license = "MIT"$/m);
    expect(pyproject).toContain('license-files = ["LICENSE", "NOTICE.md"]');
    expect(pyproject).not.toContain('license = { text = "MIT" }');
    expect(pyproject).not.toContain("License :: OSI Approved :: MIT License");
  });
});

describe("Python launcher (python/lognexus_mcp/__init__.py)", () => {
  it("invokes subprocess.run with shell=False and never shell=True", () => {
    const launcher = readRepoFile("python/lognexus_mcp/__init__.py");

    expect(launcher).toContain("subprocess.run(");
    expect(launcher).toContain("shell=False");
    expect(launcher).not.toContain("shell=True");
  });
});

describe("CLI --help & Biome schema parity", () => {
  it("documents every MCP tool and the current commit/handoff/init flags in printUsage()", () => {
    const cli = readRepoFile("src/cli.ts");
    const usage = cli.slice(
      cli.indexOf("function printUsage()"),
      cli.indexOf("async function handleInit"),
    );

    for (const tool of listMcpTools()) {
      expect(usage).toContain(tool.name);
    }
    expect(usage).toContain("doctor [--mcp]");
    expect(usage).toContain("--stage-allowed");
    expect(usage).toContain("--prompt");
    expect(usage).toContain("--protect-tokens");
    expect(usage).toContain("--assignee");
    expect(usage).toContain("--isolation");
    expect(usage).toContain("--swarm-workers");
    expect(usage).toContain("--swarm-posts");
    expect(usage).toContain("lognexus://handoff");
    expect(usage).toContain("export [--since <ref>]");
    expect(usage).toContain("--budget <none|narrow|full>");
  });

  it("documents the scoped telemetry subcommands in printUsage()", () => {
    const cli = readRepoFile("src/cli.ts");
    const usage = cli.slice(
      cli.indexOf("function printUsage()"),
      cli.indexOf("async function handleInit"),
    );

    expect(usage).toContain("lognexus telemetry snapshot");
    expect(usage).toContain("lognexus telemetry benchmark");
    for (const flag of ["--issue", "--since", "--branch", "--json"]) {
      expect(usage).toContain(flag);
    }
  });

  it("pins the Biome $schema to the installed @biomejs/biome version", () => {
    const biome = JSON.parse(readRepoFile("biome.json")) as { $schema: string };
    const pkg = JSON.parse(readRepoFile("node_modules/@biomejs/biome/package.json")) as {
      version: string;
    };

    expect(biome.$schema).toContain(pkg.version);
  });

  it("contains zero forbidden external IDE, bridge, or private fixture identifiers", () => {
    const trackedRaw = execFileSync("git", ["ls-files", "-z"], {
      cwd: repoRoot,
      encoding: "utf8",
      shell: false,
    });
    const trackedFiles = trackedRaw.split("\u0000").filter((entry) => entry.length > 0);
    const binaryExtPattern = /\.(?:png|jpe?g|gif|webp|ico|woff2?|pdf|zip)$/i;

    const globalForbidden = [
      ["t3", "code"].join(""),
      ["t3-", "code"].join(""),
      ["t3", ".codes"].join(""),
      ["t3", ".json"].join(""),
      ["refs/", "t3"].join(""),
      ["val", "kyrie"].join(""),
      ["split-", "blade"].join(""),
      ["$lnx", "-"].join(""),
      ["bridge_", "package_name"].join(""),
      ["bridge_", "product_title"].join(""),
      ["upstream_core_", "spec_version"].join(""),
      ["ever_had_", "bridge"].join(""),
      ["warp-", "tty"].join(""),
      ["especificaci_n", "_auditada"].join(""),
      ["ko8", "r4"].join(""),
      ["se", "tga"].join(""),
    ];
    const boundedForbidden = new RegExp(
      `(?:^|[^a-z0-9_])(?:${["t3", "/"].join("")}|${["t3", "__"].join("")}|\\.${["wa", "rp"].join("")}|${["bridge", "-bundle"].join("")})`,
      "i",
    );
    const codeOnlyToken = ["horchata", "html"].join("");

    const violations: string[] = [];
    for (const relPath of trackedFiles) {
      if (binaryExtPattern.test(relPath)) continue;
      const content = readRepoFile(relPath);
      const lower = content.toLowerCase();
      for (const token of globalForbidden) {
        if (lower.includes(token.toLowerCase())) {
          violations.push(`${relPath}: ${token}`);
        }
      }
      if (boundedForbidden.test(content)) {
        violations.push(`${relPath}: bounded-forbidden-token`);
      }
      if (
        (relPath.startsWith("src/") || relPath.startsWith("tests/")) &&
        lower.includes(codeOnlyToken)
      ) {
        violations.push(`${relPath}: ${codeOnlyToken}`);
      }
    }

    expect(violations).toEqual([]);
  });
});
