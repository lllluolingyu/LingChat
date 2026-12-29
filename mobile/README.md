# LingChat Mobile

This Expo SDK 58 app connects an iPhone, iPad or Android device to one
running LingChat profile. The computer runs LingCore, stores conversations
and handles scheduled work. The phone keeps its own device credential.

**Today** shows events, tasks, reminders and scheduler status in the profile's
time zone. **Reminder** opens an editable chat draft. Review the proposed
time and message before tapping **Allow once**. **Chat** streams replies
and can resume a conversation or copy a busy one. **Inbox** shows Home
notifications while the app is open. Tap **Follow up in chat** to quote a
notification in a draft. Availability depends on the profile.

Chat renders Markdown in live and saved assistant replies. Swipe sideways
on wide tables and code blocks. Tap a citation to check its destination
before opening it. Remote images appear as links, and HTML stays literal.
Your messages and tool approval requests are shown as plain text.

### Switch models and reasoning effort

Between replies, tap the **model name** above the message field to see the
choices allowed by the current profile. Choose a different model and review
the prompt before tapping **Switch model**. A new provider may receive
retained messages, attachments, tool results and profile memory. **Cancel**
keeps the current model.

If the selected model is unavailable, Home shows which choices are
configured, which need a key and which need ChatGPT sign-in. Choose a
configured model and confirm, or sign in on the computer and tap
**Try again**. After a change to `.env` or YAML, restart the server.
The phone never needs a provider key. A configured model can still be
unreachable or unavailable to your account.

Tap the **effort** next to the model to change the reasoning level. It appears
only when the active model offers multiple levels. For example, Daily's
`openai-siwc` option offers `low`, `medium`, `high` and `xhigh`, starting
at `medium`. DeepSeek Flash offers `low`, `high` and `max`, starting at
`high`. The Emotional support profile starts Astra at `xhigh`.

The controls leave your draft and attachments in place. Home confirms the
selection before you can send, and each saved chat remembers the last effort
for each model. New chats use the profile defaults. After reconnecting, the
app checks the active selection without repeating a switch.

If the controls are missing, check that the profile allows a choice and
both the host and app are up to date. Restart LingChat with the same profile
and mobile address, then reload the app from Metro or install an updated
standalone build. Existing chats and current device grants need no migration.

### Steer a reply

While Home is working, type a text instruction and tap **Steer** beside
**Stop**. The current tool can finish before the new instruction starts.
The agent keeps completed tool results and drops an unfinished reply.
While the instruction is queued, **Stop** puts it back in your draft.
After a disconnect, the app checks the running session for the queue or
receipt. Check the conversation before resending an unconfirmed draft.

One instruction can wait at a time. Answer any approval first. To send
attachments, use a session command or switch models, wait for the turn
to finish. If **Steer** does not appear with a text draft, check that
the computer and app both have the current version.

### Attachments and history

Tap the **paperclip** beside the composer to choose **Photos**, **Camera**
or **Files**. Review the thumbnails and filenames, remove items with **×**,
then tap Send with or without a caption. Photos and camera shots are converted
to JPEG at up to 2048 pixels per side. Use Files to send an original. Each
message supports up to eight items, 5 MiB per supported image and 10 MiB
total, leaving room for encoding on the encrypted connection. The computer
stores uploads in the profile workspace. The profile determines which
formats the model can read. History sync returns attachment names and sizes.
The app keeps pending drafts while you switch chats. It cleans up its own
temporary copies after removal, rejection during preparation or confirmed
delivery, and sweeps leftover draft files on startup. Your original files
stay in place. Live and replayed tool cards show names and status.
Approvals still show the requested action and execution boundary.

Tap **Copy** below a message to copy its original text, including Markdown.
Tap **Fork** below a completed assistant reply to open a separate chat with
the conversation through that reply. The original chat stays in History.
Forking waits for the current turn to finish and shares the same workspace.

