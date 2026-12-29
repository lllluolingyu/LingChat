# Changelog

Notable user-facing LingChat changes are documented here. The project follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.8.4] - 2026-12-29

### Changed

- Upgrade LingCore and LingChat together to 0.8.4. Close older frontends and
  back up the profile before opening session schema v6. Update the desktop
  first for [hybrid Wi-Fi and relay pairing](docs/mobile-security.md).
- Wi-Fi and relay use a hybrid handshake with ML-KEM-768, ML-DSA-65
  and X25519. Existing paired phones enroll through the previously
  trusted desktop key. The private HTTPS proxy keeps its TLS setup.
- Browser launch links use fragments. WebSockets use one-time session tickets
  or authenticated headers. Redirected startup links expire in five minutes.
- Shell prompts show runner and network access. Eligible exact commands can
  be remembered and cleared in the current session. Phone turns and
  background work do not inherit those grants.
- AgentGUI reads accepted LingCore history directly and honors temporary
  profiles, initial tools and skill gates. Deletion distinguishes owned
  history from references. Shared and modified uploads are preserved.
- Phones receive smaller tool and replay frames. The app cleans up temporary
  draft copies. The desktop sidebar shows device count and next expiry.
- External CLI processes inherit a limited environment. Public diagnostics
  omit raw provider and subprocess errors.

### Fixed

- LingChat, AgentGUI and paired phones ask before sharing a saved LingCore
  conversation when its model destination is unknown or has changed.
  Retrying setup or closing the prompt leaves the chat unchanged.
  Update LingCore and LingChat together for this protection.

## [0.8.3] - 2026-12-28

### Added

- [Manage Home](docs/home-service.md) with `lingchat service` on macOS
  and Linux. Enable startup at login, recover from unexpected exits,
  inspect rotating logs and open the local browser with a one-use link.
