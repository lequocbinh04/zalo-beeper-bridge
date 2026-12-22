# Running the bridge on the Linux server (systemd)

The bridge runs 24/7 on the Hetzner box (`ssh matrix-server`, Ubuntu, arm64) as two
systemd services under the unprivileged system user `zalobridge`:

| Unit | Runs | Notes |
|------|------|-------|
| `zalo-bridge-proxy.service` | `bbctl proxy -r registration.yaml` | outbound websocket to Beeper; no inbound ports |
| `zalo-bridge.service` | `node /opt/zalo-bridge/app/src/index.ts` | appservice on `127.0.0.1:29350`; pulls in the proxy |

Both restart on failure, start after `network-online.target`, log to journald, and are
`WantedBy=multi-user.target`, so once enabled they survive the nightly
unattended-upgrades reboot (20:30 UTC).

## Layout

```
/opt/zalo-bridge/             zalobridge:zalobridge 0750
  app/                        code + node_modules; deploy.sh rsyncs here (read-only to the services)
  data/                       0700, files 0600. Working dir of both units AND $HOME of zalobridge
    config.yaml               you create it (below)
    registration.yaml         from `bbctl register`
    .config/bbctl/config.json Beeper login from `bbctl login` (secret)
    bridge.db*                SQLite mapping store (created by the bridge)
    zalo-creds.session.json   encrypted Zalo session (created on QR login)
    bridge-crypto/            E2EE store (only if e2ee.enabled)
    assets -> ../app/assets   lets the default network.logoPath resolve
  .npm/                       npm cache for deploys
/etc/zalo-bridge/bridge.env   root:root 0600, EnvironmentFile with ZALO_CREDS_PASSPHRASE
                              (+ ZALO_BRIDGE_E2EE_PASSPHRASE); generated once by deploy.sh
/etc/systemd/system/zalo-bridge{,-proxy}.service   installed from deploy/systemd/
```

`data/` sits outside the rsync target, so a deploy can never delete state. Relative
paths in `config.yaml` (`registrationPath`, `dbPath`, `credsPath`, `e2ee.storePath`)
resolve inside `data/`.

## Runtime (already installed; for rebuilds/upgrades)

Run as root on the server:

```bash
# Node.js 24 LTS from NodeSource (+ ffmpeg/ffprobe, rsync for deploys)
install -d -m 755 /etc/apt/keyrings
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
printf 'Package: nodejs\nPin: origin deb.nodesource.com\nPin-Priority: 600\n' > /etc/apt/preferences.d/nodesource
apt-get update && apt-get install -y nodejs ffmpeg rsync

# bbctl (pinned release; check the sha256 from the release's sha256sums.txt)
V=v0.15.0
ARCH=$(dpkg --print-architecture)   # arm64 (CAX) or amd64 (CX/CPX)
curl -fsSL -o /tmp/bbctl "https://github.com/beeper/bridge-manager/releases/download/$V/bbctl-linux-$ARCH"
# arm64 sha256 for v0.15.0: aea4f129ac1dffd964d1ad8a57bd2d080c969f277666d0aa734b73de7c6f0033
curl -fsSL "https://github.com/beeper/bridge-manager/releases/download/$V/sha256sums.txt" | grep "bbctl-linux-$ARCH$" | sed "s|bbctl-linux-$ARCH|/tmp/bbctl|" | sha256sum -c -
install -o root -g root -m 755 /tmp/bbctl /usr/local/bin/bbctl && rm /tmp/bbctl
bbctl --version
```

better-sqlite3 and `@matrix-org/matrix-sdk-crypto-nodejs` use prebuilt linux-arm64/x64
binaries, so no compiler toolchain is installed. NodeSource packages are **not** in
unattended-upgrades' default origins. Upgrade Node by hand with
`apt-get install --only-upgrade nodejs`, then run `deploy/deploy.sh --force-npm` so the
native modules are reinstalled for the new Node. After replacing bbctl, run
`systemctl restart zalo-bridge-proxy`.

## Deploying code

From the repo root on your Mac:

```bash
deploy/deploy.sh             # rsync, npm ci (only if package-lock/Node changed), units, restart if enabled
deploy/deploy.sh --dry-run   # show what rsync would change
deploy/deploy.sh --force-npm # always run npm ci
DEPLOY_HOST=other-alias deploy/deploy.sh
```

deploy.sh never uploads `config.yaml`, `registration.yaml`, `data/`, `logs/`, DBs, Zalo
creds, `node_modules`, `.git`, or agent files (`.claude/`, `.serena/`, `.gitnexus/`,
`AGENTS.md`, `CLAUDE.md`). It installs the units but starts them only if they are already
enabled.

## First-time setup: Beeper login and registration (you run these)

All commands run **on the server, as root, from `/opt/zalo-bridge/data`**, executing as
the service user via `sudo -u zalobridge -H` (so bbctl's login lands in
`data/.config/bbctl/`, where the proxy service looks for it):

```bash
ssh matrix-server
cd /opt/zalo-bridge/data

# 1. Log in to Beeper (interactive: email, then the code Beeper emails you)
sudo -u zalobridge -H bbctl login
sudo -u zalobridge -H bbctl whoami          # sanity check: shows your username

# 2. Register the self-hosted bridge (returns the existing registration if sh-zalo
#    already exists, e.g. from the Mac setup; same tokens)
sudo -u zalobridge -H bbctl register -o registration.yaml sh-zalo
```

