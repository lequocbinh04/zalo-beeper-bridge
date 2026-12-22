# Operations handbook

Everything needed to run, redeploy and extend this bridge without the history of the
sessions that built it. Step-by-step server setup lives in
[`deploy/README-server.md`](../deploy/README-server.md); this file is the "why" and the
map of the code, plus every quirk we hit in production.

- Repository: `khang00/zalo-beeper-bridge`, branch `feat/zalo-missing-features`
  (fork of `lequocbinh04/zalo-beeper-bridge`, on top of `b1nhm1nh`'s fixes).
- Runtime: Node 24 runs the TypeScript directly (`erasableSyntaxOnly`,
  `verbatimModuleSyntax`, `.ts` imports, no build step).
- Libraries: `zca-js` (unofficial Zalo Web API, **vendored**, see below),
  `matrix-appservice-bridge` 11 (`@vector-im/matrix-bot-sdk`), `better-sqlite3`,
  `@matrix-org/matrix-sdk-crypto-nodejs` (E2EE), `vitest`.

## 1. What the bridge does (feature map)

| Area | What it does | Key files |
|---|---|---|
| Portals | One Matrix room per Zalo DM/group. DMs are created by the contact's ghost (`is_direct`), groups by the bot. Network branding (`m.bridge`, Zalo logo). | `src/bridge/portal-manager.ts`, `src/matrix/network-branding.ts`, `src/bridge/puppet-registry.ts` |
| Owner joined at creation | `createRoom` sends `com.beeper.auto_join_invites: true` + `com.beeper.initial_members: [owner]` (what bridgev2 does on hungryserv), so chats never land in Beeper's **Requests**. Fallback `ensureOwnerJoined` + a startup sweep `joinOwnerToExistingPortals`. | `portal-manager.ts` |
| Text, replies, mentions, reactions, read receipts | Both directions. Reactions limited to the 12 emoji Zalo maps natively. | `src/bridge/inbound-handler.ts`, `outbound-handler.ts`, `mentions.ts`, `src/zalo/reaction-map.ts` |
| Media | Photos, video (with thumbnail; outbound transcoded to H.264/AAC MP4 when needed), voice notes (OGG/Opus in, M4A/AAC out), files, GIFs (native animated GIF out), links/contact cards/locations (in). ffmpeg capped by duration (`-t`), size (`-fs`), 2 concurrent slots. Per-portal outbound queue (`whenIdle()`), upload timeouts. | `src/bridge/media-handler.ts`, `transcode.ts`, `outbound-handler.ts`, `src/matrix/e2ee/room-media.ts` |
| Echo suppression | Own phone messages are double-puppeted as the owner; events the bridge posted are never re-sent to Zalo. | `src/bridge/echo-suppressor.ts` |
| Recalls | Zalo "unsend" redacts the bridged message; Beeper redactions recall on Zalo. Historical recalls become tombstones. | `src/bridge/recall-handler.ts` |
| History | Keeps real Zalo timestamps. Uses Beeper batch send (`com.beeper.batch_sending`, `POST /_matrix/client/unstable/com.beeper.backfill/rooms/{id}/batch_send`) and falls back to `?ts=` sends on `M_FORBIDDEN`. Old history lands read and silent (`backfill.unreadHoursThreshold`). | `src/matrix/historical-send.ts`, `src/bridge/sync-manager.ts` |
| `sync` command | Pre-creates portals for pinned chats + top groups, backfills recent group (cloud messages) and DM history. | `sync-manager.ts` |
| `history [days]` | Real backfill via Zalo's **"Sync messages from phone"** (zca-js `syncMessages`). You confirm on the phone; a second request within minutes is auto-confirmed. Default 14 days, max 90, up to 50 conversations. | `sync-manager.ts`, `src/zalo/sync-history.ts`, `zalo-client.ts` |
| Room features | Publishes `com.beeper.room_features` (state keys `<domain>/<appservice-id>` and `""`) so Beeper's composer enables stickers, GIFs, voice, files and the supported reactions. Re-sent only when the feature id changes (`portal_room_features` table). | `src/matrix/room-features.ts`, `portal-manager.ts` |
| Stickers | Inbound `m.sticker` carries `com.zalo.sticker {id, catId, type}`; outbound goes native via `api.sendSticker` when that identity (or an imported pack mapping) is found, otherwise as an image. | `src/bridge/sticker.ts`, `media-handler.ts`, `outbound-handler.ts` |
| Sticker packs | `stickers` command imports Zalo packs into a bot-owned "Zalo stickers" personal-filtering space as `m.room.image_pack` state (mautrix shape, `fi.mau.bridged_pack`). Portals become space children so the packs show in every Zalo chat's picker. "Uninstall" in Beeper is honoured. | `src/bridge/sticker-packs.ts`, `src/zalo/sticker-catalog.ts`, [`docs/sticker-packs.md`](sticker-packs.md) |
| E2EE (opt-in) | Bridge-bot crypto device; new portals encrypted; messages, media and history encrypted before reaching Beeper; fails closed. `e2ee.enabled: false` by default. | `src/matrix/e2ee/*`, [`docs/e2ee-design.md`](e2ee-design.md) |
| Transactions | Acks every appservice transaction within `matrix.transactionAckTimeoutMs` (default 8000, range 1000–9500) because `bbctl proxy` gives up after 10 s; ordered intake, per-handler failure isolation, txnId dedup over the last 500. Bot commands run detached. | `src/matrix/appservice.ts`, `src/index.ts` |
| Bridge state | Publishes Beeper remote state (CONNECTED / TRANSIENT_DISCONNECT / …) with a heartbeat so the network chip never expires. | `src/matrix/beeper-bridge-state.ts` |
| Rate limiting / safety | Outbound messages limited (`zalo.messagesPerMinute`, `burst`); listener reconnects with backoff and pauses on ban-suspicion signals. | `src/zalo/rate-limiter.ts`, `listener-manager.ts` |
| Credentials | Zalo session stored AES-256-GCM encrypted (`ZBENC2` envelope), key derived from `ZALO_CREDS_PASSPHRASE`. | `src/zalo/credential-store.ts` |
| Debug tap | With `logging.level: debug`, unrecognized websocket frames are logged (for capturing e.g. an edit event). | `src/zalo/raw-frame-tap.ts` |

Bot commands (DM `@sh-zalobot:beeper.local`): `ping`, `login`, `logout`, `status`,
`sync`, `history [days]`, `stickers`, `stickers import <id…>|all`,
`stickers remove <id>`, `stickers search <word>`.

## 2. The vendored zca-js

`package.json` depends on `file:vendor/zca-js-2.4.0-fix407-2d46d9e.tgz`, a build of
**`khang00/zca-js` branch `fix/libzproto-sync-407`** (commits `25360c2`, `2d46d9e` on top
of upstream 2.4.0).

Why: Zalo shipped a new `libzproto` wasm (upstream issue
[RFS-ADRENO/zca-js#407](https://github.com/RFS-ADRENO/zca-js/issues/407)). It renumbered
the wasm-bindgen allocator exports (`__wbindgen_export_1` = malloc, `_2` = realloc,
`_3` = free) and added `__wbindgen_error_new`, so stock 2.4.0's `syncMessages` (used by
`history`) failed with "unknown import wbg.__wbindgen_error_new". The fix finds the
allocator by name/parameter count, provides the standard `__wbindgen_*` intrinsics,
passes the 13th `decryptMetadata` argument as None, replaces a crashed instance, reuses a
fresh `transfer_after_login` key (< 2 min) and adds opt-in step logs
(`ZCA_JS_SYNC_DEBUG=1`).

Rebuild the tarball after changing the fork:

```bash
cd zca-js                                   # clone of khang00/zca-js
git checkout fix/libzproto-sync-407
npm ci
# upstream's build script needs bun; without bun run the same steps with node:
node scripts/buildAPI.js && npx rimraf dist && npx tsc && npx rollup -c rollup.config.js
npm pack --ignore-scripts                   # -> zca-js-2.4.0.tgz
cp zca-js-2.4.0.tgz ../zalo-beeper-bridge/vendor/zca-js-2.4.0-fix407-<commit>.tgz
cd ../zalo-beeper-bridge
# point package.json at the new file, then:
npm install && npx tsc --noEmit -p . && npx vitest run --exclude ".claude/**" --exclude "node_modules/**"
```

Drop the vendored copy once upstream releases a version with the fix.

Other zca-js 2.4.0 facts the code relies on: ws `cmd 551` carries DMs (deduplicated with
the older path); `getGroupChatHistory` is gone, `getCloudMessage` replaces it but only
returns messages from after the current login (hence `history`); the service map lives
on the **API object** (`api.zpwServiceMap`), not on the `custom()` context.

## 3. Server layout

```
/opt/zalo-bridge/app     code + node_modules (rsync target, read-only at runtime)
/opt/zalo-bridge/data    0700, cwd and $HOME of user `zalobridge`:
                         config.yaml, registration.yaml, bridge.db*, Zalo session,
                         bridge-crypto/ (E2EE), .config/bbctl/config.json (bbctl login)
/etc/zalo-bridge/bridge.env   root 0600: ZALO_CREDS_PASSPHRASE, ZALO_BRIDGE_E2EE_PASSPHRASE
                              (+ optional ZCA_JS_SYNC_DEBUG=1)
systemd: zalo-bridge.service (node src/index.ts on 127.0.0.1:29350)
         zalo-bridge-proxy.service (bbctl proxy -r registration.yaml; PartOf the bridge)
```

No inbound ports: `bbctl proxy` holds an outbound websocket to Beeper's hungryserv.

`deploy/deploy.sh` (run from the Mac, `DEPLOY_HOST=<ssh alias>`) creates the user,
directories and `bridge.env` (random values, never printed or overwritten), rsyncs the
tree (excluding secrets/state/agent files), runs `npm ci --omit=dev` when the lockfile
or Node changed, smoke-tests the native modules, installs the units and restarts them
only if they are already enabled.

First-run order (details in `deploy/README-server.md`):

1. Prerequisites as root: Node 24 (NodeSource), `ffmpeg`, `rsync`, `bbctl` for the
   server's architecture (`dpkg --print-architecture` → `bbctl-linux-arm64` or
   `bbctl-linux-amd64`, verify against the release's `sha256sums.txt`).
2. `deploy/deploy.sh`.
3. `bbctl login` as `zalobridge`, **typed by a human in a real terminal** (it prompts for
   the email and the emailed code; input does not reach programs started from Claude's
   terminal tabs). Alternative: copy an existing bbctl `config.json` from another service
   user on the same host and change `environments.prod.bridge_data_dir` to
   `/opt/zalo-bridge/data/.local/share/bbctl/prod`; it stores the original user's path
   and bbctl fails with "mkdir …: permission denied" otherwise.
4. `bbctl register -o registration.yaml sh-zalo` (returns the existing registration and
   tokens if `sh-zalo` already exists), set `url: http://127.0.0.1:29350`.
5. `config.yaml` from `config.yaml.example`: `matrix.homeserverUrl`
   (`https://matrix.beeper.com/_hungryserv/<beeper-username>`), `matrix.domain`
   (`beeper.local`), `matrix.owner` (`"@<beeper-username>:beeper.com"`), port 29350;
   keep `logging.level: info`.
6. Back up `bridge.env` (1Password). `systemctl enable --now zalo-bridge-proxy zalo-bridge`.
7. In Beeper: `login` to the bot, scan the QR; then `sync`, `history 30` (confirm on the
   phone), `stickers` / `stickers import <id>`.

Only one copy may run: two proxies for `sh-zalo` replace each other's websocket and two
Zalo listeners kick each other. Stop the old host before enabling a new one.

## 4. Beeper / hungryserv quirks we hit

- **Requests**: rooms where the owner was only invited (even if joined a second later)
  are filed under Requests by Beeper Desktop. Creating rooms with
  `com.beeper.auto_join_invites` + `com.beeper.initial_members` avoids it. Already-stuck
  rooms move after a Beeper Desktop reload (Cmd+R) or "Accept".
- **Owner join via the as_token**: hungryserv lets the appservice act as the owner with
  `?user_id=@<owner>:beeper.com` (join works; `joined_rooms` masquerading returns 401).
  `Intent.ensureRegistered()` for the owner fails with `M_EXCLUSIVE`, so the intent is
  marked pre-registered before `join()`.
- **Empty rooms are hidden**; rooms with `com.beeper.inbox.done` account data are in
  Archive ("Done").
- **Composer features** come from `com.beeper.room_features` (mautrix-go
  `event.RoomFeatures`): without it "Add a sticker" is greyed out.
- **bbctl proxy**: 10 s transaction timeout (see Transactions above); its client→bridge
  HTTP proxy forwards every request as `PUT`, so bridgev2-style provisioning endpoints
  cannot work behind it. Beeper Desktop's Settings → Stickers "+" menu also only lists
  networks in its built-in feature table (a custom bridge maps to `bridge-generic`), which
  is why sticker packs are imported by bot command instead.
- **Ghost joins in groups** log one `M_FORBIDDEN user is not invited` before the bot
  invites and retries; harmless. "You are not in that room" at startup is harmless too.
- Batch send is forbidden in ghost-created (non-E2EE) DMs → those rooms fall back to
  `?ts=` sends (handled).

## 5. Zalo quirks

- Pinned conversation ids come prefixed `u<uid>` / `g<groupId>` (`parsePinnedConversationId`
  strips them; unstripped ids made broken portals).
- Phone-sync rows use **mobile** msgTypes (Zalo PC's table, in `src/zalo/sync-history.ts`):
  0 text, 2 doodle, 3/4/31 photo, 6 voice, 10 sticker, 12 link/contact, 18 location,
  19 video, 22 file, 23 GIF, **36 recalled**, 15/24/53 Official-Account content
  (unsupported → placeholder "[Zalo message type not supported]"). Groups can have many
  recalled rows; each becomes a tombstone, like Zalo's own "message recalled".
- Zalo Web allows one session: opening Zalo Web in a browser kicks the bridge.
- `sticker/personalized/list` (own packs) is undocumented; `stickers search <word>` +
  `import <id>` works without it.
- A file genuinely named `null.pdf` is not a bug.

## 6. Secret handling rules

- Never print `registration.yaml`, `bridge.env`, `config.yaml` secrets, bbctl
  `config.json`, Zalo session files or tokens; read single keys and mask values.
- Never grep config files for broad words such as "encryption" (it printed a secret once).
- Inside `ssh '…'` strings, `tr -d "\"\x27"` mangles tokens; use `tr -d "\042\047"`.
- Filter journal output before showing it:
  `journalctl -u zalo-bridge -o cat | grep -v -i -E "token|cookie|imei|secret"`.
- `bbctl login` / passwords / QR scans are done by the user, never pasted into chat.

## 7. Known gaps and ideas

- Render Official-Account content (types 15/24/53 carry readable `content` text) instead
  of placeholders.
- Zalo→Beeper edit sync (no known edit frame; capture one with the debug tap).
- Outbound locations (declared rejected in room features).
- After testing: `logging.level: info`, remove `ZCA_JS_SYNC_DEBUG` from `bridge.env`.
- Zalo still sees the server's datacenter IP; zca-js can take a proxy agent if that ever
  causes trouble.
- `stickers import all` is not throttled; import a few packs at a time.
