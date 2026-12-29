# Use LingChat Mobile over the internet

A small Linux server with a public IPv4 address can connect your phone to
LingChat at home. A domain name is optional. Both devices open **outbound**
WebSocket connections to the same server. Leave your home router unchanged.

```text
iPhone / Android ─── WSS ──► Nginx on VPS ◄── WSS ─── LingChat at home
                             443 → 127.0.0.1:8787
                  ◄──── encrypted Noise session ────►
```

The phone pins the computer's X25519 key and ML-DSA-65 signing key
fingerprint from the pairing QR code. Pairing secrets, device credentials,
chat and tool approvals travel inside the [hybrid Noise channel](mobile-security.md).
Update the computer before the phone. The relay needs no new key. The relay can see
connection addresses, route identifiers, timing and sizes and can interrupt
traffic. It keeps its routing table in memory. Only the computer runs
LingCore and checks device access. The relay cannot serve requests when the
computer sleeps.

While registered, the home client preconnects one TLS socket to the relay.
It waits for a phone before sending the WebSocket upgrade and registration
credentials on that socket. A stale standby can be replaced before accepting
the stream. Foreground refreshes and chat share one encrypted phone connection.
These optimizations require matching home and mobile builds and work with the
existing relay service and device pairing.

For the mobile app's five-minute background window, update the relay as well.
Older relays can drop a suspended phone after a missed 20-second heartbeat.
The current relay allows 320 seconds for a phone to answer once the home
computer has accepted its stream. It sends WebSocket control frames every
45 seconds to keep the proxy connection open. Keep the proxy read timeout
above that interval. Home registration, pending joins and device access
checks keep their usual limits. iOS or a network change can still close
the connection earlier.

For the systemd installation below, replace only
`/opt/lingchat-relay/relay.py` with the updated file, restart
`lingchat-relay.service` and check `/healthz`. For Docker, rebuild and
recreate only the relay container. Active links briefly disconnect during
the restart. Keep the existing registration key and phone pairing.

Paired phones have access to the active profile's history and tools, including
profiles you later switch to on this computer and relay. Review **Devices**
before exposing additional capabilities. The desktop UI and device management
remain local. This is a remote for LingChat, with no general desktop or
network forwarding.

## Before you start

- Use a fresh, dedicated Debian 12 or Ubuntu 24.04 VPS with a stable public
  IPv4 address, SSH access, sudo and Python 3.11 or newer. The supplied
  configuration assumes Nginx owns ports 80 and 443 and this is the default
  TLS site. On a shared server, review the existing virtual hosts first.
- Allow inbound TCP **80** for certificate issuance and renewal and **443**
  for WSS in both the VPS firewall and provider rules. Keep SSH restricted to
  your administration network. Keep 8787, LingChat, Expo and your home
  computer's ports private.
- Use the same public IP throughout, or point a DNS A record such as
  `relay.example.net` at it. These templates listen on IPv4 only. Avoid an
  AAAA record unless you also configure IPv6. Replace `203.0.113.45` and
  `admin` below with your real address and SSH user.
- Use matching LingChat desktop and [mobile](../mobile/README.md) versions.
  The commands assume LingChat is inside the LingCore checkout.

## 1. Prepare the files on the home computer

From the LingChat repository, create the host registration key **once**.
Keep it outside the repository and the agent workspace. The phone never
needs this file. Verify the server's SSH host key before copying it.

```sh
cd ~/LingCore/LingChat
uv sync
mkdir -p "$HOME/.config/lingchat"
chmod 700 "$HOME/.config/lingchat"
uv run lingchat-relay --init-key "$HOME/.config/lingchat/relay.key"

VPS=admin@203.0.113.45
ssh "$VPS" 'mkdir -m 700 lingchat-upload'
scp -p lingchat/relay.py deploy/relay/*.conf deploy/relay/*.service \
  deploy/relay/*.timer "$HOME/.config/lingchat/relay.key" "$VPS:lingchat-upload/"
ssh "$VPS"
```

The key generator refuses to overwrite an existing file. Only copy the files
listed above. Keep your profile, model credentials, browser URL, pairing
invitations and device database off the VPS.

## 2. Install the relay on the VPS

