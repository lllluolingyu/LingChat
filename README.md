# LingChat

A browser front-end for [LingCore](https://github.com/lllluolingyu/LingCore) agents.

Start with [installation](#install-and-run), then
[choose a profile and its starting model](#choose-a-lingcore-profile).

LingChat is a **separate front-end project**: it imports `lingcore` as a library
and bridges the agent's `AgentEvent` stream — and its shell-confirmation
round-trip — over a WebSocket. The core stays frontend-agnostic; this lives
entirely outside the `lingcore` package (LingCore invariant 3).

```
LingChat/
  lingchat/server.py    # FastAPI app + WebSocket bridge + server-owned sessions
  lingchat/__main__.py  # `python -m lingchat` / `lingchat` entry point
  web/                  # vanilla HTML/CSS/JS single page (no build step)
  web/fonts/            # self-hosted variable fonts (SIL OFL 1.1, Latin subsets)
  tests/                # bridge tests via Starlette TestClient + a scripted fake LLM
```

Both browser UIs load their colors from [theme.css](lingchat/shared/theme.css).
The dark theme uses a twilight blue background and the light theme uses warm
ivory. Periwinkle highlights actions and selections, while rose tones set user
messages apart. [LingChat Mobile](mobile/README.md) shares the light palette.
Interface text is set in Inter, agent replies in Source Serif 4, and code in
JetBrains Mono. The three variable fonts are served
from `web/fonts/` (and `agentgui/web/fonts/`), so nothing is fetched from a font
CDN at runtime. Scripts outside the Latin subsets — CJK in particular — fall
through to the system faces named in `--sans`, `--serif`, and `--mono`.

The AgentGUI interface ships in Chinese and English, **Chinese by default**.
The language is a per-browser choice stored beside the theme and switched from
the toggle in the sidebar foot; the string table lives in
`agentgui/web/js/i18n.js`, keyed with every language beside each string so a
missing translation shows up in review. Static markup is translated through
`data-i18n` attributes and everything else through `t()`. `<html lang>` is set
before first paint, because it decides which CJK face the font stacks fall
through to. The legacy `lingchat` UI is English only.

LingChat uses the app portrait for its favicon, sidebar and replies. Each
AgentGUI backend carries its own mark (`agentgui/web/js/marks.js`), a radiating
asterisk by default, and a six-lobe blossom for GPT-series models — every Codex
entry, plus any LingCore profile whose name says it fronts one. The mark appears
on the reply avatar, the empty state, the sidebar badge, and beside the model
picker, so a GPT model is identifiable before the conversation exists.

Emphasis is deliberate and ordered, loudest first: **main content ≈ input box >
code / notes > top bar > tool calls > background**. Depth is a hairline and one
of two short shadows, never a glow, and translucent blurred panels are reserved
for the few surfaces that genuinely float over the transcript. The ladder is
documented at the top of `agentgui/web/style.css`; read it before giving a
component a fill, a border or a shadow it does not already have.

## Choose a LingCore profile

The LingCore profile on the computer controls the tools, model choices
and credentials. Supply `DEEPSEEK_API_KEY` for Daily's default `openai` choice, or
[sign in with ChatGPT](#sign-in-with-chatgpt-through-lingcore) and set
`LINGCORE_DAILY_BACKEND=openai-siwc`. Put settings in the private `.env`
beside the selected profile's `config.yaml` or export them in the server
environment. A bare name in a copied `.env.example` preserves a shell export.
Keep credentials on the computer.

In a checkout, run these commands from `LingCore/LingChat`. For an
installed package, use the path printed by `lingcore profile init` and
omit `uv run`.

```sh
uv run lingcore doctor -p ../profiles/daily
uv run lingchat -p ../profiles/daily
```

Run `uv run lingcore doctor -p ../profiles/daily --all-models` to check
every alias. Plain `doctor` checks the starting model. The extra checks
may fail for optional providers you haven't configured. Neither command
contacts a model provider.

The current [LingCore templates](https://github.com/lllluolingyu/LingCore/blob/main/docs/model-selection.md#choose-a-starting-model)
also include Coding, Frontend, Teaching and Emotional support. Each of
these starts with `gpt` and offers `deepseek`. Team runs as a separate
ticket service. The v0.8.1 templates for Frontend, Teaching and Team
still have a single model. Check the aliases reported by `doctor` and
[update an existing profile](https://github.com/lllluolingyu/LingCore/blob/main/docs/profiles.md#update-a-profile-copy)
if needed.

For example, to check a web project using Frontend and its browser tools,
install Playwright in the same environment as the server.

```sh
uv sync --group browser
uv run --group browser playwright install chromium
uv run --group browser lingcore doctor -p ../profiles/frontend
uv run --group browser lingchat -p ../profiles/frontend -w /path/to/web-app
```

For DeepSeek, set `LINGCORE_FRONTEND_BACKEND=deepseek` and supply
`DEEPSEEK_API_KEY` for Frontend. Review the
[sandbox and browser setup](https://github.com/lllluolingyu/LingCore/blob/main/docs/frontend.md)
before serving a workspace.

## Daily home

To keep Daily running after closing the terminal, use the
[Home service manager](docs/home-service.md) on macOS or Linux. In a
LingChat checkout, run these commands after configuring Daily. Include
your existing mobile flags on the install command to keep phone access.

```sh
uv run lingchat service install -p ../profiles/daily
uv run lingchat service status
uv run lingchat service open
```

Use **Home health** in the browser sidebar or **Device → Home health**
on a paired phone to check scheduler freshness, delivery issues, storage,
model setup and the mobile relay. To move an existing foreground process,
[stage the configuration first](docs/home-service.md#move-a-running-home).

After [configuring Daily](#choose-a-lingcore-profile), run
`uv run lingchat --home -p ../profiles/daily` to host
the browser, CLI socket and scheduler together. The printed URL opens the
authenticated owner's browser end. A terminal can join the same service with
`lingcore home chat -p ../profiles/daily`. Supply `--lark-config PATH` or
`--telegram-config PATH` to include configured chat channels. Install the
corresponding `lingcore[lark]` or `lingcore[telegram]` extra in LingChat's
Python environment. If another
process already runs home, start LingChat without `--home` to use the shared
profile alongside it. One process holds the scheduler lock.

**Home inbox** in the sidebar shows the latest 100 delivered local
notifications for authenticated users. The session socket updates the
unread count even while the panel is closed. Mark one or all read, clear
the visible inbox, or use **Follow up** to append a quoted copy to your
draft for review. These controls require the matching LingCore Daily
schema 2 release. Open a session held by another end
and choose **Fork chat** to continue its history in the browser.

In AgentGUI, select **LingCore · Daily** in **New chat**. Its default catalog
path is `~/LingCore/profiles/daily`. For another installation path, set the
entry's `profile` in `~/.config/agentgui/models.toml`. **Start from** can copy
a conversation from the profile, including sessions created in the CLI or a
linked chat. The suggested workspace is the home's workspace. Choosing
another directory changes file tools for that conversation. Scheduled file
watches and commands still use the home workspace shown at approval.

In **Ask** mode, the LingCore adapter reads the task list and earlier closed sessions and asks
for each memory, task or schedule change. Worker roles offered by the selected
profile inherit the GUI's active tool permissions. AgentGUI uses the scheduler
running in LingChat or `lingcore home serve`.

## Mobile remote for iOS and Android

The [Expo app and pairing guide](mobile/README.md) cover Today, chat,
reminders and the Home inbox. Remote access is off by default. On the same
Wi-Fi or Tailscale network, add `--mobile-wifi 192.168.1.20` using the
computer's private IPv4 address. This starts a separate encrypted mobile
listener on port 8765. For a private HTTPS proxy, use `--mobile-origin`
and forward only `/api/mobile/v1/*`.

**Away from home** you can [run the built-in relay on a public VPS](docs/relay.md)
with a public IPv4 address or a domain. The phone and computer both connect
outbound. Use `--mobile-relay` with `--relay-key-file` on the computer.
Keep the desktop listener on loopback. In the local
browser, choose **Devices → Pair a phone**, then compare the six digits
before approving. Each phone has its own revocable connection.

## Multi-backend AgentGUI

This repository also contains `agentgui`, a local GUI for Claude Code, Codex,
Google Antigravity CLI (`agy`), and LingCore. Each conversation uses one
backend. Transcripts, approvals, and tool results share the same interface.
The backend tells the GUI which attachment, editing, and fork controls to show.

Run the new GUI from this checkout with:

```bash
uv sync
uv run agentgui
```

The command prints a private loopback link. The AgentGUI catalog is loaded from
`~/.config/agentgui/models.toml` and creates a default catalog on first run.
Codex uses its installed CLI login and LingCore entries use the profiles named
in the catalog. Claude Code support is optional; install `lingchat[claude]` to
enable it. The multi-backend implementation lives under `agentgui/`, its
browser assets under `agentgui/web/`, and its adapter tests under
`tests/test_agentgui_*.py` and `tests/agentgui_fakes/`.

The stock LingCore entries point to Coding, Daily and Emotional support
under `~/LingCore/profiles`. For another location, edit the corresponding
`profile` paths. To add Teaching, configure
[Canvas](https://github.com/lllluolingyu/LingCore/blob/main/docs/skills.md#canvas-and-the-teaching-profile)
and append a profile entry to `models.toml`.

```toml
[[model]]
id = "lingcore-teaching"
backend = "lingcore"
profile = "~/LingCore/profiles/teaching"
label = "LingCore · Teaching"
```

### History and permissions

AgentGUI keeps a pending LingCore message in the live connection until
LingCore accepts it. For new saved chats it derives the title from the
accepted message and reads the transcript and attachments from the
profile store. The GUI saves a reference, display metadata and turn
status. Profiles with history disabled use memory for the GUI transcript
and title. If the private GUI database cannot open, the GUI shows a
temporary-history notice and uses bounded memory. Native backend history,
workspace files and older GUI records have their own lifetimes.

The delete dialog distinguishes a LingCore chat created here from a
reference to another backend or an older chat. Removing a reference keeps
the original. Deleting a verified GUI-owned LingCore chat also removes
its native history and eligible managed uploads. Active leases prevent
deletion. Neither action recalls data sent to a provider.

**Ask** keeps the profile's initial tools and skill gates. In **Edit**, the
dialog offers a session choice only for an eligible action. For LingCore,
the choice covers one exact command in its displayed execution environment.
Claude grants match the same tool and inputs. Codex controls the scope of
its own session option. Child processes receive a limited environment
with the selected CLI's supported login and platform settings.

### Switch models within a LingCore chat

Both browser UIs and [LingChat Mobile](mobile/README.md#switch-models-and-reasoning-effort)
show a model selector above the composer for profiles with multiple
`llm.options`. A second selector shows the current model's available
reasoning levels. Wait for a turn to finish or stop it
before switching. A change of model alias requires confirmation because
the next request can send retained messages, tool results, attachments and
profile memory to another provider. Each saved chat remembers its model
and the last effort used for each model. A separate chat starts with
`llm.select`.

**If you see Confirm where to send this chat**, the previous model
destination is unknown or has changed. This can happen the first time
you reopen an older chat, even if the profile has only one model.
Review the model and provider shown in the prompt. A custom endpoint
has a generic label to keep private URLs and account identifiers out of
the dialog. Check its configuration on the computer before approving.
The browser and paired phone wait for your decision. **Try again** checks
the configuration without granting permission. Closing the chat leaves
its saved history and selection unchanged.

**If a chat opens on Set up a model**, review the listed choices. For
example, Daily's `openai` alias normally points to `deepseek-flash`.
Check the model ID before confirming. A configured choice has passed local
checks. The service can still deny a request or be offline. To keep the
original choice, sign in on the computer and click **Try again**. Restart
the server after editing `.env` or YAML. Set up credentials only on the
computer. Cancelling the switch leaves saved history and settings intact.

The AgentGUI catalog points to a profile. Its `config.yaml` supplies the
choices for the conversation. A custom profile can offer the two bundled
models with this block.

```yaml
llm:
  select: ${MY_CHAT_BACKEND:-gpt}
  options:
    gpt: {ref: builtin/chatgpt}
    deepseek: {ref: builtin/deepseek}
```

To reuse a custom endpoint, see
[shared model files](https://github.com/lllluolingyu/LingCore/blob/main/docs/model-selection.md#define-one-model-for-multiple-profiles).
Check the configuration with `lingcore doctor -p path/to/profile` and
restart the server after changing profile settings.

To run the emotional support profile, use
`uv run lingchat -p ../profiles/psycho` or choose **LingCore · Emotional support**
in the stock AgentGUI catalog. Use the same profile directory across
frontends to share approved memory. For a custom catalog add the following
entry, adjusting the path as needed.

```toml
[[model]]
id = "lingcore-psycho"
backend = "lingcore"
profile = "~/LingCore/profiles/psycho"
label = "LingCore · Emotional support"
```

### Sign in with ChatGPT through LingCore

Connect the account with LingCore, then list the model slugs enabled for that
account:

```bash
lingcore siwc login
lingcore siwc models
```

Set `LINGCORE_SIWC_MODEL` in the profile's private `.env` if you need
a different slug. For Daily, select ChatGPT as follows.

```dotenv
LINGCORE_DAILY_BACKEND=openai-siwc
```

Keep the profile's model options intact so you can switch between turns.
Run `lingcore doctor -p /path/to/profile` under the same user account as
LingChat. In a checkout prefix these commands with `uv run`.

AgentGUI's installation checks inspect the saved SIWC account and plan-use
permission locally. They do not refresh tokens or send credentials to the
browser UI.

The local compatibility check for this checkout streamed a reply with Codex CLI
0.172.0, Claude Code 2.1.332 (Claude Agent SDK 0.2.159), and Antigravity CLI
1.5.17. The Codex adapter tests validate its requests and approval responses
against schemas generated by Codex 0.172.0.

### Antigravity CLI

Sign in once with `agy acp --login`, then select **Antigravity default** in
**New chat**. AgentGUI launches `agy acp --sandbox` in the selected workspace
and resumes the native conversation when you reopen it. It supports streamed
text and thinking, image input, tool results, approval prompts, and Stop.
The default mode follows your Antigravity permission rules, which can allow
workspace writes without a GUI prompt. **Edit the workspace** selects
Antigravity's `accept-edits` mode. [Antigravity ACP guide](https://antigravity.google/docs/ide/extensions/acp)

New and unmodified default catalogs include Antigravity. To add it to a
custom `models.toml`, use the following entry. Set the optional `native`
field to a model ID available to your account to select a specific model.

```toml
[[model]]
id = "agy"
backend = "agy"
label = "Antigravity default"
```

### Usage reporting

Every backend emits one `usage` frame shape. The flat `input`/`output`/`cached`/
`cost_usd`/`context_pct` fields drive the browser chip; `models` carries
per-model token counts for a consumer that prices spend itself. `scope` says
what the flat counters cover (`request`, `turn`, or `conversation`) and
`cumulative` says whether `models` counters are session running totals —
Claude and Codex report totals a biller must diff, LingCore reports one
request, and Antigravity reports one turn. Codex includes `cached` and
`cache_write` in `input`. Claude and Antigravity report them separately.
All three include `reasoning` in `output`. The flat counters state their convention in
`cache_in_input` (Claude's flat `cached`/`cache_write` are prompt tokens beside
`input`). `cost_usd` is the agent's own estimate and is never authoritative for
billing.

Each turn also reports one `timing` frame (`started_at`, `ended_at`,
`elapsed_ms`, `model_ms`), where `model_ms` is wall time with no tool running
and no approval open. LingCore measures its own turns (`TurnStatsReported`,
just before the outcome) and keeps them as `turn_stats` session events on the
turn's user message, so Stop, Edit and Fork handle them like other turn state;
for Claude, Codex, and Antigravity, AgentGUI times the turn itself. The browser
shows each reply's tokens and finish time beside its actions, and a session line under the
composer with turns, tool steps, throughput (output tokens over `model_ms`),
total tokens, cache-hit rate, and context use when the backend reports it.
LingChat shows the same: its `usage` messages carry `scope: "request"` and
`cache_in_input: true`, live `TurnStatsReported` becomes `timing`, and stored
stats replay as `turn_stats` entries in `GET /api/sessions/{id}` `events`. Both
UIs share the accounting and rendering (`lingchat/shared/usage.js`,
`usage-view.js`).

## Install and run

LingChat 0.8.4 requires Python 3.11 or newer and `lingcore>=0.8.4,<0.9.0`.
Install the two release wheels together in a Python virtual environment.
The [LingCore release](https://github.com/lllluolingyu/LingCore/releases/tag/v0.8.4)
and [LingChat release](https://github.com/lllluolingyu/LingChat/releases/tag/v0.8.4)
each include a `SHA256SUMS` file for their downloads.

Close all frontends, back up the profile and upgrade them together.
LingCore 0.8.4 migrates the session database to schema v6 on open.
Older versions cannot open it. For mobile, update the computer first.
See [mobile security and upgrades](docs/mobile-security.md).

```bash
python -m pip install \
  https://github.com/lllluolingyu/LingCore/releases/download/v0.8.4/lingcore-0.8.4-py3-none-any.whl \
  https://github.com/lllluolingyu/LingChat/releases/download/v0.8.4/lingchat-0.8.4-py3-none-any.whl

# For a new profile
lingcore profile init daily --destination ./my-daily
# Configure the selected model in my-daily/.env or the shell.
lingcore doctor -p ./my-daily
lingchat --profile ./my-daily
```

For source development, the uv configuration intentionally uses a sibling
editable LingCore checkout. Clone LingChat inside it:

```bash
git clone https://github.com/lllluolingyu/LingCore.git
git clone https://github.com/lllluolingyu/LingChat.git LingCore/LingChat
cd LingCore/LingChat
uv sync
# Configure Daily in ../profiles/daily/.env or the shell.
uv run lingcore doctor -p ../profiles/daily
uv run lingchat -p ../profiles/daily
# Open the private launch link printed by the server.
```

`-p/--profile` is **required**: the profile decides what the served agent can
do — serving `../profiles/coding` means serving an agent with shell access, so
that is an explicit choice rather than a default. Other flags:
`-w/--workspace <dir>`, `--host`, `--port`, `--allow-remote`, `--mobile-wifi`, `--mobile-origin`,
`--mobile-relay`, `--relay-key-file`.
Without `-w` the agent works in the profile's own `workspace/` directory
(auto-created) — pass `-w /path/to/project` to point it at real files.
IPv6 literals are passed raw to `--host` (for example `::1`); the printed
browser URL adds the required brackets automatically.

A profile-selected guardrail (`guardrail.policy`, including its constructor
options) applies to LingChat exactly as it does to LingCore's terminal frontend.

## Attachments

The browser accepts any file, up to 8 attachments and 20 MiB decoded data per
message. Images are limited to 5 MiB each; PDFs, text, and binary files are
limited to 10 MiB each. LingCore inspects the bytes and authoritatively assigns
one of four kinds:

- `image` and PDF `file` attachments can reach a model as native media when its
  profile declares that modality.
- `text` attachments are copied into the workspace and their UTF-8 content is
  inlined into the prompt within LingCore's text budget.
- `binary` attachments are copied into the workspace and represented to the
  model by a pointer so workspace tools can inspect them.

Every accepted file is stored under the profile workspace's `attachments/`
directory. Stored non-image transcript payloads are downloaded through an
authenticated endpoint instead of being embedded in history responses. PDF to
text degradation for a model without native PDF support requires the optional
`lingcore[pdf]` extra.

## Sessions

On a LingCore server with session controls, type `/` in the composer and
choose `/status` or `/compact`. Both work across profiles. Click a suggestion
marked **Run ↵** or press Enter while it is selected to run it immediately.
Tab only inserts the command. Suggestions that accept arguments leave the
composer open for editing. `/status` opens a separate card with the model,
estimated context usage and room until automatic compaction. The card compares
the latest measured chat input with the token-weighted cache hit rate for the
whole session. It also shows the compaction count and the time and token
change of the latest compaction.
Press **Esc**, click **×** or click outside the card to return to the composer.
The card stays out of the transcript and uses no model requests. `/compact` can
make billed summary requests to shorten the model context. It preserves the
stored transcript. Send each command on its own. The server marks these
transient results with a `command` field in the `final` frame.

Conversations persist through lingcore's session store (`sessions.db` in the
profile directory — see LingCore invariant 14). The sidebar lists stored
sessions; **＋ New chat** starts a fresh one, clicking a session switches to it
(the transcript is replayed from storage), and **×** deletes it. The current
session id lives in the URL hash and is sent as `?session=<id>` on every
(re)connect, so a page reload — or the client's auto-reconnect after a server
restart — resumes the same conversation instead of silently starting a fresh
agent. Compaction snapshots and dynamic skill state live in the same database:
the rebuilt agent starts from the newest valid compacted working set plus its
later transcript tail, and restores active skills that the current profile still
permits. Compaction and skill-transition notes are replayed into the browser at
their original message positions. A session already open in another tab is
refused with `session_busy`.

### Steer a running response

In LingChat or an AgentGUI conversation using LingCore, type a new instruction
while the agent works. Click **Steer** or press **Enter**. For example,
ask it to “Use the test result and summarize the failure in two sentences.”
During generation, the incomplete reply is discarded. A tool already running
can finish first. The next turn sees completed calls and results together.
You can [steer from a paired phone](mobile/README.md#steer-a-reply) too.

Only one text instruction can wait at a time. It stays visible until the
follow-up starts. **Stop** while it's queued returns it to your draft.
Reconnecting to the same running session restores the queue without
resending the text. The queue lives in memory and ends with the server.
Resolve approval prompts separately. Wait until the agent is idle to send
files, run `/status` or `/compact`, or switch models. A second ordinary
submission is still rejected while busy. Native AgentGUI backends keep
their own Stop behavior.

### Stop, edit or fork

**Stop** cancels a running LingCore turn, removes its partial assistant/tool
transcript and keeps the submitted user message. Hover a stored user message
and choose **Edit** to regenerate from that point with the original attachments.
If the agent cannot reopen the conversation, the saved messages stay intact
and the editor keeps your draft for retry. Once the server accepts the edit,
the new turn replaces the selected message and everything after it.
Choose **Fork** on a stored user message to copy the prefix into a new session
and regenerate that message there, leaving the original branch intact. Fork on
a final assistant reply opens a new continuation from that answer; intermediate
tool-call messages are not offered because they are not complete branch
boundaries. The new session records its immediate parent, root session, and
source message sequence.
Conversation rollback cannot undo an external side effect from a tool that
finished before Stop. Stop/Edit also remove compacted/skill events belonging to
the discarded branch, while event cursor ids are never reused.

Fork is conversation-only: both branches use the same profile workspace and
see the same files/tool side effects. Stored attachment payloads are copied into
the fork's SQLite rows; workspace files are not snapshotted.

In LingChat, AgentGUI and the mobile app, **Sending** means the message is
waiting for the server's acknowledgement. **✓ Sent** means the server has
accepted the turn. You can close the viewer at that point, including during
`/compact`. Watch the reply for the result. **Failed** means the server
refused the input. **Unconfirmed** means the connection dropped before a
receipt arrived. Reconnect and check the conversation before trying again.
Clients never automatically resubmit a message.

Both LingChat and AgentGUI keep sessions alive in the server when a tab closes,
reloads, disconnects, or switches to another conversation. Model turns and
background commands keep progressing. Reconnecting attaches to the same runtime
and restores history, partial output, running tool cards, and pending approvals
in one snapshot before streaming new events. One tab may view a session at a time.
An action requiring approval waits until you reconnect; disconnecting neither
approves nor denies it. **Stop** still cancels the selected active turn.

LingCore profiles that enable `process_monitor` can watch command output and
react without another user message. Output lines queue while a turn is active
and start a monitor turn when the Agent is idle, including with no tab open.
Monitor events are displayed separately from user messages and retain the
same tool approvals. Use `process_stop` to cancel a watch. Watches have a
5-minute default deadline (at most 30 minutes, subject to profile limits),
bounded event queues, and are closed with the Agent.

AgentGUI also receives Claude Code's native Monitor events continuously through
the SDK, including between user turns and while the tab is closed. Task lifecycle
notifications are saved as notes; automatic responses have their own assistant
rows, with injected input labelled separately from human messages. They retain
normal tool approvals, Stop, usage accounting, and reconnect replay. The adapter
does not submit monitor notifications back to Claude: Claude owns those turns.
Closing the server terminates the native CLI and its process group.
If the CLI exits unexpectedly or fails to interrupt, reconnecting rebuilds it
from the saved Claude session.

On backend shutdown, all session runtimes receive cancellation/interrupt requests
and are awaited before stores close. Their plugin resources and background
process trees are closed and reaped, including processes from completed turns.
Deleting an idle, detached session closes its runtime. Stop a running
session before deletion. LingCore cleans up its unchanged managed uploads
when the last saved reference is gone, including forks. User files,
modified uploads, older untracked copies, memories and backups stay. Editing a message still
rebuilds its Agent and closes that Agent's background processes.

Runtime ownership is in memory and lasts for this server process. Restarting the
server restores saved conversation history, but does not resume interrupted
execution or old process ids. Profiles with history disabled receive an ephemeral
session id for reconnecting while the server lives, without writing a session DB.

LingCore checkout profiles live at its repository root (`profiles/`). Its wheel
can copy immutable templates into writable user state with
`lingcore profile init`; either form keeps history out of the box. When a
profile *can't* persist — it sits inside an installed package, or sets
`sessions.enabled: false` — the sidebar stays visible and shows why instead of
listing sessions (the reason also appears in the server log and as `notice` in
`GET /api/sessions`).

REST, for the sidebar and replay consumers: `GET /api/sessions` (list; carries
`notice` when persistence is off), `GET /api/sessions/{id}` (transcript plus
message-anchored `events` and `event_cursor`),
`GET /api/sessions/{id}/events?after=<cursor>` (incremental compaction/skill
events with a monotonic next `cursor`),
`POST /api/sessions/{id}/fork` (`{"through_seq": 12, "title": "optional"}`;
omit `through_seq` to copy the full transcript),
`PATCH /api/sessions/{id}` (`{"title": ...}` rename),
`DELETE /api/sessions/{id}` (409 while attached to a live socket).

## ⚠️ Security

The agent may run shell commands, so **the server binds to `127.0.0.1` and
refuses any other host unless `--allow-remote` is given**. Exposing the port to
a network is remote code execution for a shell-enabled profile. If you must,
put TLS and network controls in front and treat it as trusted-local only.

Shell-enabled profiles may select LingCore's strict, fail-closed Bubblewrap or
Docker/Podman OCI runner through `tool_options.run_shell.sandbox`; see
[LingCore's sandboxing guide](https://github.com/lllluolingyu/LingCore/blob/main/docs/sandboxing.md).
LingChat names the selected runner at startup, in every confirmation dialog,
and in the shell result header. A profile without a sandbox block uses the
`host (unsandboxed)` runner. Sandboxing bounds an approved command's OS access;
it is not a substitute for the network boundary or for user confirmation.

For an eligible foreground command, **Allow this exact command this
session** remembers the command text, workspace, runner and network mode.
Changing arguments requires a separate decision. A conversation retains
up to 64 entries in memory across reconnects. **Clear command approvals**
revokes them. They expire when the runtime closes. Mobile turns, background
work, shell control syntax and commands with recognized credentials cannot
use this option. A repeated command still sees current files and programs.

Both desktop apps remove the private launch fragment from the address bar
and use tab storage when available. An interactive terminal supplies a
per-launch secret. Redirected output contains a single-use link valid for
five minutes. Keep both private. HTTP requests use a header. Each browser
WebSocket connection uses a fresh single-use ticket bound to the requested
session and valid for 30 seconds. The server also checks the browser origin.

When mobile access is enabled, device management requires the local
browser's launch token in a header. The [mobile API](mobile/README.md)
uses separate, revocable credentials inside the [hybrid mobile channel](docs/mobile-security.md)
or over HTTPS and WSS. In [relay mode](docs/relay.md), the phone pins the computer's keys
and encrypts requests end to end. The relay handles routing and can see
connection metadata. Pairing follows the computer and mobile address across
profile switches. A paired phone can use the active profile's history and
tools. [Review device access](mobile/README.md#manage-access) before switching
profiles. Revoking a phone there applies across all profiles at that address.

## Protocol

Non-browser clients send `X-LingChat-Token` (AgentGUI uses
`X-AgentGUI-Token`) on HTTP requests and the WebSocket upgrade.
Browser clients use that header on `POST /api/ws-ticket?session=<id>`,
then connect to `/ws?session=<id>` with offered subprotocols
`["lingchat.v2", "ticket." + ticket]`. The server selects `lingchat.v2`.
Omit `session` on both requests for a fresh LingChat session. Reusable
tokens in query parameters are rejected.

LingChat's `hello` reply carries the authoritative id, current `event_cursor`
and `limits` from LingCore with `max_attachments`, `image_max_bytes`,
`file_max_bytes` and `total_max_bytes`.

Client → server: `{type:"user", text, attachments?, client_id?}`, `{type:"stop"}`,
`{type:"edit", seq, text}`, and
`{type:"confirm_response", id, approved, scope?:"once"|"session"}`.
The edit `seq` is the stable sequence returned on each message by
`GET /api/sessions/{id}`; the confirmation `id` echoes the corresponding server
`confirm` message so parallel confirmations cannot be crossed. Only the literal
JSON boolean `true` approves a confirmation; malformed or missing values deny.
Command confirmations include `runner` and `network`. Only eligible
`run_shell` confirmations include `allowlist_pattern`, now the exact
command. The server validates the offered scope against the pending
request. Send `{type:"clear_command_grants"}` to revoke remembered
commands. The `command_grants` event reports the current count.

If model setup blocks startup, the server sends `model_setup` before
`hello` and keeps the socket open. The frame contains `session`, `choices`,
`has_history` and `requires_consent`. When `requires_consent` is true, ask
the user to approve sharing the saved conversation even if only one model
is available. Desktop viewers receive a local hint and phones receive
`profile_id`. Check the paired profile before showing any controls. Send
`{type:"retry_setup"}` to check again, or after confirmation send
`{type:"select_model", name, confirm_history:true}` for a ready alias.
Wait for `hello` before sending messages. An invalid choice returns another
setup frame and leaves the chat unchanged.

A LingCore `hello.picker` advertises the allowed aliases, active alias,
model, backend and selectable efforts. When present, `choices` lists
`name`, `backend`, optional display `model` and `status` for each alias.
Only `ready` options can be selected. The other statuses are `missing_key`,
`sign_in`, `invalid` and, during recovery, `changed`. Send
`{type:"select_model", name, effort?, confirm_history?}` as an idle control.
Changing aliases requires `confirm_history: true` after user confirmation.
Both servers reply with `{type:"model_state", picker, error}`. Apply the
returned state even if the switch failed. This control adds no chat row.
Paired devices require `hello.can_select_model` to be `true` before offering
the controls. They use the same chat connection over Wi-Fi, relay or WSS.
After a disconnect, read the next greeting without replaying confirmation.

For a receipt, give each submission a unique `client_id` of 1–64 ASCII
letters, digits, underscores or hyphens. Both servers return
`{type:"delivery", client_id, state:"sent"|"failed"}` after admission or
rejection. A later execution error leaves the receipt unchanged. A live
session remembers the last 32 accepted IDs in memory and acknowledges a
duplicate without running it again. This does not survive a server restart.
`hello.last_client_id` and `turn_end.last_client_id` identify the latest
accepted submission with an ID. When the session remembers multiple IDs,
`hello.recent_client_ids` includes them so a later turn cannot hide an
earlier receipt. Match the pending ID before treating either frame as a
receipt. `hello.active_command` identifies a running session command such
as `/compact` that has no saved transcript row.

When `hello.can_steer` is true, send
`{type:"steer", turn_id, client_id, text}` with a fresh ID and up to
30,000 characters. Use the accepted submission's ID as the current
`turn_id`. A running `hello`, `monitor` or `edit_accepted` also supplies
a turn ID. A steering request never approves a tool or carries files.

- `steer_queued` and reconnect's `hello.queued_steer` carry the waiting
  `client_id` and `text`. Keep the draft until it starts.
- `steer_started` gives the new `client_id` and the replacement history.
  Use that ID for the next turn. A `cancelled` frame with `steered:true`
  can precede this snapshot. The server sends one `turn_end` after the
  follow-up finishes.
- `steer_returned` restores the instruction after Stop or failed admission.
  Keep the draft on `steer_rejected`. A repeated ID receives its queue
  state or `steer_received` if already admitted. Never resend on reconnect.

Server → client: `hello` (incl. `session`, `title`, `event_cursor`), `session_busy`,
`delivery`, `turn_busy`, `text`, `tool_call`, `tool_result`, `skill`, `compact`,
`stream_retry`, `confirm`, `shell_allowlist`, `cancelled`, `stop_ignored`, `edit_accepted`,
`edit_rejected`, `final`, `error`, and `turn_end` (see
`lingchat/server.py:_event_to_msg`). A successful Stop or Edit regeneration ends
with `turn_end`; a rejected edit and an ignored stop are standalone replies.
`shell_allowlist` carries the server-derived `pattern` (or `null` when none is
safe) and an `added` boolean.

Transcript attachments carry `size` and `download`; `data` is omitted for every
kind except images, whose bytes remain inline for previews. Stored bytes are
available at
`GET /api/sessions/{id}/messages/{seq}/attachments/{index}` with the same auth
header. Downloads are always served as `application/octet-stream` with an
attachment disposition, `nosniff`, and `no-store`.

## Test

```bash
cd LingChat && uv run pytest -q
npm run check
npm test
```

The frontend checks require Node 22+ and no npm dependencies or build step.
Both servers serve the framework-free modules in `lingchat/shared/` at `/shared/`:
Markdown, slash commands, attachments, notes, and transcript view preservation.
New shared behavior belongs there; UI-specific composition and protocol handling
remain in each `web/js/` directory. AgentGUI injects its live `t()` function,
while LingChat uses the shared modules' English defaults. The shared assets ship
inside the `lingchat` package in both source and wheel installations.

CI runs Chromium checks for both UIs covering focus, replay, editing,
attachment reads and the production CSP. The sign-in and approval checks
also start temporary loopback servers with an offline model. They exercise
ticket exchange, exact-command reuse, reload and revocation. Run them locally
with the pinned browser tooling.

```bash
uv sync --group browser
uv run --locked --group browser playwright install chromium
uv run --locked --group browser python tests/browser_smoke.py
```

Set `CHROMIUM_EXECUTABLE` to reuse an existing Chromium installation.

CI also lints both Python packages, runs JavaScript checks on Node 22, and smoke
tests the built wheel outside the checkout. Development checks use LingCore
`main`, so the initial sync reconciles its editable package metadata with
`uv.lock`, retaining existing dependency versions wherever compatible. Later
commands use `--locked` against that resolved graph. Dependency changes in
LingChat should still include an updated lockfile.

A separate compatibility job builds the exact minimum LingCore release
tag from package metadata, then installs both wheels in a fresh environment
without source overrides. This checks released APIs independently of changes
on LingCore `main`.

## License

LingChat, AgentGUI and LingChat Mobile use the
[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE). It permits commercial use
and excludes Anthropic and the other parties defined in Section 2.
See [NOTICE](NOTICE) for prior licensing terms and the bundled font licenses.
