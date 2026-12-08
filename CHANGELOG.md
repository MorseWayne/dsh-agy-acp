# Changelog

All notable changes to `@morsewayne/dsh-agy-acp` are documented in this file.

## [2.6.2] - 2026-12-08

- Fix duplicate tool cards and three-minute stalls when AGY labels a `call_mcp_tool` notification for `dsh-tools` as `execute`. The recorder now shows only the real DSH tool call, whether the notification or the host call arrives first. Permission checks and timeouts are unchanged.

## [2.6.1] - 2026-12-08

- Move `local_agent_delegate`, `local_agent_status`, `local_agent_result`, and `local_agent_cancel` from on-demand `other_plugins` into the `subagents` replace group so `dsh-team-router` local CLI agent tools are exposed eagerly by default without requiring `dsh_discover_tools` / `dsh_call_tool`.
- Share the `subagents` replacement guidance between `mcp-tool-policy.ts` and `prompt-builder.ts` and explicitly mention `mcp_dsh-tools_local_agent_delegate` alongside DSH subagent tools for local-first routing.

## [2.6.0] - 2026-12-08

- Classify Google account identity verification and missing-license (`#3501`) rejections separately from TOS quarantine across chat turns, session startup, auxiliary calls, model catalog probes, and quota refreshes without leaking raw sign-in URLs or stderr.
- Pause only the affected account from automatic rotation when verification or license eligibility is required while letting healthy accounts continue serving and taking over requests automatically; restore rotation automatically after a successful quota refresh, re-login, or manual resume.
- Upgrade account cards, `/agy-acp status`, and HTTP 403 quota refresh feedback with actionable verification/license banners, a direct Google account security link, a one-click resume action, and safe categorized summaries for ordinary request failures.
- Widen `@deepseek-ai/dsh-*` `peerDependencies` to `^0.2.3-alpha.4` to match `engines.dsh`.

## [2.5.1] - 2026-12-08

- Declare `"engines": { "dsh": "^0.2.3-alpha.4" }` in `package.json` so DSH plugin compatibility checks and community market indexes (such as `awesome-dsh-plugin`) recognize the supported DSH version range directly.

## [2.5.0] - 2026-12-08

- Reset the persistent ACP session on the next fresh turn after a new DSH `compact-checkpoint` appears (without interrupting an in-flight mid-turn continuation) and record `appliedCompactionId` in `SessionIndex` so restarts do not resume pre-compaction ACP bindings.
- Pin the latest DSH compaction checkpoint summary at the top of `<prior_conversation_digest>` with a dedicated budget (up to 12,000 characters) so long recent tool output cannot crowd out established goals and decisions when rebuilding or failing over an ACP session.
- Extend recoverable history excerpts to older AGY-issued reverse-MCP `bash` and native `run_command` outputs with an independent 12-result recent window, 512/512 head/tail excerpts, verified host-trim `v2` compatibility, and lossless paging through `agy_read_history`.

## [2.4.0] - 2026-12-08

- In standard mode, large native edit and write calls put a short description in DSH history instead of a second copy of the edit body. Multi-part edits are recognized, and tool cards distinguish proposed changes from changes reported by ACP. Real tool inputs and receipts are unchanged.
- Older successful native `read_file` results can become head/tail excerpts when a recovery tool is available. `agy_read_history` pages the recorded text without reopening the file. This policy leaves the latest 20 successful reads and all failed reads alone.
- A read already trimmed by DSH can be shortened again only when it matches the host’s default trim and its event history can be verified. Its recovery link returns only what DSH kept, never the omitted middle.
- The session panel now distinguishes AGY’s reported context usage from DSH’s history estimate. The host compaction threshold and the native session lifecycle are unchanged.

## [2.3.0] - 2026-12-07

- Target DSH `0.2.3-alpha.4`. AGY runs on the local host and asks users to switch back to it when a session targets a remote host.
- Close the old ACP session and reverse MCP bridge when the workspace or execution host changes. Pending approvals expire, and a late tool receipt cannot restart the old prompt.
- Limit reverse MCP tool listing, discovery, and calls to the tools declared for the current model step and available to its agent. Code Mode uses the current step’s `tools:sdk` bindings.

## [2.2.3] - 2026-12-07