`bbctl register` ends by printing:

```
Additional bridge configuration details:
* Homeserver domain: beeper.local
* Homeserver URL: https://matrix.beeper.com/_hungryserv/<your-username>
* Your user ID: @<your-username>:beeper.com
```

```bash
# 3. Point the registration at the local bridge port (bbctl proxy forwards there)
sudo -u zalobridge sed -i 's|^url:.*|url: http://127.0.0.1:29350|' registration.yaml
grep -E '^(id|url|sender_localpart):' registration.yaml   # expect id: sh-zalo, url: http://127.0.0.1:29350

# 4. Create config.yaml from the example and edit it
sudo -u zalobridge -H cp /opt/zalo-bridge/app/config.yaml.example config.yaml
sudo -u zalobridge -H nano config.yaml
chmod 600 config.yaml registration.yaml
```

Fill these `config.yaml` fields:

| Field | Set to | From the `bbctl register` output |
|-------|--------|----------------------------------|
| `matrix.homeserverUrl` | `https://matrix.beeper.com/_hungryserv/<your-username>` | "Homeserver URL" |
| `matrix.domain` | `beeper.local` | "Homeserver domain" |
| `matrix.owner` | `"@<your-username>:beeper.com"` (keep the quotes) | "Your user ID" |
| `matrix.registrationPath` | `registration.yaml` (default, relative to `data/`) | - |
| `matrix.port` | `29350`: must equal the port in registration.yaml `url:` | - |

Leave `zalo.credsPath`, `bridge.dbPath` and `network.logoPath` at their defaults. If the
E2EE feature is deployed, also see the `e2ee:` section of `config.yaml.example`; its
passphrase is already in `bridge.env`.

```bash
# 5. Validate config.yaml without starting anything
sudo -u zalobridge -H node --input-type=module -e \
  'const { loadConfig } = await import("/opt/zalo-bridge/app/src/config.ts"); const c = loadConfig(); console.log("config ok for", c.matrix.owner)'

# 6. Back up the generated passphrase file (it is never printed by deploy.sh). If it is
#    lost, the saved Zalo session can't be decrypted; you then just `login` again.
cat /etc/zalo-bridge/bridge.env    # copy into 1Password
```

### Coming from the Mac setup (optional)

Only one copy of the bridge may run. Two proxies for `sh-zalo` keep replacing each
other's websocket, and two Zalo listeners kick each other. **Before enabling here**, stop
the Mac agents and any `npm run dev`:

```bash
# on the Mac
launchctl unload ~/Library/LaunchAgents/dev.beeper-zalo.bridge.plist ~/Library/LaunchAgents/dev.beeper-zalo.proxy.plist
```

To keep existing portal rooms (instead of the server creating duplicates), copy the
Mac's mapping DB. In the Mac repo checkout, run the following after stopping the agents:

```bash
sqlite3 bridge.db 'PRAGMA wal_checkpoint(TRUNCATE);'
scp bridge.db matrix-server:/opt/zalo-bridge/data/bridge.db
ssh matrix-server 'chown zalobridge:zalobridge /opt/zalo-bridge/data/bridge.db && chmod 600 /opt/zalo-bridge/data/bridge.db'
```

For Zalo, simply `login` again from Beeper (step "Zalo login" below) rather than copying
the Mac's session files.

## Start and enable

```bash
systemctl enable --now zalo-bridge-proxy.service zalo-bridge.service
systemctl status zalo-bridge zalo-bridge-proxy
journalctl -u zalo-bridge -u zalo-bridge-proxy -f
```

Healthy output: the proxy logs a websocket connection, and the bridge logs
`Appservice listening on localhost:29350`. If a unit says "start condition unmet",
`config.yaml`, `registration.yaml` or the bbctl login (`data/.config/bbctl/config.json`)
is missing.

## Zalo login

In Beeper, open the chat with `@sh-zalobot:beeper.local`, send `login`, and scan the QR
code with the Zalo phone app. Other bot commands: `ping`, `status`, `logout`, `sync`, `history [days]` (pull older history from the phone; confirm on the phone), `stickers` (list/import Zalo sticker packs). See `docs/OPERATIONS.md` for what each does and the quirks behind them.

## Day-to-day

```bash
journalctl -u zalo-bridge -f                 # bridge logs (add -u zalo-bridge-proxy for both)
journalctl -b -u zalo-bridge                 # since the last (nightly) reboot
systemctl restart zalo-bridge                # restarts the proxy too (PartOf)
systemctl restart zalo-bridge-proxy          # proxy only; the bridge re-asserts its state
systemctl stop zalo-bridge                   # stops both
systemctl disable --now zalo-bridge zalo-bridge-proxy

# CLI helpers read config.yaml from the cwd
cd /opt/zalo-bridge/data && sudo -u zalobridge -H node ../app/bin/read.ts <name|threadId> 10
cd /opt/zalo-bridge/data && sudo -u zalobridge -H node ../app/bin/send.ts <name|threadId> "hello"
```

More symptoms and fixes: `docs/troubleshooting-runbook.md`. That runbook's
launchd/`logs/` commands map to `systemctl`/`journalctl` here.
