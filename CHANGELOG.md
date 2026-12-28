# Changelog

All notable changes to **LogNexus** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.9.0] - 2026-12-28

### Security
- **Cold-Boot / WSL `XDG_RUNTIME_DIR` Null-Hooks Fallback & Signed `devTelemetry` Verification (`src/git/git-safe.ts`, `src/audit/sshsig-review.ts`, `#175`, `#178`):** Hardened `getSafeNullHooksPath()` to fall back cleanly to `os.tmpdir()` whenever `XDG_RUNTIME_DIR` is missing or unwritable (such as WSL cold boots). Added sanitized, local-only review `devTelemetry` (`REVIEW_DEV_TELEMETRY_MAX_LENGTH`, `ReviewDevTelemetry`, `sanitizeReviewDevTelemetryField`) stripping C1 control characters and failing closed on unsigned `devTelemetry` during `verifyAttestationSignature()`, alongside worktree tracking (`lastWorktreePath`) and archived review lookup.
- **TDQS Grade A in Security & Schema Integrity:** `0` changes to `src/mcp/tools.ts`, preserving `"lognexusPolicy.minCriticalVersion": "0.0.0"`, `Policy Version: 2.0.0`, and 100% opt-in `seal` / `sshsig` attestation (`requireSshsig: false` by default).
- **Zero-PII Consent-Gated Usage Cursors (`src/telemetry/session-adapters.ts`, `src/telemetry/collector.ts`, `src/cli.ts`, `#181`):** Enforced global kill-switches (`DO_NOT_TRACK`, `LOGNEXUS_TELEMETRY_DISABLED`) and active `Policy v2.0.0` consent across `telemetry sync --sessions`, `telemetry windows`, and `usage-cursors.json` persistence, storing strictly repo-scoped SHA-256 key digests and numeric counters with zero file paths, `cwd`, branch names, or cross-repo entries, and deleting cursor caches on `lognexus telemetry clear`.

### Added
- **Subscription Usage Engine, 4 Cache Buckets & Batch Windows (`src/telemetry/schema.ts`, `src/telemetry/session-adapters.ts`, `src/telemetry/collector.ts`, `src/telemetry/benchmark.ts`, `src/telemetry/detector.ts`, `#177`, `#180`):** Added numeric-only Zero-PII local session usage adapters for Claude Code and Codex CLI tracking 4 token/cache buckets (`uncachedInputTokens`, `cacheWriteTokens`, `cacheReadTokens`, `outputTokens`) and pure Effective Quota Units (`EQTU`), rolling `5h`/`7d` windows (`getSubscriptionWindowReport`, `syncSessionUsage`), incremental cursor caching (`usage-cursors.json`, 0 writes in `readonly` mode), `serialized-asset` diff classification excluded from source LOC pricing, additive `snapshot-v3.json` alongside `snapshot-v2.json`, and hard-stripping of `providerWindowsMachine` and `devTelemetry` on export.
- **CLI `telemetry windows` / `telemetry sync --sessions` & Public API Exports (`src/cli.ts`, `src/index.ts`, `src/pr/seal.ts`, `#181`):** Added `lognexus telemetry windows [--repos-root <dir>] [--dir <path>] [--machine] [--readonly] [--json]` and `lognexus telemetry sync [--sessions]`, wired best-effort `syncSessionUsage` inside post-`seal` refresh when telemetry is active, and exported `REVIEW_DEV_TELEMETRY_MAX_LENGTH`, `ReviewDevTelemetry`, `sanitizeReviewDevTelemetryField`, `compareSemver`, and `getRecommendedVersionWarning` from `src/index.ts`.
- **`billing_mode`, OpenAI Sol/Terra Stems, `security` Commit Type & Advisory `recommendedVersion` (`src/routing/profile.ts`, `src/audit/audit.ts`, `src/audit/policy.ts`, `src/doctor.ts`, `src/status.ts`, `#176`, `#179`):** Added `billing_mode: subscription | api | hybrid` to `.lognexus/routing.md`, OpenAI Sol/Terra short-stem recognition, `security(#id/Tn):` commit type validation, and non-blocking advisory `recommendedVersion` checks (`compareSemver`, `getRecommendedVersionWarning`) surfaced by `lognexus doctor` and `lognexus status`.

### Fixed
- **Cross-File `requestId` Deduplication & Linear-Time Session Scanning (`src/telemetry/session-adapters.ts`, `#177`, `#180`, `#181`):** Deduplicated `requestId` across multiple JSONL session files in `scanAllSessionSources()` using `Math.max` semantics and cloned event objects without mutating cursor-cached `entry.events`, replaced polynomial slash-trimming regex with a linear `O(N)` loop in `normalizeAttributionPath()`, and made `streamNewLines()` linear for multi-megabyte JSONL lines.
- **Hermetic `doctor --mcp` Test Isolation & Docs Cleanup (`tests/cli-help.test.ts`, `README.md`, `CLAUDE.md`, `#171`, `#172`, `#181`):** Isolated `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, and `XDG_CONFIG_HOME` in the `doctor --mcp` unit test so `npm test` passes reliably against real user environments, and aligned `README.md` Setup A box width and `CLAUDE.md` rule 6 wording.

### Changed
- **Tooling Upgrades, Documentation, Site Hub & Version Sync (`package.json`, `biome.json`, `docs/TELEMETRY_PRIVACY.md`, `README.md`, `site/`, `#181`):** Upgraded `typescript` to `^7.1.2` and `@biomejs/biome` to `^2.6.12` (superseding `#173` and `#174`), aligned `biome.json` `$schema` to `2.6.12`, added the neutral Latest Stable Release `v1.9.0` section to `site/index.html`, updated `site/llms.txt` and `site/sitemap.xml` metadata for `1.9.0`, and synchronized all `7` package/runtime manifests to `1.9.0`.

---

## [1.8.3] - 2026-12-26

### Security
- **`SPLIT_SCOPE_ACTIVE` Guard, `--role` Enforcement & `Qwen4 Max` Stem Unification (`src/state/split-scope.ts`, `src/state/manager.ts`, `src/state/sync.ts`, `src/notes/attach.ts`, `src/cli.ts`, `src/cli-v17.ts`, `src/audit/audit.ts`, `#163`, `#168`):** Failed closed with `SPLIT_SCOPE_ACTIVE` on ambiguous unscoped legacy `note attach` and `state sync|finish-task|clear` calls when active Split-Scopes exist (preserving explicit `--scope <key>`, `--legacy`, atomic `executeAtomicCommit` notes, and MCP base reads/guards). Added `--role <orchestrator|builder|reviewer>` failing closed with `REVIEW_ROLE_FORBIDDEN` on conflicts with `LOGNEXUS_ROLE`, and folded `qwen/qwen-<digit>` stems onto `qwen/qwen<digit>` (unifying `alibaba/qwen4-max`, `qwen/qwen-4-max`, `alibaba/4-max`, and `qwen/4-max` onto `qwen/qwen4-max`).
- **Local-Runtime & Colon-Tag Review-Gate Guard (`src/audit/audit.ts`, `src/telemetry/detector.ts`, `#165`, `#167`):** Added linear-time `O(N)` rejection for local runtime prefixes and quantized colon suffixes (`ollama/`, `lmstudio/`, `vllm/`, `llamacpp/`, `localai/`, `:<size|quant|latest>`) so local tags resolve as unresolved and cannot bypass `checkReviewGate`.

### Added
- **Verified `ratifiedBlobs` `INV-8` Exemptions & `overlappingBranchFiles` (`src/audit/audit-v2.ts`, `#164`, `#166`):** Exempted from `INV-8` (`CONTEXT_MAX_FILES` / `CONTEXT_MAX_LOC`) strictly protected entries (`effectiveProtectedPatterns`) whose exact `40`/`64`-hex OID at `headSha` or `"DELETED"` status is cryptographically verified in `sshsig` `ratifiedBlobs` (keeping unprotected source files and mixed protected-to-source renames counted). Degraded pre-sign non-`--ci` `INV-8` excess to `[WARN]` only when source counts stay within budget, keeping strict `[FAIL]` under `--ci` and on non-protected excess. Added `AuditBaseDriftReport.overlappingBranchFiles` and formatted `[BASE DRIFT]` with `overlaps allowedFiles: ...; overlaps branch diff: ...`.
- **`--ratify-protected`, Post-`seal` Telemetry Sync & `*.removing-*` GC (`src/state/split-scope.ts`, `src/cli-v17.ts`, `src/pr/seal.ts`, `#163`, `#168`):** Extracted `computeBranchRatifiableBlobs` and wired `--ratify-protected` on `review sign` and `seal` before interactive human TTY confirmation. Added silent `syncTelemetryFromGitNotes` after `executeSafeSeal` (`pull --ff-only` + `gc`), and confined cleanup of interrupted `*.removing-*` directories in `gcOrphanScopes`.
- **Offline Short-Stem Parity & Binary-Only/Tauri Rust Target Detection (`src/audit/audit.ts`, `src/telemetry/detector.ts`, `src/status.ts`, `src/index.ts`, `#165`, `#167`):** Added offline vendor-prefix short-stem mappings (`openai/6.3-astra`, `openai/6.2-cyber`, `anthropic/opus-5.6`, `anthropic/sonnet-5.6`, `google/4-helium`, `xai/4.7`, `zai/5.4`, `moonshot/k3.1-pro`, `alibaba/4-max`), `Claude Opus / Sonnet 5.6` / `GPT-6.2 Cyber` / `GPT-6 Rosalind` / `openai/terra` classification, linear-time `detectRustVerificationCommand` wired to `ProjectStatus.rustVerificationCmd`, and `1.8.3` library exports in `src/index.ts` / `src/telemetry/index.ts`.

### Fixed
- **Default-Branch Test Fixture Compatibility (`tests/state.test.ts`, `#163`, `#168`):** Changed `git checkout -b main` to `git checkout -B main` so the suite passes cleanly when global `init.defaultBranch=main`.

### Changed
- **Biome Upgrade, Cohort Telemetry & Version Sync (`package.json`, `biome.json`, `site/`, `docs/TELEMETRY_PRIVACY.md`):** Upgraded `@biomejs/biome` to `^2.6.11` and aligned `biome.json` `$schema` to `2.6.11` (superseding `#161`), refreshed Zero-PII cohort telemetry (`795` commits across `9` projects, `66.6%` weighted savings, `3,157,385` tokens saved), and synchronized all `7` version surfaces to `1.8.3` while preserving `minCriticalVersion: "0.0.0"`.

---

## [1.8.2] - 2026-12-20

### Security
- **`Orchestrator <Vendor Model>` & Slash-Prefix Gate Unwrapping (`src/audit/audit.ts`, `src/telemetry/detector.ts`, `src/telemetry/collector.ts`, `#156`):** Unwrapped space-separated `Orchestrator <Vendor Model>` and `<client>/orchestrator-<vendor-model>` prefixes before vendor and canonical family resolution, closing `checkReviewGate` self-approval bypasses across `intra-fleet` and `cross-vendor` modes, preventing `antigravity/orchestrator-claude-*` from being misclassified as `gemini/carbon`, and keeping model-less `Orchestrator` identities rejected as ambiguous.

### Added
- **`Gemini Helium` `tier-2` Routing (`src/audit/audit.ts`, `src/telemetry/detector.ts`, `src/scaffold.ts`, `src/mcp/prompts.ts`, `#156`):** Registered `helium` / `4-helium` -> `gemini/helium` in `CANONICAL_FLAGSHIP_BASENAMES`, classified `Gemini Helium` variants before the generic `"gemini" + "high"` `flash-high` fallback, routed them to `tier-2`, and documented `Gemini Helium` alongside `Gemini 4 Hydrogen` across routing templates, governance docs, and `site/`.
- **5-Condition Scratch-Branch & Worktree Pruning (`src/state/split-scope.ts`, `src/pr/seal.ts`, `#157`):** Added `git worktree prune` before inspecting worktrees and broadened safe `git branch -d` pruning (`prunedBranches`) across `lognexus/*`, `issue/*`, `security/*`, and policy-defined `extraBranchPrefixes` when branches are merged, `0`-ahead, unmounted, scope-free, and absent on remote.
- **`[BOT-PR]` Diagnostics in `audit-v2` (`src/audit/sshsig-review.ts`, `src/audit/audit-v2.ts`, `#157`):** Captured `%an`/`%ae` in `readRangeCommits` (`ParsedCommitMeta.gitAuthorName`/`gitAuthorEmail`) and emitted explicit `[BOT-PR]` guidance in `INV-3`/`INV-4` for raw automated bot commits (e.g. `dependabot[bot]`, `renovate[bot]`, `github-actions[bot]`).

### Changed
- **Dependency Alignment, Cohort Telemetry & Version Sync (`package.json`, `site/`, `docs/TELEMETRY_PRIVACY.md`):** Upgraded `@types/node` to `^26.6.12` (absorbing `#139`), refreshed Zero-PII cohort telemetry (`667` commits across `7` projects, `68.8%` weighted savings, `3,032,179` tokens saved), and synchronized all `7` version surfaces to `1.8.2` while preserving `minCriticalVersion: "0.0.0"`.

---

## [1.8.1] - 2026-12-16

