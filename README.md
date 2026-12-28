<p align="center">
  <img src="docs/assets/logo.png" alt="LogNexus Logo" width="360">
</p>

# LogNexus — Git-Native Memory & MCP Server for AI Coding Agents

<p align="center">
  <strong>The Universal, Git-Powered Context & Rules Framework for Native AI Agents</strong><br>
  Available on npm as <code>@digital-lake/lognexus</code> and PyPI as <code>lognexus-mcp</code>.<br>
  Explore the 12 annotated MCP tools & 3 resources on the official <a href="https://digital-lake-ai.github.io/lognexus/">LogNexus Documentation & SEO Hub</a>.
</p>

<div align="center">

[![CI](https://github.com/digital-lake-ai/lognexus/actions/workflows/ci.yml/badge.svg)](https://github.com/digital-lake-ai/lognexus/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@digital-lake/lognexus?color=0969da&logo=npm&label=npm)](https://www.npmjs.com/package/@digital-lake/lognexus)
[![npm downloads](https://img.shields.io/npm/dm/@digital-lake/lognexus?color=cb3837&logo=npm&label=npm%20downloads)](https://www.npmjs.com/package/@digital-lake/lognexus)
[![PyPI version](https://img.shields.io/pypi/v/lognexus-mcp?color=3775a9&logo=pypi&logoColor=white&label=pypi)](https://pypi.org/project/lognexus-mcp/)
[![PyPI downloads](https://img.shields.io/pypi/dw/lognexus-mcp?color=3775a9&logo=pypi&logoColor=white&label=pypi%20downloads)](https://pypi.org/project/lognexus-mcp/)
[![LogNexus MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/digital-lake-ai/lognexus/badges/score.svg)](https://glama.ai/mcp/servers/digital-lake-ai/lognexus)
[![Organization](https://img.shields.io/badge/org-Digital_Lake-7c3aed)](https://github.com/digital-lake-ai)
[![Ko-fi](https://img.shields.io/badge/Ko--fi-Fuel_the_AI-ff5e5b?logo=ko-fi&logoColor=white)](https://ko-fi.com/digitallake)

[![SLSA Provenance](https://img.shields.io/badge/SLSA_Provenance-Verified_OIDC-2ea44f?logo=sigstore&logoColor=white)](https://www.npmjs.com/package/@digital-lake/lognexus)
[![Socket Security](https://img.shields.io/badge/Socket_Audit-0_CVEs_%C2%B7_100%25_Quality-2ea44f?logo=socketdotdev&logoColor=white)](https://socket.dev/npm/package/@digital-lake/lognexus)
[![MCP TDQS](https://img.shields.io/badge/MCP_TDQS-Grade_A_(4.3%2F5.0)-0d9488)](https://glama.ai/mcp/servers/digital-lake-ai/lognexus)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178c6?logo=typescript&logoColor=white)](https://github.com/digital-lake-ai/lognexus)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20_LTS-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Platforms](https://img.shields.io/badge/Platforms-Linux_%7C_macOS_%7C_Windows-0284c7)](#installation--setup)
[![Privacy](https://img.shields.io/badge/Privacy-100%25_Local--First-0284c7)](./docs/TELEMETRY_PRIVACY.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-0284c7)](./LICENSE)

</div>

---

## What is LogNexus?

As AI coding agents take on complex engineering tasks across different IDEs, they suffer from a fundamental failure mode: **cognitive amnesia**. Between conversation resets, context compactations, model handoffs, and unexpected bugs, the *why* behind design decisions, discarded alternatives, and technical discoveries vanishes.

**LogNexus transforms Git and GitHub into a persistent, traceable knowledge graph.** It is a **100% generic, model-agnostic and editor-agnostic framework** that operates directly inside your native AI development environments:
- **Clients:** Claude Code, Cursor, Codex, GitHub Copilot, Google Antigravity, Kimi Code, VS Code, Zed.
- **Models:** Anthropic Claude (`Claude Fable 5.2`, `Claude Mythos 5.2`, `Claude Opus / Sonnet 5.6 / 5.5`, `Claude Haiku 5.5`), Google Gemini (`Gemini 4 Neon` / `Orchestrator (Neon)`, `Gemini 4 Carbon`, `Gemini 4 Hydrogen`, `Gemini Helium`, `Gemini 3.8 Pro & Flash`), OpenAI (`GPT-6.3 Astra`, `GPT-6.2 Cyber`, `GPT-6-Cyber`, `GPT-6.2 Sol`, `GPT-6.1 Terra`, `GPT-6 Luna`), DeepSeek (`DeepSeek V4-Pro`, `DeepSeek Flash`, `R1`, `V3`), xAI (`Grok 4.7`), Z.ai (`GLM-5.4`), Alibaba (`Qwen4 Max`), Moonshot AI (`Kimi K3.1 Pro`, `Kimi K3` / Kimi Code).
- **Supported Platforms:** **Linux**, **macOS**, and **Windows** (`linux`, `darwin`, `win32` — 100% cross-platform Node.js >= 20 & Git >= 2.28, zero native binary dependencies).

```
Issues (Why & Goals) ──▶ Branches (Task Scopes) ──▶ Commits (Context & Diffs) ──▶ PR (Timeline & Review)
         ▲                                                                                 │
         └─────────────────────── Git-Backed Knowledge Graph ──────────────────────────────┘
```

> **Framework, Not an API Proxy:** LogNexus never intercepts network calls or wraps vendor APIs. Your models remain inside their native IDEs with full access to editor buffers, interactive diff viewers, terminals, MCP servers, and local tools.

---

## Key Features

- **Universal Multi-Model Support:** Native cognitive guidelines and prompt specifications for **Anthropic Claude** (`Claude Fable 5.2`, `Claude Mythos 5.2`, `Claude 5.6 / 5.5`), **Google Gemini** (`Gemini 4 Neon` / `Orchestrator (Neon)`, `Gemini 4 Carbon`, `Gemini 4 Hydrogen`, `Gemini Helium`, `Gemini 3.8 Pro & Flash`), **OpenAI** (`GPT-6-Cyber`, `GPT-6.3 Astra`, `GPT-6.2 Sol`, `GPT-6.1 Terra`, `GPT-6 Luna`), **DeepSeek** (`DeepSeek V4-Pro`, `DeepSeek Flash`, `R1`, `V3`), **xAI** (`Grok 4.7`), **Z.ai** (`GLM-5.4`), **Alibaba** (`Qwen4 Max`), and **Moonshot AI** (`Kimi K3.1 Pro`, `Kimi K3` / Kimi Code).
- **Universal Client Compatibility:** Drop-in support for **Claude Code**, **Cursor**, **Codex**, **GitHub Copilot** (`.github/copilot-instructions.md`), **Google Antigravity**, and **Kimi Code / VS Code**.
- **Adaptive Ecosystem Routing & Native Swarm Coordination:** Declarative `.lognexus/routing.md` (`orchestration: auto | swarm | subagent | off`, `review_gate: auto | intra-fleet | cross-vendor | advisory | off`, `implementer: auto`, `reviewer: auto`) with Hard Turn-1 Discovery Probes (`> 3` files), immediate Swarm UI handoff, and native Swarm contract flags (`--assignee`, `--isolation swarm`, `--swarm-workers`, `--swarm-posts`).
- **Atomic Commit Engine (`lognexus commit` & MCP `lognexus_commit`):** Validates subtask file contracts, verifies reviewer separation, injects authorship trailers, commits changes, marks subtasks completed, and attaches Git Notes in a single ~0.15s execution.
- **Cross-Model & Intra-Fleet Distinct-Model Review Gates:** Non-negotiable review separation (`Authored-by:` vs `Reviewed-by:`) enforced both at pre-flight note attachment time and during branch audits. Supports cross-vendor review, intra-fleet distinct-model review (`Neon`/`Carbon` reviewing `Hydrogen`/`Helium`/`Flash`; `GPT-6.3 Astra` reviewing `Sol`/`Luna`; `Fable`/`Opus` reviewing `Sonnet`), shared-weights blocking (`Fable <-> Mythos`), and `advisory` / `off` modes for single-session ChatGPT or solo workflows—never forcing cross-vendor review—with strict anti-spoofing and mandatory `--no-ff` merges. CLI governance adds explicit `--role <orchestrator|builder|reviewer>` enforcement (`REVIEW_ROLE_FORBIDDEN`), `--legacy` opt-out against `SPLIT_SCOPE_ACTIVE`, `--ratify-protected` auto-OID computation on `review sign`/`seal`, and `overlappingBranchFiles` inside `[BASE DRIFT]`.
- **Contract-First Subtasks & Alphanumeric Tickets:** Tasks are bounded by strict decision budgets, file allowlists, and stop conditions—supporting `feat(#42/T1)`, `fix(#42/T1)`, and `security(#42/T1)` commit types alongside Jira/Linear ticket schemes (`feat(SLM-201/T1)`).
- **Persistent State & Session Recovery:** Local session state engine (`.lognexus/state.json`) prevents amnesia across context compactations and conversation resets, retaining completed subtask metadata through the closing commit.
- **Automated Context Handoff (`lognexus handoff`):** Regenerates a complete `.lognexus/handoff.md` from local state — cycle state, active subtask contract, live scope-drift report, completed-subtask table and next required action — so a fresh session (or a different model) resumes without re-deriving context. Auto-refreshed on `state set-task` and on every `--finish-task` commit.
- **Live Scope-Drift & Environment Guard (`lognexus status` / `lognexus doctor`):** Diffs the working tree against the `allowedFiles` of the active contract on every status and diagnostic run, catching out-of-contract writes before they reach a commit. Supports `lognexus doctor --mcp` to validate cross-platform MCP client setups, `.lognexus/policy.json` schemas, and advisory `recommendedVersion` notices (non-blocking upgrade guidance when a repository recommends a newer LogNexus version).
- **Memory Recall & Notes Export (`lognexus note search` / `lognexus note export`):** Queries the LogNexus Git Notes history by file, model, issue or free text, returning the newest matches first, or exports causation-preserving JSONL notes (`note export`) for offline auditing and session handoffs.
- **Startup Update & Legal Terms Gate:** A non-interactive gate surfaces update and legal-terms requirements at CLI startup, consulting the npm registry through `execFileSync` with `shell: false` and a 2500 ms timeout. The MCP transport is exempt.
- **Git Notes Engine (Quiet Mode / `git-ai` v3):** Attaches structured session payloads and contracts to commits under `refs/notes/lognexus` without changing commit SHAs.
- **Native MCP Stdio Server (`lognexus mcp`):** Zero-dependency JSON-RPC 2.0 stdio server exposing LogNexus tools, live state resources, and prompts to Claude Desktop, Cursor, and any MCP client.
- **Journey Timeline & Review Gate Audit:** Reconstructs the complete branch journey into structured PR descriptions (`lognexus timeline --pr-body`) and programmatically audits review gate separation (`lognexus audit`) under `.lognexus/policy.json` profiles (`default`, `incremental`, `strict`) with a hardcoded review-gate error floor.
- **Hidden Metadata Envelopes:** HTML comments preserve machine-parseable state (`<!-- lognexus: kind: state ... -->`) without cluttering human-readable markdown.
- **Scaffolding & Health CLI (`@digital-lake/lognexus`):** Lightweight CLI for repository scaffolding (`init`), health diagnostics (`doctor`), and real-time status inspection (`status`).
- **Optional Multi-Model Token Shield (`init --protect-tokens[=strict|types]`):** Opt-in, zero-runtime-overhead workspace hygiene flag that scaffolds official context-exclusion and root-anchored read-deny rules (`.geminiignore`, `.aiexclude`, `.cursorignore`, `.claude/settings.json` covering monorepo `**/node_modules/**`, lockfiles, `dist/**`, `dist-pypi/**`, `.next/**`, `.venv/**`, `__pycache__/**`, `.lognexus/**/*.jsonl`, `.rooignore`, `.codeiumignore`, `.aiderignore`) tailored to the agent ecosystems detected in your repository—preventing accidental token leakage on lockfiles and build artifacts without touching the MCP server. Supports `strict` (default) and opt-in `types` (allows Claude Code to `Read` `.d.ts`/`.mts`/`.cts` declarations in `node_modules` across root and monorepo packages while still denying JS/WASM/binary/cache/lockfiles and keeping IDE ignore files excluding `node_modules/`).

---

## Model-Tier Routing Matrix

LogNexus organizes development phases into three cognitive tiers. You can assign any model or native client to any tier according to your team's workflow and cost preferences:

<p align="center">
  <img src="docs/assets/multimodel-routing-costs.png" alt="Multi-Model Routing Cost and Performance Analysis" width="85%">
</p>

### Operational Tiers

| Tier | Cognitive Role | Anthropic Claude | OpenAI | Google Gemini | DeepSeek | Primary Activities |
|---|---|---|---|---|---|---|
| **tier-1 (Reasoning)** | Deep synthesis, architectural design, narrative review | Claude Fable 5.2 / Mythos 5.2 / Opus 5.5 / 5.6 | GPT-6.3 Astra, GPT-6.2 Cyber, GPT-6-Cyber | Gemini 4 Neon / Carbon, 3.8 Pro | DeepSeek R1 / V4-Pro | Brainstorming-to-issue planning, PR journey timeline synthesis, cross-model & intra-fleet review sign-offs. |
| **tier-2 (Context & Triage)** | Long context ingestion, discovery triage, structured mapping | Claude Sonnet 5.6 / 5.5 | GPT-6.2 Sol, GPT-6.1 Terra, Codex, gpt-oss | Gemini 4 Hydrogen, Gemini Helium, Gemini 3.8 Flash High / Pro (1M) | DeepSeek V3 | Large codebase exploration, discovery classification, scoped implementation, knowledge retrieval. |
| **tier-3 (Execution)** | Surgical implementation, template filling, fast execution | Claude Haiku 5.5 | GPT-6 Luna | Gemini 3.8 Flash, `gemini-flash-worker-agy` | DeepSeek Flash / V3 | Subtask commits (`feat(#N/Tk)`), atomic code changes under closed contracts, timeline logging. |

### Adaptive Routing & Deployment Setups

LogNexus adapts automatically to single-provider and multi-vendor toolstacks. Configure `.lognexus/routing.md` with linear `O(n)` directives:

```markdown
routing: confirm
orchestration: auto
review_gate: auto
billing_mode: subscription
implementer: auto
reviewer: auto
```

- `orchestration`: `auto | swarm | subagent | off` (`auto` activates native `swarm` under Antigravity `Orchestrator` after plan confirmation).
- `review_gate`: `auto | cross-vendor | intra-fleet | advisory | off` (`auto` resolves to `intra-fleet` distinct-model verification when running in a single-provider fleet; ChatGPT / OpenAI Codex workflows never force cross-vendor review, and single-session solo workflows may use `advisory` or `off`).
- `billing_mode`: `subscription | api | hybrid` (defaults to `subscription`; controls whether telemetry highlights rolling 5h/7d subscription quota windows and Effective Quota Units (`EQTU`) or API-equivalent reference estimates).

```
┌──────────────────────────────────────────────────────────────────────────────────────────┐
│                                 POPULAR DEPLOYMENT SETUPS                                │
├──────────────────────────────────────────────────────────────────────────────────────────┤
│ Setup A (Claude Code):       Claude Fable 5.2 / Opus 5.6 (t1) + Sonnet (t2) + Haiku (t3) │
│ Setup B (Antigravity Fleet): Gemini 4 Neon/Carbon (t1) + Hydrogen/Helium/Flash (t2/t3)   │
│ Setup C (ChatGPT / Codex):   GPT-6.3 Astra (t1) + GPT-6.2 Sol (t2) + GPT-6 Luna (t3)     │
│ Setup D (Cross-Vendor):      Claude Fable 5.2 / Opus (t1) + GPT-6 Luna / DeepSeek (t3)   │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## Quickstart & Golden Path

LogNexus coordinates the full issue-to-merge lifecycle through intuitive slash commands:

### 1. Capture the Plan
```bash
/lognexus plan
```
Transforms an exploratory brainstorm into a structured GitHub Issue with discrete subtasks (`T1..Tn`), verification criteria, and tier tags.

### 2. Start Work on a Clean Branch
```bash
/lognexus start <issue-number>
```
Creates an ID-prefixed branch (`issue/<id>-<slug>`) from the default branch tip and logs a signed `[lognexus/session-start]` note.

### 3. Commit with Traceability
```bash
/lognexus commit
```
Stages changes and generates structured, task-scoped commits (`feat(#42/T1): ...`) paired with an issue progress update.

### 4. Synthesize the Pull Request
```bash
/lognexus pr
```
Compiles all commits, discoveries, discarded alternatives, and verification steps into a comprehensive Journey Timeline inside the PR description.

### 5. Cross-Model Review & Gate Verification
```bash
/lognexus review
```
An independent model inspects the PR diff, verifies task contracts, and signs off (`Reviewed-by: <model>`) before merge.

---

## Installation & Setup

### 1. Scaffold Rules & Manage State with the CLI

Initialize `.lognexus/` rules, templates, and routing configuration:
```bash
npx @digital-lake/lognexus init

# Optional: scaffold official multi-model context-exclusion rules (zero runtime overhead)
# to prevent agents from burning tokens on lockfiles or build directories:
npx @digital-lake/lognexus init --protect-tokens         # strict mode (default)
npx @digital-lake/lognexus init --protect-tokens=strict  # explicit strict mode
npx @digital-lake/lognexus init --protect-tokens=types   # opt-in Claude Code .d.ts profile

# Optional: pre-seal local telemetry consent in an interactive human terminal
npx @digital-lake/lognexus init --enable-telemetry
npx @digital-lake/lognexus init --no-telemetry
```

#### Token Shield Profiles & Boundaries (`strict` vs `types`)
- **`strict` (default):** Denies `Read(**/node_modules/**)` in `.claude/settings.json` (covering monorepo workspaces), uses root-anchored `/` rules (such as `Read(/package-lock.json)` and `Read(/.lognexus/**/*.jsonl)`), and excludes `node_modules/` plus `.lognexus/**/*.jsonl` in all IDE ignore files.
- **`types` (opt-in):** Replaces `Read(**/node_modules/**)` in `.claude/settings.json` with 12 granular deny rules (`Edit(**/node_modules/**)`, `.js`/`.mjs`/`.cjs`/`.map`/`.wasm`/`.node`, `.cache/**`, `.vite/**`, `.package-lock.json`, `.pnpm/lock.yaml`, `.yarn-state.yml`), permitting Claude Code to `Read` `.d.ts` declarations across root and monorepo workspaces when needed. Transitions between `strict` and `types` (and upgrades from `1.6.0–1.6.2`) prune legacy managed rules safely while preserving user custom rules.
- **Operational boundaries of `types` mode:**
  1. **Claude Code only:** `types` applies ONLY to `.claude/settings.json`. `.geminiignore`, `.aiexclude`, `.cursorignore`, `.rooignore`, `.codeiumignore`, and `.aiderignore` keep `node_modules/` excluded so IDE indexers do not thrash.
  2. **Residual `Grep` risk inside `node_modules`:** Claude Code evaluates `Read` deny rules on searched paths/directories, so `Grep` inside `node_modules/<pkg>` can still match minified bundles. Inspect the package's `package.json` `types` entry and `Read` the `.d.ts` file directly instead of grepping `node_modules/`.
  3. **Real `Bash` behavior:** Claude Code applies deny rules to recognized file commands (`cat`, `head`, `tail`, `sed`, `tee`) and shell redirections, whereas `grep -r` from a parent directory or Node/Python subprocesses bypass file-read deny rules without OS-level sandboxing.
  4. **Scope precedence:** A `Read(**/node_modules/**)` (or legacy `Read(./node_modules/**)`) deny rule in user settings, managed settings, or `.claude/settings.local.json` overrides project-level `types` mode.

Verify your environment anytime (including multi-manifest SemVer drift checks and MCP client configuration health across Claude Desktop, Cursor, Google Antigravity `~/.gemini/config/mcp_config.json` & `.agents/mcp_config.json`, `~/.cursor/mcp.json`, and `~/.claude.json`):
```bash
npx @digital-lake/lognexus doctor
npx @digital-lake/lognexus doctor --mcp
```

Inspect active branch, ecosystem profile, review gate mode, and tier advisory:
```bash
npx @digital-lake/lognexus status
```

Manage persistent agent state (`.lognexus/state.json`), native swarm contracts, and session recovery:
```bash
npx @digital-lake/lognexus state sync
npx @digital-lake/lognexus state show
npx @digital-lake/lognexus state set-task T1 "Add user schema" \
  --assignee "google/gemini-4-hydrogen-high (antigravity)" \
  --isolation swarm --swarm-workers 2 --swarm-posts 4 \
  --allowed "src/schema.ts,tests/schema.test.ts" \
  --verify "npm test"
npx @digital-lake/lognexus state set-task T2 "Harden CLI flags" \
  --verify-file .lognexus/verify-t2.cmd --disjoint strict
npx @digital-lake/lognexus state set-task --stdin-json < .lognexus/task-t2.json
npx @digital-lake/lognexus state finish-task T1
```

Inspect linked-worktree Split-Scope contracts, schedule disjoint tasks, review snapshots, and run `v2` / opt-in `seal` gates (`seal` and `sshsig` attestation remain 100% opt-in with `requireSshsig: false` by default unless configured on base or explicitly requested via `--require-sshsig`):
```bash
npx @digital-lake/lognexus scope show
npx @digital-lake/lognexus scope tasks
npx @digital-lake/lognexus scope check-overlap --allowed "src/a.ts" --strict
npx @digital-lake/lognexus task list
npx @digital-lake/lognexus task set T1 "Scoped step" --allowed "src/a.ts" --strict-disjoint
npx @digital-lake/lognexus review show --markdown
npx @digital-lake/lognexus audit --v2 --base main --head HEAD
npx @digital-lake/lognexus seal --dry-run
```

#### Isolated Audit CI Workflow Template (`BuildIsolatedAuditWorkflowOptions`)
Generate a `--no-ff` isolated GitHub Actions workflow via `buildIsolatedAuditWorkflowYaml(options: BuildIsolatedAuditWorkflowOptions)` exported from `@digital-lake/lognexus`:
- **`anchor` (required):** `AuditorAnchorConfig` pinning either a base-committed `bundle` (`{ mode: "bundle", bundlePath }`) or an SRI-verified `npm` package (`{ mode: "npm", packageName?, version, integrity }`).
- **`checkoutAction?: string`** *(default `"actions/checkout@v7"`)* and **`setupNodeAction?: string`** *(default `"actions/setup-node@v7"`)*: Node 24-ready action references validated strictly against `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+$` to prevent YAML injection.
- **`includeTestJob?: boolean`** *(default `true`)*: Set to `false` to omit the `test:` job and emit standalone `audit-v2:` with no `needs:` dependency for polyglot or custom-matrix repositories.
- **`workflowName?: string`** *(default `"LogNexus Audit v2"`)*, **`baseBranch?: string`** *(default `"main"`)*, **`nodeVersion?: string`** *(default `"22"`)*: Configurable workflow metadata and Node.js runtime version.

```ts
import { buildIsolatedAuditWorkflowYaml } from "@digital-lake/lognexus";

const yaml = buildIsolatedAuditWorkflowYaml({
  includeTestJob: false,
  nodeVersion: "24",
  anchor: { mode: "bundle", bundlePath: ".lognexus/auditor/cli.cjs" },
});
```

Execute an **Atomic Commit** (validates subtask contract, enforces review-gate separation, injects trailers, commits, marks subtask completed, and attaches Git Note in a single ~0.15s call):
```bash
npx @digital-lake/lognexus commit -m "feat(#42/T1): add user schema" \
  --author "google/gemini-4-hydrogen-high (antigravity)" \
  --stage-allowed \
  --swarm-workers 2 --swarm-posts 4 \
  --finish-task

# Or read message from file (cross-platform on Linux, macOS, and Windows shells):
npx @digital-lake/lognexus commit -F commit-msg.txt --stage-allowed --finish-task
```

Quiet Mode with Git Notes (`refs/notes/lognexus`, standard `git-ai` v3):
```bash
npx @digital-lake/lognexus note attach HEAD --swarm-workers 2 --swarm-posts 4
npx @digital-lake/lognexus note show HEAD
npx @digital-lake/lognexus note push origin
npx @digital-lake/lognexus note export --since main -o notes.jsonl
```

Journey Timeline reconstruction and Review Gate audit (configured via `.lognexus/policy.json` with `default`, `incremental`, `strict` profiles and a non-overridable review-gate error floor):
```bash
npx @digital-lake/lognexus timeline main
npx @digital-lake/lognexus timeline main --pr-body
npx @digital-lake/lognexus audit main
```

Session continuity, scope-drift and memory recall:
```bash
# Regenerate .lognexus/handoff.md from live state (--json, --prompt, or --review dispatch)
npx @digital-lake/lognexus handoff
npx @digital-lake/lognexus handoff --prompt
npx @digital-lake/lognexus handoff --review --pr 110 --reviewer "anthropic/claude-opus-5-5 (claude-desktop)"
npx @digital-lake/lognexus handoff --json

# Inspect the working tree against the active subtask contract and validate MCP client health
npx @digital-lake/lognexus status
npx @digital-lake/lognexus doctor
npx @digital-lake/lognexus doctor --mcp

# Recall past reasoning from Git Notes or export topological JSONL
npx @digital-lake/lognexus note search "scope drift"
npx @digital-lake/lognexus note search --file src/cli.ts
npx @digital-lake/lognexus note search --issue 30 --limit 5
npx @digital-lake/lognexus note search --author "deepseek" --json
npx @digital-lake/lognexus note export --issue 30 -o notes.jsonl
```

Opt-in Telemetry 2.0, LOC-Weighted ROI & Cohort Benchmarks (100% local, zero network calls):
```bash
# Check telemetry status (disabled by default, 0% overhead; interactive [y/N] Policy v2.0.0 gate on human TTY)
npx @digital-lake/lognexus telemetry status

# Enable or disable local telemetry (stores metrics only in .lognexus/telemetry.json, schemaVersion 2.0.0)
npx @digital-lake/lognexus telemetry enable
npx @digital-lake/lognexus telemetry disable

# Generate .lognexus/telemetry.md report with LOC-weighted ROI (optionally scoped in-memory)
npx @digital-lake/lognexus telemetry report
npx @digital-lake/lognexus telemetry report --issue 42 --since 2026-11-01T00:00:00Z --branch main

# Inspect the exact Zero-PII payload structure (optionally scoped in-memory)
npx @digital-lake/lognexus telemetry inspect --issue 42

# Export an offline Zero-PII snapshot and aggregate multi-repo cohort benchmarks locally
npx @digital-lake/lognexus telemetry snapshot -o .lognexus/snapshot-v2.json --issue 42
npx @digital-lake/lognexus telemetry benchmark ./snapshots -o .lognexus/cohort.md --json

# Zero-token multi-repo cohort discovery, incremental watermark deltas & site JSON export
npx @digital-lake/lognexus telemetry benchmark --discover .. --watermark .lognexus/cohort-watermark.json --update-watermark --site-json site/cohort-metrics.json

# Inspect rolling 5h/7d subscription quota windows (read-only by default, zero network calls)
npx @digital-lake/lognexus telemetry windows --readonly --json
npx @digital-lake/lognexus telemetry windows --repos-root .. --machine --readonly --json

# Refresh local telemetry from Git Notes and optional local session logs (4 cache buckets + EQTU)
npx @digital-lake/lognexus telemetry sync --sessions
```
- **`--discover <dir>`:** Scans immediate child repositories (skipping `.git`, `node_modules`, and hidden directories) read-only for `.lognexus/snapshot-v2.json` or `.lognexus/telemetry.json` without mutating any sibling repository.
- **`--watermark <file>` & `--update-watermark`:** Computes incremental `delta` metrics (`newProjects`, `changedProjects`, `deltaCommits`, `deltaCostSavingsUsd`, `deltaTokensSaved`) since the last review without waking extra agent turns.
- **`--site-json <file>`:** Emits a compact (`< 2 KB`), strictly Zero-PII JSON summary (capped at 12 ISO weeks, zero project IDs, names, or paths) for static dashboards.

Telemetry 2.0 is **strictly local-only**: zero network egress, zero PII, and `O(1)` fail-silent passive hooks (100% silent in automated agent sessions). Sealed GDPR consent (`Policy v2.0.0`) pauses automatically on material policy bumps until a human re-confirms in an interactive terminal. The retired `--share --accept-terms` flags fail with an explicit error, and pre-2.0.0 stores migrate to `local` / `schemaVersion: "2.0.0"` on save.

*Read our strict Zero-PII, zero-network policy in [`docs/TELEMETRY_PRIVACY.md`](docs/TELEMETRY_PRIVACY.md).*

### CLI-First vs. MCP Token Efficiency

When operating inside shell-capable coding agents (Antigravity, Claude Code, Cursor Agent, Codex CLI, Kimi Code), invoking the **LogNexus CLI** directly (`npx @digital-lake/lognexus ...`) avoids loading all 12 MCP tool schemas into every turn's prompt context—saving hundreds of input tokens per turn while preserving identical Git Notes and contract guarantees. Use the **MCP server (`lognexus mcp`)** when connecting GUI/desktop clients (Claude Desktop, IDE MCP panels) or workflows that require `lognexus://` live resources and `lognexus-plan` / `lognexus-review` prompts.

For mechanical release bumps (`--budget none`), `evaluateContextBudget()` automatically exempts declarative release manifests (`package.json`, `pyproject.toml`, `Cargo.toml`, `server.json`, `tauri.conf.json`, `Dockerfile`, and `.claude-plugin/plugin.json`) alongside generated lockfiles so multi-surface version bumps never trigger false context-budget warnings.

### 2. Connect via Model Context Protocol (MCP)

LogNexus includes a native, lightweight JSON-RPC 2.0 stdio server (`lognexus mcp`) with zero external SDK dependencies, exposing **12 annotated MCP tools** (with standardized RFC `ToolAnnotations`: `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), **3 live resources**, and **2 prompts**. Connect it to Google Antigravity, Claude Desktop, Cursor, or any MCP-compliant client:

**Google Antigravity Setup** (`~/.gemini/config/mcp_config.json` or workspace `.agents/mcp_config.json`):
```json
{
  "mcpServers": {
    "lognexus": {
      "command": "npx",
      "args": ["-y", "@digital-lake/lognexus", "mcp"],
      "eager": true
    }
  }
}
```
> **Tip for Antigravity:** Add `"eager": true` so Antigravity pre-warms the MCP server and registers tools eagerly on session startup.

**Claude Desktop, Cursor & VS Code Setup** — configuration files:
- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json` or `~/.claude.json`
- **Linux:** `~/.config/Claude/claude_desktop_config.json` or `~/.claude.json`
- **Windows (Classic Installer):** `%APPDATA%\Claude\claude_desktop_config.json` or `~/.claude.json`
- **Windows (Microsoft Store / MSIX):** `%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude\claude_desktop_config.json` (auto-detected and validated by `npx @digital-lake/lognexus doctor --mcp`)
- **Cursor / VS Code:** `~/.cursor/mcp.json`, `.cursor/mcp.json` or `.vscode/mcp.json`

```json
{
  "mcpServers": {
    "lognexus": {
      "command": "npx",
      "args": ["-y", "@digital-lake/lognexus", "mcp"]
    }
  }
}
```

**Or install automatically via Smithery:**
```bash
npx -y @smithery/cli install @digital-lake/lognexus --client claude
```

**Or run via Python (`uvx` / `pip` from PyPI):**
```bash
# Zero-install MCP stdio launch via uvx:
uvx lognexus-mcp

# Or install globally via pip / pipx:
pip install lognexus-mcp
```

**Exposed Capabilities & RFC ToolAnnotations:**
- **12 Annotated Tools:**
  - **Read-Only (5 tools):** `lognexus_status`, `lognexus_state_get`, `lognexus_note_show`, `lognexus_timeline`, `lognexus_audit` (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`).
  - **Non-Destructive Write (5 tools):** `lognexus_state_sync`, `lognexus_state_set_task`, `lognexus_state_finish_task`, `lognexus_commit`, `lognexus_note_attach` (`readOnlyHint: false`, `destructiveHint: false`, `openWorldHint: false`).
  - **State-Reset (2 tools):** `lognexus_state_clear` (`destructiveHint: true`), `lognexus_telemetry` (`destructiveHint: false`).
- **3 Live Resources:** `lognexus://state`, `lognexus://routing`, `lognexus://handoff`
- **2 Prompts:** `lognexus-plan`, `lognexus-review`

### 3. Install Rules in Your Agent Environment

- **Claude Code:**
  ```bash
  claude plugin add digital-lake-ai/lognexus
  ```
- **Cursor / Codex / Agent Skills:**
  ```bash
  npx skills add digital-lake-ai/lognexus
  ```
- **Google Antigravity:** Active automatically via `skills/lognexus/SKILL.md` or workspace skills.
- **GitHub Copilot / VS Code / Kimi Code:** Active via `.github/copilot-instructions.md` and `.lognexus/` workspace instructions and prompts.

---

## ⚡ Production Telemetry & Field Benchmark

<div align="center">

![Corpus Analyzed](https://img.shields.io/badge/CORPUS_GOVERNED-250%2C000%2B_LOC-0e7490?style=for-the-badge&labelColor=0d1117)
![Git Notes Coverage](https://img.shields.io/badge/GIT_NOTES_COVERAGE-100%25_(38%2F38)-238636?style=for-the-badge&labelColor=0d1117)
![Traceability Audit](https://img.shields.io/badge/REVIEW_GATE_AUDIT-100%25_PASS-6e40c9?style=for-the-badge&labelColor=0d1117)
![Test Suite Health](https://img.shields.io/badge/UNIT_TESTS-536_PASSED_(0_WARN)-238636?style=for-the-badge&labelColor=0d1117)

</div>

LogNexus was battle-tested in a high-intensity production deployment governing the end-to-end engineering of an enterprise static analysis CLI and AI migration skill (**Anonymous Project ID:** `prj-7a4e91c2`) operating over **250,000+ lines of legacy code** with 22 AST/CFG rules (`SPH-001`..`SPH-022`).

```
╔══════════════════════════════════════════════════════════════════════════════════════════════╗
║  LOGNEXUS TELEMETRY HUD // PRODUCTION SWARM BENCHMARK (PROJECT ID: PRJ-7A4E91C2)             ║
╠═════════════════════════════════════════════╦════════════════════════════════════════════════╣
║  ▸ GOVERNED FEATURES     12 Issues (#1-#12) ║  ▸ ORPHAN / UNTRACKED COMMITS   0 (0.0%)       ║
║  ▸ VERIFIED COMMITS      38 / 38 Signed     ║  ▸ SELF-APPROVAL VIOLATIONS     0 Blocked      ║
║  ▸ GIT NOTES ATTACHED    100% (git-ai v3)   ║  ▸ SCOPE CREEP INCIDENTS        0 (Allowlist)  ║
║  ▸ TEST SUITE INTEGRITY  536 Passed (100%)  ║  ▸ ATOMIC COMMIT LATENCY        ~0.15s / op    ║
╚═════════════════════════════════════════════╩════════════════════════════════════════════════╝
```

### Multi-Model Swarm Performance Matrix

By enforcing **Closed Delegation Contracts** (`allowedFiles`, `forbiddenFiles`, `decisionBudget: "none"`) and **Cross-Model Review Gates**, LogNexus coordinated three distinct AI model families in production without a single context leak or rogue commit:

| Model Family | Assigned Tier | Production Strengths Observed | Optimal Contract Fit |
| :--- | :---: | :--- | :--- |
| **Google Antigravity / Gemini Pro** | `tier-1` & `tier-2`<br>*(Architect & Orchestrator)* | • Zero-drift multi-branch coordination<br>• Strict review-gate enforcement (`lognexus audit`)<br>• Rapid root-cause regression triage | Architecture synthesis, closed contract authoring, cross-model code review, release governance. |
| **DeepSeek V3 / Flash** | `tier-3`<br>*(Scoped Implementer)* | • Ultra-low latency & token cost<br>• Exceptional at mathematical AST parsing, pushdown automata & CFG tokenization<br>• Strict adherence to stop conditions when hitting out-of-scope test assertions | Algorithmic engines, deterministic parsers, isolated single-file modules (`<500` LOC). |
| **Kimi K3.1 Pro / Kimi K3** | `tier-1` & `tier-3`<br>*(High-Context Implementer)* | • Massive context retention with zero file truncation on large modules (`>500` LOC)<br>• Flawless single-shot multi-file generation (rule catalogs + visitors + test suites) | Large-context refactorings, multi-file rule catalogs, CI/CD matrices & standalone packaging. |

> **Key Takeaway:** Contract-driven development paired with `refs/notes/lognexus` completely eliminated scope creep by Tier-3 implementers while keeping the public Git commit graph 100% clean and human-readable.

---

## Disambiguation

**LogNexus** by Digital Lake is an open-source development framework and Git memory system for AI agents. It is not affiliated with academic research papers on industrial log compression (e.g. ISSTA 2026).

---

## 🛡️ Verified Quality & Supply-Chain Security

<div align="center">

[![LogNexus MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/digital-lake-ai/lognexus/badges/card.svg)](https://glama.ai/mcp/servers/digital-lake-ai/lognexus)

</div>

Every published release is continuously measured against independent third-party evaluators. The table below summarises the current external audit snapshot:

| Auditor | Scope | Result |
|---|---|---|
| **Glama MCP Directory** | Server quality & maintenance score (TDQS) | **Triple A** grading · **TDQS 4.3 / 5.0** (`Grade A`) |
| **Socket Security** | Vulnerability audit | **100 / 100** — `0 CVEs` |
| **Socket Security** | Quality & License compliance | **100 / 100** |
| **Socket Security** | Maintenance health | **96 / 100** |
| **SLSA Provenance** | Build supply chain | **Verified** (`SLSA Provenance`, OIDC-signed npm publish) |
| **License & Contribution model** | Open governance | **MIT** — Open Source, Core-Maintained (**Closed to Unsolicited External PRs**) |
| **Awesome MCP Servers** | Community MCP directory ([`punkpeye/awesome-mcp-servers`](https://github.com/punkpeye/awesome-mcp-servers) / [`HorchataHTML/awesome-mcp-servers`](https://github.com/HorchataHTML/awesome-mcp-servers)) | Listed under *Version Control* (`📇 🏠 🍎 🪟 🐧` — TypeScript, Local, **macOS**, **Windows**, **Linux**) |
| **Smithery & Claude Plugin** | Native MCP & Plugin registries (`smithery.yaml`, `.claude-plugin/plugin.json`, `skills/lognexus/SKILL.md`) | Verified Cross-Platform (`Linux`, `macOS`, `Windows`) |
| **MCP Registry & PyPI** | Official `server.json` & Python launcher (`lognexus-mcp`) | Verified (`io.github.digital-lake-ai/lognexus` · `npx` & `uvx` across **Linux**, **macOS**, **Windows**) |

> **Local-first by construction:** LogNexus ships `0` runtime network calls, `0` PII, and `0` telemetry endpoints. See [`docs/TELEMETRY_PRIVACY.md`](docs/TELEMETRY_PRIVACY.md) and [`SECURITY.md`](SECURITY.md).

### Provenance & Identities

Every commit carries signed provenance trailers (`Planned-by:` / `Authored-by:` / `Reviewed-by:`). Identities are declared with their canonical spellings:

| Role | Canonical identity |
|---|---|
| Master Architecture & Security Orchestrators | `Gemini 4 Neon` (`Orchestrator (Neon)`) · `Gemini 4 Carbon` |
| Implementation (Antigravity / Claude / VS Code clients) | `google/gemini-4-hydrogen-high (antigravity)` · `google/gemini-helium-high (antigravity)` · `google/gemini-3.8-flash-high (antigravity)` · `anthropic/claude-sonnet-5-5 (claude-desktop)` · `deepseek/VS Code (kimi-code)` |
| Independent review (Cross-Vendor & Intra-Fleet) | `anthropic/claude-opus-5-5 (claude-desktop)` · `anthropic/claude-opus-5-6 (claude-code)` · `anthropic/claude-opus-5-5 (claude-code)` · `Claude Fable 5.2` · `OpenAI GPT-6.3 Astra` · `Gemini 4 Neon` · `Gemini 4 Carbon` |

The `Planned-by:` trailer documents where an externally authored plan came from. It grants no review authority and no merge rights; an author model never writes its own `Reviewed-by:` trailer.

---

## Provenance & Acknowledgments

**LogNexus** is engineered and maintained by **[HorchataHTML](https://github.com/HorchataHTML)** and **[Digital Lake](https://github.com/digital-lake-ai)**, encompassing:
- The full TypeScript runtime, repository scaffolding & diagnostic CLI, Persistent Agent State Engine, Atomic Commit Engine, Git Notes memory layer (`refs/notes/lognexus`), local-first FinOps telemetry, Multi-Model Token Shield, and native JSON-RPC 2.0 stdio MCP server (`@digital-lake/lognexus` / `lognexus-mcp`).
- First-class multi-model tier routing and closed delegation contracts across **Anthropic Claude** (`Fable 5.2`, `Mythos 5.2`, `Opus / Sonnet 5.6 / 5.5`, `Haiku 5.5`), **OpenAI** (`GPT-6.3 Astra`, `GPT-6.2 Sol`, `GPT-6.1 Terra`, `GPT-6 Luna`), **Google Gemini** (`Gemini 4 Neon`, `Gemini 4 Carbon`, `Gemini 4 Hydrogen`, `Gemini Helium`, `Gemini 3.8 Pro & Flash`), **Moonshot AI** (`Kimi K3.1 Pro`, `Kimi K3` / Kimi Code), and **DeepSeek** (`DeepSeek V4-Pro`, `DeepSeek Flash`, `R1`, `V3`).
- The cross-reference CI validation workflow (`.github/workflows/cross-ref-check.yml`), single-source-of-truth review/signing block architecture, and sub-skill anchor normalization authored by **HorchataHTML** (`2026-08-04`, commit `cd0582c1`).

The **Master Architecture & Security Plan** governing frontier-model support, supply-chain hardening, and cross-model review governance is authored and signed by **`Gemini 4 Neon`** and **`Gemini 4 Carbon`** (*Master Architecture & Security Orchestrators*, with historical provenance from legacy `Gemini 4 Argon`).

Additional workflow inspirations and patterns are derived from [OrchestKit](https://github.com/yonatangross/orchestkit) and [Superpowers](https://github.com/obra/superpowers). Detailed license texts and notices are preserved in the [`LICENSES/`](LICENSES/) directory and in [`NOTICE.md`](NOTICE.md).

LogNexus is an independent continuation and full-stack TypeScript, CLI, and native MCP evolution of shiplog.

---

<div align="center">

### Did you find this project useful? 🤖⚡

Maintaining and evolving open-source agentic infrastructure takes time, dedication, and... quite a few **AI tokens** to power multi-model benchmarking, automated testing, and continuous architecture updates.

If **LogNexus** saved you time, prevented context amnesia in your workflows, and you'd like to help cover the API and compute costs to keep it evolving, consider fueling the AI with a token:

[![Ko-fi - Fuel the AI](https://img.shields.io/badge/Ko--fi-Fuel_the_AI-ff5e5b?style=for-the-badge&logo=ko-fi&logoColor=white)](https://ko-fi.com/digitallake)

*Every contribution goes straight into compute power, multi-model benchmarks, new MCP capabilities, and continuous improvements!*

</div>

---

## License

LogNexus is released under the [MIT License](LICENSE).  
Copyright (c) 2026 HorchataHTML (https://github.com/HorchataHTML)  
Copyright (c) 2026 Digital Lake (https://github.com/digital-lake-ai) and LogNexus contributors.  
Copyright (c) 2026 devallibus