- [Check Home health](docs/home-service.md#read-the-health-report) in the
  browser, on a paired phone or with `lingchat service status --json`.
  See scheduler freshness, notification failures, relay connectivity,
  database access and default model readiness.
- Managed restarts wait for active browser, phone and terminal turns
  and scheduled deliveries, including pending approvals.

### Changed

- LingChat requires LingCore 0.8.3 or later in the 0.8 series. Existing
  conversations and device grants stay in place when moving a running
  Home to the same account and mobile endpoint.

## [0.8.2] - 2026-12-28

### Added

- LingChat, AgentGUI and the mobile app show which profile models are
  configured. You can
  [recover an unavailable selection](README.md#switch-models-within-a-lingcore-chat)
  before opening a chat.
- [Steer a running LingCore response](README.md#steer-a-running-response)
  with one text instruction. A running tool can finish first. Reconnecting
  restores a queued instruction and Stop returns it to the draft.

### Changed

- LingChat requires LingCore 0.8.2 or later in the 0.8 series for model
  readiness checks and recovery.
- AgentGUI labels the stock Coding profile by its purpose. The active
  provider and reasoning effort appear in the chat's model controls.
  Existing catalog IDs and custom labels stay unchanged.

### Fixed

- If you sign out before editing a message, both browser interfaces keep
  the original conversation and the draft until you can sign in and retry.

## [0.8.1] - 2026-12-27

### Added

- LingChat, AgentGUI and [LingChat Mobile](mobile/README.md#switch-models-and-reasoning-effort)
  can switch models and reasoning effort between turns when the profile
  offers a choice. Each chat remembers its selection.

### Changed

- LingChat now requires LingCore 0.8.1 or later in the 0.8 series.
  Upgrade both packages together for safe message editing.

### Fixed

- If an edit fails to reopen a chat, both browser interfaces keep the
  original conversation and the draft. Retry or cancel the edit without
  reloading the page. AgentGUI also keeps rejected edits out of replay.

## [0.8.0] - 2026-12-24

### Added

- LingChat, AgentGUI and the mobile app confirm when a message is accepted.
  Reconnecting can recover a missed receipt without resending the message.
- The mobile app can upload files and photos, copy replies and fork a
  conversation from a saved reply.

### Changed

- LingChat supports LingCore 0.8.x and retains 0.7.3 as its minimum.
  Close all frontends before [upgrading a shared profile](README.md#install-and-run).
  LingCore 0.8.0 migrates session databases to schema v5.
- Mobile reuses the relay connection across short app switches, preserves
  chat position and refreshes saved conversations in the background.
- The browser and mobile interfaces share updated light and dark themes.
  Mobile adds portrait icons and a persistent conversation drawer.

## [0.7.5] - 2026-12-22

### Changed

- Phone pairing now follows the computer and mobile address across profiles,
  workspaces and model settings. Each profile remembers its last chat.
  Devices using the previous profile-specific pairing need to pair once
  again. Review **Devices** before serving a profile with more powerful tools.
- The mobile app has smaller Today and chat headers, responsive Markdown
  tables and a round button to jump to the latest reply. The same button
  stays round in long browser conversations.

### Added

- With LingCore 0.7.5, LingChat, AgentGUI and the mobile app support
  `/compact` and a dismissible `/status` card with context headroom,
  last-input and session cache hit rates, and compaction history.
  Picking a command marked **Run ↵** runs it immediately.

## [0.7.4] - 2026-12-20

### Added

- A [self-hosted relay](docs/relay.md) connects LingChat Mobile to the
  computer over the internet. Run `lingchat-relay` on a VPS and use
  `--mobile-relay` and `--relay-key-file` at home. **Devices** shows
  registration status and offers pairing when the relay is online.
- LingChat Mobile pairs from **Devices** on the local desktop. Use
  `--mobile-wifi` with the computer's Wi-Fi or Tailscale IPv4 address for
  a direct encrypted connection, or `--mobile-origin` with a private HTTPS proxy.
- LingChat and AgentGUI show unread Home notifications, support marking
  individual items or all items read, and can clear the inbox or quote a
  notification in a draft. The interactive controls use LingCore's new
  inbox API. LingCore 0.7.3 retains the read-only list.

### Changed

- LingChat, AgentGUI and LingChat Mobile now use the
  [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE). See [NOTICE](NOTICE)
  for earlier Apache-2.0 grants and font licenses.
- AgentGUI's **Ask** mode now uses `daily_recall` to read earlier closed
  conversations when the LingCore profile enables it at startup. Support
  for `journal_read` has been removed from this mode.

## [0.7.3] - 2026-12-12

### Fixed

- AgentGUI preserves each slash command's tool limits in foreground and
  background turns, including commands that explicitly allow no tools.
  This requires LingCore 0.7.3 or later in the 0.7 series.

## [0.7.2] - 2026-12-12

### Fixed

- AgentGUI preserves the read-only setting of commands such as `/today`
  when attaching files to foreground and background turns. This requires
  LingCore 0.7.2 or later in the 0.7 series.

## [0.7.1] - 2026-12-12

### Added

- AgentGUI supports [Antigravity CLI](README.md#antigravity-cli) through
  the `agy` backend. It streams replies, thinking and tool results, accepts
  images and approvals, and supports Stop and native session resume.
  The default mode follows Antigravity's permission rules, which may
  already allow workspace edits.
- [Daily home](README.md#daily-home) can run alongside the browser in one
  process with `lingchat --home -p PATH`. The service hosts the local
  console and scheduler and can also run configured Telegram and Lark
  channels. Both frontends show recent local notifications in **Home inbox**.
- **Fork chat** in LingChat and **Start from** in AgentGUI let users
  continue a copy of a LingCore conversation from another client.
  AgentGUI's **Ask** mode reads Daily tasks and journal entries and asks
  for approval before changing memory, tasks or schedules.
- Both frontends support [Sign in with ChatGPT through LingCore](README.md#sign-in-with-chatgpt-through-lingcore)
  with `openai-siwc` profiles. AgentGUI checks the selected account and
  plan-use consent locally.

### Changed

- New and unmodified default AgentGUI catalogs include **Antigravity
  default** and **LingCore · Daily**. Customized catalogs keep their own
  entries. The Codex adapter's compatibility tests now use the 0.172.0
  app-server schema.
- LingCore worker roles inherit the tool permissions active in AgentGUI.
  A workspace override applies to the conversation. Scheduled commands
  and file watches continue to use the home workspace.
- Requires LingCore 0.7.1 or later in the 0.7 series for `Agent.context` and
  `SessionBusyError`. Rename the top-level `memory:` section of existing
  profiles to `context:` and role limits to `context_window:`.

### Fixed

- A busy-session notice appears in the selected thread. Starting
  `lingchat --home` reports when another process already owns the service.
  Both inboxes report when the Daily database is unavailable.

## [0.7.0] - 2026-11-15

### Added

- Live workflow progress and separate delegated-worker usage in LingChat and
  AgentGUI, including usage replay from persisted turn statistics.
- An authenticated needs-person panel for superagent questions and per-ticket
  tool approvals, with the operator identity bound by profile configuration.
- Background worker confirmations through the existing browser approval flow.

### Changed

- Requires LingCore 0.7.x (`lingcore>=0.7.0,<0.8.0`) for workflow and superagent
  events, run journals, and approval APIs.

## [0.6.1] - 2026-11-10

### Changed

- Requires LingCore 0.6.1 or a later 0.6.x (`lingcore>=0.6.1,<0.7.0`) for
  usage-purpose labels in live events and persisted turn statistics.

### Fixed

- LingChat and AgentGUI retain output-rewrite usage labels through live updates,
  reconnects, and transcript replay. Rewrite requests count toward token totals
  without replacing the main model's context gauge.
- Malformed WebSocket JSON reports an error without closing the connection.

## [0.6.0] - 2026-11-01

### Changed

- Requires LingCore 0.6.x (`lingcore>=0.6.0,<0.7.0`), with native Responses
  support and cross-process session ownership. Close existing frontends before
  upgrading the session database to schema v3.

## [0.5.1] - 2026-10-26

### Added

- Both frontends retain server-owned sessions across tab closure, reloads and
  conversation switches. Reconnecting restores partial output, running tools
  and pending approvals before live events resume. Shutdown interrupts sessions
  and closes their background processes.
- LingCore monitor output can start background turns while no tab is open.
  AgentGUI also consumes Claude Code's native monitor events continuously,
  keeping injected input distinct from human messages and retaining approvals,
  Stop, usage accounting and replay.

### Changed

- Requires LingCore 0.5.1 or a later 0.5.x (`lingcore>=0.5.1,<0.6.0`), which
  includes the background-session APIs missing from 0.5.0.
- CI lints and format-checks both Python packages, runs both browser UIs through
  Chromium using a pinned optional dependency group, and checks installed wheel
  assets outside the source tree. A separate job tests wheels built from the
  exact minimum LingCore release tag in a fresh environment.
- AgentGUI's `ask` mode on LingCore keeps `calendar_list`, which only reads the
  profile's calendar; adding and removing events stays limited to `edit` mode.

### Fixed

- Guarded incomplete replies and their diagnostics survive transcript replay
  in both frontends.
- AgentGUI rebuilds failed Claude clients from saved native sessions on
  reconnect, including after an interrupted command fails to settle.
- AgentGUI's `ask` mode on LingCore keeps web search again. Its read-only tool
  list named `web_search`, but LingCore's tool is `search_web`, so the mode
  silently dropped it.
- LingCore's `search_web` calls render as web tool cards instead of "other".

## [0.5.0] - 2026-10-19

### Changed

- LingChat and AgentGUI require LingCore 0.5.0 or a later 0.5.x
  (`lingcore>=0.5.0,<0.6.0`). With LingCore 0.5's daily profile, the
  transcript keeps showing only what the user typed: the clock line the
  `clock` plugin adds to each message reaches the model, not the page, and an
  edited message gets a fresh one when it is regenerated.

## [0.4.2] - 2026-10-19

### Added

- A session line under the composer in both frontends replaces the keyboard
  hint: turns, tool steps, output throughput, total tokens, cache-hit rate, and
  context use when the backend reports it.
- Each reply shows its token usage and finish time beside its actions.
- `usage` frames state their `scope` and whether cached tokens are inside
  `input` (`cache_in_input`); each turn also sends a `timing` frame.
- Per-turn usage and timing come from LingCore's own `turn_stats` session
  events, so they survive reloads, Stop, Edit and Fork. LingChat replays them
  through the session `events`.

### Changed

- LingChat and AgentGUI require LingCore 0.4.2 or a later 0.4.x
  (`lingcore>=0.4.2,<0.5.0`), so every session stores its per-turn usage and
  timing. The import shims for older cores are removed.

## [0.4.1] - 2026-10-19

### Added

- JavaScript behavior tests for shared browser modules, run in CI without npm
  dependencies, and optional Chromium checks for both frontends.

### Changed

- Both frontends share packaged modules for Markdown, slash commands,
  attachments, notes, and transcript view preservation, with no build step.
- Streaming replies render settled Markdown blocks once, preserving selections
  and copy controls in earlier blocks as the reply grows.
- Approval prompts use native modal dialogs with focus containment and a safe
  default. Escape denies the current queued request. Session selection, rename,
  and delete controls support keyboard navigation and accessible labels.
- Both servers set a strict content security policy, prevent MIME sniffing and
  referrer disclosure, and disable response caching. Theme and language setup
  runs from external scripts before first paint.
- LingCore's `process_start` confirmations use command framing in both frontends
  without offering a session allowlist option.

### Fixed

- Transcript reloads preserve scroll position and expanded tool and thinking
  blocks. Session switches invalidate pending history requests.
- Overlapping attachment reads enforce file count and total size limits, block
  sending until reads finish, and discard stale reads after session changes.
  Extension-based MIME detection also drives backend capability checks, and
  AgentGUI attachment errors and removal hints are translated.
- Markdown links retain URLs containing emphasis or code punctuation.
- Editing preserves message whitespace and ignores keyboard shortcuts during
  IME composition. Enter sends a fully typed slash command while partial
  commands still insert the selected suggestion.
- AgentGUI's model picker shows only available backend groups and handles
  backend names without a translation.
- FastAPI's generated Swagger, ReDoc, and OAuth redirect pages are exempt from
  the browser UI's content security policy so their scripts can run.

## [0.4.0] - 2026-10-10

### Added

- Plugin notices from LingCore 0.4 hooks render in both browser UIs as their
  own note: the plugin's name as a tag, what it did (denied a tool call, asked
  for approval, adjusted a tool result, added context to the message — in
  AgentGUI, translated), and the plugin's own reason verbatim. The hook and
  action stay available as a tooltip, and a failing hook takes the warning
  colour. A blocked message shows only LingCore's error, which already names
  the plugin and its reason. AgentGUI stores notices with their turn; the
  legacy UI re-adds them after its post-turn transcript reload, since LingCore
  keeps them out of session history.
- A slash-command menu above the composer. The `hello` frame carries the
  runtime's command catalog (profile and plugin commands), and typing `/` lists
  matching commands with their argument hint and description. Matching is
  case-insensitive; ↑/↓ choose, Tab or Enter insert, Esc closes, and the input
  keeps focus throughout. Expansion stays server-side, so the transcript and
  Edit keep the command as typed.

### Changed

- LingChat now requires LingCore 0.4.x (`lingcore>=0.4.0,<0.5.0`).
- Both servers close the Agent they replace (Edit, session switch) and the one
  they hold on disconnect through `Agent.aclose()`, so plugin hooks shut down
  and the bundled browser plugin's Chromium exits with the conversation. Stop
  delivers pending plugin notices and already-billed usage before the
  cancellation.
- Messages are sent as typed rather than trimmed, so a command's arguments
  reach its template verbatim; a whitespace-only message is still refused.

### Fixed

- AgentGUI stores a plugin notice raised mid-turn once. Reconciling the turn
  used to keep it in place and append it again to the last turn, so it showed
  twice after a reload.
- The composer's text area no longer draws a second focus ring inside the
  composer's own.

## [0.3.1] - 2026-10-08

### Added

- LingCore's `todo_write` checklist renders in both browser UIs as an inline
  card: a `todos` frame live, and `todos` replay events (from `todo_state`
  session events) in transcript history. AgentGUI's history rebuild maps the
  event to the same frame instead of a raw notice. The card title is
  translated (`todo.title`, `todo.cleared`) and item text is inserted as text,
  never markup. `todo_write` stays available in AgentGUI's `ask` mode, since it
  only rewrites the agent's own in-memory checklist.

### Changed

- A confirmation that is not one of the turn's `run_shell` commands gets a
  plain "Approve action?" modal instead of the shell one: no runner line, no
  session allowlist, and the subtitle no longer claims the agent wants to
  execute it in the workspace. Covers LingCore's `fetch_url` asking before a
  local/non-public target, a skill activation, and an external agent's write
  mode. The `confirm` frame carries `kind` (`shell` or `action`) and only
  shell prompts carry `runner`; a client that predates the field defaults to
  the shell presentation it already had.
- Both servers still start against LingCore 0.3.0, the declared minimum. The
  todo imports go through a small `_compat` shim, and without `todo_write` in
  the core no checklist is rendered.

## [0.3.0] - 2026-09-29

### Added

- An interface language for the AgentGUI browser UI, in Chinese and English,
  switched from a toggle beside the theme one and remembered per browser
  (`agentgui/web/js/i18n.js`). Static markup carries `data-i18n` attributes and
  the rest calls `t()`; `<html lang>` is applied before first paint because it
  selects the CJK face the font stacks fall through to. Changing language
  repaints the open page, transcript included. The legacy `lingchat` UI is
  unchanged and stays English.
- A per-backend mark (`agentgui/web/js/marks.js`): GPT-series models — every
  Codex entry, and any LingCore profile named for one — get a six-lobe blossom
  instead of the radiating asterisk, on the reply avatar, the empty state, the
  sidebar badge and beside the model picker. The glyph is built from three
  rotated stadium loops rather than traced, so it stays legible at the 15px the
  avatar renders.
- A single `usage` frame shape across all three backends (`agentgui/usage.py`),
  carrying per-model token counts plus `scope`/`cumulative` so a consumer can
  price spend without guessing each agent's counter semantics. Codex now also
  reports its served model and cache-write/reasoning tokens, Claude reports
  subagent-inclusive per-model totals, and LingCore reports provider usage from
  its new `UsageReported` event (including requests billed before a Stop).
- Migrated the multi-backend Agent-Chat-GUI implementation into this checkout
  as the additive `agentgui` package and CLI. The existing `lingchat` command
  remains available during evaluation.
- Arbitrary image, PDF, text, and binary browser attachments, with limits
  sourced from LingCore and support for up to eight files per message.
- Per-connection shell token-prefix allowlisting from eligible confirmation
  prompts, without persisting or sharing approvals between browser sessions.
- Authenticated, forced-download access to stored attachment bytes.

### Changed

- **AgentGUI session autonomy has two levels, `ask` and `edit`**, defined the
  same way for every backend. `ask` reads freely and raises an approval for
  every write or command; `edit` writes the workspace silently and still asks
  before leaving it (Codex moves from `approvalPolicy: never` to `on-request`).
  Stored `read-only` sessions become `ask` and `auto-edit` sessions become
  `edit` when the store opens. On LingCore, `ask` is a tool ceiling with
  `run_shell` as the approvable way to act, and clears the profile's
  `skill_gated_tools`.
- **AgentGUI now opens in Chinese.** English remains one click away in the
  sidebar foot, and the choice persists per browser. Only the interface is
  translated: model labels, backend names, workspace paths and agent output are
  left exactly as their source gives them.
- Both browser UIs are restyled onto a warm paper-and-clay palette with a
  typographic split — Inter for the interface, Source Serif 4 for agent replies,
  JetBrains Mono for code. The three variable fonts are self-hosted under
  `web/fonts/` (SIL OFL 1.1, Latin subsets; other scripts fall through to system
  faces), so the UI still needs no network access and no build step.
- Page backgrounds are flat colour, and the panels no longer glow: gradient
  washes, coloured bloom shadows, inset sheens and hover lifts are gone, and
  depth is stated with a hairline plus one of two short shadows. Backdrop blur
  is kept only where something actually passes behind a panel — the approval
  card, the scroll-to-latest button and a consumer-injected overlay — since over
  a flat background a blurred translucent fill resolves to the same solid colour
  at the cost of a compositing pass.
- The whole stylesheet is now ordered by one emphasis ladder, documented at the
  top of the file: **main content ≈ input box > code / notes > top bar > tool
  calls > background**. In practice the top bar became a flush hairlined strip
  instead of a floating card, tool calls became hairline rows that only take a
  fill once opened, and code steps *away* from the page in whichever direction
  the page itself goes — dark on the dark canvas, light grey on the ivory one.
- Design tokens changed with it. Added `--serif`, `--surface-input`,
  `--surface-overlay`, `--code-edge` and `--bubble-user`; removed
  `--accent-glow`, `--brand-grad`, `--user-grad`, `--glass-highlight`,
  `--glass-border`, `--glass-border-strong` (use `--border`/`--border-strong`),
  `--glass-shadow-soft`, `--glass-blur-strong`, `--shadow-1`, `--shadow-2`,
  `--surface` and `--surface-floating`. Both themes are still driven entirely
  from these, so a consumer that only references tokens picks the new look up
  untouched.
- Requires `lingcore>=0.3.0,<0.4.0`: usage reporting depends on LingCore
  0.3's `UsageReported` event, `Agent.drain_usage()`, and `lingcore.usage`.
- Claude Code support is available through the optional `lingchat[claude]`
  extra; LingCore and Codex remain available from the base installation.
- CI tests against LingCore `main` instead of the 0.2.0 release commit, and now
  enforces Ruff lint/format plus package-wide mypy checks.
- Transcript responses omit non-image base64 payloads and expose bounded size
  and download metadata instead.
- Startup, confirmation, and security documentation now identify the selected
  host, Bubblewrap, or OCI shell runner.

### Fixed

- AgentGUI's Claude sessions raise an approval for WebSearch, WebFetch, writes
  and commands again. The custom transport never passed
  `--permission-prompt-tool stdio`, so the CLI denied them itself without asking.
- The model picker's option list is legible under the dark theme; options had
  inherited a near-transparent fill and rendered pale behind light text.
- Browser connections deep-copy nested tool options so a session allowlist can
  never leak into another connection through the shared profile.

## [0.2.0] - 2026-07-20

### Added

- Stop support with explicit cancellation lifecycle frames, rejection of
  concurrent submissions, and immediate reuse after a cancelled turn.
- Editing and regeneration from stored user messages while retaining original
  attachments, plus atomic conversation-prefix forks and branch provenance.
- Replay of LingCore's durable compaction and dynamic-skill events, including
  monotonic event cursors for incremental consumers.
- Stable message sequence identifiers in transcript responses and browser
  controls for editing or forking valid branch boundaries.

### Changed

- Requires LingCore 0.2.x and uses its schema-v2 session, cancellation, replay,
  fork, and original-input APIs.
- Updated the pinned web stack to FastAPI 0.139.2 and Uvicorn 0.51.0.
- Session switching, reconnect, and transcript rendering now preserve derived
  runtime events alongside canonical messages.

### Fixed

- Outbound WebSocket failures now close an abandoned Agent stream
  deterministically instead of attempting cancellation finalization from the
  still-running driver task.
- An immediate Stop that lands before `Agent.run()` acquires its checkpoint is
  treated as a successful cancellation instead of raising an internal error.
- Disconnect cleanup cancels and awaits the active turn before releasing the
  per-process session attachment lease.
- Confirmation responses now fail closed: only literal JSON `true` approves a
  gated command, and malformed protocol messages cannot crash the reader loop.
- Switching sessions while the old WebSocket is still connecting now closes
  that socket instead of leaving a stale connection holding the prior session.
- Invalid profile/configuration startup errors now return exit status 2 with a
  concise diagnostic instead of a traceback.

### Compatibility

- Requires Python 3.11 or newer and `lingcore>=0.2.0,<0.3.0`.
- The CLI still requires an explicit profile. LingCore wheels do not contain
  the repository's writable example profiles; point `--profile` at an external
  profile directory or a LingCore source checkout.
- Disconnecting cancels the in-flight turn. Completed-state replay is durable,
  but detached execution across browser disconnects is not implemented.

## [0.1.0] - 2026-07-14

- The first commit declaring version 0.1.0 added a per-launch token for
  WebSocket and REST access. Binding outside loopback requires
  `--allow-remote`.
- By this untagged preview, the browser supported multimodal attachments
  and a sidebar for resuming, renaming and deleting profile sessions.

## [0.0.1] - 2026-06-09

- The initial untagged browser frontend streamed LingCore responses over
  WebSocket and prompted for tool confirmation.

[Unreleased]: https://github.com/lllluolingyu/LingChat/compare/v0.8.4...HEAD
[0.8.4]: https://github.com/lllluolingyu/LingChat/compare/v0.8.3...v0.8.4
[0.8.3]: https://github.com/lllluolingyu/LingChat/compare/v0.8.2...v0.8.3
[0.8.2]: https://github.com/lllluolingyu/LingChat/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/lllluolingyu/LingChat/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/lllluolingyu/LingChat/compare/v0.7.5...v0.8.0
[0.7.5]: https://github.com/lllluolingyu/LingChat/compare/v0.7.4...v0.7.5
[0.7.4]: https://github.com/lllluolingyu/LingChat/compare/v0.7.3...v0.7.4
[0.7.3]: https://github.com/lllluolingyu/LingChat/compare/v0.7.2...v0.7.3
[0.7.2]: https://github.com/lllluolingyu/LingChat/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/lllluolingyu/LingChat/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/lllluolingyu/LingChat/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/lllluolingyu/LingChat/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/lllluolingyu/LingChat/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/lllluolingyu/LingChat/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/lllluolingyu/LingChat/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/lllluolingyu/LingChat/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/lllluolingyu/LingChat/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/lllluolingyu/LingChat/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/lllluolingyu/LingChat/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/lllluolingyu/LingChat/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/lllluolingyu/LingChat/releases/tag/v0.2.0
[0.1.0]: https://github.com/lllluolingyu/LingChat/commit/0bc8a75b64b1b84a2510198f1df50fc6331afdba
[0.0.1]: https://github.com/lllluolingyu/LingChat/commit/a3792951120c99a6b53a3d1676979aa09c5e309f