- When returning to a live or restored Antigravity chat after using another DSH provider, include a bounded text record of the intervening turns without re-running their tools. Ordinary follow-ups still send only the new input.
- Share strict account/model capability probes and reuse successful probes for five minutes even when the catalog doesn't advertise reasoning levels. Explicit selections are still checked on the actual session.
- Forward the finalized DSH `read_image` attachment as an MCP image result on image-capable sessions, rather than reporting success with only attachment metadata.
- Retire restored conversations when agy wraps a corrupted thought signature in its generic RPC error; do not replay the failed prompt or switch accounts.

## [2.2.2] - 2026-12-04

- Expose the local region-check switch in the main settings panel. It stays on by default; manual egress checks remain available when it is off.
- When local protection is off, report upstream region refusals without starting a background probe, disconnecting chat, or imposing a 60-second account cooldown. Turning protection off also releases existing geo cooldowns without clearing quota or account restrictions.

## [2.2.1] - 2026-12-03

### Changed

- Serve cached model menus immediately and coalesce background refreshes after a 30-minute menu window. Request discovery keeps its five-minute freshness window; manual refresh and strict account routing retain their validation behavior.
- Tag model catalog launches with their source and report auxiliary call purpose, duration, and outcome without logging raw cancellation reasons or prompt content.

## [2.2.0] - 2026-12-02

### Added

- Added an LLM auto-reviewer (`src/runtime/native-auto-review.ts`) for native Antigravity ACP permission requests in `auto` (`danger-full-access`) mode, reusing DSH's `purpose: 'auto-review'` routing (`autoReviewProvider`, `autoReviewModel`, `autoReviewEffort`) with strict fail-closed JSON risk classification (`low` / `medium` / `high`) and role-isolated session context.
- Added zero-latency workspace fast-path approval in `auto` mode for ordinary local reads, searches, and edits strictly confined to resolved workspace roots (excluding sensitive paths, symlinks escaping the workspace, web/URL requests, and requests carrying `agy.security.warning`). Non-fast-path operations (`execute`, `delete`, `move`, outside-workspace access, sensitive targets, or upstream warnings) go through LLM auto-review and fall back to user confirmation (or deny when `approval: 'never'`) with the reviewer's rationale when not approved.

## [2.1.0] - 2026-12-02

### Added

- Exposed `smart_subagent`, `reviewed_subagent`, and routed delegation tools (`team_route_delegate`, `team_route_status`, `team_route_cancel`) in the eager `subagents` reverse MCP group and updated bridge guidance accordingly.

### Fixed

- When `session/resume` fails with `agy`'s `-32603` read error directing callers to use `session/load`, the session pool now falls back to `session/load` when supported: existing trajectories restore natively, genuinely missing sessions (`-32002`) rotate to a fresh session with digest continuity, and operational errors (such as `EROFS`) preserve the original binding.

## [2.0.1] - 2026-12-01

### Changed

- The session reverse MCP bridge is enabled by default. Shell commands and background jobs prefer DSH tools so Git can use the DSH service user's author identity and credential helper. Explicit bridge and tool policy settings still take precedence.

## [2.0.0] - 2026-12-01

### Compatibility
- This release targets DSH `0.2.3-alpha.3`. Upgrade the host before installing 2.x. Deployments on older DSH APIs can pin plugin version `1.1.2`.
- The provider uses the public DSH LLM exports. Console HTTP and SSE routes use WebServer authentication and require the host owner.

### Tool availability and performance
- Native tool dispatch looks up the requested name in the current Agent's registry. Code Mode uses the bindings declared for the current step and returns nested tool output through `inspect()`.
- Open reverse MCP bridges pick up tool policy changes for listing, discovery and new calls.
- Large tool catalogs retain literal constraints, defaults and examples when the bridge shortens schema descriptions.

## [1.1.2] - 2026-12-01

### Fixed
- Automatic rotation now combines models and reasoning levels across eligible accounts instead of showing only the first account’s catalog. Selecting a single account limits the menu to its catalog; a temporary discovery failure no longer hides models reported by other accounts.
- Chat and auxiliary requests verify the requested model and reasoning level before sending a prompt. Strict account bindings remain isolated, and a model-family cooldown no longer hides unrelated models.
- Partial model updates no longer recreate a conversation when its selected model and reasoning level have not changed. Reasoning levels learned after switching models are cached for subsequent requests.

## [1.1.1] - 2026-12-01