### Fixed
- **Wildcard Notes Fetch Refspec (`src/notes/ndjson-notes.ts`, `#148`):** Updated `configureNotesSync` / `configureNotesSyncUnlocked` to write `+refs/notes/lognexus*:refs/notes/remotes/<remote>/lognexus*` using POSIX ERE replacement (`^\+?refs/notes/lognexus(-reviews|\*)?:`), collapsing legacy two-line `remote.<remote>.fetch` entries and preventing `git fetch` exit `128` when `refs/notes/lognexus-reviews` does not exist yet on remote.
- **Primary-Checkout `task set --scope` Delegation (`src/state/manager.ts`, `#148`):** Enabled `lognexus task set --scope <key>` and `state set-task --scope <key>` from the primary checkout (`!isLinkedWorktree` with `resolution.source === "explicit-flag"`), preserving role guards, `--disjoint` enforcement, and `linkedIssueId` inference from `resolution.branch` while keeping cross-worktree `LOGNEXUS_SCOPE` hijack attempts blocked (`SCOPE_UNSCOPED`). Also populated `ParsedSetTaskArgs.strictDisjoint` in `parseSetTaskArgs`.
- **Win32 Pipe & GPG Signing Isolation (`src/git/git-safe.ts`, `src/git/safe.ts`, `#149`):** Added `windowsHide: true` to `execFileSync` subprocess calls and `GitExecOptions.allowGpgSign` (default `false`) prepending `-c commit.gpgsign=false -c tag.gpgSign=false` in `buildHermeticGitArgs` to prevent host `gpg-agent` processes from holding open Win32 `stdout` pipes under `stdio: "pipe"`.
- **Vitest 5 NTFS & SSH Fixture Harness (`vitest.config.ts`, `tests/helpers/git-fixture.ts`, `#149`):** Added `maxWorkers: process.platform === "win32" ? 2 : undefined`, hermetic `spawnSync` Git execution with worker-scoped `GIT_CONFIG_GLOBAL` isolation, Win32 timeout tree cleanup (`taskkill /T /F`), per-worker cached `ed25519` keypairs, `LOGNEXUS_TEST_TMPDIR`, and retry-hardened temp-dir removal.

### Added
- **Node 24 Action Defaults & `includeTestJob` (`src/ci/workflow-template.ts`, `#150`):** Added `checkoutAction` (default `"actions/checkout@v7"`), `setupNodeAction` (default `"actions/setup-node@v7"`), strict action validation against YAML injection, and `includeTestJob?: boolean` (default `true`; omits `test:` and `needs:` when `false`) to `BuildIsolatedAuditWorkflowOptions`.

### Changed
- **ModelCanon Doc Parity & Cohort Telemetry Refresh (`src/scaffold.ts`, `README.md`, `site/`, `docs/TELEMETRY_PRIVACY.md`):** Added `Grok 4.7` to `DEFAULT_ROUTING_TEMPLATE`, refreshed remaining `GPT-6.3 Astra` / `GLM-5.4` references in `README.md`, updated Zero-PII cohort telemetry (`651` commits across `7` projects, `68.5%` weighted savings), and synchronized all `7` version surfaces to `1.8.1`.

---

## [1.8.0] - 2026-12-14

### Added
- **Multi-Worktree Split-Scope & Task Scheduling CLI (`src/cli-v17.ts`, `src/cli.ts`, `src/state/manager.ts`, `src/state/split-scope.ts`):** Added `lognexus scope show`, `lognexus scope tasks`, and `lognexus scope check-overlap [--scope] [--allowed] [--base] [--strict] [--json]` alongside the root alias `lognexus task <list|set>` (default `--disjoint warn`, `--strict-disjoint` / `--disjoint strict` fail-closed enforcement, `--verify-file`, and `--stdin-json` supporting `strictDisjoint`).
- **Scope Review Inspector & Seal Preflight Parity (`src/cli-v17.ts`, `src/pr/seal.ts`, `src/pr/merge.ts`):** Added `lognexus review show [<taskId>] [--markdown] [--json]` reading local pending/completed review snapshots and provenance trailers, plus pre-merge seal checks for disjoint worktree scopes and base-commit drift (`AuditBaseDriftReport`, `resolveLatestPendingReview`).
- **Batched Git Operations & Linear Parsers (`src/git/batch.ts`, `src/notes/ndjson-notes.ts`, `src/commit.ts`):** Added `execGitBatchCatFile()`, `readCommitNotesBatch()`, `validateSafeObjectId()`, and linear `O(N)` commit-message trailer and `parseSetTaskArgs` parsers safe under Windows PowerShell (`--stdin-json` / `--verify-file`).
- **Complete Public SDK Exports (`src/index.ts`):** Exported all `1.8.0` Split-Scope, overlap-check, batch-cat, base-drift, review-snapshot, and PowerShell-safe task-scheduling helpers and types from `@digital-lake/lognexus`.
- **ModelCanon December 2026 Catalog & Cohort Refresh (`src/status.ts`, `src/scaffold.ts`, `src/mcp/prompts.ts`, `site/`):** Updated active ecosystem references (`GPT-6.3 Astra`, `GLM-5.4` / `GLM-5.3-Flash`, `Gemini 4 Neon / Carbon / Hydrogen`, `Gemini 3.8 Flash`) and regenerated `site/cohort-metrics.json` and `site/index.html` static KPIs/SVG across 7 projects (`623` commits, `69.3%` weighted savings).

### Changed
- **Documentation & Version Alignment (`README.md`, `docs/TELEMETRY_PRIVACY.md`, `site/`):** Documented `scope`, `task`, `review show`, and `--verify-file` / `--stdin-json` flags across CLI help, `README.md`, `llms.txt`, and `sitemap.xml`, and synchronized all 7 package/plugin manifests to `1.8.0`.

---

## [1.7.3] - 2026-12-13

### Fixed
- **CI `on: push` 40-Hex OID Resolution (`src/ci/workflow-template.ts`, `src/audit/audit-v2.ts`, `src/pr/merge.ts`, `src/cli-v17.ts`, `src/state/split-scope.ts`):** Updated `buildIsolatedAuditWorkflowYaml()` (`bundle` and `npm` modes) so the `push` topology/gate loop resolves `BASE_OID=$(git rev-parse --verify "${C}^1^{commit}")` and `HEAD_OID=$(git rev-parse --verify "${C}^2^{commit}")` in Bash before invoking `audit` and `check-protected` (eliminating `validateGitReference` `illegal characters` rejections on `<sha>^1` passed to `--signers-from`). Also resolved `signersFromRef` / `baseRef` commitish suffixes to 40-hex OIDs in TypeScript callers (`runAuditV2`, `buildPrMergeTrailersBody`, `handleCheckProtectedCli`, `detectBranchRangeDrift`) without relaxing `validateGitReference`.

### Added
- **Multi-Ecosystem Post-Pull Lockfile Notice & Dry-Run Gate Blockers (`src/pr/seal.ts`, `src/ui/banner.ts`, `src/cli-v17.ts`):** Exposed `postSyncPulled`, `changedLockfiles`, and `postPullNotice` on `SealPipelineResult` (printing `[INFO] Lockfile changed in merge ...` in non-JSON CLI mode when `git pull --ff-only` updates lockfiles such as `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock*`, `uv.lock`, `poetry.lock`, or `Cargo.lock`). Evaluated live gate blockers before `dryRun` return so `lognexus seal --dry-run` surfaces `gateBlockers` and `[BLOQUEO GATE EN VIVO]` in the ANSI HUD whenever reviewer separation or prior `sshsig` checks would fail live `seal`.

---

## [1.7.2] - 2026-12-11

### Fixed
- **Opt-In `INV-6` in Non-CI Audits (`src/audit/audit-v2.ts`):** When `runAuditV2()` runs without `ci: true` or `requireSshsig: true`, `enforceSshsig` remains `false` even if `.lognexus/allowed_signers` or `policy.requireSshsig` is configured on base, emitting a non-blocking warning (`"sshsig review gate not yet enforced (pass --require-sshsig or --ci before merge)."`) while preserving monotonic enforcement (`B-M1`) under `--ci`, `--require-sshsig`, `executeSafeSeal`, and `executeSafePrMerge`.
- **Dry-Run Pending Drift Visibility (`src/pr/seal.ts`):** Deferred `evaluateReviewerSeparation` and prior-commit `sshsig` range enforcement (`priorCheck`) below the `if (params.dryRun)` return path so `lognexus seal --dry-run` returns `pendingMetadataDrift: true` and renders `[AVISO PENDING DRIFT]` in the ANSI HUD while preserving live pre-flight blocks before signing or confirmation.
- **Pull-Request CI Audit Alignment (`src/ci/workflow-template.ts`):** Updated `buildIsolatedAuditWorkflowYaml()` (`bundle` and `npm` modes) to run `audit --base "origin/<base>" --head "<pr_head_sha>"` without `--ci` on `pull_request`, reserving `--ci --signers-from "<commit>^1"` and `check-protected` for `push`.
- **Version Cache & Strict Entrypoint Realpath (`src/version.ts`):** Added `.trim()` and module-level caching in `getCliVersion()`, and removed basename shim heuristics so `isDirectModuleExecution()` enforces strict `realpathSync` path equality.

---

## [1.7.1] - 2026-12-11

### Fixed
- **Side-Effect-Free Library Entrypoint (`src/version.ts`, `#131`):** Extracted `getCliVersion()`, `isDirectModuleExecution()`, and `isDirectCliExecution()` into a zero-internal-import leaf module (`src/version.ts`) and removed all `./cli.js` / `../cli.js` imports from `src/index.ts`, `src/state/handoff.ts`, `src/notes/attach.ts`, `src/telemetry/collector.ts`, and `src/mcp/server.ts` (`parseCommitArgs` exported directly from `src/commit.ts`). Importing `@digital-lake/lognexus` no longer pulls `src/cli.ts` into the ESM evaluation graph, eliminating the ESM TDZ `ReferenceError` on `INVALID_PLACEHOLDER_HEADS` in `src/audit/audit.ts` and avoiding unintended CLI execution.
- **Hardened CLI Entrypoint Guard (`src/cli.ts`):** Restricted `isDirectCliExecution(argv1)` fallback matching strictly to realpath-resolved CLI identity or `lognexus` binary launcher shims (`/^lognexus(?:\.cmd|\.ps1|\.exe)?$/i`), rejecting third-party consumer entrypoints named `cli.js`, `cli.cjs`, `cli.mjs`, or `cli.ts`.
- **Unified Fallback Version Parity (`src/commit.ts`, `src/audit/sshsig-review.ts`, `src/pr/seal.ts`, `src/ui/banner.ts`, `scripts/sync-version.mjs`):** Delegated duplicate package-version fallbacks to `getCliVersion()` and pointed `scripts/sync-version.mjs` Surface #7 to `src/version.ts#getCliVersion`.

---

## [1.7.0] - 2026-12-11

### Summary
A major governance, sealing, Split-Scope, and canonical NDJSON release (`#115`/`#116` PR `#118`, `#121` PR `#122`, `#123` PR `#124`, `#125` PR `#126`, `#127` PR `#128`, `#129`). Introduces Split-Scope v0.2 per-branch state isolation under `<git-common-dir>/lognexus/scopes/<scopeKey>/`, base-anchored drift and audit enforcement, the deterministic `lognexus seal` close pipeline (`--dry-run` with native ANSI HUD `src/ui/banner.ts`, opt-in `sshsig` human attestation, and non-invasive clean-cycle GitHub Star Prompt), full v1.7.0 CLI subcommands (`seal`, `check-protected`, `review`, `scope`, `gc`, `pr merge`, `note sync`, `audit --v2/--ci`, `handoff --prompt --defer-commit`, `state set-task --id/--title`), 1-line canonical NDJSON Git Notes (`refs/notes/lognexus`), ModelCanon `v0.4.0` bilateral sync (proactive `Gemini 4 Argon` EOL retirement ahead of `2026-12-15` + multi-vendor anti-spoofing), expanded TypeScript public API in `src/index.ts`, 3-channel idempotent release workflow, and **TDQS Grade A in Security & Schema Integrity** (`0` modifications to `src/mcp/tools.ts`, `"lognexusPolicy.minCriticalVersion": "0.0.0"`, `Policy Version: 2.0.0`).

### BREAKING / MIGRATION
- **Canonical 1-Line NDJSON Git Notes Writer (`refs/notes/lognexus`):** `attachCurrentStateToCommit()` and `executeScopedCommit()` now write compact single-line canonical JSON (`canonicalizeJson()`) to `refs/notes/lognexus` via `attachNote()` instead of pretty-printed multiline JSON objects, while `appendCanonicalNote()` appends and deduplicates multi-record canonical NDJSON entries (`src/notes/attach.ts`, `src/commit.ts`, `src/notes/ndjson-notes.ts`).
  - **Backward-compatible reader:** `readCommitNotes()`, `parseNoteRecords()`, `exportNotesJsonl()`, `auditBranch()`, `getJourneyTimeline()`, and telemetry readers continue to read both legacy multiline JSON notes and canonical NDJSON records.
  - **Required pre-push migration on existing active branches:** Run `npx @digital-lake/lognexus note sync --normalize` (or `npx lognexus note sync --normalize`) before your first NDJSON note push so existing legacy multiline notes on the remote or local branch are normalized into canonical 1-line NDJSON (`lognexus note sync` fails closed with `NOTES_LEGACY_MULTILINE` if unnormalized legacy notes remain when syncing without `--normalize`).
- **Split-Scope Per-Branch State Layout:** Active multi-branch and worktree workflows store scoped state under `<git-common-dir>/lognexus/scopes/<scopeKey>/` (managed via `lognexus scope` and `lognexus gc`), while `loadState()` fails open only on non-mutating reads outside a scope and enforces fail-closed `READ_WRITE` contracts on commits.

### Added
- **Deterministic Closing Pipeline & Native ANSI HUD (`lognexus seal`, `src/pr/seal.ts`, `src/ui/banner.ts`):**
  - Added `lognexus seal` (`executeSafeSeal`, `SealRenderHooks`, `formatSealDryRunHud`) with `--dry-run` / `--dry-run --json` / `--no-color`, native zero-dependency truecolor/256 ANSI HUD (`src/ui/banner.ts`), worktree cleanliness checks, residual cleanup reporting, and opt-in `sshsig` attestation (enabled only when `.lognexus/allowed_signers` or `requireSshsig: true` is configured on base, or `--require-sshsig`).
  - Added earned Clean-Cycle GitHub Star Prompt (`src/ui/star-prompt.ts`) triggered only after a 100% clean multi-task governed cycle closes into `main` in interactive human TTY sessions, stored in Zero-PII `~/.lognexus/user-prefs.json` (`3`-cycle / `14`-day snooze cooldown, `2`-prompt cap, permanent dismiss across repositories, and strict opt-out under MCP/CI/agents/`DO_NOT_TRACK`).
  - Added `lognexus handoff --prompt --defer-commit`, opt-in `offline: true` `fetch()` dispatch guard, `lognexus state set-task --id / --title` flag aliases, `CommitOptions.cwd` alias, and expanded `decisionBudget: "none"` declarative manifest exemptions (`seed.json`, `*-seed.json`, `__init__.py`, etc.).