Tap **Chat history** in the upper left to open a drawer over the conversation.
The highlighted row is the current chat. Tap that row, the close button or
the dimmed area to return, or swipe the drawer left. The chat stays connected
and replies can finish while you browse. Pull down to refresh the list.
Selecting another conversation or **New chat** in the drawer switches the
chat underneath it as it closes. Any cached messages appear immediately
while the phone syncs with Home.

This first version targets the `lingchat` server. AgentGUI, background push
notifications, app signing and store distribution are outside this build.

## Appearance and app icons

Mobile uses the light palette in [colors.ts](src/colors.ts). The launcher
uses the 1024 px portrait in `assets/icon.png`. Android adaptive icons use
`assets/adaptive-icon.png` with extra sky around the portrait for launcher
masks. In the app, `assets/avatar.png` keeps the chat images small.

Expo reads icon settings from `app.json` when generating native projects.
If you already have an `ios/` or `android/` directory, sync its app icons
with `npx expo prebuild --platform ios` or `npx expo prebuild --platform android`
before rebuilding. A JavaScript reload changes the in-app portrait only.

### iOS controls

On supported iOS 26 and later builds, the tab bar, conversation toolbar,
composer and action buttons use native Liquid Glass. Messages and agenda
items keep a solid background. Turn on **Settings → Accessibility → Display
& Text Size → Reduce Transparency** for opaque controls. The change applies
while the app is open. Android, older iOS versions and clients without
the native module use the opaque controls automatically.

On iOS, tap a tab or drag across the tab bar. The highlight follows your
finger, and the app opens the selected tab on release. History slides in
from the left. Device opens vertically and its close button returns to
the tab you were using. Each tab remembers its scroll position.
**Reduce Motion** replaces slides with a short fade and stops the highlight
spring. A red dot at the top right of the Inbox icon indicates unread items.
VoiceOver announces the exact count.

The iOS implementation lives in `src/chrome/Material.ios.tsx`. Metro selects
`Material.tsx` on other platforms. Keep platform styling in `src/chrome/`
and shared session, transport and draft behavior in `useRemote.ts` and
`useChatSession.ts`. After installing dependencies with `npm ci`, rebuild
the native iOS app with Xcode 26 or later (for example, `npx expo run:ios`).
A JavaScript reload alone cannot add the native glass module.

The local Apple module in `modules/lingchat-motion/` animates page changes
using Core Animation. It receives only a screen name, a local visit number
and the transition type. When updating an existing native project, run
`pod install` in `ios/` before rebuilding. Expo Go uses a simpler animated
entrance. Neither implementation keeps a second chat connection open.

## Refresh and connection timing

Use a matching LingChat host and phone build. On launch, the phone reads
its saved view while it connects to Home. You can browse the saved Today
preview, device details and recent chat titles during this time. Home checks
the pairing and current profile and returns Today and Inbox together. A chat
opens only when you visit Chat. Sending waits for its own live connection.

| View | When the phone refreshes |
| --- | --- |
| Today | After 10 minutes, at midnight in Home's timezone, or on the next visit after a calendar, task or reminder change observed in chat. The phone updates upcoming and elapsed labels locally. |
| Inbox | On Home change events during chat, with a 30-second fallback while the app is active. |
| History | On first sync and when reopened after five minutes. Chat connections update titles and accepted messages move chats to the top. |
| Device | After 24 hours or when Home returns device details during another check. |
| Home health | On opening Device, on return to the foreground and every 30 seconds while viewing Device. Tap Refresh for a new check. |

Opening Notification Center leaves the chat and connection in place. When
the app enters the background, it pauses polling and retries. For up to five
minutes it keeps the current viewer and connection so you can switch back
without reloading. The chat can remain in use on the phone during this
window. Switch tabs before leaving if you want to open it on another device
right away.