Run the following sections in the same SSH session. The standalone
[relay](../lingchat/relay.py) needs only Python and the WebSocket library.
Run one instance so both sides reach the same in-memory routing table.

```sh
cd ~/lingchat-upload
sudo apt-get update
sudo apt-get install -y python3-venv nginx curl ca-certificates
sudo useradd --system --user-group --no-create-home --home-dir /nonexistent \
  --shell /usr/sbin/nologin lingchat-relay
sudo install -d -m 0755 /opt/lingchat-relay
sudo install -m 0644 relay.py /opt/lingchat-relay/relay.py
sudo python3 -m venv /opt/lingchat-relay/venv
sudo /opt/lingchat-relay/venv/bin/pip install 'websockets==15.0.1'
sudo install -d -o root -g lingchat-relay -m 0750 /etc/lingchat-relay
sudo install -o lingchat-relay -g lingchat-relay -m 0600 relay.key \
  /etc/lingchat-relay/relay.key && rm -- relay.key
sudo install -m 0644 lingchat-relay.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now lingchat-relay.service
curl --retry 3 --retry-connrefused -fsS http://127.0.0.1:8787/healthz
```

Expect `ok`. If it fails, check `sudo journalctl -u lingchat-relay -n 40`
before continuing. The relay binds only to loopback. The same executable
is available as `lingchat-relay --key-file FILE` in a full LingChat install.

## 3. Enable trusted TLS on the VPS

Set `RELAY` to your public IPv4 address **or** your DNS name, with no
scheme, port or path. Keep the [HTTP challenge site](../deploy/relay/acme.conf)
in place for future renewals.

```sh
RELAY=203.0.113.45
sudo install -d -m 0755 /var/lib/lingchat-acme
sed "s/relay\.example\.net/$RELAY/g" acme.conf | \
  sudo tee /etc/nginx/conf.d/lingchat-acme.conf >/dev/null
sudo nginx -t && sudo systemctl enable --now nginx && sudo systemctl reload nginx
sudo python3 -m venv /opt/lingchat-certbot
sudo /opt/lingchat-certbot/bin/pip install 'certbot>=5.4'
CERTBOT=/opt/lingchat-certbot/bin/certbot
```