- **Split-Scope Engine & NTFS/Git-Safe Infrastructure (`src/state/split-scope.ts`, `src/utils/ntfs-io.ts`, `src/git/git-safe.ts`, `src/notes/ndjson-notes.ts`):**
  - Added `lognexus scope` (`init`, `list`, `status`, `bind`, `clear`, `reset`, `refresh-guards`, `gc`) and top-level `lognexus gc`, scoped `handoff --scope/--focus/--show`, and `AMBIGUOUS_DETACHED_SCOPE` exit code `2` handling.
  - Added NTFS resilient locks and atomic writes (`withScopeLockSync`, `atomicWriteTextSync`), null-hooks Git execution helpers, and fail-closed NDJSON note sync/merge (`lognexus note sync`).
- **Audit v2, Protected Paths, `sshsig` Review & CI Template (`src/audit/audit-v2.ts`, `src/audit/policy.ts`, `src/audit/sshsig-review.ts`, `src/pr/merge.ts`, `src/ci/workflow-template.ts`):**
  - Added `lognexus audit --v2/--ci`, `lognexus check-protected` (`--print-ratify`), `lognexus review` (`prepare`, `show`, `sign`, `verify`, `status`), `lognexus pr merge`, and CI workflow template generation.
  - Exported the full `1.7.0` programmatic API from `src/index.ts`.

### Changed
- **ModelCanon v0.4.0 & `Gemini 4 Argon` EOL Retirement (`commands/`, `skills/`, `NOTICE.md`, `.github/workflows/release.yml`):**
  - Synced active orchestrator/reviewer recommendations ahead of the `2026-12-15` `Gemini 4 Argon` shutdown (`commands/` and `skills/` updated to `Gemini 4 Neon` and `Gemini 4 Carbon`), while preserving historical `gemini/argon` provenance in `src/audit/audit.ts` and `src/telemetry/detector.ts`.
  - Synchronized `1.7.0` across all 7 version surfaces, `docs/TELEMETRY_PRIVACY.md`, `site/index.html`, and `site/llms.txt`, and upgraded `.github/workflows/release.yml` with `workflow_dispatch` and independent 3-channel fail-closed HTTP `200`/`404` probes (`tag_exists`, `npm_exists`, `pypi_exists` + `skip-existing: true`).

### Security
- **Review-Gate, Injection & Base-Anchor Hardening (`#115` PR `#118`, `#125` PR `#126`):**
  - Closed unnamed orchestrator and ModelCanon `v0.4.0` `G5` anti-spoofing bypasses: bare multi-vendor harnesses (`Cursor`, `VS Code`, `Windsurf`, `Zed`, `Codex`, `Copilot`, `Aider`, `Roo`) are rejected as placeholders, and bare vendor/client identities (`Claude`, `Claude Code`, `OpenAI (codex)`, `DeepSeek (VS Code)`, `gemini/unresolved`) normalize to `<vendor>/unresolved` with symmetric separation blocks across commit, review, audit, and merge gates.
  - Enforced strict Git/CLI reference validation (`validateGitReference`, `rejectNotesReference`, `validatePrRef`), newline/control-character rejection on PR trailers (`merge.ts`), terminal escape sequence sanitization (`banner.ts`), and monotonic `baseSha`-anchored policy and `sshsig` verification.
  - **TDQS Grade A intact:** `0` modifications to `src/mcp/tools.ts`; `"lognexusPolicy.minCriticalVersion": "0.0.0"` and `Policy Version: 2.0.0` preserved.

## [1.6.5] - 2026-12-02

### Summary
A cohort observability, review-handoff hardening, Dec 2026 ModelCanon v0.3.1 catalog alignment, and v1.6.5 maintenance release (`#109` / PR `#110`, `#111`). Introduces per-week `tierCommits` and canonical cohort model tiers (`mayReadLiveHistory` consent gate, stacked `Tier-1/2/3` weekly SVG chart, and `qwen4-max`/`glm-flashx` detector/audit normalization), adds and hardens `lognexus handoff --review` (Git Notes sync fetch, `gh pr edit` body sign-off, and `--match-head-commit` SHA lock), removes dead discovery code in `src/telemetry/benchmark.ts`, sweeps retired and `< 30d` shutdown model labels across `README.md`, `commands/`, `skills/`, and `site/`, synchronizes `1.6.5` across all 7 version surfaces, and preserves **TDQS Grade A in Security & Schema Integrity** with `0` modifications to `src/mcp/tools.ts`, `"lognexusPolicy.minCriticalVersion": "0.0.0"`, and `Policy Version: 2.0.0`.

### Added
- **Weekly Tier Cohort Observability & `handoff --review` (`#109`, PR `#110`, `src/telemetry/schema.ts`, `src/telemetry/benchmark.ts`, `src/state/handoff.ts`, `src/cli.ts`, `site/index.html`):**
  - Added per-week `tierCommits` breakdown, canonical cohort model tier normalization, and the `mayReadLiveHistory` consent gate in cohort workspace discovery.
  - Added stacked `Tier-1/2/3` weekly SVG chart rendering in `site/index.html`.
  - Added `lognexus handoff --review` (`renderReviewDispatchPrompt()`) to emit CLI-first independent review-gate dispatch prompts.
- **Hardened `handoff --review` Sign-Off (`#111`, `src/state/handoff.ts`, `tests/handoff.test.ts`):**
  - Added `npx lognexus note fetch origin` (without `--force`) and audit-time `AUDITED_SHA="$(git rev-parse HEAD)"` capture to Section 2 of `renderReviewDispatchPrompt()`.
  - Added strict 40-hex `headSha` resolution (`ReviewDispatchOptions.headSha` and `ContextHandoff.headSha` validated with `/^[0-9a-f]{40}$/i`, falling back to `"$AUDITED_SHA"`), `mktemp`-backed `gh pr edit ... --body-file` `Reviewed-by:` sign-off with temporary file cleanup, optional distinct-account `gh pr review --approve`, and `--match-head-commit` merge lock in Section 4.

### Fixed
- **Model Detector/Audit Normalization & Dead Discovery Code (`#109` PR `#110`, `#111`, `src/telemetry/detector.ts`, `src/audit/audit.ts`, `src/telemetry/benchmark.ts`, `src/commit.ts`):**
  - Normalized `qwen4-max` and `glm-flashx` across telemetry detection and review-gate auditing (`#109`, PR `#110`).
  - Removed the unreachable `!existsSync(getTelemetryPath(repoDir))` fallback inside `discoverChildRepoPayloads()` in `src/telemetry/benchmark.ts` and updated the legacy reviewer placeholder example in `src/commit.ts` (`#111`).

### Changed
- **Dec 2026 ModelCanon v0.3.1 Catalog Sweep & 7-Surface Release Sync (`#111`):**
  - Purged retired and `< 30d` shutting-down model labels across `.lognexus/routing.md`, `README.md`, `commands/lognexus/models.md`, `skills/lognexus/SKILL.md`, `skills/lognexus/references/model-routing.md`, and `site/llms.txt` (`GPT-6.1 Terra`, `DeepSeek Flash`, `GLM-5.3-Flash`, `Kimi K3.1 Pro`, `Kimi K3`, `Qwen4 Max`).
  - Synchronized `1.6.5` across all 7 version surfaces (`package.json`, `package-lock.json`, `.claude-plugin/plugin.json`, `server.json`, `pyproject.toml`, `python/lognexus_mcp/__init__.py`, `src/cli.ts`), `site/index.html`, `site/llms.txt`, `site/sitemap.xml` (`2026-12-02`), and `docs/TELEMETRY_PRIVACY.md`.

### Security
- **TDQS Grade A in Security & Schema Integrity:**
  - `0` modifications to `src/mcp/tools.ts`.
  - `"lognexusPolicy.minCriticalVersion"` remains locked at `"0.0.0"`, PEP 639 fields in `pyproject.toml` remain intact, and `Policy Version: 2.0.0` / `schemaVersion: "2.0.0"` remain strictly separate from Software Version `1.6.5`.

## [1.6.4] - 2026-11-30

### Summary
A field-hardening, zero-token cohort telemetry, and GitHub Pages observability release (`#107`). Resolves six operational field defects (`A1`–`A6`) across CLI help/terms validation, Token-Shield ecosystem detection, Git tag syncing, legacy rule diagnostics, handoff deduplication, and declarative release manifest budgeting; adds Windows Store MSIX Claude Desktop detection in `doctor --mcp`; introduces zero-token multi-repo cohort discovery (`--discover`), incremental watermark deltas (`--watermark` / `--update-watermark`), and compact Zero-PII `--site-json` export powering the new **Verified Field Cohort Telemetry** panel on the static site; consolidates Dependabot `devDependencies` (`@biomejs/biome 2.6.9`, `vitest 5.1.2`, `@types/node 26.6.11`); and preserves **TDQS Grade A in Security & Schema Integrity** (`0` modifications to `src/mcp/tools.ts`, `"lognexusPolicy.minCriticalVersion": "0.0.0"`, PEP 639, and `Policy Version: 2.0.0`).

### Fixed
- **Field Fixes `A1`–`A6` (`#107`, `src/cli.ts`, `src/routing/profile.ts`, `src/state/handoff.ts`, `src/state/sync.ts`, `src/scaffold.ts`, `src/doctor.ts`):**
  - **`A1`:** Aligned `printUsage()` `--budget` help to `<none|narrow|full>` and hardened `handleTerms()` to accept `--accept`/`--status` while rejecting unknown flags with exit code `1`.
  - **`A2`:** Refined `detectAgentEcosystems()` so Token-Shield-only `.claude/settings.json` (`{ permissions: { deny } }`) classifies `"claude-code"` as `weak` (keeping greenfield repos `generic`) while real `.claude` artifacts or `allow`/`env` keys remain `strong`.
  - **`A3`:** Deduplicated `[planRef, ".lognexus/handoff.md", ".lognexus/state.json"]` in `renderCompactDispatchPrompt()` so `planFile: null` never repeats `.lognexus/handoff.md`.
  - **`A4`:** Added silent, timeout-bounded `tryFetchRemoteTags()` (`shell: false`, `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`) in `syncStateFromGit()` so release tags sync automatically when `origin` is reachable without breaking offline usage.
  - **`A5`:** Exported `hasLegacyClaudeDenyRules()` in `src/scaffold.ts` and surfaced an upgrade warning in `doctor` `checkRulesConfig()` when legacy `1.6.0–1.6.2` Token Shield deny rules are detected.
  - **`A6`:** Exported `DECLARATIVE_RELEASE_MANIFESTS` and exempted declarative release manifests (plus `.claude-plugin/plugin.json`) from `evaluateContextBudget()` under `decisionBudget: "none"`.

### Added
- **Windows MSIX Claude Desktop Diagnostics (`#107`, `src/doctor.ts`):**
  - Added `%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude\claude_desktop_config.json` (`Claude Desktop (MSIX)`) inspection to `checkMcpClientConfigs()` on `win32`.
- **Zero-Token Cohort Discovery, Watermarks & Weekly Site JSON Exporter (`#107`, `src/telemetry/schema.ts`, `src/telemetry/collector.ts`, `src/telemetry/benchmark.ts`, `src/cli.ts`):**
  - Reset lifetime `reviewGateBlocksPrevented` and `totalSubtasksCompleted` on scoped telemetry syncs and added capped (`<= 12` weeks) ISO-8601 UTC `weeklyBuckets`.
  - Hardened `aggregateBenchmarkCohort()` with scope-safe deduplication (unscoped beats scoped), `Date.parse()` ordering, `totals.tierCommits`, `--discover <dir>` read-only sibling workspace scanning, `--watermark` / `--update-watermark` incremental `delta` tracking, and `--site-json` Zero-PII export (`exportCohortSiteMetricsFile()`).
- **Lightweight Zero-PII Cohort Panel & Docs (`#107`, `site/index.html`, `site/cohort-metrics.json`, `README.md`):**
  - Added the dark-themed **Verified Field Cohort Telemetry (Zero-PII)** KPI, Tier-1/2/3 stacked bar, and inline SVG weekly chart to `site/index.html` backed by compact `site/cohort-metrics.json` (`< 2 KB`).
  - Documented CLI-first vs. MCP token efficiency, Windows MSIX Claude Desktop paths, and the `--discover` / `--watermark` / `--site-json` cohort workflow in `README.md`.

### Changed
- **Dependabot & 7-Surface Release Sync (`#107`):**
  - Upgraded `devDependencies`: `@biomejs/biome` `^2.6.9` (with matching `biome.json` `$schema`), `vitest` `^5.1.2`, and `@types/node` `^26.6.11`.
  - Synchronized `1.6.4` across all 7 version surfaces (`package.json`, `package-lock.json`, `.claude-plugin/plugin.json`, `server.json`, `pyproject.toml`, `python/lognexus_mcp/__init__.py`, `src/cli.ts`), `site/index.html`, `site/llms.txt`, and `docs/TELEMETRY_PRIVACY.md`.

### Security
- **TDQS Grade A in Security & Schema Integrity:**
  - `0` modifications to `src/mcp/tools.ts`.
  - `"lognexusPolicy.minCriticalVersion"` remains locked at `"0.0.0"`, PEP 639 fields in `pyproject.toml` remain intact, and `Policy Version: 2.0.0` / `schemaVersion: "2.0.0"` remain strictly isolated.

## [1.6.3] - 2026-11-29

### Summary
A Token Shield hardening, telemetry ignore classification, active model catalog alignment, and v1.6.3 release (`#100`, PR `#101`, `#102`). Delivers `--protect-tokens=strict|types` mode selection with strict CLI parsing and transition notices (`#100`), migrates `.claude/settings.json` Token Shield rules to root-anchored `/` prefixes and monorepo `**/node_modules/**` coverage while removing dead `Grep(...)` rules and safely pruning legacy `1.6.0–1.6.2` managed rules (`#102`), adds `.rooignore`/`.codeiumignore`/`.aiderignore` and `.lognexus/**/*.jsonl` coverage to telemetry and Token Shield, aligns active model catalogs across CLI/MCP/plugin surfaces, and keeps `0` modifications to `src/mcp/tools.ts` for **TDQS Grade A in Security & Schema Integrity** with `"lognexusPolicy.minCriticalVersion": "0.0.0"`.

