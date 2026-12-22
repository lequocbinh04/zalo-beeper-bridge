# zalo-beeper-bridge

A self-hosted [Matrix](https://matrix.org/) application service that bridges a personal **Zalo** account into **[Beeper](https://www.beeper.com/)** (or any Matrix homeserver). Built on Node.js + TypeScript, [`zca-js`](https://github.com/RFS-ADRENO/zca-js) (unofficial Zalo Web API) and [`matrix-appservice-bridge`](https://github.com/matrix-org/matrix-appservice-bridge), connected to Beeper through [`bbctl`](https://github.com/beeper/bridge-manager).

> **⚠️ Unofficial & at your own risk.** `zca-js` talks to Zalo Web by reverse engineering, which violates Zalo's ToS and **can get your account locked or banned**. There is no official personal-messaging API for Zalo. Use a dedicated/secondary account if you are not willing to risk your main one. This project is an enthusiast tool, not a supported product.

## Features

| Area | Zalo → Beeper | Beeper → Zalo |
|------|:---:|:---:|
| Text (DM + group) | ✅ | ✅ |
| Photos | ✅ | ✅ |
| Videos | ✅ (with thumbnail) | ✅ (native, inline-playable; transcoded to H.264/AAC MP4 when needed) |
| Voice notes | ✅ (transcoded to OGG/Opus voice messages) | ✅ (native Zalo voice; transcoded to M4A/AAC) |
| Files | ✅ | ✅ |
| GIFs | ✅ | ✅ (native animated Zalo GIF) |
| Links / shared cards, contact cards, locations | ✅ | — |
| Stickers | ✅ (native `m.sticker`) | ✅ (native Zalo sticker when it came from Zalo or from an imported Zalo pack; other stickers are sent as an image) |
| Zalo sticker packs in Beeper | ✅ (`stickers import`: Settings → Stickers + the sticker picker) | n/a |
| Reactions | ✅ | ✅ |
| Replies / quotes | ✅ | ✅ |
| Message recall | ✅ (redacts the bridged message) | ✅ |
| Read receipts | ✅ | ✅ |
| Typing indicators | — (disabled) | — (disabled) |
| Own messages sent from the phone | ✅ (double-puppeted) | n/a |
| History backfill | ✅ (original timestamps and order) | n/a |
| End-to-bridge encryption | ✅ (opt-in, `e2ee.enabled`) | ✅ |

Plus: ghost users with real names + avatars, portal rooms auto-created on first message, a `sync` command to backfill pinned conversations, groups and recent DMs, Zalo network branding (name + logo), Beeper remote-account state publishing (CONNECTED / TRANSIENT_DISCONNECT / DISCONNECTED / LOGGED_OUT, kept fresh by a heartbeat so the network chip never silently expires), listener auto-reconnect with exponential backoff, conservative outbound rate limiting, and encrypted credential storage at rest.

**Media** conversion uses `ffmpeg`/`ffprobe` (paths under `media:` in `config.yaml`). Without them, voice notes and videos fall back to plain file sends. Conversions are capped in duration, output size and concurrency.

**History** keeps each message's real Zalo timestamp. When hungryserv advertises `com.beeper.batch_sending`, older history is inserted before existing messages via Beeper's batch-send API; otherwise messages are sent with `?ts=`. Catch-up history (messages that arrived while the bridge was down) notifies normally; history older than `backfill.unreadHoursThreshold`, your own messages, and `sync` backfill land silently as read. Zalo has no per-DM history API, so DM backfill pages through recent messages across all DMs (bounded by `backfill.dm*`); group backfill uses Zalo's cloud-message API, which may only return messages from after this login.

**Sticker packs** ([`docs/sticker-packs.md`](docs/sticker-packs.md)): Beeper's Settings → Stickers "+" menu only lists official networks, so Zalo isn't there. Send `stickers` to the bot to list your Zalo packs, then `stickers import <pack id>` (or `stickers import all`). The packs go into a "Zalo stickers" space the bridge creates (Beeper doesn't show spaces as chats), appear under Settings → Stickers as installed, and show in the sticker picker of every Zalo chat. "Use in all chats" there makes them available everywhere, and "Uninstall" removes them. A sticker sent from one of these packs arrives in Zalo as the real Zalo sticker.

**Encryption** (off by default, see [`docs/e2ee-design.md`](docs/e2ee-design.md)): the bridge bot gets its own crypto device, new portals are created encrypted, and messages, media and backfilled history are encrypted before they reach Beeper's servers. Anything that cannot be encrypted fails instead of being sent in plaintext.

Typing indicators are disabled in both directions (inbound mirroring was switched off in `0e7aaef`); the plumbing is in place — uncomment the `typing` handlers in `src/index.ts` to re-enable. Edits made in Beeper are re-sent to Zalo as a fresh message (Zalo has no edit API), not an in-place edit.

**Not implemented:** Zalo→Beeper edit sync (no Zalo Web client library exposes an edit event; with `logging.level: debug` the bridge logs unrecognized frames so one can be captured), outbound locations. Portals publish `com.beeper.room_features`, so Beeper's composer only offers what the bridge can deliver (stickers, GIFs, voice, files, the reactions Zalo supports).

## Requirements

- macOS or Linux (Windows via WSL)
- Node.js 22+ (uses native TypeScript execution — no build step)
- A Beeper account and [`bbctl`](https://github.com/beeper/bridge-manager)
- `ffmpeg` and Python 3 (bbctl prerequisites; the bridge also uses `ffmpeg`/`ffprobe` for voice and video conversion)
- A Zalo account you can log in to by scanning a QR code

## Setup

### 1. Install and register with Beeper

```bash
# Install bbctl (macOS arm64 shown; see releases for your platform)
curl -sL -o ~/.local/bin/bbctl \
  https://github.com/beeper/bridge-manager/releases/latest/download/bbctl-macos-arm64
chmod +x ~/.local/bin/bbctl

bbctl login                              # log in to your Beeper account
bbctl register -o registration.yaml sh-zalo
```

Edit the generated `registration.yaml` and set the `url` field to the local port the bridge listens on:

```yaml
url: http://localhost:29350
```

### 2. Configure the bridge

```bash
npm install
cp config.yaml.example config.yaml
```

Fill in `config.yaml` with the values printed by `bbctl register` (homeserver URL, domain, your Beeper Matrix ID):

```yaml
matrix:
  homeserverUrl: https://matrix.beeper.com/_hungryserv/<your-beeper-username>
  domain: beeper.local
  registrationPath: registration.yaml
  port: 29350
  # Your own Beeper Matrix ID. Only this user may issue bot commands (login/logout/
  # status/sync) and only their rooms are treated as management chats.
  owner: "@<your-beeper-username>:beeper.com"
zalo:
  credsPath: zalo-creds.session.json     # encrypted at rest; never commit
  messagesPerMinute: 60                   # token-bucket pacing; burst 30 goes through instantly
bridge:
  dbPath: bridge.db
  mediaMaxBytes: 10485760
logging:
  level: info
```

### 3. Run

Run the bridge and the bbctl proxy side by side (two terminals, or a process manager):

```bash
npm run dev                               # the appservice on localhost:29350
bbctl proxy -r registration.yaml          # proxies Beeper <-> the bridge over a websocket
```

The bridge writes its own diagnostics to stdout; for 24/7 operation under launchd, copy `deploy/launchd/*.plist` to `~/Library/LaunchAgents/` and replace the `REPLACE_WITH_*` placeholders with your absolute Node/repo paths (launchd does not expand `~`). Both plists log into `logs/` inside the repo — the bridge creates that directory on boot, but create it once yourself (`mkdir -p logs`) before the first launchd start, since launchd opens the log files before the process runs. See `docs/deployment-guide.md` and `docs/troubleshooting-runbook.md`.

On a Linux server, use the systemd units in `deploy/systemd/` and `deploy/deploy.sh` instead; `deploy/README-server.md` walks through the bbctl login/register and first start, and [`docs/OPERATIONS.md`](docs/OPERATIONS.md) is the operations handbook (feature map, server layout, Beeper/Zalo quirks, secret-handling rules, known gaps).

### 4. Log in to Zalo

In Beeper, open a chat with the bridge bot `@sh-zalobot:beeper.local` and send:

```
login
```

Scan the QR image it posts with the Zalo app on your phone and confirm. Once you see the listener connect, message the account from another Zalo user and the chat appears in Beeper.

> **Single-listener constraint:** Zalo Web allows only one active session. If you open Zalo Web in a browser while the bridge runs, the bridge listener is kicked. Use the phone app alongside the bridge, not Zalo Web.

## Bot commands

Send these to the bridge bot in its management chat (owner only):

| Command | Action |
|---------|--------|
| `ping` | health check (`pong` + uptime) |
| `login` | start QR login to Zalo |
| `logout` | log out and clear saved credentials |
| `status` | login state, listener state, uptime |
| `sync` | pre-create portals for pinned conversations + top groups and backfill recent group and DM history (silently, with original timestamps) |
| `history [days]` | pull older DM and group history from your phone (Zalo's "Sync messages from phone"; confirm on the phone). Default 14 days, max 90 |
| `stickers` | list your Zalo sticker packs (id, name, whether it's already in Beeper) |
| `stickers import <id> [<id>…]` / `stickers import all` | add Zalo sticker packs to Beeper (run again to refresh a pack) |
| `stickers remove <id>` | take an imported pack out of Beeper |
| `stickers search <word>` | find packs whose stickers match a keyword (to import packs you don't own yet) |

## Architecture

```
Zalo servers
   │  (zca-js: QR login, cookie persistence, WebSocket listener)
   ▼
src/zalo/*        normalized events, reconnect/backoff, rate limiting, reaction map
   ▼
src/bridge/*      portal rooms, ghost users, SQLite mapping store, echo suppression,
                  inbound/outbound handlers, presence, media, sync
   ▼
src/matrix/*      matrix-appservice-bridge (Bridge + Intents), network branding, bot commands
   ▼
bbctl proxy  ──►  Beeper Matrix server  ──►  Beeper clients
```

- **Mapping store** (`better-sqlite3`): portals, puppets, and message dedup keyed by Zalo `msgId`, with `cliMsgId` / quote / direction for reactions, recall and receipts.
- **Echo suppression:** outbound sends are matched against their own `selfListen` echo (by `msgId`, with a content/URL fallback) so the bridge never re-posts what you just sent.
- **Double-puppeting:** on Beeper's single-tenant hungryserv the appservice token can act as the owner, so messages you send from the Zalo phone app appear in Beeper on the right-hand side.

## Development

```bash
npm run typecheck     # tsc, strict, no emit
npm run lint          # eslint (flat config)
npm test              # vitest
```

Source lives under `src/` (ESM TypeScript run directly by Node 22+). All `zca-js` runtime usage is confined to `src/zalo/zalo-client.ts` so upstream breakage is contained to one module.

`zca-js` is **vendored** (`vendor/zca-js-2.4.0-fix407-*.tgz`), built from [khang00/zca-js `fix/libzproto-sync-407`](https://github.com/khang00/zca-js/tree/fix/libzproto-sync-407), which fixes Zalo's new `libzproto` for "sync messages from phone" ([RFS-ADRENO/zca-js#407](https://github.com/RFS-ADRENO/zca-js/issues/407)). How to rebuild it: [`docs/OPERATIONS.md`](docs/OPERATIONS.md#2-the-vendored-zca-js).

## Security & privacy

- Zalo session credentials are stored **AES-256-GCM encrypted** at rest (`src/zalo/credential-store.ts`), with the key in a sibling `0600` file. Never commit `zalo-creds.*`, `config.yaml`, `registration.yaml`, or `bridge.db` — they are gitignored.
- The bridge runs entirely on your machine; message content is only ever sent to Beeper (your homeserver) and Zalo. With `e2ee.enabled: true`, content reaching Beeper is end-to-end encrypted between the bridge and your Beeper devices.
- Outbound traffic is rate-limited and the listener pauses on ban-suspicion signals to reduce risk to the account.

## Acknowledgements

- [zca-js](https://github.com/RFS-ADRENO/zca-js) — the unofficial Zalo Web API this bridge is built on (vendored with a libzproto fix from [khang00/zca-js](https://github.com/khang00/zca-js))
- [matrix-appservice-bridge](https://github.com/matrix-org/matrix-appservice-bridge)
- [Beeper Bridge Manager](https://github.com/beeper/bridge-manager)
- Patterns studied from the [mautrix](https://github.com/mautrix) bridge family

## License

MIT — see [LICENSE](./LICENSE). Not affiliated with Zalo/VNG or Beeper.
