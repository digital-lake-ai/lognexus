# LogNexus Telemetry & Privacy Policy

**Effective Date:** October 28, 2026  
**Policy Version:** 2.0.0  
**Framework:** [`@digital-lake/lognexus`](https://github.com/digital-lake-ai/lognexus) by Digital Lake AI  

---

## 1. Executive Summary

LogNexus operates under a **100% Offline / Local-Only** architecture.

1. **Zero Network Transmissions:** LogNexus never sends telemetry anywhere. There is no ingestion endpoint, no remote collector, and no dispatch code in the shipped package.
2. **Disabled by Default:** No metrics are recorded until a human operator explicitly accepts Policy `v2.0.0` via the one-time interactive `[y/N]` prompt (`init`, `status`, or `doctor`) or runs `lognexus telemetry enable` / `lognexus init --enable-telemetry` from a human terminal.
3. **Strictly Local Storage:** Passive recording writes `.lognexus/telemetry.json` only when active `Policy v2.0.0` consent is granted (and no kill-switch is set). Optional incremental session cursor caching writes `<git-common-dir>/lognexus/usage-cursors.json` only with active `Policy v2.0.0` consent, no kill-switch, and `readonly: false`, storing strictly SHA-256 key digests, numeric byte offsets, and current-repo numeric counters (zero file paths, zero `cwd`, zero branch names, zero cross-repo entries), and is deleted by `lognexus telemetry clear`.
4. **Single Operating Level:** The only supported mode is `local`. The former `community` mode has been retired; the `--share` and `--accept-terms` flags no longer exist and fail with an explicit error.
5. **Zero-PII Guarantee:** LogNexus **never** stores source code, file contents, file paths, commit messages, issue titles, author emails, or secrets in its telemetry store.

---

## 2. System Capability Disclosure

Full transparency about what the LogNexus process can touch:

| Capability | Scope | Implementation |
| :--- | :--- | :--- |
| **`networkAccess`** | **0% — does not exist** | No `fetch`, `http`, `https`, `net`, or `dgram` calls anywhere in the telemetry subsystem. There is no endpoint constant and no URL override variable. |
| **`filesystemAccess`** | Local repo telemetry + opt-in local session log reads | Passive recording writes `<cwd>/.lognexus/telemetry.json` (plus on-demand `telemetry.md`) only with active `Policy v2.0.0` consent. `telemetry windows` (strictly in-memory, `0` writes) and `telemetry sync --sessions` (active consent only) stream numeric token counters read-only from `~/.claude/projects/**/*.jsonl` and `~/.codex/sessions/**/*.jsonl`. `<git-common-dir>/lognexus/usage-cursors.json` is written only with active `Policy v2.0.0` consent, no kill-switch, and `readonly: false`, storing only SHA-256 key digests, numeric offsets, and current-repo numeric events (zero file paths, zero `cwd`, zero branch names, zero cross-repo entries), and is removed by `lognexus telemetry clear`. |
| **`shellAccess`** | Local binaries only, argument-safe | `execFileSync` with `shell: false` and array arguments. Only `git` and `gh` are invoked, to read branch, commit, diff, and PR metadata. No user-supplied string is ever interpolated into a shell. |
| **`processAccess`** | Read-only environment lookups | Reads `DO_NOT_TRACK` and `LOGNEXUS_TELEMETRY_DISABLED` to honor opt-outs. No environment value is persisted or transmitted. |

### 2.1 Capabilities Introduced in 1.3.0

The 1.3.0 release adds session-continuity features that read more local state than earlier versions. Their data surface is disclosed in full below. None of them introduces a network path.

| Capability | What It Reads | Where It Writes | Network |
| :--- | :--- | :--- | :--- |
| **Automated Context Handoff** (`lognexus handoff`) | `.lognexus/state.json`, `git status`, `git log`, the scope-drift report. | `.lognexus/handoff.md` only. | None. |
| **Live Scope-Drift Guard** (`lognexus status` / `doctor`) | `allowedFiles` from `.lognexus/state.json` and `git status --porcelain --untracked-files=all`. File **paths** are compared locally and are never persisted to the telemetry store or written anywhere. | Nothing (read-only). | None. |
| **Memory Recall Filter** (`lognexus note search`) | Git Notes under `refs/notes/lognexus`, commit subjects, `git show --name-only`. Filter inputs are echoed back in the result set only. | Nothing (read-only). | None. |
| **Startup Update & Legal Terms Gate** (`src/update/gate.ts`) | The published registry policy, obtained via `execFileSync` (`shell: false`, `timeout: 2500`) — the only component in the package that contacts a remote service. The payload is the package name and version; no identifier, no project data, no telemetry store content is sent. | Nothing. | Registry read only, and only at CLI startup (the MCP transport is exempt). |

> **Note:** the retired pre-2.0.0 hard-block behavior is gone. Version update checks are strictly **advisory** (`[UPDATE]` notice) and never hard-block execution: a published `minCriticalVersion` cannot lock a developer out. Only unaccepted legal terms (`requiresTermsAcceptance: true`) can block a running CLI, and it is never derived from the local `package.json`.

---

## 3. Industry Standards & Environment Flags

LogNexus strictly respects industry-standard privacy environment variables. If either of the following variables is present and set to `1` or `true`, telemetry is **completely disabled regardless of any configuration**:

```bash
export DO_NOT_TRACK=1
export LOGNEXUS_TELEMETRY_DISABLED=1
```

Under a kill switch, the store reports mode `off`, no metrics file is written, no interactive consent prompt is shown, and active recording is a no-op.

### 3.1 Interactive Consent Gate & Policy Versioning (v2.0.0)

LogNexus treats local performance recording as an explicit, human-confirmed opt-in:

1. **One-Time Interactive Prompt (`[y/N]`):** On interactive human TTY runs of `lognexus init`, `lognexus status`, or `lognexus doctor` inside an initialized repository (`.lognexus/routing.md` or `.lognexus/state.json`), LogNexus displays a concise 3-line disclosure on `stderr` and asks once: `Enable local-only telemetry (Policy v2.0.0)? [y/N]:`. Pressing Enter (`""`) or `n` defaults to **No**; EOF, Ctrl+C, or a 60-second timeout persists nothing (`unanswered`).
2. **Sealed Refusal & Silent Execution:** Declining seals `mode: "off"`, `consent.accepted: false`, `consent.policyVersion: "2.0.0"`, and a `consent.declinedAt` timestamp. Once a choice is sealed (`accepted` or `declined`), subsequent runs execute **100% silently** with zero re-prompting.
3. **Automatic Pause & Re-Consent on Policy Updates:** Whenever `TELEMETRY_POLICY_VERSION` increases (for example from `1.0.0` to `2.0.0` due to expanded data-scope fields), existing stores enter the `outdated` state (`Paused — Re-consent Required`). Passive metric hooks pause immediately until a human confirms the updated policy.
4. **Non-Blocking Agent & CI Guard:** AI agent runtimes (`LOGNEXUS_AUTHOR`, `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CURSOR_TRACE_ID`, `CODEX_SANDBOX`, `CODEX_CI`, `CODEX_SANDBOX_NETWORK_DISABLED`, `ANTIGRAVITY_CLI`, `GEMINI_CLI`, `AIDER_MODEL`, or VS Code agent environments), CI/non-TTY pipelines (`CI`, `GITHUB_ACTIONS`, `VITEST`, `NODE_ENV=test`, `TERM=dumb`, `LOGNEXUS_NO_PROMPT=1`, `LOGNEXUS_NO_UPDATE_CHECK=1`), and non-interactive flags (`--json`, `--prompt`, `--compact-prompt`, `--pr-body`, `--help`, `--version`, etc.) are never prompted. Calling `lognexus_telemetry` (`action: "enable"`) via MCP or invoking `telemetry enable` / `init --enable-telemetry` from an agent environment cannot seal human GDPR consent without interactive human confirmation.
5. **Withdrawal & Erasure:**
   - **Withdrawal (`lognexus telemetry disable` / `lognexus init --no-telemetry` / `--disable-telemetry`):** Immediately switches `mode` to `"off"`, clears `accepted`, and stamps `declinedAt`.
   - **Erasure (`lognexus telemetry clear`):** Erases all accumulated metrics and rotates `anonymousProjectId` to a new random UUID while preserving your sealed refusal metadata (`declinedAt` and `policyVersion`) so clearing data never re-triggers first-run prompts.
6. **User-Invoked Local Projections (`report`, `snapshot`, `inspect`):** Running `telemetry report`, `telemetry snapshot`, or `telemetry inspect` computes an on-demand projection in memory from local Git history and `refs/notes/lognexus` even when passive recording is off (`snapshot` pins only the random `anonymousProjectId` if not yet saved); passive background recording remains disabled unless active consent is granted.

---

## 4. Data Collection Audit: What Is Stored Locally vs. What Is Never Touched

| Category | ✅ What Is Stored Locally (`local` mode only) | ❌ What Is Never Stored (Forbidden) |
| :--- | :--- | :--- |
| **Identity** | An anonymous, randomly generated `UUIDv4` (`anonymousProjectId`) scoped to the project. Diagnostic reports (`.lognexus/telemetry.md`) display **only** this `anonymousProjectId`, and `redactLocalProjectMetadata()` automatically strips the local repository folder name and absolute paths from custom notes when the report is regenerated. | Usernames, real names, email addresses, GitHub handles, hostnames, IP addresses, repository names, project codenames. |
| **System** | OS platform (`win32`, `darwin`, `linux`), Node.js version (`v22.11.0`), LogNexus version (`1.9.0`). | Absolute file system paths, home directories, environment variable values. |
| **Project Stack** | Detected stack categories (e.g. `["typescript", "nodejs"]`) and file-extension counters (`.ts`, `.py`, `.ps1`). | Source code, file names, directory names, package names, internal library names. |
| **AI Models** | Model family (`gemini`, `claude`, `deepseek`, `openai`, `kimi`, `xai`, `zai`, `qwen`) and operational tier (`tier-1`, `tier-2`, `tier-3`), derived from commit trailers. | Prompts, completions, reasoning tokens, system instructions, API keys. |
| **Metrics** | Numeric counters: lines added, lines deleted, subtask duration in seconds, blocked review gate count, estimated % cost saved, and numeric-only local session usage counters across 4 token/cache buckets (`uncachedInputTokens`, `cacheWriteTokens`, `cacheReadTokens`, `outputTokens`) plus pure Effective Quota Units (`EQTU`). | Commit subjects, commit bodies, diff contents, git branches, PR descriptions, secrets, prompts, tool arguments, `providerWindowsMachine`, or `devTelemetry`. |

---

## 5. Full Transparency: Local Payload Inspection

You can print the exact JSON structure the report is generated from at any time. The command is read-only and produces no output file:

```bash
npx @digital-lake/lognexus telemetry inspect
```

Example payload:
```json
{
  "schemaVersion": "2.0.0",
  "anonymousProjectId": "e4f8d2c1-4b3e-412a-9c0f-7e6d5b4a3c2d",
  "consent": {
    "accepted": false,
    "policyVersion": "2.0.0",
    "acceptedAt": null,
    "declinedAt": null
  },
  "environment": {
    "os": "win32",
    "nodeVersion": "v22.11.0",
    "lognexusVersion": "1.9.0",
    "detectedStacks": ["typescript", "nodejs"]
  },
  "summary": {
    "totalCommits": 14,
    "totalSubtasksCompleted": 6,
    "gitNotesCoveragePct": 100,
    "reviewGateBlocksPrevented": 1,
    "estimatedCostSavingsPct": 74.5
  },
  "languageBreakdown": [
    { "ext": ".ts", "commits": 12, "linesAdded": 840, "linesDeleted": 110 }
  ],
  "modelBreakdown": [
    { "family": "gemini", "tier": "tier-3", "commits": 11, "avgSubtaskDurationSec": 142 }
  ]
}
```

This object is serialized to stdout only. It is never written to a buffer for later upload, because no upload path exists.

The payload now carries `schemaVersion: "2.0.0"`. A `1.0.0` payload is still readable: a stored report from an older version is upgraded in memory on read and re-emitted as `2.0.0`.

---

## 5.1 LOC-Weighted Estimation

Since 2.0.0 every commit is priced by the lines it actually changed rather than by a flat per-commit constant. Each changed line is classified by the file's extension and only aggregate counters survive:

| Class | Typical extensions | Weight |
| :--- | :--- | :--- |
| `source` | `.ts`, `.py`, `.go`, `.rs` | Full reasoning cost. |
| `test` | `*.test.ts`, `*.spec.ts` | Priced at the source rate (same authoring effort). |
| `docs` | `.md`, `.txt` | Cheapest — documentation churn is not engineering cost. |
| `config` | `.json`, `.yml`, `.toml` | Cheapest — counted, never priced as logic. |
| `serialized-asset` | `.uasset`, `.umap`, `.unity`, `.prefab`, `.tscn`, `.csv`, `.po` | Excluded from `sourceLinesAdded` so binary/asset churn never inflates source LOC metrics. |

Only the resulting totals (`linesAdded`, `linesDeleted`, estimated tokens and cost per tier) are persisted. The file extensions are counted as a histogram; the file names they came from are discarded before the store is written.

### 5.1.1 Numeric-Only Local Session Usage Counters & `EQTU` (v1.9.0)

`lognexus telemetry windows` (strictly in-memory, `0` disk writes) and `lognexus telemetry sync --sessions` (active `Policy v2.0.0` consent only, suppressed by `DO_NOT_TRACK` / `LOGNEXUS_TELEMETRY_DISABLED`) perform strictly local, streaming reads over local Claude Code (`~/.claude/projects/**/*.jsonl`) and Codex CLI (`~/.codex/sessions/**/*.jsonl`) session logs to compute numeric-only usage counters without ever storing prompts, thinking blocks, tool arguments, or file contents:

- **4 Token & Cache Buckets:** `uncachedInputTokens`, `cacheWriteTokens`, `cacheReadTokens`, and `outputTokens` (plus optional `reasoningTokens` and `measuredTurns`).
- **Pure `EQTU` (Effective Quota Units):** Weighted numeric quota consumption derived solely from the 4 buckets (`uncachedInput + 1.25 * cacheWrite + 0.1 * cacheRead + 4.0 * output`) for rolling `5h` and `7d` subscription windows and Tier-1 quota preservation metrics.
- **Incremental Cursor Cache:** `<git-common-dir>/lognexus/usage-cursors.json` is written ONLY when active `Policy v2.0.0` consent is present, no kill-switch (`DO_NOT_TRACK` / `LOGNEXUS_TELEMETRY_DISABLED`) is set, and `readonly: false`. It stores only SHA-256 key digests, numeric byte offsets, and current-repo numeric events — with zero file paths, zero `cwd`, zero branch names, and zero cross-repo entries — and is deleted by `lognexus telemetry clear`.
- **Hard-Stripping on Export (`snapshot-v2.json` & additive `snapshot-v3.json`):** Zero-PII diagnostic payloads and snapshots (`snapshot-v2.json` and additive `snapshot-v3.json`) strictly hard-strip machine-wide usage aggregates (`providerWindowsMachine`) and local review diagnostics (`devTelemetry`) before serialization, ensuring exported snapshots contain zero host paths, zero repository names, and zero cross-repo leakage.

---

## 5.2 Scoped In-Memory Filtering

`inspect`, `report` and `snapshot` accept three scope flags, and all three filter **in memory only**:

```bash
# Only the commits of issue #61
npx @digital-lake/lognexus telemetry report --issue 61

# Only the commits since a given instant
npx @digital-lake/lognexus telemetry report --since 2026-01-01T00:00:00Z

# Only the commits reachable from a branch
npx @digital-lake/lognexus telemetry inspect --branch main
```

A scoped read never rewrites `.lognexus/telemetry.json`: the projection is built from Git history into a temporary store, formatted, and dropped. Mutually compatible scopes combine (`--issue 61 --branch main`), and a missing flag value or an unknown flag aborts with a non-zero exit instead of silently recalculating the whole history.

---

## 5.3 Offline Snapshot and Cohort Benchmark

Two subcommands exist for comparing several machines without any server:

```bash
# 1. Export a redacted snapshot of one repository
npx @digital-lake/lognexus telemetry snapshot -o .lognexus/snapshot-v2.json

# 2. Aggregate exported snapshots or discover sibling repos into a cohort
npx @digital-lake/lognexus telemetry benchmark ./snapshots -o .lognexus/cohort.md
npx @digital-lake/lognexus telemetry benchmark --discover .. --watermark .lognexus/cohort-watermark.json --update-watermark --json
npx @digital-lake/lognexus telemetry benchmark --discover .. --site-json site/cohort-metrics.json
```

- `snapshot` writes a validated, zero-PII JSON document (`snapshot-v2.json` and additive `snapshot-v3.json` with numeric-only subscription quota summaries) confined to the scanned project. Before the file reaches disk, `providerWindowsMachine` and `devTelemetry` are hard-stripped, the serialized content is scanned for the local project folder name and for any absolute path, and the export aborts if either is found.
- `benchmark` reads only local `.json` files and performs scope-safe deduplication per `anonymousProjectId`: unscoped full-project snapshots take precedence over `--since` / `--issue` / `--branch` scoped projections, and ties compare `generatedAt` timestamps via numeric UTC `Date.parse()`. Output is either a Markdown table (`-o` / stdout) or the raw cohort JSON (`--json`); nothing is uploaded.
- `--discover <dir>` performs a one-level, read-only scan of direct child repositories inside `<dir>`, reading each child repository's `.lognexus/snapshot-v2.json` (or `.lognexus/telemetry.json` when active consent is present) without mutating any scanned repository, and reads a sibling repository's live Git history (`refs/notes/lognexus` / commits for in-memory weekly backfill) **only when that sibling repository has active local telemetry consent** (`mode: "local"`, `consent.accepted: true` at the current `policyVersion`, and global kill-switches unset).
- `--watermark <path>` / `--update-watermark` reads and optionally updates a strictly local watermark file such as `.lognexus/cohort-watermark.json` (git-ignored by `.lognexus/cohort*.json`). It stores `{ generatedAt, commits, costSavingsUsd, tokensSaved }` per `anonymousProjectId` solely to compute cohort deltas since `lastReviewedAt`.
- `--site-json <path>` exports a strictly Zero-PII aggregate summary plus up to `<= 12` ISO week buckets (`YYYY-Www`), stripped of all `anonymousProjectId` values, local paths, and repository names.
- Snapshots, cohort reports, and watermarks stay off Git history: `.lognexus/snapshot-v2.json`, `.lognexus/cohort*.json`, and `.lognexus/cohort*.md` are listed in `.gitignore` so local artifacts never land in a commit by accident.

---

## 6. Network Behavior

There is none.

- **No HTTP client:** the telemetry subsystem contains no `fetch` call and no URL literal.
- **No endpoint configuration:** there is no `LOGNEXUS_TELEMETRY_URL` variable, because there is nothing to point anywhere.
- **No background jobs:** recording is synchronous file I/O on the local store; no timers, queues, or retries exist.
- **Auditable by test:** the test suite fails if any file under `src/telemetry/` gains a `fetch(` call, an `http(s)://` URL, or a network override variable.

The only outbound-capable code in LogNexus is the explicit `git` / `gh` invocation path described in Section 2, which talks to your own Git remote and GitHub account — never to Digital Lake.

---

## 7. How to Enable, Inspect, or Delete Telemetry

```bash
# Enable local analysis (creates .lognexus/telemetry.json, no network calls)
npx @digital-lake/lognexus telemetry enable

# Move a store from a pre-2.0.0 version: legacy 'community' mode is
# migrated to 'local' automatically on read. Nothing is dispatched.

# Generate a local .lognexus/telemetry.md report with ROI metrics
npx @digital-lake/lognexus telemetry report

# Scope the report to one issue, one window or one branch (in-memory only)
npx @digital-lake/lognexus telemetry report --issue 61
npx @digital-lake/lognexus telemetry report --since 2026-01-01T00:00:00Z --branch main

# Export a redacted snapshot and aggregate several of them offline
npx @digital-lake/lognexus telemetry snapshot -o .lognexus/snapshot-v2.json
npx @digital-lake/lognexus telemetry benchmark ./snapshots --json

# Inspect the exact local payload structure
npx @digital-lake/lognexus telemetry inspect

# Disable telemetry immediately
npx @digital-lake/lognexus telemetry disable

# Delete all locally stored telemetry data
npx @digital-lake/lognexus telemetry clear
```

**Retired flags.** `lognexus telemetry enable --share --accept-terms` exits with code 1 and the message:

> Community telemetry dispatch has been retired in favor of strict local-only telemetry. Run 'lognexus telemetry enable' for local performance metrics (zero network calls).

---

## 8. Compliance

This policy adheres to the **General Data Protection Regulation (GDPR / Regulation (EU) 2016/679)**, the **California Consumer Privacy Act (CCPA)**, and open-source telemetry best practices established by the Node.js and Linux Foundation ecosystems.

Because LogNexus performs no data processing on Digital Lake infrastructure, there is no data processor, no data transfer mechanism, and no cross-border transfer to disclose. Every record remains under your sole control on your own disk.

For questions, open an issue at [github.com/digital-lake-ai/lognexus/issues](https://github.com/digital-lake-ai/lognexus/issues).