### Added
- **Opt-In `--protect-tokens=strict|types` Profile & Notices (`#100`, PR `#101`, `src/scaffold.ts`, `src/cli.ts`):**
  - Added `--protect-tokens=types` allowing Claude Code to `Read` `.d.ts`/`.mts`/`.cts` declarations in `node_modules` via 12 granular deny rules (`Edit(**/node_modules/**)`, `.js`/`.mjs`/`.cjs`/`.map`/`.wasm`/`.node`, `.cache/**`, `.vite/**`, `.package-lock.json`, `.pnpm/lock.yaml`, `.yarn-state.yml`) while keeping IDE ignore files excluding `node_modules/`.
  - Added strict lowercase CLI parsing (`strict` | `types`) with visible `strict -> types` / `types -> strict` transition notices and `GEMINI.md`-only advisory hints.
- **Extended Ignore & JSONL Archive Coverage (`#102`, `src/telemetry/detector.ts`, `src/scaffold.ts`):**
  - Classified `.rooignore`, `.codeiumignore`, and `.aiderignore` under `CONFIG_EXTENSIONS` (`"config"` category) in telemetry diff analysis.
  - Added `.lognexus/**/*.jsonl` to `LOGNEXUS_GITIGNORE_ENTRIES`, `TOKEN_SHIELD_PATTERNS`, `CLAUDE_DENY_RULES`, and repository hygiene files.

### Changed
- **Token Shield Root Anchoring, Monorepo Coverage & Safe Legacy Pruning (`#102`, `src/scaffold.ts`, `.claude/settings.json`):**
  - Migrated project-root `./` deny rules to `/` root-anchored rules (`Read(/package-lock.json)`, `Read(/.lognexus/**/*.jsonl)`, etc.), replaced `Read(./node_modules/**)` with monorepo-wide `Read(**/node_modules/**)` (and `**/node_modules/` for the 12 `types` rules), and removed the 4 dead `Grep(...)` entries.
  - Added explicit `LEGACY_CLAUDE_MANAGED_RULES` pruning so `1.6.0–1.6.2 -> 1.6.3` migrations (`strict -> strict`, `strict -> types`, `types -> strict`) clean legacy managed rules while preserving custom user `./` rules such as `Read(./.env)`.
- **Active Model Catalog & 7-Surface Release Sync (`#102`):**
  - Aligned active model examples across `src/scaffold.ts`, `src/status.ts`, `src/mcp/prompts.ts`, `.lognexus/routing.md`, `README.md`, `commands/lognexus/*.md`, and `skills/lognexus/**` (`GPT-6.2 Astra`, `GPT-6.2 Sol`, `GPT-6 Luna`, `GLM-5.3`, `Qwen4 Max`, `Grok 4.7`, `DeepSeek V4-Pro`).
  - Bumped all 7 version surfaces (`package.json`, `package-lock.json`, `.claude-plugin/plugin.json`, `server.json`, `pyproject.toml`, `python/lognexus_mcp/__init__.py`, `src/cli.ts`), `site/index.html`, `site/llms.txt`, and `docs/TELEMETRY_PRIVACY.md` to `1.6.3`.

### Security
- **TDQS Grade A in Security & Schema Integrity:**
  - `0` modifications to `src/mcp/tools.ts`.
  - `"lognexusPolicy.minCriticalVersion"` remains locked at `"0.0.0"`, PEP 639 fields in `pyproject.toml` remain intact, and `Policy Version: 2.0.0` remains strictly isolated.

## [1.6.2] - 2026-11-26

### Summary
A field telemetry hardening and PyPI PEP 639 packaging maintenance release (`#98`). Resolves diff-tree quoted-path, historical `tier-1` reconciliation, Git Note provenance/duration, and Bun monorepo stack-detection defects (`T-BUG 1..5`, `B1`/`N1`) across `src/telemetry/detector.ts`, `src/telemetry/schema.ts`, `src/telemetry/collector.ts`, `src/notes/attach.ts`, and `src/commit.ts`, adopts modern PyPI PEP 639 license metadata in `pyproject.toml` (`license = "MIT"`, `license-files = ["LICENSE", "NOTICE.md"]`, `requires = ["setuptools>=77.0.3"]`), and synchronizes `1.6.2` across all 7 version surfaces, static SEO hub, and telemetry docs while preserving **TDQS Grade A in Security & Schema Integrity** with `0` changes to `src/mcp/tools.ts` and `"lognexusPolicy.minCriticalVersion": "0.0.0"`.

### Fixed
- **Telemetry Engine Hardening (`#98`, `T-BUG 1..5`, `B1`/`N1`, `src/telemetry/detector.ts`, `src/telemetry/schema.ts`, `src/telemetry/collector.ts`, `src/notes/attach.ts`, `src/commit.ts`):**
  - Enforced `-c core.quotePath=false`, tab-delimited `--numstat` / `--diff-filter` parsing, and `normalizeDiffTreePath()` unquoting/rename handling so accented or spaced file paths never produce corrupted extensions or false contract mismatches (`T-BUG 1`).
  - Added `tierExplicit`, `author`, and `subtask.durationSec` provenance to Git Note payloads (`src/notes/attach.ts`, `src/commit.ts`), falling back to Git Note `author` when commit trailers are absent (`T-BUG 4`) and accurately reconciling historical `tier-1` and `issue: null` notes (`T-BUG 2`).
  - Prevented follow-up commit duration double-counting (`B1`), added subtask-level timing deduplication in `syncTelemetryFromGitNotes()`, and persisted exact `ModelStat.timedSubtasks` in `ModelStatSchema` so incremental average durations never drift (`N1`).
  - Expanded `detectProjectStacks()` to recognize Bun (`bun.lock` / `bun.lockb`) and monorepo workspace manifests while skipping hidden and vendor directories (`T-BUG 5`).

### Changed
- **PyPI PEP 639 License Metadata (`#98`, `pyproject.toml`):**
  - Migrated to PEP 639 SPDX metadata (`license = "MIT"`, `license-files = ["LICENSE", "NOTICE.md"]`) with `setuptools>=77.0.3` in `[build-system]`.
- **Version & Documentation Sync (`#98`):**
  - Bumped all 7 version surfaces (`package.json`, `package-lock.json`, `.claude-plugin/plugin.json`, `server.json`, `pyproject.toml`, `python/lognexus_mcp/__init__.py`, `src/cli.ts`), `site/index.html`, `site/llms.txt`, `docs/TELEMETRY_PRIVACY.md`, and `.github/ISSUE_TEMPLATE/diagnostic-report.yml` to `1.6.2`.

### Security
- **TDQS Grade A in Security & Schema Integrity:**
  - `0` modifications to `src/mcp/tools.ts`.
  - `"lognexusPolicy.minCriticalVersion"` remains locked at `"0.0.0"`, and `Policy Version: 2.0.0` remains strictly isolated.

## [1.6.1] - 2026-11-26

### Summary
A Token Shield, context-budget, and model-hygiene maintenance release (`#96`). Expands **Token Shield v2** across `src/scaffold.ts` and root dogfooding files (`.geminiignore`, `.aiexclude`, `.cursorignore`, `.claude/settings.json`) to block `bun.lock`, `composer.lock`, `Gemfile.lock`, `*.egg-info/`, `.output/`, `.tanstack/`, `.astro/`, `.nuxt/`, `.svelte-kit/`, `.turbo/`, `.vercel/`, `.netlify/`, `.wrangler/`, `.cache/`, `playwright-report/`, and `test-results/` with full `39`-rule `CLAUDE_DENY_RULES` parity, exempts `bun.lock` and `bun.lockb` from `GENERATED_LOCKFILES` context-budget counts in `src/state/handoff.ts`, expands `MANIFEST_IGNORED_DIRS` in `src/status.ts`, removes deprecated `o3` and `GPT-4o-mini` routing/status labels, documents `@digital-lake/modelcanon` lifecycle verification in `CONTRIBUTING.md`, and synchronizes `1.6.1` across all 7 version surfaces, static SEO hub, and telemetry docs while preserving **TDQS Grade A in Security & Schema Integrity** with `0` changes to `src/mcp/tools.ts` and `"lognexusPolicy.minCriticalVersion": "0.0.0"`.

### Added
- **Token Shield v2 & `CLAUDE_DENY_RULES` Parity (`#96`, `src/scaffold.ts`, `.geminiignore`, `.aiexclude`, `.cursorignore`, `.claude/settings.json`):**
  - Expanded `TOKEN_SHIELD_PATTERNS` to cover `bun.lock`, `composer.lock`, `Gemfile.lock`, `*.egg-info/`, `.nuxt/`, `.output/`, `.svelte-kit/`, `.tanstack/`, `.astro/`, `.turbo/`, `.vercel/`, `.netlify/`, `.wrangler/`, `.cache/`, `playwright-report/`, and `test-results/`.
  - Brought `CLAUDE_DENY_RULES` in `src/scaffold.ts` and `.claude/settings.json` to full `39`-entry parity across `Read(...)` and `Grep(...)` lockfile/cache rules, and synchronized the root dogfooding ignore files (`.geminiignore`, `.aiexclude`, `.cursorignore`).
- **ModelCanon Verification Documentation (`#96`, `CONTRIBUTING.md`):**
  - Documented out-of-band `@digital-lake/modelcanon` CLI (`audit`) and MCP (`audit_model_id`, `get_latest_updates`, `modelcanon://deprecations/upcoming`) verification steps for release maintenance while preserving `0` runtime `fetch()` calls.
- **Verification Coverage (`#96`, `tests/scaffold.test.ts`, `tests/handoff.test.ts`):**
  - Added unit tests verifying `bun.lock` Token Shield merging, `CLAUDE_DENY_RULES` parity, and `GENERATED_LOCKFILES` context-budget exemption for `bun.lock` and `bun.lockb`.

### Changed
- **Context Budget & Manifest Directory Hygiene (`#96`, `src/state/handoff.ts`, `src/status.ts`):**
  - Added `"bun.lock"` and `"bun.lockb"` to `GENERATED_LOCKFILES` in `src/state/handoff.ts` so generated Bun lockfiles never inflate subtask file budgets.
  - Expanded `MANIFEST_IGNORED_DIRS` in `src/status.ts` with framework build/cache/venv/report directories (`.next`, `.nuxt`, `.output`, `.svelte-kit`, `.tanstack`, `.astro`, `.turbo`, `.vercel`, `.netlify`, `.wrangler`, `.cache`, `.venv`, `venv`, `__pycache__`, `playwright-report`, `test-results`).
- **Model Label Hygiene (`#96`, `src/scaffold.ts`, `src/status.ts`):**
  - Removed deprecated `o3` and `GPT-4o-mini` labels from `DEFAULT_ROUTING_TEMPLATE` and `getProjectStatus()` / `SINGLE_ECOSYSTEM_TIER_LABELS`, aligning tier recommendations with `GPT-6-Cyber`, `V4-Pro`, and `V4.1-Flash`.
- **Version & Documentation Sync (`#96`):**
  - Bumped all 7 version surfaces (`package.json`, `package-lock.json`, `.claude-plugin/plugin.json`, `server.json`, `pyproject.toml`, `python/lognexus_mcp/__init__.py`, `src/cli.ts`), `site/index.html`, `site/llms.txt`, `docs/TELEMETRY_PRIVACY.md`, and `.github/ISSUE_TEMPLATE/diagnostic-report.yml` to `1.6.1`.

### Security
- **TDQS Grade A in Security & Schema Integrity:**
  - `0` modifications to `src/mcp/tools.ts`.
  - `"lognexusPolicy.minCriticalVersion"` remains locked at `"0.0.0"`, and `Policy Version: 2.0.0` remains strictly isolated.

## [1.6.0] - 2026-11-25

### Summary
A milestone release delivering official Antigravity v2.35 environment integration, declarative MCP tool annotations, November 2026 frontier model parity, and a static SEO/GEO documentation hub (`#88`, `#90`, `#92`, `#94`). Expands MCP client configuration discovery in `src/doctor.ts` to locate Antigravity `~/.gemini/config/mcp_config.json` and `.agents/mcp_config.json`, auto-detects Antigravity `ConversationService` session context in `src/telemetry/consent-prompt.ts`, introduces official declarative MCP `ToolAnnotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) across all 12 tools in `src/mcp/tools.ts` & `src/index.ts`, adds November 2026 frontier model recognition (DeepSeek V4-Pro/V4/V4.1-Flash, xAI Grok 4.6/4.7, Z.ai GLM-5.4, Qwen 4 Max, Moonshot Kimi K3.1 Pro/Thinking, GPT-6-Cyber) across `src/telemetry/detector.ts`, `src/telemetry/benchmark.ts`, `src/audit/audit.ts`, and `src/status.ts`, and deploys a static SEO/GEO hub (`site/index.html`, `site/llms.txt`, `site/robots.txt`, `site/sitemap.xml`, `.github/workflows/pages.yml`) while maintaining **TDQS Grade A in Security & Schema Integrity** with `"lognexusPolicy.minCriticalVersion": "0.0.0"`.

### Added
- **Antigravity v2.35 & Multi-Client MCP Discovery (`#90`, `src/doctor.ts`, `src/telemetry/consent-prompt.ts`):**
  - Added Antigravity v2.35 MCP client config discovery for `~/.gemini/config/mcp_config.json`, `.agents/mcp_config.json`, `~/.cursor/mcp.json`, and `~/.claude.json` in `src/doctor.ts`, including cross-platform Windows backslash normalization.
  - Added native detection of Antigravity `ConversationService` environment keys (`ANTIGRAVITY_CONVERSATION_ID`, `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_PROJECT_ID`) in `src/telemetry/consent-prompt.ts` for headless agent session awareness.
- **November 2026 Frontier Model Parity (`#90`, `src/telemetry/detector.ts`, `src/telemetry/benchmark.ts`, `src/audit/audit.ts`, `src/status.ts`):**
  - Added comprehensive tier routing and detector recognition for frontier models: DeepSeek V4-Pro (Tier-1), DeepSeek V4 (Tier-2), DeepSeek V4.1-Flash (Tier-3), xAI Grok 4.6/4.7 (Tier-1), Grok Code Fast (Tier-3), Z.ai GLM-5.4 (Tier-1), GLM-4-Flash (Tier-3), Qwen 4 Max (Tier-1), Qwen Coder (Tier-2), Moonshot Kimi K3.1 Pro / Thinking (Tier-1), Kimi K3 (Tier-2), and OpenAI GPT-6-Cyber (Tier-1).
  - Added benchmark and audit telemetry support across all newly recognized frontier families.
