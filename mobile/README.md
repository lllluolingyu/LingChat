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

This first version targets the `lingchat` server. AgentGUI, background push
notifications, app signing and store distribution are outside this build.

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
the server public key. The app completes a
[Noise IK](https://noiseprotocol.org/noise.html) handshake before sending
any requests or credentials. Only encrypted mobile messages travel over
the WebSocket. The server accepts RFC 1918 addresses and 100.64.0.0/10.
Do not forward the port to the internet.

### Self-hosted relay for internet access

Follow the [public IPv4 or domain setup guide](../docs/relay.md) to run
the built-in relay on a VPS. Both the phone and computer connect outbound
over WSS. The phone pins the home computer's public key and uses the same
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

Configure Daily on the computer with either an API key or Sign in with ChatGPT.
For the latter, run `uv run lingcore siwc login` and `uv run lingcore siwc models`,
then set `LINGCORE_DAILY_BACKEND=openai-siwc`, `LINGCORE_SIWC_MODEL` and
`LINGCORE_REASONING_EFFORT` in the Daily profile's `.env`.
From the LingChat repository inside a matching LingCore checkout, replace
the example IP with your computer's Wi-Fi or Tailscale address and run

```sh
uv sync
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

## Manage access

Approval grants access to that profile's chat history and tools for **90 days**.
Use a limited profile such as Daily. A shell-enabled profile can run commands
on your computer. Phone approvals apply to one action at a time.

The phone saves its bearer credential in
[Expo SecureStore](https://docs.expo.dev/versions/latest/sdk/securestore/).
The server stores its hash and device metadata under
`~/.local/state/lingchat/`, outside the agent workspace. Direct and relay modes keep
the server's private key in that same private database. Credentials travel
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
- You can change the model, reasoning effort or HTTP/WebSocket transport
  and restart LingChat without pairing again. These changes keep the same
  device list, expiration dates and revocations. Pending invitations expire
  on restart.
- The phone's connection address, profile, workspace, tool permissions and
  configured provider, endpoint and account still determine access. Changing
  these settings can require a new pairing. Revoke old devices before switching
  profiles, since returning to an earlier profile can restore its active grants.
- When upgrading, start LingChat once before changing models. LingChat keeps
  the current device list and server identity. If Daily switches SIWC to
  WebSocket during the upgrade and has no WebSocket device list yet, LingChat
  uses the matching HTTP list. It never merges separate lists.

## Development checks

From `mobile/`, run `npm run typecheck`, `npm test` and
`npx expo export --platform all`. Export produces JavaScript bundles.
From the LingChat repository root, run `uv run pytest tests/test_mobile.py tests/test_wifi.py tests/test_relay.py`
for the isolated server and pairing tests.

For a device check, pair a test profile, open Today, send a chat message
and request a reminder. Background and reopen the app during confirmation.
Verify the pending prompt returns once. Check the Home inbox after delivery,
then revoke the test phone from the computer while Chat is open.