### Fixed
- Automatic account rotation skips accounts that cannot select the requested model before sending the prompt. Exhausting the available accounts now reports an error instead of silently ending the turn.
- Rejecting an unsupported model no longer discards the existing conversation during model validation. Strict account bindings are still respected.
- Auxiliary requests verify the actual model instead of silently using the account default. A transient selection failure does not permanently exclude an account, and outdated model availability can be rechecked when other accounts are unavailable.

## [1.1.0] - 2026-12-01

### Fixed
- ACP turns that end without an answer after a denied or failed tool now report incomplete work. A missing tool receipt is reported as an unknown result, not a successful empty result: check what happened before retrying. Successful tool-only turns can still end without a closing message.
- Token limits and upstream cancellations no longer appear as normal stops. The bridge does not start a queued follow-up prompt after an abnormal ending.

### Changed
- Enterprise account sign-in now takes place in a terminal on the DSH host. The web console prepares the isolated command and verifies the result; older clients can no longer start the interactive web wizard. Existing accounts and personal web OAuth are unchanged.
- Native Windows hosts display a compatibility notice instead of offering an unusable enterprise login command. Windows browsers and SSH clients connected to a Linux DSH host are unaffected.
- Removed the plugin-generated `default` account that implicitly borrowed ambient terminal/keyring `agy` logins. First-time setup now requires explicitly adding an account in **Accounts & Quotas** or configuring `accounts` in host configuration.
- Upgrade behavior: existing managed accounts and manually configured host accounts (including an explicit host `default` entry) are preserved, and existing usage/session history keeps its original attribution. Rules using the automatic fallback strategy can still fall back to another available account; strict rules targeting the removed auto-generated `default` account must be re-selected in **Model Account Routing** and will not be switched to automatic.

## [1.0.1] - 2026-11-30