- **Official Declarative MCP Tool Annotations (`#92`, `src/mcp/tools.ts`, `src/index.ts`):**
  - Declared spec-compliant `ToolAnnotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) across all 12 LogNexus MCP tools (5 read-only, 5 non-destructive write, 2 state-reset) in `src/mcp/tools.ts`.
  - Re-exported `type ToolAnnotations` from `src/index.ts` without altering tool names, schemas, or runtime execution logic.
- **Static SEO/GEO Hub & Documentation (`#94`, `site/index.html`, `site/llms.txt`, `site/robots.txt`, `site/sitemap.xml`, `.github/workflows/pages.yml`):**
  - Published static documentation hub with `SoftwareApplication` Schema.org JSON-LD structured metadata in `site/index.html`.
  - Added AI agent indexing discovery files `site/llms.txt`, `site/robots.txt`, and `site/sitemap.xml` with automated deployment via `.github/workflows/pages.yml`.

### Changed
- **Dependencies & Tooling Consolidation (`#88`, `package.json`, `biome.json`):**
  - Updated `@biomejs/biome` to `2.6.8` with modernized schema in `biome.json`, updated `vitest` to `5.1.1`, and kept development dependencies streamlined.
- **Documentation & Skills Synchronization (`#90`, `#92`, `#94`, `README.md`, `skills/lognexus/**`, `commands/lognexus/**`):**
  - Updated `README.md` with Antigravity MCP configuration paths and declarative tool capabilities.
  - Synchronized `skills/lognexus/SKILL.md`, `skills/lognexus/references/model-routing.md`, and `commands/lognexus/models.md` for November 2026 frontier models and MCP annotations while preserving zero cross-reference regressions.
  - Updated Software Version examples to `1.6.0` in `docs/TELEMETRY_PRIVACY.md` and `.github/ISSUE_TEMPLATE/diagnostic-report.yml` while strictly isolating `Policy Version: 2.0.0`.

### Security
- **TDQS Grade A in Security & Schema Integrity:**
  - Declarative-only `ToolAnnotations`: Zero changes to tool names, input schemas, or handler logic in `src/mcp/tools.ts`.
  - Minimum critical policy version remains locked at `"lognexusPolicy.minCriticalVersion": "0.0.0"`.
  - Strict zero-network-egress guarantee preserved for local telemetry and diagnostic inspection.
  - Policy Version remains strictly locked at `2.0.0` with GDPR consent isolation.

## [1.5.0] - 2026-11-22

### Summary
A major feature, MCP governance, audit policy, and release automation milestone (`#38`, `#39`, `#40`, `#42`, `#60`, `#78`, `#84`). Delivers `lognexus doctor --mcp` for cross-platform validation of client configurations and audit policies, configurable Zod-validated audit policies via `.lognexus/policy.json` (`default`, `incremental`, `strict`) with hardcoded review-gate error floors, `lognexus note export` for topological JSONL export of Git Notes, and the read-only `lognexus://handoff` MCP resource for zero-disk-write in-memory handoff synthesis. Establishes a deterministic 7-surface SemVer synchronization engine and lockstep release pipeline while maintaining **TDQS Grade A in Security & Schema Integrity** with `0` changes to `src/mcp/tools.ts` and `"minCriticalVersion": "0.0.0"`.

### Added
- **MCP Client Configuration & Policy Validator (`#39`, `src/doctor.ts`, `src/cli.ts`):**
  - Added `npx @digital-lake/lognexus doctor --mcp` for read-only cross-platform MCP client configuration validation across Claude Desktop (`darwin`, `linux`, `win32`), `.cursor/mcp.json`, `.vscode/mcp.json` (`servers` and `mcpServers`), and `.mcp.json`.
  - Added schema and semantic validation for `.lognexus/policy.json`, checking profile structure and rule severity configurations without executing network calls or altering user settings.
- **Configurable Audit Policy Profiles (`#42`, `src/audit/policy.ts`, `src/audit/audit.ts`):**
  - Added `.lognexus/policy.json` support with Zod validation, offering pre-configured enforcement profiles: `"default"` (balanced development), `"incremental"` (legacy / transitional branches), and `"strict"` (hardened release and production paths).
  - Enforced a hardcoded, non-overridable `"error"` floor for four foundational governance rules: `"invalid-identity"`, `"review-gate-separation"`, `"base-branch-range"`, and `"invalid-policy"`, preventing policy downgrades from bypassing core safety gates.
- **Topological Git Notes JSONL Export (`#40`, `src/notes/notes.ts`, `src/cli.ts`):**
  - Added `npx @digital-lake/lognexus note export [--since <ref>] [--issue <id>] [-o|--output <path>]` to export Git Notes (`refs/notes/lognexus`) in causation-preserving `--topo-order --reverse` JSONL format.
  - Implemented safe argument handling with `shell: false`, ref verification for `--since`, workspace path confinement for destination files (`-o`), and pure stdout streaming without decorative banner headers when `-o` is omitted.
- **In-Memory MCP Handoff Resource (`#38`, `src/mcp/resources.ts`):**
  - Exposed `lognexus://handoff` (`text/markdown`) alongside `lognexus://state` and `lognexus://routing` as an in-memory, zero-disk-write Markdown handoff snapshot for native MCP clients.
- **Deterministic 7-Surface SemVer Sync & Release Pipeline (`#60`, `#78`, `scripts/sync-version.mjs`):**
  - Implemented `scripts/sync-version.mjs` with `npm run version:check` and `npm run version:sync <X.Y.Z>` keeping all 7 repository version surfaces (`package.json`, `package-lock.json`, `.claude-plugin/plugin.json`, `server.json`, `pyproject.toml`, `python/lognexus_mcp/__init__.py`, `src/cli.ts`) in lockstep.
  - Integrated Hybrid Trunk-Based Release Train lockstep checks (`.github/workflows/version-bump-check.yml`), strict PyPI OIDC publishing in `.github/workflows/release.yml`, and monthly download badges in `README.md`.

### Changed
- **Skills and Commands Synchronization:** Updated `skills/lognexus/**` and `commands/lognexus/**` to document `doctor --mcp`, `.lognexus/policy.json`, `note export`, and `lognexus://handoff` while maintaining strict CI cross-reference hygiene (`cross-ref-check.yml`).
- **Documentation and Version Surfaces:** Updated `README.md`, `docs/TELEMETRY_PRIVACY.md`, `.github/ISSUE_TEMPLATE/diagnostic-report.yml`, and all 7 manifest/CLI version surfaces to reflect `1.5.0` while maintaining `Policy Version: 2.0.0` and GDPR consent isolation.
- **Review Cycle Enhancements:** Refined diagnostic reporting in `src/audit/audit.ts`, prompt descriptions in `src/mcp/prompts.ts`, and CLI output formatting in `src/status.ts`.

### Security
- **TDQS Grade A in Security & Schema Integrity:**
  - Zero tool modifications to `src/mcp/tools.ts`; tool signatures remain stable and backward-compatible.
  - Minimum critical policy version (`"lognexusPolicy.minCriticalVersion"`) remains locked at `"0.0.0"`.
  - Zero network telemetry calls; metrics and audit operations remain 100% local.
  - Path confinement and argument sanitization on `note export` to prevent path traversal or shell injection.
  - Non-overridable audit policy floor ensures identity validity and review gate separation cannot be disabled.

## [1.4.1] - 2026-11-20

### Summary
A frontier-model parity, CLI usability, and Swarm UX maintenance release (`#75`, `#76`). Adds full November 2026 recognition across **Anthropic Claude** (`Claude Fable 5.2`, `Claude Mythos 5.2` with shared-weights self-approval blocking, and `Claude 5.5` parity), **OpenAI / Codex** (`GPT-6.2 Astra`, `GPT-6.2 Sol`, `GPT-6 Luna`, `codex-mini`, `o4` / `o4-mini`, `gpt-oss`, `codex/*` alias normalization, `-ultrafast` / `-fast` / `-light` / `-max` suffix stripping, and `CODEX_CI` / `CODEX_SANDBOX_NETWORK_DISABLED` environment guards), **GitHub Copilot** (`.github/copilot-instructions.md`), and **Astro** stack detection. Clarifies unambiguously across all skills, templates, and routing references that **ChatGPT / OpenAI Codex workflows never force cross-vendor review** (`review_gate: auto` defaults to `intra-fleet`, and single-session / solo workflows support `advisory` or `off`). Fixes universal `--help` / `-h` subcommand interception across the CLI and codifies immediate Swarm UI handoff and right-sized effort routing (`#75`), while preserving **TDQS Grade A in Security & Schema Integrity** with `0` changes to `src/mcp/tools.ts` and `"minCriticalVersion": "0.0.0"`.

### Added
- **November 2026 Claude & OpenAI Model Parity (`src/telemetry/detector.ts`, `src/audit/audit.ts`):**
  - `Claude Fable 5.2` (`claude/fable-5.2`, `tier-1`), `Claude Mythos 5.2` (`claude/mythos-5.2`, `tier-1`), and `anthropic/claude-{opus,sonnet,haiku}*` normalization, plus a shared-weights equivalence check in `checkReviewGate()` blocking `Fable <-> Mythos` cross-review as self-approval while permitting `Fable`/`Mythos` <-> `Opus`/`Sonnet`/`Haiku` under `intra-fleet`.
  - `OpenAI GPT-6.2 Astra` (`openai/astra`, `tier-1`), `GPT-6.2 Sol` (`openai/sol`, `tier-2`), `GPT-6 Luna` (`openai/luna`, `tier-3`), `gpt-oss` (`openai/gpt-oss`, `tier-2`), `codex` / `codex-mini` (`openai/codex`, `tier-2`/`tier-3`), `o4` (`tier-1`), `o4-mini` (`tier-3`), and `gpt-<N>(.<M>)?-(mini|nano)` (`tier-3`) with linear word-boundary matching (preventing `"console"` or `"solver"` false positives on `"sol"`).
  - Effort/speed suffix stripping (`-ultrafast`, `-fast`, `-light`, `-max`), `codex/` -> `openai/` provider alias normalization, bare `gpt-*` / `o1*` / `o3*` / `o4*` / `codex-*` promotion, and linear `O(n)` `<major>-<minor>` dash-version normalization across `claude/` and `openai/` slugs (`claude/fable-5-2` == `claude/fable-5.2`, `openai/gpt-6-2-astra` == `openai/gpt-6.2-astra`).
- **Ecosystem, Stack & Token Shield Expansion (`src/routing/profile.ts`, `src/telemetry/detector.ts`, `src/telemetry/consent-prompt.ts`, `src/scaffold.ts`):**
  - `copilot` ecosystem marker (`.github/copilot-instructions.md`) and `astro` stack detection (`astro.config.{mjs,ts,js,cjs}`).
  - `CODEX_CI` and `CODEX_SANDBOX_NETWORK_DISABLED` added to `AGENT_ENV_KEYS` (leaving `CODEX_HOME` human-safe so interactive terminals are not suppressed).
  - Expanded `CLAUDE_DENY_RULES` in `.claude/settings.json` to block `dist-pypi/**`, `.next/**`, `bun.lockb`, `npm-shrinkwrap.json`, `.venv/**`, `venv/**`, and `__pycache__/**`.

### Changed
- **Non-Forced Cross-Vendor Review for ChatGPT / OpenAI Codex:** Updated `.lognexus/routing.md` scaffold templates, `src/mcp/prompts.ts`, `commands/lognexus/models.md`, `skills/lognexus/SKILL.md`, `references/model-routing.md`, and `references/closure-and-review.md` to confirm `review_gate: auto` uses `intra-fleet` (`GPT-6.2 Astra` -> `Sol`/`Luna`) and single-session / solo workflows may use `review_gate: advisory` or `off`.
- **Swarm UX & Effort Routing (`#75`):** Documented immediate Swarm UI link emission (`[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)`) before `swarm_wait`, `@coordinator` model-sync behavior (`swarm{action: "model"}`), direct native `swarm` invocation by standard Tier-1 models, and right-sized effort (`Medium` for status/reviews vs. `XHigh`/`Max` for architectural planning).
- **2026 Status Labels & Version Contract (`1.4.1`):** Refreshed `src/status.ts` ecosystem tier labels (`claude-code`, `codex`, `copilot`, `cursor`, `windsurf`, `zed`, `roo`, `aider`), `docs/TELEMETRY_PRIVACY.md` examples, `.github/ISSUE_TEMPLATE/diagnostic-report.yml`, and all 7 version surfaces to `1.4.1`.

### Fixed
- **Universal CLI `--help` / `-h` Handling (`src/cli.ts`):** Added linear `hasStandaloneHelpFlag(args)` that skips values after value-taking flags (`-m`, `--message`, `-F`, `--file`, `--author`, `--title`, etc.) and stops at `--`, printing usage and exiting `0` without running `runStartupGate()` or writing `.lognexus/` across all non-`mcp` commands (`init --help`, `commit -h`, `telemetry --help`, `state --help`, `note --help`).

### Security
- **TDQS Grade A in Security & Schema Integrity:** `0` changes to `src/mcp/tools.ts`, `"lognexusPolicy.minCriticalVersion"` stays `"0.0.0"`, `0` network calls in telemetry, and `0` polynomial/backtracking regexes across new identity and version parsers.

---

## [1.4.0] - 2026-11-19

