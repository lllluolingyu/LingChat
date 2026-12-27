# Manage LingChat Home

Use this service to keep the Daily browser, scheduler, terminal socket and
optional mobile connection together. It manages one Home per desktop user.
Other profiles still run on demand with `lingcore` or `lingchat`.

## Install

Run the commands as the user who owns the profile and paired devices.
In a checkout, work from the LingChat directory. Substitute an absolute
profile path when using an installed `lingchat` command without `uv run`.

```sh
uv run lingcore doctor -p ../profiles/daily
uv run lingchat service install -p ../profiles/daily
uv run lingchat service status
uv run lingchat service open
```

The install command starts Home and enables startup at login. macOS uses
the signed-in user's [launchd agent](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html)
in `~/Library/LaunchAgents/com.lingchat.home.plist`. It can run with the
screen locked. After reboot, sign in to that Mac account. Linux uses the
[systemd user service](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)
`lingchat-home.service` in `$XDG_CONFIG_HOME/systemd/user` (usually
`~/.config/systemd/user`). It follows the lifetime of the user's systemd
manager. Installation leaves system-wide services and linger settings alone.

The service uses the installing Python environment directly and remembers
the working directory. Keep both available. Configure required keys in
the profile's private `.env`, and perform any account login as the service
owner. Shell exports and shell startup scripts are not copied. The desktop
listener is restricted to `127.0.0.1` and defaults to port 8000.

### Move a running Home

1. Keep the current profile, working directory, user account, workspace and
   phone transport. Stage the definition with `--no-start`. For example,
   replace the example relay host and file path with your existing values.

   ```sh
   uv run lingchat service install -p ../profiles/daily --no-start \
     --mobile-relay wss://relay.example.org \
     --relay-key-file "$HOME/.config/lingchat/relay.key"
   ```

   For [direct Wi-Fi or HTTPS](../mobile/README.md), use the original
   `--mobile-wifi` or `--mobile-origin` instead of the relay options.
   Omit mobile flags for a desktop-only setup. The command also accepts
   `--port`, `--workspace`, `--lark-config` and `--telegram-config`.
   The corresponding channel dependencies must be present.
2. Finish active turns and stop the foreground host with Ctrl-C. Disable
   any older startup job you set up for that same host. Only one process
   can own the profile scheduler.
3. Run `uv run lingchat service start`, then `uv run lingchat service status`.
   Check for a fresh scan and, when configured, an online relay.
4. Run `uv run lingchat service open` to sign in again. Each launch has a
   new browser credential. The command opens a single-use loopback link
   valid for 30 seconds. Run it again if the link expires.

The service opens existing conversations, Home data and device grants in
place. No export, database conversion or new pairing is needed when the
account, profile and phone endpoint stay the same. To change options later,
stop the managed service and rerun install with the complete set of flags.

## Daily operations

Prefix these commands with `uv run` in a checkout.

| Command | Effect |
| --- | --- |
| `lingchat service status [--json]` | Check the native manager, startup at login, process ID and live health. |
| `lingchat service logs -n 50` | Read recent lifecycle and health changes in UTC. |
| `lingchat service open` | Open the local owner browser. |
| `lingchat service restart --wait 60` | Wait up to a minute for active work before restarting. |
| `lingchat service stop` | Stop Home and disable automatic startup at login. |
| `lingchat service start` | Enable startup and start the saved installation. |
| `lingchat service uninstall` | Stop Home and remove the service definition and settings. History, pairing, profile files and logs remain. |

Stop, restart and uninstall wait up to 30 seconds by default for browser,
phone and Home console turns, approvals and scheduler deliveries. Idle
viewers can reconnect. A timeout leaves the service running. Use `--force`
only when interrupting work is acceptable. Finish any separate Lark or
Telegram conversation before maintenance. Operating-system shutdown and
process crashes can still interrupt work.

An unexpected exit triggers a restart with a 15-second throttle. Repeated
failures are limited to five starts per two minutes. Check the log and fix
configuration or port conflicts before running `lingchat service start` again.
A degraded relay, credential or queue by itself does not restart the server.

## Read the health report

Open **Home health** in the browser sidebar or **Device → Home health**
on a paired phone. Both refresh while visible and have a manual refresh.
For an unreachable server, use the CLI on the host. Management commands
are local. Browser and mobile health routes require their own authenticated
credentials and expose no service controls.

| Signal | Meaning and next action |
| --- | --- |
| Server | A local control socket answered for the process tracked by the OS. If unresponsive, check logs and the desktop port. |
| Scheduler | Home owns the lock and the last scan is within three ticks or 90 seconds, whichever is longer. Check the scan time after startup or wake. |
| Relay | `disabled` is expected without a relay. For `offline`, check connectivity. For `rejected` or `certificate`, check the relay registration or TLS endpoint. |
| Model setup | Local configuration and credential readiness for the default model. Use `lingcore doctor -p PATH` for details. This check sends no prompt and cannot guarantee upstream availability. |
| Databases | Home state and chat history are checked independently for readability. Check permissions, disk space and locks before restarting. |
| Pending | The current notification backlog, including work deferred by quiet hours. An empty queue does not confirm receipt. |
| After failure / paused | Failed deliveries still pending, including any that exhausted retries. Fix the destination first. Use `lingcore home retry -p PATH` to resume paused deliveries. |

The CLI exits with 0 when healthy, 1 when degraded, 2 on command or setup
errors and 3 when a running server could not be verified. For a direct
scheduler check, use `lingcore home status -p PATH --json` from a matching
LingCore checkout. The managed host probes every 30 seconds when healthy
and every five seconds when degraded. Concurrent readers share the same
local checks for up to three seconds.

Private state lives in `~/.local/state/lingchat/service/`. The settings file
contains paths and connection options. The relay key stays in its original
file. The log records lifecycle events and health transitions, omitting
requests, chat content, exception text and credential values. Rotation
keeps the current 256 KiB file and three backups. Use `service logs` to
read across them. After moving a checkout or replacing the Python
environment, stop the service and reinstall from the new location.
