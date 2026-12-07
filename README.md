<div align="center">

<img src="docs/images/hero-banner.png" alt="dsh-agy-acp — DeepSeek Harness × Google Antigravity ACP Bridge" width="100%" />

# dsh-agy-acp

**Persistent DeepSeek Harness (DSH) × Google Antigravity (`agy acp`) Provider Bridge**

**English** · [简体中文](README.zh.md)

Native Windows support is incomplete. We recommend running DSH on Linux. Connecting to a Linux server from a Windows PC via a browser or SSH is unaffected.

[![npm version](https://img.shields.io/npm/v/@morsewayne/dsh-agy-acp?style=flat-square&color=38bdf8)](https://www.npmjs.com/package/@morsewayne/dsh-agy-acp)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A5%2024-34d399?style=flat-square)](https://nodejs.org/)
[![Antigravity CLI](https://img.shields.io/badge/agy%20acp-%E2%89%A5%201.5-818cf8?style=flat-square)](#quick-start)
[![License](https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square)](package.json)

Persistent ACP JSON-RPC 2.0 Sessions · Tiered Reverse MCP Gateway · Native Chat Tool Cards · Sandbox-Aligned Permissions · Anonymous Egress Geo-Fence · Multi-Account 5h/7d Quota Scheduling

[Quick Start](#quick-start) · [Architecture](#architecture) · [Console Preview](#console-preview) · [Core Capabilities](#core-capabilities) · [Permissions & Security](#permissions--security-invariants) · [Diagnostics](#diagnostics--troubleshooting)

</div>

---

## Why `dsh-agy-acp`

| Area | Highlights |
| --- | --- |
| **Zero-Cold-Start Persistent Sessions** | Pools long-lived `agy acp` child processes keyed by DSH session & permission fingerprint; across idle sweeps and restarts, restores context via `session/resume` → `session/load` → 24K digest rebuild to maximize server-side Prompt Cache retention. |
| **Tiered Reverse MCP Gateway** | Ships **7 supplemental groups + 5 native-replacement groups**, 3 one-click presets, and an on-demand meta-tool gateway (`dsh_discover_tools` / `dsh_call_tool`) guarded by a **52 KB schema budget fuse**, staying comfortably under `agy acp`'s 64 KiB cap while reusing DSH memory, subagents, documents, workflows, and native approvals. |
| **Native Chat Tool Cards & Accurate Cache Metering** | Registers a native DSH `tool.call.toolview` renderer showing `ReadBlock` (clickable file/line links), `DiffBlock` (`+N -M` totals), `TerminalBlock` (cleaned output & exit-code badges), `SearchBlock`, `WebBlock`, and task checklists for both live turns and session replay; tails `transcript.jsonl` to report exact per-step cache hit rate and live context occupancy. |
| **Anonymous Egress Geo-Fence** | Zero third-party IP services — probes anonymous Google endpoints using Go `agy`-aligned proxy routing (`NO_PROXY` / HTTP `CONNECT` / SOCKS5H / TUN). Restricted regions (e.g. `HK` / `CN`) fail closed locally with zero upstream requests, and leaked `400` responses tear down stale connections and failover immediately. |
| **Multi-Account 5h/7d Quota & TOS Quarantine** | Visualizes 5-hour and 7-day quota windows, supports opt-in quota-aware scheduling and ≤15% low-quota alerts, and isolates `TOS_VIOLATION` across all model families while halting automatic failover to prevent cascading account bans. |
| **DSH-Native Console & Access Control** | On-demand SSE listeners with 180ms coalescing, cached tool catalogs, native light/dark `--dsw-alias-*` styling, and DSH WebServer authentication and owner checks across every HTTP and SSE route. |

---

## Architecture

<p align="center">
  <img src="docs/images/architecture.svg" alt="dsh-agy-acp architecture and bidirectional bridge overview" width="100%" />
</p>

<details>
<summary>View source module layout</summary>

```text
src/
├── index.ts                  # Plugin entry, authenticated HTTP/SSE mounting, tool catalog cache & lifecycle
├── acp/                      # Persistent agy acp JSON-RPC 2.0 client, process tree & per-turn stderr slicing
├── common/                   # Config schema, tiered MCP tool policy (mcp-tool-policy.ts), geo rules & shared types
├── mcp/                      # Session-scoped loopback HTTP/stdio reverse MCP server & on-demand meta-tool gateway
├── provider/                 # DSH LLM provider adapter, tool mirroring, transcript usage tailing & auto-review router
├── runtime/                  # Session pool, session/resume index, egress geo-fence, multi-account pool, TOS quarantine & doctor
├── transport/                # Throttled SSE broadcaster & DSH-authenticated console REST API
└── client/                   # DSH Web console UI (Sessions & Usage / Accounts & Quota / Config & MCP Policy)
```

</details>

---

## Console Preview

Integrates cleanly into the DSH Web session header pill and Settings panel with full light/dark theme support (`--dsw-alias-*`).

### 1. Sessions & Usage Monitoring
Live view of active sessions, restorable indexes, reverse MCP call metrics, cumulative input/output/cache-hit rates, negotiated ACP capabilities, recovery mode (`session/resume` / `session/load` / new), MCP transport, and context occupancy.

<p align="center">
  <img src="docs/images/console-sessions.png" alt="Antigravity ACP Console — Sessions and Usage" width="92%" />
</p>

### 2. Multi-Account Pool, Egress Compliance & 5h/7d Quotas
One-click batch egress check across all enabled accounts, dual 5-hour / 7-day quota bars, ≤15% low-quota alerts, cooldown countdowns, and manual TOS quarantine recovery.

<p align="center">
  <img src="docs/images/console-accounts.png" alt="Antigravity ACP Console — Accounts and Quota" width="92%" />
</p>

### 3. Bridge Config, Cross-Provider Auto-Review & Tiered MCP Policy
Layered controls for default model/reasoning effort, cross-provider auto-review routing, **Balanced / DSH-First / Minimal** presets, a live **52 KB schema budget meter**, 12 segmented group controls, searchable per-tool overrides, and a sticky save bar.

**Git reports a missing author or prompts again for credentials?** The native shell for a managed account uses `~/.dsh/agy-acp/accounts/<id>` as its home. The session reverse MCP bridge is enabled by default, and shell commands prefer DSH `bash`. If a session still uses the native shell, check that the bridge is enabled and the shell and background jobs group (`shell_jobs`) is set to `replace`. After changing either setting, save and start a new conversation or reset the active connection. Check the effective author with `git var GIT_AUTHOR_IDENT`. For remote deployments, authentication depends on the Git setup available to the DSH service user.

<p align="center">
  <img src="docs/images/console-mcp-config.png" alt="Antigravity ACP Console — Config and Reverse MCP Policy" width="92%" />
</p>

---

## Quick Start

This checkout targets DSH **0.2.3-alpha.4**. ACP execution is local only. Switch a remote session back to the local host before using AGY. Changing workspace or host closes the old ACP session and cancels its approvals. In Code Mode the host exposes only `run_code`. The bridge reads binding names from the current step’s `tools:sdk` section. Argument types come from its TypeScript declarations, and DSH validates each nested call.

### Requirements
- **Node.js `>= 24`**
- Antigravity CLI (**`agy >= 1.5`**) — if not yet installed, open the **Antigravity ACP** console in DSH Web and use the built-in **Environment Check & One-Click Install** wizard (with optional proxy support) to install `agy`. Personal accounts can sign in from the panel; enterprise accounts finish sign-in in a terminal on the DSH host.
- **At least one explicit account** — the plugin does **not** auto-create a `default` account from terminal `agy` logins. Before your first chat, add a personal or enterprise account in **Antigravity ACP → Accounts & Quotas** (or define `accounts` in host configuration).

### Install from npm

```bash
dsh plugin --profile web add @morsewayne/dsh-agy-acp --registry=https://registry.npmjs.org
```

### Local Development

Build locally, then install the repository directory directly through DSH Plugin Manager:

```bash
pnpm install
pnpm run verify
npm run build
# Open DSH Web -> Plugins -> Install local directory
```

After starting or restarting `dsh web`, open **Antigravity ACP → Accounts & Quotas** to add an account (if not configured via host `accounts`), then run in any chat box:
- `/agy-acp` (or `/agy-acp status`): overview of active sessions, recovery index, reverse MCP stats, egress health, and token totals
- `/agy-acp doctor`: 5-step read-only, sandbox-confined, automatically redacted environment self-check

---

## Core Capabilities

### 1. Persistent `agy acp` Sessions & Native Continuity
- **Session pooling & live sync** (`src/acp/`, `src/runtime/session-pool.ts`): reuses long-lived subprocesses per DSH session and permission fingerprint, consumes `config_option_update` and `session_info_update` in real time, and maps `AbortSignal` directly to `session/cancel`.
- **Three-tier recovery** (`src/runtime/session-index.ts`): stores a lightweight atomic index at `~/.dsh/agy-acp/sessions.json` (`0600`, max 200 entries, 7-day TTL, **never persists conversation bodies or credentials**). After idle eviction or restarts, tries `session/resume` → `session/load` → `session/new` + 24K `<prior_conversation_digest>`.
- **Cross-provider auto-review routing**: `autoReviewProvider` / `autoReviewModel` / `autoReviewEffort` can redirect DSH `purpose: 'auto-review'` calls directly to any registered DSH provider (zero `agy acp` cold start) or run on a chosen Antigravity model at its lowest effort; all auxiliary calls execute inside an isolated read-only sandbox.

### 2. Tiered Reverse MCP Gateway & Native Delegation
- **Compact eager surface + on-demand discovery** (`src/common/mcp-tool-policy.ts`, `src/mcp/server.ts`):
  - **7 supplemental groups**: core memory (`memory_core`) and delivery skills (`delivery_skills`) are eager by default; office documents, goals/workflows, memory admin, media/system, and third-party plugins stay on-demand.
  - **5 native-replacement groups**: Subagents and shell jobs prefer DSH by default. Web search, file operations, and scheduling default to native `agy` tools.
  - **Meta-tool gateway & 52 KB fuse**: lazy tools are discovered and invoked via `dsh_discover_tools` + `dsh_call_tool`, reusing DSH native approval prompts while pausing ACP idle timers; custom eager selections exceeding 52 KB automatically fall back with a warning.
- **Loopback transport & proxy immunity**: prefers native loopback HTTP MCP (`127.0.0.1` + per-session Bearer auth, stdio fallback on older CLIs) without modifying global `~/.gemini/config/mcp_config.json`; immune to proxy env overrides with `NO_PROXY` hardening, per-call timeout cancellation (`-32001`), and concurrency caps (`-32005`).

### 3. Native Chat Tool Cards & Per-Step Cache Metering
- **Compaction-aligned ACP reset & checkpoint pinning**: when DSH writes a new `compact-checkpoint` (auto-compaction or `/compact`), any in-flight tool continuation finishes cleanly and the next fresh turn automatically starts a clean replacement ACP session (and skips stale pre-compaction persisted bindings). The handoff digest reserves a dedicated top slot (up to 12,000 chars) for the latest compaction summary so recent tool traffic cannot crowd it out.
- **Recoverable read & command history**: in standard AGY sessions this policy leaves the latest 20 successful native `read_file` results and an independent window of the latest 12 AGY-issued `bash` / `run_command` results alone. Older text-only results over 2,048 characters may become head/tail excerpts (768/256 for reads, 512/512 for commands). Use the sequence printed in an excerpt with `agy_read_history` to page through the *version visible before that excerpt*, without reopening files or rerunning commands. If DSH had already trimmed the middle using its default pruner, only the host-retained version can be retrieved. Unverified replacements and failed results are skipped.
  - New excerpts require a compatible host and an available recovery tool on the session's reverse MCP bridge. The tool cannot target another session; turning it off stops new excerpts without undoing existing ones.
- **DSH native `tool.call.toolview` rendering** (`src/provider/mirror-tool.ts`, `src/client/mirror-tool-view.ts`): streams `in_progress` tool updates concurrently and renders `agy_acp_tool` with DSH Web native blocks (clickable file/line `Read`, `+N -M` `Diff`, `Terminal` with exit-code badges, `Search`, `Web`, and `update_steps` checklists) across both live streaming and history replay.
- **Transcript-backed usage attribution**: incrementally tails per-account `transcript.jsonl` (`PLANNER_RESPONSE` entries) to report exact per-step cache hit rates and live context pressure, falling back smoothly to proportional occupancy estimates when no transcript exists.

### 4. Anonymous Egress Geo-Fence Guard
- **Zero-credential Google probes** (`src/runtime/egress-guard.ts`): checks `HEAD https://aistudio.google.com/` and anonymous `POST https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist` with no tokens sent, mirroring Go `agy`'s proxy precedence (`NO_PROXY` → `HTTPS_PROXY` → `ALL_PROXY` → `HTTP_PROXY`) across HTTP `CONNECT`, SOCKS5/SOCKS5H (`ATYP=0x03` remote DNS), and direct/TUN setups such as Clash Verge.
- **Local region check** is visible in console settings and enabled by default (`block`). Select `strict` or `warn` for a different policy. Switch it off and save to skip automatic checks for chat, auxiliary requests, model discovery and quota queries. Google can still reject a request, but the plugin will not apply a 60-second geo cooldown. Manual egress checks remain available without re-enabling the switch. Quota cooldowns and account quarantine are unaffected.

### 5. Multi-Account Quota Pool, In-Panel Login Wizard & TOS Quarantine
- **Model menu under automatic rotation**: Each account has its own cached catalog. The menu combines models and reasoning levels across eligible accounts. If A offers Hydrogen and B offers both Hydrogen and Neon, both models appear, but only an account supporting Neon can handle a Neon request. Selecting one account limits the menu to that account’s catalog.
- **Console-managed isolated accounts & direct Google OAuth onboarding** (`src/runtime/account-store.ts`, `src/runtime/account-login.ts`): choose **Add personal account** in the **Accounts & Quotas** tab to open Google OAuth directly with zero pre-filled forms; once you paste back the authorization code, the plugin automatically detects the signed-in Google email, commits a sandboxed `HOME` under `~/.dsh/agy-acp/accounts/<id>`, and persists `~/.dsh/agy-acp/accounts.json` (`0600`) with instant hot reload. Optional per-account proxy routing, renaming, toggling, and removal remain available anytime.
- **Enterprise accounts (GCP project)**: The interactive web wizard is disabled. For a new account or re-login, copy the isolated command from the panel and run it in a terminal **on the DSH host** (SSH is only needed for remote hosts). Open that terminal’s Google link in your browser, paste the new code into the same terminal, and complete the subscription or project selection there. Return to the panel to refresh and verify the account. It is marked verified only after the enterprise identity and available models are checked. Existing signed-in accounts do not need to log in again.
- **Windows compatibility depends on the host, not the browser**: A Windows PC can use a Linux-hosted panel and run the command on that host over SSH. Enterprise terminal login on a native Windows DSH host is not supported; there is no PowerShell or CMD login command. Personal accounts use `agy acp --login` and include Windows executable discovery and account-directory handling, but the full Google login, managed-account persistence and model call have not been validated on native Windows. On the current DSH release the native Windows sandbox provides only partial isolation, so model discovery (which requires a fully enforced read-only sandbox) and restricted chat sessions are refused. Use a Linux DSH host rather than weakening permissions.
- **Explicit account onboarding & upgrade notes**: The plugin no longer auto-generates an implicit `default` account borrowing ambient terminal or OS keyring logins; first-time startup requires explicitly adding an account in the console or configuring `accounts` in host config. Existing console-managed accounts and manually configured host accounts (including an explicit host `default` entry) are preserved, and historical usage/session records keep their original attribution. Rules using the automatic fallback strategy can still fall back to another available account; **strict** rules targeting the removed auto-generated `default` account must be re-selected in **Model Account Routing** and will not be converted to automatic.
- **One-click environment check & `agy` installer** (`src/runtime/env-setup.ts`, `src/runtime/doctor.ts`): detects missing or outdated `agy` installations from the console header, runs structured 5-step read-only checks, and supports one-click installation/upgrade from the official Google installer endpoints with optional proxy routing.
- **Isolated credential slots & quota-aware routing** (`src/runtime/account-pool.ts`, `src/runtime/account-quota.ts`): non-blocking async slot leases, direct upstream quota API with read-only CLI fallback, and optional quota-weighted scheduling favoring higher-headroom accounts.
- **Hidden error classification & TOS protection**: reads trajectory SQLite steps in read-only mode to catch upstream errors disguised as `end_turn` (`400` / `429` / `TOS_VIOLATION` / `INVALID_THINKING_SIGNATURE`). `TOS_VIOLATION` immediately quarantines the account across all model families and halts failover to prevent chain bans.

---

## Permissions & Security Invariants

Permission policy always belongs to the initiating DSH session (legacy `permissionMode` is removed and HTTP routes can never override session permissions):

| DSH Session Permission | `agy acp` Execution Boundary & Approval Policy |
| --- | --- |
| **Read-only** | Launches inside DSH's read-only file sandbox; allows read/search callbacks only and rejects writes, shell commands, and unknown requests. |
| **Workspace-write** | Runs inside a session-scoped `full` workspace sandbox. Auto-allows validated local workspace edits (with path normalization & `realpathSync` symlink-escape checks) and safe shell commands; escalates risky commands (`sudo`, destructive `rm`, `git push`/`reset --hard`/`clean -f`, remote scripts, uploads, credential reads, publishing/deploys), unknown/oversized commands, or out-of-workspace targets to DSH human approval. |
| **Auto-review** | Enables native `auto` when supported by the CLI and account while escalating reported requests to DSH; otherwise uses `default` strictly without silent auto-approval downgrade. |
| **Full access** | Omits file sandboxing while retaining ACP permission callbacks with single-use grants only (never persists `always allow`). |

> **Hard sandbox & HTTP access invariants**:
> - Every restricted call (model discovery, auxiliary prompts, quota probes, `/agy-acp doctor`) requires `enforcement === 'full'` from host `sandbox.confine`; if unavailable, execution is refused instead of downgrading.
> - Every `/plugins/agy-acp/*` HTTP and SSE route declares `auth: required` and checks the authenticated peer's owner principal before handling requests, requires `application/json` on all `POST` endpoints, and responds with `Cache-Control: no-store`.

---

## Diagnostics & Troubleshooting

- **Config & account persistence**: allowlisted console settings are written atomically to `~/.dsh/agy-acp/config.json` (`0600`) with one-click discard and confirmed reset; console-managed isolated accounts are stored separately in `~/.dsh/agy-acp/accounts.json` (`0600`) with strict per-account directories under `~/.dsh/agy-acp/accounts/<id>`, while host-defined `accounts` and `credentialSlotDir` remain read-only from host configuration.
- **Timeout semantics**: `requestTimeoutMs` acts as an **inactivity timeout** on `session/prompt` rather than a hard wall-clock cap; model output and tool progress reset the timer, while human approvals, long reverse MCP calls, and cancellations each have dedicated lifecycle handling.
- **Quota & cleanup boundaries**: direct quota API reads only use non-expired credentials clearly belonging to an isolated account (never refreshes OAuth or reads shared default machine tokens). Cleanup only removes verified plugin-owned private temp directories and never touches shared databases or rules in your real `HOME`.
- **Self-healing**: corrupted `thinking` signatures automatically invalidate the affected session index so the next turn rebuilds via digest without re-running completed tools; SSE disconnects clearly surface that the console is showing the last snapshot.

---

## Development, Verification & Release

```bash
# Install dependencies
pnpm install

# Full verification: architecture lint + TypeScript check + tsdown build + full test suite
pnpm run verify
```

To release from `main` (GitHub Actions validates the tag, runs `pnpm run verify`, and publishes to npm):

```bash
npm version patch   # or minor / major
git push --atomic origin main "v$(node -p "require('./package.json').version")"
```

## License

[MIT](package.json) · Third-party notices in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)