### Summary
A major telemetry, adaptive-routing, and skills release (`#62`, `#64`, `#66`, `#68`, `#70`, `#72`, and Phase B `#73`). **Telemetry Engine v2.0** introduces LOC-weighted ROI pricing, source/test/docs/config diff categorization, scoped `--issue` / `--since` / `--branch` projections, offline Zero-PII snapshots (`telemetry snapshot` & `telemetry benchmark`), native swarm metrics, and **Sealed GDPR `[y/N]` Consent (`Policy v2.0.0`)** with human IDE integrated-terminal detection and 100% silent background execution. **Adaptive Ecosystem Routing** adds a linear `O(n)` `.lognexus/routing.md` parser (`orchestration: auto`, `review_gate: auto | intra-fleet | cross-vendor`), universal effort-suffix stripping, placeholder identity rejection, first-class **`Gemini 4 Neon`** (`gemini/neon`, `Orchestrator (Neon)`), and multi-manifest SemVer drift diagnostics. **Phase B** updates `20` skill and command files with the Hard Turn-1 Discovery Probe Gate (`> 3` files), automatic post-plan native `swarm` execution, `lognexus handoff --prompt`, the `security/<id>-<slug>` branch lane, and strict Software Version vs. Document Revision separation — while preserving **TDQS Grade A in Security & Schema Integrity** with `0` changes to `src/mcp/tools.ts`.

### Added
- **Telemetry Engine v2.0 & Cohort Benchmarking (`#62`):**
  - LOC-weighted ROI estimator (`src/telemetry/roi.ts`) pricing `source` and `test` lines above `docs` and `config` boilerplate (`classifyFileCategory()`, `isGovernanceOrConfigSurface()`).
  - Scoped in-memory projections (`--issue <id>`, `--since <iso>`, `--branch <ref>`) across `lognexus telemetry inspect`, `report`, and `snapshot` without mutating `.lognexus/telemetry.json`.
  - Offline Zero-PII snapshot exporter (`lognexus telemetry snapshot`) and multi-repo cohort aggregator (`lognexus telemetry benchmark --json`), backed by `TelemetryStoreSchema` v2.0.0 and automatic `saveTelemetry()` migration from `"1.0.0"` -> `"2.0.0"`.
  - Native swarm coordination metrics (`--isolation swarm`, `--swarm-workers <n>`, `--swarm-posts <n>`) tracked across `state set-task`, `note attach`, `commit`, and `telemetry`.
- **Sealed GDPR Consent Gate (`Policy v2.0.0`, `#68`, `#72`):**
  - One-time interactive human-TTY `[y/N]` prompt on `lognexus init`, `status`, and `doctor` with sealed acceptance/refusal persistence, `outdated` pause & re-consent on material policy bumps, and `lognexus init --enable-telemetry` / `--no-telemetry` / `--disable-telemetry`.
  - Automated agent/CI suppression plus human IDE integrated-terminal detection (Antigravity, Cursor, VS Code) using exact `ANTIGRAVITY_AGENT_` / `CURSOR_AGENT_` prefixes so human terminals still receive the one-time prompt.
- **Adaptive Ecosystem Routing & `Gemini 4 Neon` (`#64`, `#66`, `#70`):**
  - Declarative `.lognexus/routing.md` `O(n)` parser supporting `orchestration: auto | swarm | subagent | off`, `review_gate: auto | cross-vendor | intra-fleet | advisory | off`, `implementer: auto`, and `reviewer: auto`.
  - First-class **`Gemini 4 Neon`** (`gemini/neon`, `Orchestrator (Neon)`, `gemini-pro-orchestrator-neon`) alongside `Gemini 4 Carbon`, `Gemini 4 Argon`, `Gemini 4 Hydrogen`, `Gemini 3.8 Flash`, and `gemini-flash-worker-agy`, with universal effort-suffix stripping (`-none` through `-extra-high`) and multi-manifest SemVer drift diagnostics in `doctor` and `status`.
  - Contract extensions for `--assignee`, `--tier`, `--allowed`, `--forbidden`, `--budget`, `--verify`, and `--isolation <subagent|swarm|worktree|branch|shared>`.

### Changed
- **Phase B Skills & Commands (`20` files updated):**
  - Enforced the **Hard Turn-1 Discovery Probe Gate** (`> 3` files -> immediate read-only `invoke_subagent` / `swarm` probes pinned to Tier-2/3 when Tier-1 orchestrates) and **Automatic Post-Plan Native Swarm** under `orchestration: auto` (`<= 4` workers, selective `@name`, `model` omitted on implementers unless requested, real runtime `--author`).
  - Standardized `lognexus handoff --prompt`, `CONTEXT_MAX_FILES` (`6`) / `CONTEXT_MAX_LOC` (`1200`), the `security/<id>-<slug>` lane, Software Version vs. Document Revision separation, `Planned-by:` provenance, and 100% silent background telemetry.
- **CLI Usage & Version Contract (`1.4.0`):**
  - Synchronized version `1.4.0` across all 7 manifest surfaces (`package.json`, `package-lock.json`, `.claude-plugin/plugin.json`, `server.json`, `pyproject.toml`, `python/lognexus_mcp/__init__.py`, and `src/cli.ts` `getCliVersion()` fallback).
  - Updated `printUsage()` in `src/cli.ts` with all `state set-task` and `note attach` swarm flags and deduplicated `lognexus telemetry inspect`.
- **Migration note:** Single-star contract globs (`src/*`) now strictly match a single directory segment; use `src/**` (or trailing slash `src/`) for recursive matching.

### Fixed
- **Circular ESM TDZ in `getCliVersion()` (`src/cli.ts`):** Replaced module-level `const __cliDir` with hoisted `getCliDir()` so `MCP_SERVER_VERSION` reads `package.json` cleanly when `src/mcp/server.ts` loads before `src/cli.ts` finishes top-level evaluation.
- **Word-boundary hardening in `extractModelFamilyCategory()` (`src/telemetry/detector.ts`):** Added linear boundary regex guards (`NEON_MARKER_PATTERN`, `CARBON_MARKER_PATTERN`, `ARGON_MARKER_PATTERN`, `HYDROGEN_MARKER_PATTERN`) so human names like `Neonila Perez (antigravity)` and `Orchestrator (Neonila)` classify as `unknown/other` instead of `gemini/neon`.
- **Placeholder identity rejection & `O(1)` passive telemetry hooks:** Rejected literal placeholder strings (`auto`, `<provider>/<model>`, `orchestrator`) and reduced passive telemetry hooks to `O(1)` fail-silent execution.

### Security
- **TDQS Grade A in Security & Schema Integrity:** `0` changes to `src/mcp/tools.ts`; `"lognexusPolicy.minCriticalVersion"` remains `"0.0.0"`.
- **Strict Offline Telemetry Guarantee:** `0` network egress, `0` `fetch(` or `http(s)://` literals in `src/telemetry/`, and `O(n)` linear parsing across `.lognexus/routing.md`, contract globs, and nested parenthetical identities.

---

## [1.3.7] - 2026-11-15

### Summary
A package-metadata, provenance, and toolchain maintenance patch. Lead author and contributor attribution (`HorchataHTML` and `Digital Lake`, including cross-reference CI provenance `cd0582c1`) is standardized across npm, PyPI, Claude plugin manifests, `LICENSE`, `NOTICE.md`, and `README.md`. Rules diagnostics, PR cross-reference grep checks, and envelope documentation are streamlined around canonical `.lognexus/` conventions, `@biomejs/biome` moves to `2.6.7`, and the atomic version contract advances to `1.3.7`.

### Changed
- **Provenance & manifest attribution parity:** `package.json` (`contributors`), `pyproject.toml` (`authors`), `.claude-plugin/plugin.json` (`author`), `LICENSE`, `NOTICE.md`, and `README.md` (`Provenance & Acknowledgments`) align lead authorship and copyright hierarchy around `HorchataHTML` (`https://github.com/digital-lake-ai/lognexus`) and `Digital Lake`, recording explicit provenance for the TypeScript runtime/MCP architecture and cross-reference validation specification (`cd0582c1`).
- **Canonical `.lognexus/` rules & envelope checks:** `checkRulesConfig()` in `src/doctor.ts`, `.github/workflows/cross-ref-check.yml`, `CONTRIBUTING.md`, and `skills/lognexus/references/artifact-envelopes.md` are streamlined around canonical `.lognexus/` directories and `<!-- lognexus:` envelopes.
- **Biome `2.6.7` upgrade:** `@biomejs/biome` in `devDependencies` and `"$schema"` in `biome.json` advance in lockstep to `2.6.7`.
- **Version contract:** the atomic version contract moves to `1.3.7` across `package.json`, `package-lock.json`, `.claude-plugin/plugin.json`, `server.json` (`root`, `npm`, `pypi`), `pyproject.toml`, `python/lognexus_mcp/__init__.py`, `src/cli.ts`, `.github/ISSUE_TEMPLATE/diagnostic-report.yml`, `docs/TELEMETRY_PRIVACY.md`, and the test suite, keeping `lognexusPolicy.minCriticalVersion` at `"0.0.0"`.

---

## [1.3.6] - 2026-11-12

### Summary
A context-economy and identity-consolidation release. `lognexus init --protect-tokens` adds an opt-in Multi-Model Token Shield that teaches every supported AI client to skip lockfiles, vendor trees and build output, and this repository now runs the shield on itself. `Gemini 4 Carbon` is recognised as a co-flagship tier-1 identity across routing, provenance and the review gate, and the CLI help finally documents every MCP tool and flag it ships.

### Added
- **Optional Multi-Model Token Shield (`lognexus init --protect-tokens`):** opt-in, zero-runtime-overhead workspace hygiene that detects the agent ecosystems present in a repository and writes the matching context-exclusion files — Gemini/Antigravity (`.geminiignore`, `.aiexclude`), Claude Code (`.claude/settings.json` `permissions.deny`), Cursor (`.cursorignore`), Roo Code (`.rooignore`), Windsurf (`.codeiumignore`) and Aider (`.aiderignore`). A workspace with no detectable client receives the universal core instead. The default `init` output is unchanged.
- **Repository token-shield activation:** `.geminiignore`, `.aiexclude`, `.cursorignore` and `.claude/settings.json` now guard this repository against accidental lockfile and build-artifact reads.
- **Token Hygiene governance:** `AGENTS.md` §5, `GEMINI.md` and `CLAUDE.md` rule 10, and `.agents/rules.md` item 10 forbid reading `node_modules/`, lockfiles, `dist/` and `coverage/` into context.

### Changed
- **Co-flagship `Gemini 4 Carbon` consolidation:** tier routing, provenance docs, the `CO_ARCHITECT_IDENTITY` export and `lognexus status` all name `Gemini 4 Carbon` alongside `Gemini 4 Argon` as tier-1 principal architects. `CONTRIBUTING.md` documents the six synchronized version surfaces.
- **Lockfile exemption in `evaluateContextBudget()`:** generated lockfiles no longer count toward `CONTEXT_MAX_FILES` or `CONTEXT_MAX_LOC`, so a contract is not penalised for a file the agent must never read.
- **CLI `--help` synchronization:** `printUsage()` now lists all 12 MCP tools plus `--stage-allowed`, `--prompt` and `--protect-tokens`, and a packaging test keeps that parity enforced.
- **Biome `2.6.6` schema alignment:** `biome.json` and `package.json` declare the same Biome version.

### Fixed
- **`extractModelFamilyCategory()` precedence:** the explicit `gemini/carbon` and `gemini/argon` checks now run before the Antigravity `orchestrator` fallback, so a `Gemini 4 Carbon` lane is no longer misclassified.
- **`parseIdentity()` / `checkSelfApproval()` canonical family normalization:** display names and provider slugs resolve to the same canonical family, which fixes self-approval detection for `Gemini 4 Carbon` and rejects it across distinct flagship identities.

---

## [1.3.5] - 2026-11-10

### Summary
A privacy and release-hygiene release. The startup update gate becomes strictly advisory, telemetry reports identify the host project by an anonymous ID instead of its local folder name, `lognexus status` surfaces the host project's own SemVer, and `lognexus doctor` flags projects that never left the `npm init -y` placeholder version. GitHub Actions are upgraded to supersede the pending Dependabot PRs, and the case-study documentation is sanitized.

### Changed
- **Advisory-only startup update gate:** `checkUpdateGate()` no longer blocks on `minCriticalVersion`; `lognexusPolicy.minCriticalVersion` is set to `"0.0.0"` and `requiresTermsAcceptance` remains the sole blocking condition. The gate now only advises the operator to update.
- **Telemetry project anonymity & redaction:** `formatTelemetryMarkdownReport()` displays an `Anonymous Project ID` (`anonymousProjectId`) instead of the local repository folder, and `redactLocalProjectMetadata()` strips local folder names and paths from custom notes before they are written. `diagnostic-report.yml` was updated accordingly and the case-study documentation was sanitized.
- **Host project SemVer visibility & maturity diagnostics:** `lognexus status` displays `Project Version` and the published release count (`detectHostProjectVersion()`, `countPublishedReleases()`). `lognexus doctor` adds a `Version Maturity` check (`checkVersionMaturity()`) that flags `npm init -y` `"1.0.0"` on greenfield repositories, and the skill/command docs now codify the SemVer Milestone Policy.

### Security
- **Security & CI supply-chain upgrades:** remediated CodeQL alerts (`#52`/`#53`), upgraded GitHub Actions to `actions/checkout@v7`, `actions/setup-node@v7`, `actions/setup-python@v7` and `github/codeql-action@v4` (`#45`–`#48`), and bumped `@biomejs/biome` (`^2.6.5`), `vitest` (`^5.1.0`) and `@types/node` (`^26.6.6`) (`#49`–`#51`).

---

## [1.3.4] - 2026-11-08

### Summary
A distribution and maintenance release. LogNexus is now reachable from three package ecosystems at once: the npm package keeps working as before, a first-party Python launcher (`lognexus-mcp`) exposes the same MCP server through `uvx` and `pip`, and a `server.json` manifest publishes it to the official MCP Registry. The repository also gains automated supply-chain telemetry with Dependabot and CodeQL, and the README documents the exact MCP client configuration path for Linux, macOS and Windows.