### Fixed
- **Enterprise PTY Differential Screen Parsing (`agy v1.5.20`)** (`src/runtime/enterprise-screen.ts`, `src/runtime/enterprise-pty-login.ts`): Added a lightweight 40×240 VT100 virtual screen buffer to accurately track partial cursor-move redraws (e.g., 13-byte arrow-key diffs) and match real `agy v1.5.20` onboarding menus (`1. Google OAuth`, `2. Use a Google Cloud project`, `Continue with Google Cloud`, `Select billing model:`, `Select subscription:`, `Choose region:`, and `After authenticating...`). Prevented spinner redraws from resetting active user prompts, separated authorization code write and Enter submit for TUI text-input reliability, and surfaced clearer categorized failure hints.
- **SSH Terminal Fallback Proxy Passthrough** (`src/runtime/account-store.ts`): When no per-account proxy is configured, `prepareManualEnterpriseLogin` now preserves existing terminal proxy variables (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`, upper and lower case) via POSIX conditional expansion while still isolating `HOME` and scrubbing ambient Google credentials.
- **Authorization Code Copy/Paste Tolerance** (`src/common/account-validation.ts`): Trim leading/trailing whitespace and newlines before control-character validation while still rejecting embedded control characters and invalid callback URLs.

## [1.0.0] - 2026-11-30

### Added
- **Google Cloud / Gemini Enterprise (`oauth-business`) Account Onboarding & Web Wizard**:
  - Added an isolated PTY-driven enterprise login wizard (`src/runtime/enterprise-pty-login.ts`, `src/runtime/account-login.ts`) supporting remote Linux/SSH servers without a local browser: automatically navigates `Use a Google Cloud project` -> `Continue with Google Cloud`, extracts the official GCP OAuth URL, handles multi-step `Subscriptions` selection (explicitly preventing accidental `Pay As You Go` selection), manual GCP Project ID + Region (`global` / `us` / `eu`) entry, and explicit license self-assignment confirmation.
  - Added an isolated SSH terminal fallback workflow (`POST /accounts/manual-login/prepare` and `POST /accounts/refresh-auth`) so users can complete native `agy` sign-in inside an account-scoped isolated `HOME` and take over credentials with one click in the Web console.
  - Upgraded the Web console Accounts panel (`src/client/accounts-panel.ts`, `src/client/account-card.ts`, `src/client/enterprise-login-state.ts`) with separate personal and enterprise onboarding buttons, multi-stage enterprise wizard UI, 409 state re-synchronization, account mode / GCP project / region / online verification badges, and privacy-safe SSE snapshot redaction.
- **ACP `authenticate` & Per-Account Catalog Generation Isolation**:
  - Added typed ACP `authenticate` support (`src/acp/protocol.ts`, `src/acp/client.ts`) scoped exclusively to `oauth-business` profiles, per-account generation fencing in `SessionPool` to discard stale catalog probes and prevent cross-account model/tier bleed, and distinct `verified` vs `local_only` verification states.
- **Prompt Turn Diagnostics** (`src/acp/prompt-diagnostics.ts`):
  - Added sanitized per-turn diagnostic logging for empty-stop / abnormal ACP completions to aid troubleshooting without exposing sensitive payloads.

### Fixed
- **Same-Email Personal & Enterprise Account Coexistence**: Managed accounts now distinguish `(email, authMethod, gcpProjectId)` so a personal account and an enterprise account sharing the same email never overwrite each other; re-login and manual takeover transactionally replace only credential files while preserving existing settings, native transcripts, and active preferred-account routing.
- **Enterprise Quota Compatibility**: Disabled consumer-only direct quota probes for `oauth-business` accounts (`src/runtime/account-quota.ts`, `src/client/account-display.ts`) to avoid false cooldowns or errors.
- **Subagent Workspace-Write Permission Boundary** (`src/runtime/permission-manager.ts`): Normalized path resolution and workspace-write confinement checks for delegated subagent tool operations.

## [0.10.1] - 2026-11-28

### Fixed
- `prepareCall()` again uses model-family defaults (Claude: 200,000 tokens; Gemini: 1,048,576) for automatic multi-account routing and cold starts with a single account or strict routing, without borrowing context windows measured on other accounts. This keeps the context usage button and cache hit rate popover visible in DSH.

## [0.10.0] - 2026-11-28

### Added
- Route individual models or model families to a specific account in the web console. Choose strict routing to require that account, or allow fallback when it is unavailable.
- View per-account request, failure, rate-limit and token counts in the Accounts panel, with 30 days of local usage history.

### Fixed
- New and existing managed accounts now initialize missing installation IDs before starting Antigravity in a read-only sandbox, without overwriting an existing ID or requiring a new login.
- Temporary ACP restore failures keep the original session binding for retry instead of silently starting a new conversation. Prepared calls verify the requested model and reasoning effort against the account that will actually run them.
- Probing or using a strictly routed account no longer replaces the public model menu with that account's shorter list. An ordinary catalog refresh can still update the menu.

## [0.9.0] - 2026-11-27

### Added
- **One-Click `agy` CLI Environment Check & Installer** (`src/runtime/env-setup.ts`, `src/client/env-setup-banner.ts`, `src/runtime/doctor.ts`): Added structured 5-step read-only environment diagnostics and in-panel one-click `agy` installation/upgrade from official Google installer endpoints with optional proxy routing and live hot reload.
- **Console-Managed Multi-Account Store & Direct Google OAuth Login Wizard** (`src/runtime/account-store.ts`, `src/runtime/account-login.ts`, `src/common/account-validation.ts`, `src/client/accounts-panel.ts`): Added `+ Add Account` direct Google OAuth onboarding without pre-filled forms, automatic Google email detection, atomic `0600` persistence to `~/.dsh/agy-acp/accounts.json` with isolated per-account `HOME` directories under `~/.dsh/agy-acp/accounts/<id>`, and full in-panel management (rename, per-account proxy, enable/disable, re-login, and delete).
- **Automatic On-Open Quota Loading with 3-Minute Cache**: Opening the **Accounts & Quotas** tab now lazily fetches quota snapshots in parallel for eligible enabled accounts (`maxAgeMs` TTL deduplication in `SessionPool.refreshAccountQuota`, 60-second failure retry cooldown, and live loading states) while preserving the manual **Refresh Quota** button for on-demand forced updates.

### Fixed
- **Machine Default Account (`default`) Auth Status & Re-Login Lifecycle**: Detected ambient `HOME` / `GEMINI_HOME` / `ANTIGRAVITY_GEMINI_DIR` / `ANTIGRAVITY_APP_DATA_DIR` token paths, persisted non-sensitive `defaultAuthVerifiedAt` in `accounts.json` so desktop OS keyring credentials remain recognized across multi-account coexistence and plugin reloads, handled browser `localhost` callback auto-exit (`exit 0`) in `account-login.ts`, retired idle ACP sessions on re-login, and replaced misleading "Login" labels for keyring-backed default accounts.
- **Multi-Account Default Quota Refresh**: Allowed the machine `default` account to refresh quota alongside managed accounts whenever every other configured account is strictly isolated from the ambient `HOME` and OS keyring.

## [0.8.4] - 2026-11-27

### Security
- **DSH HTTP/SSE Access Enforcement**: Bound `/plugins/agy-acp/*` route registration in `src/index.ts` to DSH's `connection` service (`ctx.inject(['webServer', 'connection'], ...)`) and enforced `connection.requestRejection(req)` (Host/Origin trust fence + browser session cookie authentication) at the entry of every GET, SSE, and POST route in `src/transport/sse.ts`.
- **Strict JSON POST & `no-store` Headers**: Unified `application/json` `Content-Type` enforcement across all 7 `POST` control endpoints (including `/config`, `/sessions/reset`, and `/accounts/cooldown/clear`) and added `Cache-Control: no-store` on all JSON responses.

### Added
- **Plugin Storefront & DSH Metadata Assets**: Added DSH-compliant vector plugin icon (`icon.svg`), storefront PNG icon (`docs/images/icon-256.png`), repository-declared `screenshots.json`, localized DSH plugin metadata (`locale/en.json`, `locale/zh.json`), updated `package.json` description/exports, and bilingual documentation (`README.md` in English + `README.zh.md` in Chinese).

## [0.8.3] - 2026-11-27

### Fixed
- **ACP model catalog updates**: Merge partial `config_option_update`, `session/resume`, and `session/load` results without dropping other models' reasoning efforts, fixed variants, or legacy routes. Only complete snapshots renew the five-minute cache lifetime.
- **Cold model discovery errors**: Report the underlying probe failure as `DISCOVERY_FAILED` when no cached catalog is available. Callers can cancel their wait without interrupting discovery for other requests.

## [0.8.2] - 2026-11-27

### Fixed
- **DSH token usage at mirrored tool boundaries**: Bill only exact per-call transcript usage at tool boundaries; keep live context occupancy visible in session status without counting it as uncached input. Without a transcript, retain fallback usage at prompt completion, but do not report occupancy alone for cancelled prompts.

## [0.8.1] - 2026-11-27

### Fixed
- **DSH mid-turn message delivery**: Continue the current DSH turn when a user or agent message arrives alongside an outstanding tool result, avoiding `ACP session already has an active turn`. Deliver the message through the waiting reverse MCP call or a follow-up prompt on the same ACP session, without replaying completed tools.

## [0.8.0] - 2026-11-27

### Added
- **Native Conversation-Panel Visualization for `agy_acp_tool`**: Registered a keyed DSH `tool.call.toolview` renderer (`mirror-tool-view.ts`, `mirror-tool-model.ts`, `mirror-presentation.ts`) reusing DSH Web's native UI primitives (`DisclosureRow`, `TerminalBlock`, `DiffBlock` + `diffTotals`, `ReadBlock`, `SearchBlock`, `WebBlock`, `Tag`, `TextShimmer`, and native icons). Replaces generic `agy_acp_tool · <runId>` rows for both live calls and previously recorded sessions with readable per-tool rows (Read with clickable file/line links, Edit/Write with inline `+N -M` diff stats, Terminal with cleaned output and exit-code badges, Grep/Glob search, Web search/fetch, `update_steps` checklists, and unwrapped IN/OUT cards).
- **ACP Diff & Command Exit Code Extraction**: Enhanced `mirror-tool.ts` to extract ACP standard `content: [{ type: 'diff', path, oldText, newText }]` changes into bounded `output.diffs` / `presentationMeta.diffs`, and parse exit codes from `Command exited with code N.` command headers.
- **Modular Console UI & MCP Policy Presets**: Refactored the Web Console into modular panels (`sessions-panel.ts`, `accounts-panel.ts`, `config-panel.ts`, `ui-primitives.ts`) with batch all-account egress checks, 3 one-click MCP tool policy presets (`balanced`, `dsh_first`, `minimal`), and unified DSH light/dark scoped styling.

### Changed
- **SSE Throttling & Tool Catalog Caching**: Detached `pool.on('status')` listeners automatically when no SSE clients are connected, throttled status broadcasts, and cached `collectMcpToolCatalog()` by policy key until `tools/change` or policy updates occur.

## [0.7.0] - 2026-11-27

### Added
- **Reverse MCP Tiered Tool Exposure & User Policy Model**: Introduced `mcp-tool-policy.ts` with 7 supplemental capability groups (`memory_core`, `delivery_skills` eager by default; `documents_office`, `goals_teams_workflow`, `memory_admin`, `media_system`, `other_plugins` on-demand by default) and 5 native-replacement groups (`subagents` replaced by DSH by default; `web_search`, `file_ops`, `shell_jobs`, `planning_schedule` native by default), plus per-tool `eager` / `lazy` / `off` overrides and backwards compatibility with `mcpExposeOverlappingTools`.
- **On-Demand Reverse MCP Meta-Tool Gateway (`dsh_discover_tools` / `dsh_call_tool`)**: Keeps eager `tools/list` declarations compact (~22–28 KB, well below `agy acp`'s 64 KiB cap) while preserving 100% full tool descriptions and parameter schemas for eager tools and allowing on-demand schema discovery and policy-enforced delegation (reusing DSH approvals and rejecting `off` or recursive calls) for lazy tools.
- **52 KB Schema Budget Safety Net**: Added `schema-budget.ts` as an automatic fallback fuse that only triggers with a warning if custom eager selections push serialized `tools/list` payloads beyond the safe 52 KB threshold.
- **Dynamic Host Bridge Routing & Live Tool Catalog**: Updated `prompt-builder.ts` to inject dynamic replacement guidance and a compact on-demand group index into `[Host Bridge Guidance]`, and wired `tools/change` tracking to expose live host tool catalogs (`mcpToolCatalog`) and per-tool byte estimates in `StatusSnapshot`.
- **Console UI Tool Policy Panel**: Added `mcp-tool-panel.ts` with a live eager-schema byte budget meter, supplemental vs. native-replacement group controls, searchable per-tool overrides, and a one-click action to apply policy changes to active ACP sessions.

## [0.6.0] - 2026-11-26

### Added
- **Native Reverse MCP Tool Delegation**: Delegated `dsh-tools` reverse MCP calls directly into DSH's native tool execution loop (native tool cards, DSH approvals, dynamic `ops_discover_tools` discovery, and multi-step continuation), with `AcpClient.pauseSessionTimer()` keeping the ACP prompt alive while awaiting long-running tools or human approval.
- **Configurable Auto Review Model & Cross-Provider Routing**: Added `autoReviewProvider`, `autoReviewModel`, and `autoReviewEffort` settings with Console UI controls and `GET /plugins/agy-acp/review-models?provider=...`. Supports forwarding DSH `purpose: 'auto-review'` requests via the `llm/stream` hook to any registered DSH provider/model (bypassing `agy acp` cold starts), or running on a selected Antigravity model with automatic lowest-effort downgrade when unspecified.

### Fixed
- **Generalized Continuation Step-Context Handling**: Replaced the hardcoded step-context allowlist in `detectContinuation` / `collectContinuationToolResults` with `isStepContextUserMessage`, ensuring system-injected step context from tools using `deferContext` never interrupts active reverse-MCP continuations.
- **Strict Reverse MCP Permission Identification**: Expanded `isDshReverseMcpToolCall` to recognize direct and `call_mcp_tool` reverse MCP frames while rejecting shell/edit/delete/move spoofing.

## [0.5.0] - 2026-11-26

### Added
- **Pure Anonymous Google Egress Probing**: Replaced third-party IP probes (`cloudflare.com` / `api.ip.sb`) in `DEFAULT_EGRESS_PROBES` with strictly anonymous, zero-credential Google endpoints (`HEAD https://aistudio.google.com/` + `POST https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist`), ensuring split-tunnel proxies (e.g. Clash Verge) evaluate the exact Google routing policy without leaking credentials or requiring proxy config changes.
- **Native ACP `session/resume` & HTTP Reverse MCP**: Added capability-negotiated `session/resume` (with `session/load` fallback), native loopback HTTP reverse MCP transport (with per-session bearer auth and stdio fallback), and interactive native question delegation.
- **Direct Upstream Quota Reader & Hardened Process Tree Management**: Added direct quota API querying alongside CLI fallback, Linux cgroup/process-group tree termination (`process-tree.ts`), private per-process temporary directory isolation (`session-cleanup.ts`), bounded payload/attachment streaming (`payload-bounds.ts`), and `THIRD-PARTY-NOTICES.md`.
- **Hidden Turn Outcome Inspection**: Added read-only trajectory SQLite step inspection (`turn-outcome.ts`) plus a strict zero-token inline warning fallback (`evaluateInlineWarningFallback`) to classify `FAILED_PRECONDITION (400)`, `RESOURCE_EXHAUSTED (429)`, `TOS_VIOLATION`, and `INVALID_THINKING_SIGNATURE` even under read-only sandboxes (`bwrap --ro-bind / /`).

### Fixed
- **System prompt delivery stability**: Stopped injecting host system instructions via `_meta.antigravity.systemPrompt.append` (which could cause `agy acp` to hang on newer CLI builds) and standardized delivery via `<host_system_instructions>` prompt blocks.
- **`bwrap --tmpfs /tmp` TMPDIR isolation**: Detected private `/tmp` mounts in sandboxed `argv` so `TMPDIR`/`TMP`/`TEMP` stay at `/tmp` instead of pointing to a host-only directory invisible inside the sandbox.
- **Sticky proxy tunnel teardown on Geo 400**: Immediately invalidates the `agy acp` child process (and its pinned Go HTTP/2 connection) upon upstream 400 geo rejection while preserving `SessionIndex` for seamless `session/resume` on the next turn.
- **gRPC status decoding & prompt inactivity watchdog**: Matched canonical gRPC status names ahead of protobuf varint length prefixes, and restricted inactivity timer resets to active model/tool progress frames rather than metadata notifications.

## [0.4.2] - 2026-11-25

### Added
- **Workspace-Write Smart Auto-Allow with Risk Guardrails**: Automatically allows safe sandboxed commands and validated local workspace file operations under `workspace-write`, while continuing to escalate high-risk commands, out-of-bounds targets, and ambiguous inputs to DSH approval.
- **Per-Turn `stderr` Slicing**: `AcpClient` now tracks monotonic stderr offsets (`stderrOffset()` / `readStderrSince()`) so timeout and process-exit diagnostics include only output emitted during the failing request instead of stale warnings from earlier turns.
- **TOS Violation Quarantine Without Failover**: Recognizes `TOS_VIOLATION` / account-suspension errors with strict priority over quota/geo rules, immediately quarantines the affected account across all model families, halts automatic failover to prevent cascading bans, and surfaces quarantine alerts with manual recovery in Console UI and `/agy-acp status`.

### Fixed
- **Wrong cache-hit rate in DSH (0% instead of ~85%)**: Tool-mirror steps reported the whole context as uncached input, and the final step dropped the cache buckets when clamping the run-cumulative ACP usage. Each DSH step now reports the exact usage of the agy model calls behind it, tailed from agy's own per-call `transcript.jsonl` (`PLANNER_RESPONSE` records, under the account's HOME / `ANTIGRAVITY_APP_DATA_DIR`). Several calls in one step keep the latest prompt side (true context occupancy) and sum generation; a step without a new call reports nothing instead of re-billing.
- **Cache double subtraction**: agy's ACP `inputTokens` already excludes cached tokens, so `mapUsage` no longer subtracts the cache buckets from it (which zeroed uncached input and overstated hits in the console totals). Totals are derived when the reported one would make DSH reject the turn.
- **Fallback without a transcript** keeps the previous occupancy-based reporting, but the clamped final sample now scales cache buckets proportionally instead of dropping them.
- **Plugin reload disconnect attribution**: Reports plugin reload/unload explicitly when pool disposal terminates in-flight ACP turns.
- **Loopback reverse MCP immunity & `NO_PROXY` hardening**: Switched `bridge.mjs` to direct `node:http`/`node:https` requests (immune to `HTTP_PROXY`/`ALL_PROXY`/`NODE_USE_ENV_PROXY=1`), and automatically merges `127.0.0.1,localhost,::1` into `NO_PROXY`/`no_proxy` when proxy env vars are passed through account `env`.
- **Non-blocking credential slot release**: Replaced the up-to-2s synchronous busy-wait loop in `CredentialSlotLeaseManager` with an uncontended fast path + async contended retry and lazy non-spinning exit cleanup.

### Changed
- **Removed per-account `proxyUrl` / `hasProxy` config layer**: Simplified account configuration to rely on ambient host proxy/TUN or explicit `accounts[].env`, removing the unused `proxyUrl` field and UI badge.

## [0.4.1] - 2026-11-25

### Fixed
- **Context occupancy never shown in DSH**: The adapter only emitted a `usage` chunk when a whole ACP prompt finished, so tool-mirror steps carried no usage and DSH's token meter had no `pressureTokens`. Tool boundaries now report the live context occupancy, seeded from the session's last known `usage_update.used` since agy emits it only at prompt end.
- **Inflated context pressure**: ACP `session/prompt` usage is cumulative across every internal model call, so its cache-read bucket could exceed the context window. The final usage sample is now clamped to the live context occupancy when it would exceed it.

## [0.4.0] - 2026-11-25

### Added
- **Native ACP `session/load` Continuity (Phase 5)**: Added `AcpClient.sessionLoad` and `0600` atomic `SessionIndex` (`~/.dsh/agy-acp/sessions.json`) with LRU/TTL bounds to natively restore conversation context and server-side Prompt Cache across idle sweeps and restarts, with automatic fallback to `session/new` + 24K digest.
- **Live Protocol Notification Sync (Phase 5)**: Consumed `config_option_update` and `session_info_update` over persistent sessions to synchronize model, reasoning effort, permission mode, and sanitized session titles in real time.
- **Reverse MCP Bridge Hardening & Observability (Phase 5)**: Added per-tool-call timeouts with `AbortSignal` cancellation (`-32001`), concurrency caps (`-32005`), and live `StatusSnapshot.mcpBridge` metrics in the Console UI.
- **Opt-In Quota-Aware Scheduling & Low-Quota Alerts (Phase 6)**: Added `quotaAwareScheduling` runtime setting (persisted in `config.json`), `mapQuotaGroupsToFamilies` mapping into `MultiAccountPool.updateQuota`, and `<=15%` low-quota warning banners on `AccountCard`.
- **Structured `/agy-acp` & `/agy-acp doctor` Diagnostics (Phase 6)**: Upgraded `/agy-acp` status overview and added `/agy-acp doctor` 5-step read-only, sandbox-confined self-check with full credential and IP redaction.

## [0.3.0] - 2026-11-25

### Added
- **Proxy-Consistent Egress Probe & GeoFence Guard (Phase 4)**: Implemented zero-dependency `EgressGuard` supporting HTTP `CONNECT` (Basic Auth), SOCKS5/SOCKS5H (`ATYP=0x03` remote DNS), `NO_PROXY`, and direct/TUN routing aligned with Go `agy`.
- **4-Path Local Circuit Breaker & Multi-Account Geo-Failover**: Guarded main chat (creation & long-lived session reuse), auxiliary prompts, model catalog discovery, and quota refresh against restricted egress regions (`HK`, `CN`, etc.) with zero upstream packets, instant `runtime-400` cache invalidation, `POST /plugins/agy-acp/accounts/egress/check`, and Console UI controls (`geoFenceMode`: `block` / `strict` / `warn` / `off`).

## [0.2.0] - 2026-11-25

### Added
- **Live Tool Mirroring & Full Native Cards (Phase 1)**: Incremental `toolCallId` merging, immediate `in_progress` tool card emission, concurrent tool batching, `terminal`/`diff`/`read`/`search`/`web`/`generic` presentations, `options.system` forwarding, read-only `options.purpose` auxiliary calls, and 24K character-budgeted `<prior_conversation_digest>`.
- **Approval Experience, Symlink Escape Prevention & Crash Recovery (Phase 2)**: Human-readable Chinese approval summaries (removing silent 8KB rejection), `realpathSync` workspace path validation, `sanitizeDiagnosticText` credential redaction, typed ACP errors (`AcpRpcError` / `AcpTimeoutError` / `AcpProcessExitError`), interrupted approval / reasoning exit recovery, and deferred safe permission switches.
- **Atomic Config Persistence & DSH-Themed Console UI (Phase 3)**: Added `0600` atomic `ConfigStore` (`~/.dsh/agy-acp/config.json`) with reset, `POST /plugins/agy-acp/models/refresh` generation isolation, singleton browser SSE `StatusStore`, and DSH `--dsw-alias-*` light/dark theme adaptation.

## [0.1.0] - 2026-11-24

### Added
- Initial persistent `agy acp` JSON-RPC 2.0 provider adapter, DSH session-owned permission confinement, multi-account credential slot leases, account quota observation, and SSE status stream.