Run **one** of the next two commands. Follow Certbot's prompts. For a
**bare IPv4 address**, use the [Let's Encrypt short-lived IP certificate](https://letsencrypt.org/2026/03/11/shorter-certs-certbot).
It lasts about six days, so set up renewal in step 4 right away.

```sh
sudo "$CERTBOT" certonly --cert-name lingchat-relay --preferred-profile shortlived \
  --webroot --webroot-path /var/lib/lingchat-acme --ip-address "$RELAY"
```

For a **DNS name** such as `relay.example.net`, use this command.

```sh
sudo "$CERTBOT" certonly --cert-name lingchat-relay \
  --webroot --webroot-path /var/lib/lingchat-acme -d "$RELAY"
```

Enable the [TLS site](../deploy/relay/relay.conf). It forwards the
[WebSocket upgrade](https://nginx.org/en/docs/http/websocket.html) at
`/relay/v1` and the health check. It also limits request rates and
[concurrent connections per IP](https://nginx.org/en/docs/http/ngx_http_limit_conn_module.html).

```sh
sed "s/relay\.example\.net/$RELAY/g" relay.conf | \
  sudo tee /etc/nginx/conf.d/lingchat-relay.conf >/dev/null
sudo nginx -t && sudo systemctl reload nginx
```

## 4. Enable renewal on the VPS

The [timer](../deploy/relay/lingchat-renew.timer) runs twice daily. The
[service](../deploy/relay/lingchat-renew.service) reloads Nginx after a
successful [certificate renewal](https://eff-certbot.readthedocs.io/en/stable/using.html#renewing-certificates).

```sh
sudo install -m 0644 lingchat-renew.service lingchat-renew.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now lingchat-renew.timer
sudo systemctl list-timers lingchat-renew.timer
sudo "$CERTBOT" renew --cert-name lingchat-relay --dry-run
```

Check that the timer has a next run and the dry run succeeds. Monitor
certificate expiry and `sudo journalctl -u lingchat-renew`. Keep Certbot and
the server patched. Leave the SSH session with `exit`.

## 5. Check the public address and connect LingChat at home

On the **home computer**, set the same address you used for the certificate.
Check for `ok` and HTTP `404` respectively. The health check verifies the relay
process. It does not check whether your home computer has connected.

```sh
RELAY=203.0.113.45
curl -fsS "https://$RELAY/healthz"
curl -sS -o /dev/null -w '%{http_code}\n' "https://$RELAY/api/devices"
```

If switching from Wi-Fi, Tailscale or a private HTTPS proxy, revoke the
old grant in **Devices** and unpair the phone before stopping the current
LingChat process. Each mode has its own device registry. Restoring the old
configuration can restore any unexpired grants you left there.

From the LingChat repository, start the computer with relay mode enabled.

```sh
uv run lingchat --home -p ../profiles/daily \
  --mobile-relay "wss://$RELAY" \
  --relay-key-file "$HOME/.config/lingchat/relay.key"
```

Use the bare WSS origin. LingChat adds the WebSocket path. Choose just one
of `--mobile-relay`, `--mobile-wifi` and `--mobile-origin`. Leave the desktop
bound to loopback. Omit `--home` if another process runs the profile's
scheduler. Keep the computer awake and LingChat running.

## 6. Pair and check from a different network

1. Open the new local URL printed by LingChat. In **Devices**, wait for
   **Relay · your address · Online** and choose **Pair a phone**.
2. [Start LingChat Mobile](../mobile/README.md#3-start-the-app-and-pair).
   Scan the invitation from **Devices**, verify the relay address and tap
   **Request pairing**. The invitation expires in two minutes.
3. Verify the profile, tools and all six digits on the computer. Approve
   only if they match the phone in your hand. For a mismatch, deny the
   request and start again.
4. With an installed app that includes its JavaScript bundle, turn off
   Wi-Fi on the phone. Open **Today**, refresh and send a chat message
   over cellular. Check that a reply streams back.

**Expo Go** loads development code from Metro. You can test the relay
while Metro is reachable, but a cold start away from home needs a reachable
development server or an installed build with a bundled app. Keep Metro
private. The relay carries only the LingChat mobile protocol.

## Operation and recovery

| Symptom | What to check |
| --- | --- |
| Certificate check fails | Check the certificate address, full chain, system clock and renewal timer. Use the same IP or DNS name for both clients. Keep certificate verification enabled. |
| Health check fails | Test the VPS loopback health URL, inspect the relay journal and run `sudo nginx -t`. Check provider and host firewall rules. |
| Relay offline with a healthy public endpoint | Verify that Nginx forwards the WebSocket upgrade without redirects. Check outbound TCP 443 from home. LingChat retries with delays up to 30 seconds. |
| Registration declined | Check that the private key files match, have mode 0600 and only one LingChat process on this computer is registering the same relay route. |
| Phone cannot connect | Check **Online** on the desktop, update the mobile app, check the phone's internet access and reopen the chat. Check recent messages before resending an interrupted request. |
| A phone is lost | Revoke its device ID under **Devices** on the computer. This closes active chats. Review any work already started and scheduled reminders separately. |

- Grants last 90 days. Switching profiles, workspaces, models or providers
  keeps the same relay route, server identity, paired devices and revocations.
  Changing the relay address or resetting the computer's private device
  state requires pairing for that destination. Devices paired only under the
  old profile-specific scope need to [pair again](../mobile/README.md#manage-access).
- To rotate the registration key, generate a new file with `--init-key`,
  securely transfer and install it with the same ownership and permissions,
  then restart the relay and LingChat with matching files. Rotation controls
  host registration. Revoke unwanted phones separately.
- To update the relay, replace `/opt/lingchat-relay/relay.py` with the
  matching version from LingChat, check the dependency version in step 2,
  then run `sudo systemctl restart lingchat-relay`. Recheck health and
  **Online**. A relay restart interrupts active connections.
- To disable remote access, revoke grants while still in relay mode and
  restart LingChat without mobile options. If retiring the VPS, disable its
  relay and renewal units and remove the dedicated Nginx sites.