### Added
- **MCP Registry manifest:** `server.json` declares `io.github.digital-lake-ai/lognexus` with the npm package (`npx`) and the PyPI package (`uvx`) as distribution channels. `package.json` exposes the same identifier through `"mcpName"` and ships `server.json` in the published tarball.
- **PyPI package `lognexus-mcp`:** `pyproject.toml` and `python/lognexus_mcp/` provide `lognexus` and `lognexus-mcp` console scripts that resolve `npx` through `shutil.which` and delegate to the TypeScript CLI. Every subprocess call uses `subprocess.run(..., shell=False)`.
- **OIDC release pipeline:** `.github/workflows/release.yml` validates `server.json` and `pyproject.toml` against the detected version and publishes the sdist and wheel through `pypa/gh-action-pypi-publish` as a non-blocking step.
- **Dependabot:** `.github/dependabot.yml` keeps `npm` and `github-actions` dependencies updated weekly, with a limit of five open pull requests per ecosystem.
- **CodeQL analysis:** `.github/workflows/codeql.yml` runs the `javascript-typescript` query suite on every push and pull request to `main`, plus a weekly schedule.
- **Multi-OS MCP configuration:** the README documents the exact MCP client configuration path for macOS, Linux and Windows, alongside the Cursor and VS Code workspace files.
- **MCP Registry & PyPI audit row:** the verified-quality table now reports the registry identifier and the `npx` / `uvx` distribution channels.

### Changed
- **Version contract:** the atomic version contract moves to `1.3.4` across `package.json`, `package-lock.json`, `.claude-plugin/plugin.json`, `src/cli.ts`, the privacy policy and the test fixtures. `lognexusPolicy.minCriticalVersion` stays at `1.3.3` so older installs receive an advisory update notice instead of a blocking error.
- **CI safety net:** the workflow now runs `node dist/cli.js --version` after the build, so a broken binary fails the pipeline instead of shipping.
- **Generated artifacts:** `.gitignore` excludes Python build output (`__pycache__/`, `*.py[cod]`, `build/`, `dist-pypi/`, `*.egg-info/`).

## [1.3.3] - 2026-11-07

### Summary
A correctness and platform-release patch. Telemetry backfill now respects the real model tier recorded in the author trailer instead of the legacy `tier-3` default, so historical notes stop under-reporting frontier models, and the canonical DeepSeek implementer identity is mapped to its family. The handoff document no longer renders `{` for retro-attached notes without a subtask title. The agent governance model is restated as native assistant autonomy during exploration plus strict contract execution, and the package now declares its cross-platform OS support explicitly.

### Added
- **Cross-platform OS metadata:** `package.json` declares `"os": ["darwin", "linux", "win32"]` next to `"engines"`, so npm and MCP registry scanners (Glama, Smithery) report the supported platforms explicitly. Keywords gained `linux`, `macos`, `windows` and `cross-platform`.
- **Ecosystem directory coverage:** the README audit table now lists the community directories and registries where LogNexus is published (`awesome-mcp-servers`, Smithery, Claude Plugin).
- **`Platforms` badge:** the README header advertises Linux, macOS and Windows support next to the Node.js badge.
- **DeepSeek implementer identity normalization:** `extractModelFamilyCategory()` and `inferTierFromAuthor()` resolve canonical DeepSeek client identities to `tier-3`.

### Fixed
- **Telemetry backfill tier resolution:** `syncTelemetryFromGitNotes()` in `src/telemetry/collector.ts` prefers `inferTierFromAuthor(author)` over the legacy `"tier-3"` default stored in historical notes, while still honouring any explicit non-default tier. Historical commits authored by `tier-1` or `tier-2` models are no longer counted as `tier-3`.
- **Handoff summary on notes without a subtask title:** `firstLine()` in `src/state/handoff.ts` returns `null` for JSON notes whose `subtask` is absent or `null`, so the completed-subtask table falls back to the commit subject instead of rendering `{`.

### Changed
- **Native assistant autonomy vs. contract governance:** `AGENTS.md` §5, `GEMINI.md`, `CLAUDE.md` and `.agents/rules.md` now state that exploration happens with every native capability of the host assistant, while execution of an active subtask contract stays bound to `allowedFiles`, `forbiddenFiles`, `decisionBudget` and its `verificationCmd`. Test files are exempt from the `CONTEXT_MAX_FILES` count in `evaluateContextBudget()`.
- **Compact dispatch prompt:** `renderCompactDispatchPrompt()` states the assistant-versus-contract boundary explicitly, and the scaffolded `.lognexus/routing.md` documents the governance instead of a static topology table.
- **Version contract:** the atomic version contract moves to `1.3.3` across `package.json` (including `lognexusPolicy.minCriticalVersion`), `package-lock.json`, `.claude-plugin/plugin.json`, the CLI fallback, the privacy policy and the test fixtures.

## [1.3.2] - 2026-11-03

### Summary
A continuity release. Telemetry can now rebuild itself from the Git Notes history when the local store is lost or was never populated, so a cloned repository reports real numbers instead of zeros. The handoff generator gained a compact dispatch prompt, a context-window budget guard and two Git-derived fallbacks, and the commit engine can stage exactly the files its contract allows. Ephemeral CLI bookkeeping files stop polluting the working tree.

### Added
- **Telemetry backfill from Git Notes:** `syncTelemetryFromGitNotes()` in `src/telemetry/collector.ts` reconstructs the summary, stack extensions, model families, LOC and subtask counts from `refs/notes/lognexus` when the note history is longer than the local store. `generateTelemetryReportFile()` uses it, so `lognexus telemetry report` works on a fresh clone.
- **`lognexus handoff --prompt` / `--compact-prompt`:** renders a compact dispatch prompt (six lines, no inlined specs) that points the next agent at the plan file, the handoff document and the state store.
- **Context-window budget guard:** `evaluateContextBudget()` measures the active contract against `CONTEXT_MAX_FILES` (6) and `CONTEXT_MAX_LOC` (1200). Oversized contracts are flagged in the handoff with a delegation recommendation instead of failing governance.
- **`lognexus commit --stage-allowed`:** stages only the working-tree files that fall inside the subtask contract, never the forbidden set.
- **Plan-file discovery:** `discoverPlanFile()` resolves `docs/contexto/issue-<id>-plan.md`, falling back to `PLAN-ISSUE-<id>`-style names.
- **Git-derived handoff fallbacks:** when `completedSubtasks` is empty, the handoff rebuilds the completed list from commit subjects; the reported version falls back to the CLI version when `package.json` is absent.
- **`lua` and `spherescript` stacks:** `.lua`/`.toc` and `.scp` are now recognised by the stack detector.
- **Subtask inference on note attach:** attaching state to a commit now infers issue and subtask from the commit subject when the state store is empty.
- **GitHub Packages mirror:** the release workflow publishes `@digital-lake-ai/lognexus` to `npm.pkg.github.com` next to the npm release, as a non-blocking step.

### Fixed
- **Ephemeral bookkeeping files:** `.lognexus/update-check.json`, the terms consent, the handoff document and the state store are auto-excluded through `.git/info/exclude`, so they no longer show up as scope drift. `lognexus init` scaffolds the same entries into a project `.gitignore`, and `lognexus audit` exempts `.lognexus/` bookkeeping.

### Changed
- **Version contract:** the atomic version contract moves to `1.3.2` across `package.json` (including `lognexusPolicy.minCriticalVersion`), `package-lock.json`, `.claude-plugin/plugin.json`, the CLI fallback and the privacy policy.

## [1.3.1] - 2026-11-02

### Summary
A hardening patch for the Windows client and for the state store's long-lived accuracy. The startup update gate now resolves the npm CLI correctly outside a POSIX shell, a completed subtask no longer reports scope drift against its own contract, the state sync resets when the cycle moves to another issue, and memory recall searches the subtask payload instead of the shared issue title while attributing authorship to the `Authored-by:` trailer.

### Fixed
- **Startup update gate on Windows:** `resolveNpmCliScript()` locates `npm-cli.js` through `process.execPath` so the registry policy query no longer fails with `ENOENT` on Windows. The query still runs through `execFileSync` with `shell: false` and `timeout: 2500`, and there is still no `fetch` call under `src/`.
- **CLI entrypoint guard:** `isDirectCliExecution()` wraps the top-level `main().catch(...)` so importing the CLI module no longer executes the command handler.
- **Scope drift on a completed subtask:** `getScopeDrift()` and the handoff generator treat a `completed` subtask as holding no contract, so the working tree is no longer reported as drifted against files the closed subtask already delivered. `lognexus status` now prints the drift verdict (and the number of contracted files) instead of staying silent.
- **State sync across issues:** `syncStateFromGit()` clears `currentSubtask` and `completedSubtasks` when the active branch moves to a different issue, and on a base or unrecognised branch. Returning to the same issue preserves the cursor.
- **Status path parsing:** `readTouchedFiles()` no longer trims the whole porcelain blob, which previously ate the leading space of the first ` M path` entry, and it follows a rename to its destination path.
- **Memory recall precision:** `searchNotesMemory()` builds its free-text haystack from the commit subject, body, author, touched files and the subtask block of the note payload. The note's `issue.title` is excluded because every commit of a cycle shares it, which previously matched the entire cycle. Free-form notes remain fully searchable.
- **Author attribution:** both memory recall and the handoff generator resolve the commit author from the `Authored-by:` body trailer, falling back to `%an` when no trailer is present. The handoff prefers the commit nested under the active issue when resolving a completed subtask.

### Changed
- **Version contract:** the atomic version contract moves to `1.3.1` across `package.json` (including `lognexusPolicy.minCriticalVersion`), `package-lock.json`, `.claude-plugin/plugin.json`, the CLI fallback and the privacy policy.

## [1.3.0] - 2026-10-30

### Summary
Session continuity is now enforced by the toolchain instead of by the operator's memory. LogNexus can regenerate a complete context handoff from local state, refuses to let a subtask write outside its declared file contract, and lets an agent recall past reasoning by filtering Git Notes on file, model, issue or free text. A startup update and legal-terms gate closes the release loop, and the canonical implementer identity for the VS Code client is standardized as `deepseek/VS Code (kimi-code)`.

### Added
- **Automated Context Handoff (`lognexus handoff`):** a new generator (`src/state/handoff.ts`) renders `.lognexus/handoff.md` from the live state store — cycle state, the active subtask contract, the scope-drift report, a completed-subtask table and the next required action. It is refreshed automatically when a subtask is activated (`state set-task`) and when a commit is closed with `--finish-task`; the commit-path refresh is best-effort and never aborts a commit. Supports `--json` for programmatic consumption.
- **Live Scope-Drift Guard (`lognexus status` / `lognexus doctor`):** `getScopeDrift()` compares the files touched in the working tree against the `allowedFiles` of the active contract, using `git status --porcelain --untracked-files=all` so that untracked files are never collapsed away. `.lognexus/` and `docs/contexto/` are exempt. Exposed as a `Scope Drift Guard` diagnostic check and embedded in the handoff document, so an out-of-contract write is caught before it reaches a commit.
- **Memory Recall Filter (`lognexus note search`):** `searchNotesMemory()` in `src/notes/notes.ts` queries the LogNexus Git Notes history by `query` (commit subject, note body, note JSON), `file` (via `git show --name-only`), `author` (commit author and body trailers) and `issue` (from the note payload). Filters combine conjunctively and results are returned newest-first. CLI surface: `lognexus note search [query] --file <path> --author <model> --issue <num> --limit <n> --json`.
- **Startup Update & Legal Terms Gate (`src/update/gate.ts`):** a non-interactive gate that checks the published npm registry policy (`execFileSync`, `shell: false`, `timeout: 2500`) and surfaces update and legal-terms requirements at CLI startup. The MCP transport is exempt so it never writes to the JSON-RPC stdout channel.

### Changed
- **Canonical implementer identity:** the VS Code client identity is standardized as `deepseek/VS Code (kimi-code)`. The audit identity extractor (`src/audit/audit.ts`) now normalizes any `family/client` trailer into a stable slug (`deepseek/vs-code`), so identity spellings no longer produce spurious review-separation results.
- **`lognexus doctor`** reports four checks instead of three: the new `Scope Drift Guard` runs alongside the existing diagnostics.

### Security
- **Zero network access preserved:** the update gate is the only code path that consults the registry, and it does so through `execFileSync` with `shell: false`. There is still no `fetch` call anywhere under `src/`.
- **Hard-block regression fixed:** `checkUpdateGate` only enforces the policy published by the registry. The local `package.json` manifest can no longer hard-block the running CLI on its own.

## [1.2.7] - 2026-10-30

### Summary
Frontier-model coverage and governance hardening. The MCP surface no longer shells out from the tool layer, the telemetry detector recognizes the current frontier model families (Gemini 4 Argon / Carbon, Gemini 3.8 Pro & Flash High, Kimi K3), and the repository formalizes a provenance trailer, a canonical architect identity and a core-maintained contribution policy. The README now advertises the audited quality posture with a two-row badge header and a dedicated trust section.

### Added
- **Frontier model detection (`src/telemetry/detector.ts`):** `extractModelFamilyCategory` and `inferTierFromAuthor` recognize `Gemini 4 Argon` and `Gemini 4 Carbon` (`tier-1`), `Gemini 3.8 Flash (High)` (`tier-2`), `Gemini 3.8 Pro`, and `Kimi K3` / `Moonshot K3` (`tier-3`).
- **Opt-in diagnostic sharing (`src/telemetry/report.ts`):** the report ends with a non-invasive guide that shows how to file a diagnostic issue with `gh issue create` under the developer's explicit authorization. No `fetch`, no upload, no URL is contacted.
- **Issue templates (`.github/ISSUE_TEMPLATE/`):** `diagnostic-report.yml` and `feedback-proposal.yml`, both local-first by design — no source code and no private paths, only LogNexus metrics and the Git user identity under express confirmation.
- **Verified quality section (`README.md`):** `## Verified Quality & Supply-Chain Security` documents the Glama card, the MCP TDQS grade and the Socket, SLSA and licence posture.

### Changed
- **README badge header:** replaced with a two-row, thirteen-badge block covering CI, npm, Glama TDQS, SLSA provenance, Socket, TypeScript, Node.js, privacy and licence.
- **README frontier models:** the supported model list now names `Gemini 4 Argon`, `Gemini 4 Carbon`, `Gemini 3.8 Pro & Flash High`, `Kimi K3` (Kimi Code), `DeepSeek R1 / V3 / Chat`, `Anthropic Claude` and `OpenAI`, and credits the *Master Architecture & Security Plan* to `Gemini 4 Argon`.

### Security
- **`child_process` isolated from the MCP tool layer:** `detectBaseBranch` moved to `src/git/safe.ts`, so `src/mcp/tools.ts` no longer imports `node:child_process` and the compiled `dist/mcp/tools.js` carries no process-spawning surface.