After three seconds away the phone can check an existing encrypted channel
silently. After five minutes it releases the viewer and channel, checking the
deadline on return if iOS suspended the app. If you use a public relay,
[update the relay service](../docs/relay.md) so its heartbeat timeout covers
the same window. A dropped connection can still require a new handshake.
Cached views stay visible during a refresh. Changes made elsewhere while
disconnected may take until the next refresh to appear. Pull to refresh,
or tap the selected Today or Inbox tab again.

**Device → Home health** shows the last scheduler scan, relay connection,
database access, default model setup, active work and notification queue.
The panel requires a paired phone and a Home server that advertises health.
If the connection fails, the panel clears the last report. Check
[`lingchat service status` on the computer](../docs/home-service.md#read-the-health-report)
when the phone cannot reach Home. Service controls stay on the computer.

**Device → Connection timings** shows the latest 16 measurements in memory.
Socket open and Handshake are parts of the initial connection. Startup
includes that connection and the first response after reading the pairing.
Preview and Cached history measure time from opening the paired view until
saved content is ready to render. Resume check measures a read on the same
encrypted channel. Reconnect measures an access check after disconnection.
History preload measures the list request.
Drawer ready measures the time from tapping History until the list is ready
to display. Chat sync means Home verified the cached conversation prefix.
Receipt and First response both start when the phone submits a message.
These measurements exclude native launch time and animation completion.
No messages, credentials or timing logs are written to disk for diagnostics.

On direct Wi-Fi and relay connections the phone reuses one encrypted channel
while in the foreground. Leaving Chat releases the viewer so a browser can
attach. The app keeps up to four conversations in memory for the active
profile. An edit, a rewind or a different chat can require a full refresh.
When a connection drops, check the conversation before resending a message.
The app never automatically resends a pending message or approval.

The encrypted, device-only SecureStore preview holds device and profile
details and up to eight recent chat IDs and shortened titles for up to
24 hours. Titles can contain the start of your first message. Up to three
upcoming agenda titles and times are shown only on the same day in Home's
timezone. These saved details can appear before Home confirms the current
profile or a revocation. The preview expires with the recorded grant at the
latest. Forgetting the connection or detecting a profile switch clears it.
Inbox bodies, chat transcripts, attachments and drafts stay out of this cache.

## 1. Choose a connection

### Direct Wi-Fi or Tailscale

Connect both devices to the same trusted Wi-Fi network or the same
Tailscale network. Use the computer's IPv4 address on that network.
For Wi-Fi development it is usually the IP in Expo's LAN URL. For
Tailscale, use the computer's Tailscale IPv4 address on both home and
away networks. The phone must be able to reach TCP port 8765 there.

No domain, certificate or reverse proxy is required in this mode.
LingChat opens a separate mobile listener on the specified address.
The desktop UI and pairing controls stay on loopback. The QR code pins
the computer's X25519 key and ML-DSA-65 signing key fingerprint. The
hybrid Noise channel also uses an ephemeral ML-KEM-768 key. The app
finishes the handshake before sending any requests or credentials.
**Update the computer first.** Existing pairings learn the new pin through
the previously trusted connection. See [mobile security and upgrades](../docs/mobile-security.md)
for how to verify both pins through a fresh QR scan. The server accepts RFC 1918 addresses and 100.64.0.0/10.
Do not forward the port to the internet.

### Self-hosted relay for internet access

Follow the [public IPv4 or domain setup guide](../docs/relay.md) to run
the built-in relay on a VPS. Both the phone and computer connect outbound
over WSS. The phone pins the home computer's keys and uses the same
encrypted protocol as direct Wi-Fi. Pair again when changing modes.

### Private HTTPS proxy

Use a private network or VPN and an HTTPS hostname your phone can reach
with a trusted certificate. Replace `chat.example.net` throughout with your
own hostname. Keep LingChat on loopback. The phone cannot use the computer's
`127.0.0.1` address.

Configure a trusted reverse proxy on the same computer to forward **only**
`/api/mobile/v1/*` to `127.0.0.1:8000`, including WebSocket upgrades.
Preserve the external Host and Authorization headers and set
`X-Forwarded-Proto: https`. Keep the desktop page, `/ws`, `/api/devices`
and other routes local. Avoid redirects and logging credentials or bodies.

For example, adapt this [Caddy configuration](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)
to your private interface and certificate files. Restrict access to your devices.

```caddyfile
chat.example.net {
    bind 100.100.100.10
    tls /path/to/fullchain.pem /path/to/privkey.pem
    handle /api/mobile/v1/* {
        reverse_proxy 127.0.0.1:8000
    }
    handle {
        respond 404
    }
}
```

## 2. Start LingChat on the computer

Choose the [profile and model on the computer](../README.md#choose-a-lingcore-profile).
Daily's default `openai` option uses DeepSeek. Supply `DEEPSEEK_API_KEY`
in the server environment or `../profiles/daily/.env`. For ChatGPT, run
`uv run lingcore siwc login` and `uv run lingcore siwc models`, then set
`LINGCORE_DAILY_BACKEND=openai-siwc` in that profile's `.env`.
`LINGCORE_SIWC_MODEL` and `LINGCORE_REASONING_EFFORT` are optional overrides.
Keep model credentials on the computer. The phone shows the choices
offered by the running profile.
From the LingChat repository inside a matching LingCore checkout, replace
the example IP with your computer's Wi-Fi or Tailscale address and run

```sh
uv sync
uv run lingcore doctor -p ../profiles/daily
uv run lingchat --home -p ../profiles/daily --mobile-wifi 192.168.1.20
```

Use `--mobile-wifi 192.168.1.20:18765` for a different port. Changing
the IP or port requires a fresh pairing. For HTTPS use this command instead.

```sh
uv run lingchat --home -p ../profiles/daily --mobile-origin https://chat.example.net
```

For a [configured relay](../docs/relay.md), replace the example address and
start LingChat with the private registration key. Wait for **Online** in
**Devices** before pairing.

```sh
uv run lingchat --home -p ../profiles/daily \
  --mobile-relay wss://relay.example.net \
  --relay-key-file "$HOME/.config/lingchat/relay.key"
```

Omit `--home` if another process already runs this profile's Home scheduler.
Keep a single LingChat server process for this origin. The computer needs to
stay online for chat and the Home service needs to run for reminder delivery.
Without a mobile flag, the pairing and mobile routes are disabled.
In that case **Devices** at the bottom of the local sidebar shows setup
instructions. After restarting with the flag, open the new local URL
printed in the terminal to get the pairing controls.

Open the printed **local** URL on the computer. Keep that URL and its token
private. For HTTPS proxy users only, an unauthenticated request to
`https://chat.example.net/api/mobile/v1/me` should return 401. A 403 suggests
an origin or proxy mismatch. The proxy should return 404 for
`https://chat.example.net/api/devices` and the site root.

## 3. Start the app and pair

Use Node 24 with npm. From the LingChat repository, run

```sh
cd mobile
npm ci
npm start
```

Open the project with a compatible Expo Go client or a local development
build. The QR code printed by Expo loads the app. Use a trusted development
network and a test profile when running through Metro. For use away from
home, an installed build with bundled JavaScript can launch without Metro.
The relay does not deliver the Expo Go development bundle.

1. On the computer, open **Devices → Pair a phone** in the local sidebar.
2. In LingChat Mobile, tap **Scan QR code** and point the camera at the
   invitation in **Devices**. Alternatively, choose **Pair without a camera**
   on the computer and **Paste invitation** on the phone. Keep the invitation
   private. Never paste a desktop launch URL into the app.
3. Check the computer address on both screens, then tap **Request pairing**.
4. Compare **all six digits** and check the profile and tools on the computer.
   Choose **Codes match · Approve** only for the phone in your hand.
   If anything differs, deny the request and start over.

The invitation expires after two minutes, accepts one claim, and is replaced
when you generate another. The matching number alone cannot authorize access.
The phone must redeem a separate one-time secret after local approval.

## Check or shorten a conversation

Wait for **✓ Sent** below your message before leaving the app. Your computer
has accepted the request and can keep working while the app is closed.
This also applies to `/compact`. **Sending** means the phone is waiting for
confirmation. If you see **Unconfirmed**, reconnect and check the conversation
before resending. **Failed** means the server rejected the message.

After a reconnect, the app checks recent receipts and restores the saved
conversation. If Home restarted and lost the receipt, the app checks for
a new occurrence of the same text and attachment names and sizes before
showing a pending copy. Only a matching receipt clears a file selection.

In Chat, type `/` to see commands available on your computer. Tap a suggestion
marked **Run ↵** to run it immediately. Return runs the first suggestion when
it has that label. Other suggestions leave room to type arguments.
`/status` opens a card without a model request. It shows the current model,
how many tokens or messages remain until automatic compaction, the latest
and session-wide cache hit rates, and the number of compactions. The last
compaction includes its age and the context size before and after.
Tap **×** or outside the card to close it. Android also supports the system
Back button. The card stays out of the transcript. `/compact` summarizes
older messages when enough history exists. It may use billed model requests.
The full saved chat stays in History. Both commands work in all profiles on
a server with session controls. While reading earlier messages, tap the
round down arrow above the composer to return to the latest reply.

## Manage access

Approval pairs this phone with this computer at this mobile address for **90 days**.
The phone can use the history and tools of **any profile you serve there**.
Each profile controls its own tool permissions. A shell-enabled profile can run
commands on your computer. Review **Devices** and revoke unwanted phones before
switching to a more powerful profile. The desktop sidebar shows the number
of active phones and the next expiry. Mobile approvals apply once. A mobile
turn cannot reuse a desktop command grant.

The phone saves its bearer credential in
[Expo SecureStore](https://docs.expo.dev/versions/latest/sdk/securestore/).
The server stores its hash and device metadata under
`~/.local/state/lingchat/`, outside the agent workspace. Direct and relay modes keep
the server's private keys in that same private database. Credentials travel
inside encrypted Noise messages in direct and relay modes or in Authorization headers
over HTTPS and WSS in proxy mode. Treat them as private like any
[bearer token](https://www.rfc-editor.org/rfc/rfc6750.html).

- To remove a lost phone, use **Devices → Revoke** on the computer. Match the
  short device ID with the one in the phone's profile menu. Revocation closes
  live connections on this server. Already started work and saved schedules
  can continue. Use **Stop** or cancel the schedule separately when needed.
- To disconnect from the phone, tap the profile name and **Unpair this phone**.
  If offline, **Forget locally** removes only the phone's copy. Revoke the
  device on the computer as well.
- Switching profile, workspace, provider, model, account or transport keeps
  the same device list, expiration dates and revocations. Revocation applies
  across profiles. Pending invitations expire on restart. The phone remembers
  the last conversation separately for each profile and workspace.
- Changing the relay address, direct address or HTTPS origin, moving to
  another computer or resetting its private device state requires pairing
  for that destination.
- If you previously used profile-specific pairing, pair once under the new
  host-wide scope. Profile-specific device lists are not imported.

## Development checks

From `mobile/`, run `npm run typecheck`, `npm test` and
`npx expo export --platform all`. Export produces JavaScript bundles.
From the LingChat repository root, run `uv run pytest tests/test_mobile*.py tests/test_wifi.py tests/test_relay.py`
for the isolated server and pairing tests.

For a device check, pair a test profile and open Today. In Chat, write a
draft, cancel a model change, then switch models and adjust effort. Verify the
draft survives and `/status` agrees with the controls after sending the
message and reopening the chat. Request a reminder. Background and reopen
the app during confirmation. Verify the pending prompt returns once.
Check the Home inbox after delivery, then revoke the test phone from the
computer while Chat is open.