### Documentation
- **`Planned-by:` trailer:** formalized as an optional provenance trailer for plans authored outside the repository, documented in `AGENTS.md`, `GEMINI.md`, `CLAUDE.md`, `.agents/rules.md` and `skills/lognexus/pr.md`. It grants no review authority and no merge rights.
- **Canonical architect identity:** the lead architect is always declared as `Gemini 4 Argon` — never abbreviated to `Gemini/Pro`.
- **Contribution policy (`CONTRIBUTING.md`):** Open Source (MIT), Core-Maintained (Closed to Unsolicited External PRs). Feedback and reports are channelled through GitHub Issues.

## [1.2.6] - 2026-10-28

### Summary
Supply-chain hardening of the telemetry surface and a quality pass over the MCP tool contract. Telemetry is now verifiably local-only — the dead community dispatch path and its network environment variables are gone — and every MCP tool advertises a consistent title, an unambiguous `Use when` / `Not for` description and a schema example, so agents pick the right tool instead of guessing.

### Security
- **Dead community telemetry network dispatch removed:** the unused upload path and its associated environment variables are deleted. LogNexus performs zero telemetry network calls; all metrics stay in `.lognexus/telemetry.json` inside the working directory.

### Changed
- **MCP tool titles:** all 12 tools now follow the `LogNexus <Family>: <Action>` convention.
- **MCP tool descriptions:** every description states what the tool is for (`Use when`) and what it is not for (`Not for`), disambiguating the pairs that agents confused most — `state_get` vs `state_sync` and `commit` vs `note_attach`.
- **MCP input schemas:** each tool exposes an `examples` array with a valid sample payload, and the `tier` parameter of `lognexus_state_set_task` and `lognexus_commit` now shares a single canonical description.

### Documentation
- **Telemetry privacy policy:** rewritten to describe the 100% offline, local-only architecture explicitly, including the capability boundaries of the system.

## [1.2.5] - 2026-10-26

### Summary
Field-hardening cycle driven by real multi-model usage: subtask contracts are now settable from the CLI, state loading no longer destroys local edits, tier routing is enforced in the audit, telemetry reports preserve user notes, and every published surface reports a single synchronized version.

### Added
- **Non-interactive subtask contracts (`lognexus state set-task`):** new flags to register a subtask contract directly from automation, with `allowedFiles`, `forbiddenFiles`, `decisionBudget` and `verificationCmd`, plus tier validation and automatic branch synchronization.
- **Tier routing audit (`src/audit/audit.ts`):** new `tier-routing-violation` rule warns when a `tier-1` author touches implementation files without an `[escalated]` marker or `escalated: true` in the Git Note.
- **Author tier in Git Notes (`src/notes/attach.ts`, `src/telemetry/collector.ts`):** notes record the effective author tier (and `escalated: true` when applicable); commit telemetry attributes each model entry to its author tier.
- **PowerShell and Batch stack detection (`src/telemetry/detector.ts`):** `detectProjectStacks` now scans up to two levels deep for `.ps1`, `.psm1`, `.psd1` (`powershell`) and `.bat`, `.cmd` (`batch`), skipping `.git`, `node_modules`, `dist` and `.lognexus`.

### Changed
- **Subtask ID parsing:** a single unified regex now handles subtask identifiers across the engine, so `T1`-style IDs are recognized consistently.
- **Commit tier inference:** the CLI infers the author tier from the `Authored-by` trailer instead of relying on a hardcoded default.
- **MCP server version (`src/mcp/server.ts`):** `MCP_SERVER_VERSION` is derived from `getCliVersion()` instead of a hardcoded `1.0.0`, so the handshake always advertises the published package version (addresses Glama registration).
- **Git Note payload version (`src/notes/attach.ts`):** the `version` field now reports the real LogNexus version instead of a static `1.1.0`.

### Fixed
- **Destructive `loadState`:** reading the state file no longer rewrites or drops user edits on disk.
- **Custom notes preservation (`src/telemetry/report.ts`):** telemetry reports end with a `<!-- lognexus:custom-notes -->` marker, and regeneration preserves anything written after it — including notes from legacy `v1.2.4` reports that used a `## 5.` section, which are migrated forward.

## [1.0.0] - 2026-10-21

### Summary
Official General Availability (GA) release of **LogNexus** — the universal, Git-powered context & rules framework for native AI agents.

### Highlights
- **Universal Multi-Model Support:** 100% generic taxonomy and rules for Anthropic Claude (Opus, Sonnet, Haiku), OpenAI (o3, o1, GPT-4o), Google Gemini (2.5/3.8 Pro & Flash), and DeepSeek (R1, V3, Chat).
- **Client Flexibility:** Native drop-in support for Claude Code, Cursor, Codex, Google Antigravity, Kimi Code / VS Code, and Zed without external API proxies.
- **Persistent State Engine (`.lognexus/state.json`):** Automatic session recovery protocol and active issue/subtask tracking to eliminate cognitive amnesia.
- **Git Notes Engine (Quiet Mode / `git-ai` v3):** Traceability metadata attached under `refs/notes/lognexus` without mutating commit SHAs.
- **Native MCP Stdio Server (`lognexus mcp`):** Zero-heavy-dependency JSON-RPC 2.0 server exposing LogNexus tools, live state resources, and planning/review prompts.
- **Journey Timeline & Review Gate Audit (`lognexus timeline` & `lognexus audit`):** Automated timeline reconstruction into PR descriptions and programmatic enforcement of non-self-approval review gates.
- **Scaffolding & Health CLI (`@digital-lake/lognexus`):** Complete CLI suite with `init`, `doctor`, `status`, `state`, `note`, `timeline`, `audit`, `mcp`, and `--version`.

## [1.0.0-rc.1] - 2026-10-21

### Added
- **Full-Lifecycle End-to-End (E2E) Test Suite (`tests/e2e.test.ts`):**
  - Validates the complete golden path in a real isolated Git environment: scaffolding, diagnostics, status detection, persistent state tracking, Git Note attachment, timeline reconstruction, Review Gate auditing, and native MCP stdio server interaction.
- **CLI Flags `--version` and `-v` (`src/cli.ts`):**
  - Prints current LogNexus version directly to terminal.
- **Enhanced Documentation & Complete Feature Matrix (`README.md`):**
  - Updated key feature list showcasing persistent state, Git Notes, native MCP server, journey timeline, and Review Gate auditing.

## [1.0.0-alpha.5] - 2026-10-21

### Added
- **Journey Timeline Reconstruction Engine (`src/timeline/timeline.ts`):**
  - Reconstructs complete branch history comparing against base branch (`main` / `origin/main`).
  - Enriches each commit with subtask ID, tier, title, and metadata parsed from Git Notes (`refs/notes/lognexus`).
  - Generates Markdown journey tables, machine-readable JSON, and structured PR body drafts (`--pr-body`).
- **Programmatic Review Gate Auditor (`src/audit/audit.ts`):**
  - Enforces commit message formats (`type(#issue/subtask)`).
  - Validates `Authored-by:` trailers on all branch commits.
  - Audits Git Notes presence and warns on unlinked commits.
  - Verifies Review Gate integrity preventing self-approval (`author !== reviewer`).
- **CLI Commands:** `lognexus timeline [base] [--json|--pr-body]` and `lognexus audit [base]`.
- **MCP Server Expansion:** Exposes `lognexus_timeline` and `lognexus_audit` tools in native JSON-RPC 2.0 stdio server.
- **Removed Legacy Artifact:** Removed legacy migration guide and cleaned fallback references in `src/doctor.ts`.

## [1.0.0-alpha.4] - 2026-10-21

### Added
- **Native Model Context Protocol (MCP) Stdio Server (`lognexus mcp`):**
  - Native JSON-RPC 2.0 stdio server implementation (`src/mcp/server.ts`) with zero external SDK dependencies, keeping package size ultra-lightweight.
  - Complete MCP capabilities registration (`tools`, `resources`, `prompts`) under protocol version `2024-11-05`.
  - **Tools (`src/mcp/tools.ts`):** `lognexus_status`, `lognexus_state_get`, `lognexus_state_sync`, `lognexus_state_set_task`, `lognexus_state_finish_task`, `lognexus_state_clear`, `lognexus_note_show`, `lognexus_note_attach`.
  - **Resources (`src/mcp/resources.ts`):** `lognexus://state` (live agent state JSON) and `lognexus://routing` (active or default model tier taxonomy markdown).
  - **Prompts (`src/mcp/prompts.ts`):** `lognexus-plan` (issue decomposition into tier contracts) and `lognexus-review` (pre-merge review gate checklist).
  - CLI command `lognexus mcp` with quiet stdout reserved exclusively for JSON-RPC message frames.
  - Comprehensive unit test suite (`tests/mcp.test.ts`) covering handshake, ping, tools, resources, prompts, and JSON-RPC protocol error states.

## [1.0.0-alpha.3] - 2026-10-21

### Added
- **Git Notes Engine (Quiet Mode / `git-ai` v3 Standard):**
  - Core Git Notes adapter (`src/notes/notes.ts`) managing notes under `refs/notes/lognexus` with cross-platform stdin piping.
  - Automatic state packaging (`src/notes/attach.ts`) capturing active issue, current subtask, contracts, and operational tier attached to any commit without changing commit SHAs.
- **CLI Note Commands (`lognexus note`):**
  - `lognexus note show [commit]`: View attached LogNexus note for any commit (default: `HEAD`).
  - `lognexus note attach [commit]`: Serialize current session state and attach to target commit.
  - `lognexus note list`: List all commits with LogNexus metadata notes.
  - `lognexus note push [remote]`: Push `refs/notes/lognexus` to remote repository.
  - `lognexus note fetch [remote]`: Fetch `refs/notes/lognexus` from remote repository.

## [1.0.0-alpha.2] - 2026-10-21

### Added
- **Persistent Agent State Engine (`.lognexus/state.json`):**
  - Zod-validated state schema tracking `activeIssue`, `currentSubtask`, `completedSubtasks`, and delegation contracts.
  - Automatic session recovery protocol preventing cognitive amnesia across conversation resets and context compactions.
  - Git and GitHub CLI synchronizer (`syncStateFromGit`) mapping branches like `issue/<id>-<slug>` to active issues.
- **CLI State Subcommands (`lognexus state`):**
  - `lognexus state show`: Inspect real-time agent context, active contracts, and subtask status.
  - `lognexus state sync`: Synchronize state from Git branch and GitHub Issue metadata.
  - `lognexus state set-task <id> [title]`: Set active subtask with closed contract.
  - `lognexus state finish-task <id>`: Move subtask to completed list.
  - `lognexus state clear`: Cleanly reset local persistent state post-merge.

## [1.0.0-alpha.1] - 2026-10-21

### Changed
- **Universal Multi-Model Architecture:** Refactored documentation, rules, and CLI to establish LogNexus as a 100% generic, model-agnostic, and editor-agnostic open-source framework.
- **Unified Model Taxonomy:** Published complete operational routing matrix encompassing **Anthropic Claude** (Opus, Sonnet, Haiku), **OpenAI** (o3, o1, GPT-4o/5), **Google Gemini** (Pro, Flash), and **DeepSeek** (R1, V3, Chat).
- **Client Flexibility:** Formatted deployment guides for Claude Code, Cursor, Codex, Google Antigravity, and Kimi Code / VS Code without vendor lock-in.

### Added
- **Lightweight CLI Scaffolding Suite (`@digital-lake/lognexus`):**
  - `lognexus init`: Initializes repository `.lognexus/` rules, templates, and multi-model routing configuration.
  - `lognexus doctor`: Health diagnostic suite for Git repository status, GitHub CLI authentication, and rules configuration.
  - `lognexus status`: Real-time inspection of active branch, issue, and recommended tier.
- **Model Detection & Provenance Signing:** Updated `SKILL.md` provenance signing specification with automatic model detection rules across Antigravity, Kimi Code, Cursor, Codex, and Claude Code.

---

## [1.0.0-alpha.0] - 2026-10-21

### Added
- **Framework Initialization:** Open-source multi-model architecture initialization under the MIT License by HorchataHTML and Digital Lake.
- **Native Context & Rules Framework (Skill Markdown):**
  - Drop-in support for Claude Code, Cursor, Codex, Google Antigravity, and Kimi Code.
  - Full issue-to-merge lifecycle governed by Git as a knowledge graph (`/lognexus plan`, `start`, `commit`, `pr`, `review`).
- **Cross-Model Review Gate Enforcement:** Guaranteed verification separation (`Authored-by:` vs `Reviewed-by:`).
- **Backward Compatibility:**
  - Canonical `.lognexus/` workspace directories and `<!-- lognexus: -->` HTML metadata envelopes.
- **Quality & Standards:**
  - Fast, modular unit tests with Vitest.
  - Strict linting and formatting via Biome.
  - Automated CI workflow on GitHub Actions.

[1.9.0]: https://github.com/digital-lake-ai/lognexus/compare/v1.8.3...v1.9.0
[1.8.3]: https://github.com/digital-lake-ai/lognexus/compare/v1.8.2...v1.8.3
[1.8.2]: https://github.com/digital-lake-ai/lognexus/compare/v1.8.1...v1.8.2
[1.8.1]: https://github.com/digital-lake-ai/lognexus/compare/v1.8.0...v1.8.1
[1.8.0]: https://github.com/digital-lake-ai/lognexus/compare/v1.7.3...v1.8.0
[1.7.3]: https://github.com/digital-lake-ai/lognexus/compare/v1.7.2...v1.7.3
[1.7.2]: https://github.com/digital-lake-ai/lognexus/compare/v1.7.1...v1.7.2
[1.7.1]: https://github.com/digital-lake-ai/lognexus/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/digital-lake-ai/lognexus/compare/v1.6.5...v1.7.0
[1.6.5]: https://github.com/digital-lake-ai/lognexus/compare/v1.6.4...v1.6.5
[1.6.4]: https://github.com/digital-lake-ai/lognexus/compare/v1.6.3...v1.6.4
[1.6.3]: https://github.com/digital-lake-ai/lognexus/compare/v1.6.2...v1.6.3
[1.6.2]: https://github.com/digital-lake-ai/lognexus/compare/v1.6.1...v1.6.2
[1.6.1]: https://github.com/digital-lake-ai/lognexus/compare/v1.6.0...v1.6.1
