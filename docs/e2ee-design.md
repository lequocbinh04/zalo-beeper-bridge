# End-to-bridge encryption (E2EE) design

Status: implemented behind `e2ee.enabled` (default `false`). Unit and in-process
interop tests pass. **Not yet verified against a live Beeper account**; see the
live-test checklist at the end.

Without E2EE, portal rooms are unencrypted and Beeper's servers can read every
bridged Zalo message. With E2EE on, portal traffic is Megolm-encrypted between the
user's Beeper devices and the bridge, the same guarantee Beeper's own self-hosted
mautrix bridges give. Zalo itself still sees plaintext, as it always must.

## 1. Feasibility findings (phase 1)

### 1.1 bbctl proxy forwards all E2EE transaction data

Source: `beeper/bridge-manager` `cmd/bbctl/proxy.go`, pinned to `maunium.net/go/mautrix v0.29.0`.

- `proxyWebsocketTransaction` takes each websocket frame, decoded as
  `appservice.WebsocketMessage`, re-encodes `msg.Transaction` with
  `json.NewEncoder` and PUTs it to `/_matrix/app/v1/transactions/{txnId}`.
- mautrix-go `appservice/protocol.go` `Transaction` has stable and unstable fields
  for everything E2EE needs, so all of them survive the re-encode:
  - `to_device` / `de.sorunome.msc2409.to_device`
  - `device_lists` / `org.matrix.msc3202.device_lists`
  - `device_one_time_keys_count` / `org.matrix.msc3202.device_one_time_keys_count`
  - `device_unused_fallback_key_types` / `org.matrix.msc3202.device_unused_fallback_key_types`
  - `ephemeral` / `de.sorunome.msc2409.ephemeral`
- mautrix `event.Event` keeps `to_user_id` and `to_device_id` (MSC2409), so we can
  filter to-device messages to our device.
- Caveat: content is round-tripped through a Go `map[string]any`. Key order may
  change and numbers become float64. Neither matters for E2EE payloads, which are
  ciphertext strings.

### 1.2 What bbctl configures for its bridges

From `bridgeconfig/bridgev2.tpl.yaml`, the template used for every bbctl-managed
mautrix bridge:

```yaml
encryption:
  allow: true
  default: true             # new rooms encrypted
  require: true
  appservice: true          # MSC2409/MSC3202 via transactions, no /sync
  msc4190: false            # bot device created with appservice *login*
  self_sign: false          # bot does not cross-sign itself
  verification_levels: { receive: cross-signed-tofu, send: cross-signed-tofu, share: cross-signed-tofu }
  rotation: { enable_custom: true, milliseconds: 2592000000, messages: 10000 }
```

`appservice: true` means mautrix never runs `/sync` for E2EE (mautrix-go
`bridgev2/matrix/crypto.go` `Start()` only registers transaction listeners). Every
self-hosted Beeper bridge therefore depends on hungryserv putting to-device,
device-list and OTK data into websocket transactions. `msc4190: false` means
hungryserv must accept `m.login.application_service`: mautrix's `loginBot()` fails
with "homeserver does not support appservice login" otherwise. We rely on exactly
these two behaviours, nothing more.

### 1.3 How mautrix-go bridges do E2EE

Sources: mautrix-go v0.29.0 `bridgev2/matrix/crypto.go`, `intent.go` and `crypto/machine.go`.

- **One device.** The bridge bot logs in with `m.login.application_service`. The
  device ID is persisted and re-used on every start; each start mints a fresh
  access token. Then it checks the device's keys are still on the server and
  resets the crypto store if they are not.
- **Ghost and double-puppet messages are encrypted by the bot's device.**
  `ASIntent.SendMessage` calls `Crypto.Encrypt` (the bot's OlmMachine) and then
  sends the resulting `m.room.encrypted` event *as the ghost*. Ghosts have no
  devices. There is no per-ghost device masquerading and no MSC3202 `device_id`
  impersonation, because `msc4190` is off.
- Room keys are shared with joined and invited members, excluding ghosts.
- To-device events not addressed to the bot's user and device are dropped
  (`HandleToDeviceEvent`).
- Reactions are not encrypted unless the MSC4392 option is on, and bbctl's
  template does not set it.
- New rooms get `m.room.encryption` in `initial_state`. The bot is in every
  portal, and `io.element.functional_members` lists it as a service member.

### 1.4 Options in this stack

| Option | Verdict |
|---|---|
| matrix-appservice-bridge `bridgeEncryption` (`EncryptedEventBroker`) | **Unsuitable.** It decrypts by running a `/sync` per user through a pantalaimon proxy, so it needs an extra Python daemon and a sync loop against hungryserv. The bridge also doesn't construct its bot-sdk Appservice with crypto storage. |
| @vector-im/matrix-bot-sdk `Appservice` + `CryptoClient` | **Unsuitable as-is.** `Intent.enableEncryption()` gives *each intent its own device*, via MSC3202 device masquerading or appservice login. That would mean one unverified device per ghost, unlike Beeper's bridges. It also pins a nested `@matrix-org/matrix-sdk-crypto-nodejs@0.4.0`; `scripts/ensure-crypto-native.js` copies the 0.6.6 binary into it purely so the module loads. Its transaction handler only reads the unstable keys, and matrix-appservice-bridge never routes transactions through it anyway. |
| **Rust `OlmMachine` (`@matrix-org/matrix-sdk-crypto-nodejs` 0.6.6, already a dependency) driven directly** | **Chosen.** It reproduces the mautrix model exactly: one bot device encrypts for every intent. It handles store persistence, Olm/Megolm, key sharing and rotation. We own only the HTTP loop, which is about 60 lines. |

Conclusion: feasible, with no new npm dependencies.

## 2. Design

```
Beeper ──ws──> bbctl proxy ──PUT /transactions──> patched onTransaction (appservice.ts)
                                                   │ createTransactionHook
                                                   ├─ crypto.processTransaction(body)   ← to-device keys, device lists,
                                                   │                                      OTK counts, m.room.encryption/member state
                                                   ├─ skip appservice-user echoes
                                                   ├─ m.room.encrypted → crypto.decryptEvent → plaintext event
                                                   └─ existing per-sender dispatcher → index.ts handlers (unchanged)

any intent.sendMessage/sendText/sendEvent → MatrixClient.prototype.sendEvent (wrapped, outgoing.ts)
   └─ room encrypted? → bot OlmMachine.encrypt(members' devices) → sender's client PUTs m.room.encrypted
```

Files (all under `src/matrix/e2ee/`):

| File | Role |
|---|---|
| `bridge-crypto.ts` | Orchestrator. Device setup, transaction intake, decrypt with late-key retry, encrypt for send, bot-join safety net. |
| `olm-engine.ts` | Rust `OlmMachine` wrapper. Outgoing-request loop (keys upload/query/claim, sendToDevice), a lock, encrypt/decrypt. |
| `http.ts` | Fetch-based client authenticated as the bot **device**, plus appservice login and logout. |
| `crypto-store.ts` | On-disk layout: `<storePath>/olm/` (Rust SQLite store), `device.json`, `store.key`. |
| `transaction-data.ts` | Pulls stable/unstable MSC2409/MSC3202 fields out of a transaction, filtered to our device. |
| `room-state.ts` | Caches "is this room encrypted?" and its member list, updated from transactions. |
| `outgoing.ts` | The single choke point: wraps bot-sdk `MatrixClient.prototype.sendEvent`. |
| `attachments.ts` | Matrix encrypted attachments (AES-256-CTR, SHA-256, JWK). |
| `room-media.ts` | Room-aware uploads: plain `url`, or an encrypted attachment referenced by `file` / `thumbnail_file`. Also the plaintext-reference detector used by the encryptor. |

Key behaviours:

- **Fail closed.** If a room's encryption state can't be read, or the crypto device
  is not ready, sends to that room throw instead of going out in plaintext.
  Unencrypted rooms are unaffected.
  - The encryptor also refuses any event for an encrypted room that still carries a
    plaintext `mxc://` reference (`url`, `info.thumbnail_url`, or the same inside
    `m.new_content`). If an upload path ever skips encryption, the send fails visibly
    instead of pointing at plaintext media.
- **Raw sends encrypt themselves.** Historical sends (`historical-send.ts`) are raw
  HTTP and bypass the choke point, so they call `encryptForSend` directly and send
  `m.room.encrypted`. This is the same as mautrix-go:
  - `batch_send`: `bridgev2/matrix/connector.go` `BatchSend` runs `Crypto.Encrypt`
    on every batch event. The type becomes `m.room.encrypted`; sender,
    `origin_server_ts` and the deterministic `event_id` stay as they were.
  - `?ts=` sends: `ASIntent.SendMessage` encrypts first, then PUTs
    `/send/m.room.encrypted/{txnId}?ts=`.
  - If encryption throws, nothing is sent by either route.
- **Device lifecycle** (mirrors mautrix):
  - Appservice-login with the stored device ID, which mints a new token each start.
  - Open the store, upload keys if new, then query our own keys.
  - If the server has no keys or different keys, log out, wipe the store and
    create a new device.
  - Setup failure is fatal at startup, with a hint to set `e2ee.enabled: false`.
- **Late room keys.** An event whose key hasn't arrived is held in memory, up to
  200 events for 60 s, and retried when a transaction brings room keys for that
  room. A late success is dispatched through the normal dispatcher. If the key
  never arrives, the owner gets an `m.notice` saying the message was not sent to Zalo.
- **Cleartext types.** `m.reaction` (like mautrix's default). State events,
  redactions, receipts and typing use other endpoints and stay cleartext, as the
  Matrix spec requires.
- **Fallback keys.** The Rust machine reads an empty "unused fallback keys" list
  as "server has none" and mints a new key, so the last value the server reported
  is repeated for transactions that carry none.
- **New portals** when enabled:
  - `initial_state` gets `m.room.encryption` (megolm, spec-default rotation) and
    `io.element.functional_members: {service_members: [bot]}`.
  - DM portals also invite the bot, and the bot joins before the first message.
    Clients only share room keys with members, so the bot must be in the room.
- **Existing portals stay unencrypted.** If you turn encryption on in one from
  Beeper, the bridge sees the `m.room.encryption` event and starts encrypting.
  - Right away, in the background, the bot is brought in if it is missing
    (`PortalManager.ensureBotInPortal`). In a DM, the peer's ghost (the room's
    creator) invites the bot, then the bot joins. Your client includes the bot's
    device the next time it shares a room key.
  - An undecryptable message triggers the same check, retried every 5 minutes
    after a failure.
  - The "could not decrypt" notice is posted by an intent that is in the room:
    the bot, or else the DM ghost.
- **One-time keys.** mautrix-go omits zero counts, so when the server runs out of
  our one-time keys, bbctl forwards our device's entry as `{}`. That is read as
  `signed_curve25519: 0`, so the machine uploads a fresh batch instead of living
  on its fallback key.
- **Lost `device.json`.** If `device.json` is missing or unreadable while an Olm
  store exists, the crypto identity is reset to a new device, with a warning in
  the log. Otherwise the store would never match the new device and the bridge
  would crash-loop.

## 3. Setup

1. In `config.yaml`:
   ```yaml
   e2ee:
     enabled: true
     storePath: bridge-crypto   # relative to the working directory, like bridge.dbPath
   ```
2. Optional: set `ZALO_BRIDGE_E2EE_PASSPHRASE`, for example in the systemd
   `EnvironmentFile`, to encrypt the store at rest. If unset, a random passphrase
   is generated once into `<storePath>/store.key` (mode 0600). **Never change it
   afterwards**: the store becomes unreadable, and the fix is to delete
   `<storePath>`, which creates a new device.
3. Restart the bridge. The log should show
   `[e2ee] bridge device <ID> ready (curve25519 …, ed25519 …)`.
   - A failure exits the process with `[e2ee] setup failed`.
   - Likely causes: appservice login refused, a store passphrase mismatch, or an
     unwritable `storePath`.
4. **Back up `<storePath>` together with `bridge.db`.** It holds the bridge's
   private keys. Never commit it; `bridge-crypto/` is in `.gitignore`.
5. In Beeper:
   - New Zalo chats appear encrypted. Old chats stay as they were until you enable
     encryption in the chat settings.
   - A device named "Zalo bridge" (`network.name` + " bridge") appears on the
     bridge bot. There is **no verification step to do**:
     - The bridge doesn't cross-sign itself (same as bbctl's `self_sign: false`).
     - It can't complete interactive emoji verification, because the 0.6.6
       binding exposes no SAS API.
   - Messages from Zalo contacts may carry an "unverified" or "sender mismatch"
     shield in some clients. A ghost sends an event encrypted by the bot's
     device, which is inherent to the mautrix model too.
   - If your Beeper client is set to **never send to unverified devices**, it
     won't give the bridge the room key. Your messages to Zalo then fail with the
     bridge's "could not decrypt" notice. Allow unverified devices for these chats.

## 4. Limitations and security notes

- **Key sharing goes to all devices of the room's members**
  (`CollectStrategy.AllDevices`, the equivalent of mautrix `unverified`).
  - The stricter `IdentityBasedStrategy` (only devices cross-signed by their
    owner, MSC4153) makes the Rust SDK refuse to encrypt unless the *bridge bot*
    has its own cross-signing identity. A test confirmed this: "cross-signing is
    not set up on your account".
  - So today a device the homeserver injects into your device list would also
    receive room keys.
  - Hardening path: bootstrap cross-signing for the bot (`bootstrapCrossSigning`,
    then `/keys/device_signing/upload`) and switch to `IdentityBasedStrategy`.
    Whether hungryserv accepts that upload from an appservice user without
    user-interactive auth is unverified; mautrix ties it to MSC4190.
- Incoming messages are accepted from any device of the sender. There is no
  equivalent of mautrix's `verification_levels.send`.
- The binding (0.6.2+) disables automatic room-key forwarding, so the bridge
  won't answer key requests from your other devices.
- Pending undecryptable events live in memory. A restart in that 60 s window drops them.
- **Encrypted uploads carry no file name.** Ciphertext goes up as
  `application/octet-stream` with no `filename`, like mautrix's `UploadMedia` and
  Element. The real name and type travel only inside the encrypted event.
  - Caveat: bot-sdk still appends an empty `filename=` query parameter.
- **Sticker cache.** An encrypted sticker upload, including its key, is cached per
  sticker id and re-used across encrypted rooms, like mautrix-telegram's re-upload
  cache. The plain and encrypted caches never cross.
- **`bin/send.ts` refuses encrypted rooms.** The CLI has no crypto device, and the
  bridge's store must not be opened twice. It only sends after confirming the room
  has no `m.room.encryption` state.
- **Profile media stays plain**, because Matrix never encrypts profile or state
  media. This covers ghost avatars, the remote-profile avatar and the network logo.

## 5. Media integration (implemented)

All uploads to rooms go through `room-media.ts` `uploadRoomMedia(uploader, data,
{type, name}, encrypted)`:

- `encrypted` comes from `BridgeCrypto.isRoomEncrypted(intent.matrixClient, roomId)`,
  asked with the *sending* intent's client.
  - index.ts injects it as `isRoomEncrypted` into `InboundHandler` and the bot-command
    context.
  - A check that throws aborts the upload (fail closed).
- `mediaRef` / `thumbnailRef` give `{url}` or `{file}`, and `{thumbnail_url}` or
  `{thumbnail_file}`.
  - `info.mimetype`, `size`, `w`, `h` and `duration` stay the plaintext values; they
    travel inside the encrypted event.

| Path | Behaviour in an encrypted room |
|---|---|
| Zalo→Beeper photo, video (+ CDN or ffmpeg thumbnail), voice note, file, GIF (`media-handler.ts`) | Encrypted attachment; `file` and `info.thumbnail_file`. |
| Zalo→Beeper sticker | `m.sticker` with `file`. This is the same shape mautrix bridges send to Beeper. Separate encrypted cache. The Zalo identity (`com.zalo.sticker`) is encrypted with the rest of the content. |
| Beeper→Zalo media (`outbound-handler.ts` `handleMedia`) | `mediaSource(content)` picks `file.url`. The download is decrypted with `decryptAttachment` (SHA-256 verified first) before transcoding or sending. A mismatch posts a failure notice; ciphertext never reaches Zalo. The type comes from `info.mimetype`. |
| Beeper→Zalo sticker (`handleSticker`) | A sticker carrying `com.zalo.sticker` is re-sent natively with `sendSticker`; nothing is downloaded. Any other sticker goes through `handleMedia` as above (decrypted, then sent as a photo). |
| Beeper→Zalo video thumbnail | `info.thumbnail_file` is decrypted the same way. If it fails, the bridge falls back to an ffmpeg frame. |
| Login QR (`bot-commands.ts`) | Encrypted attachment if the management room is encrypted. If the room state can't be read, no QR is posted. |
| History (`historical-send.ts`) | `m.room.encrypted` through `batch_send` or `?ts=` (see §2). |

## 6. Live-test checklist (needs a real Beeper account)

1. `[e2ee] bridge device … ready` appears, and on restart the same device ID is
   re-used. This confirms hungryserv accepts appservice login with an existing
   `device_id`.
2. bbctl proxy log lines `Forwarding transaction` show `to_device` and OTK
   counts. Confirm whether the field names are stable or unstable; both are
   handled.
3. Zalo→Beeper in a new portal: the message renders in Beeper with no
   "unable to decrypt".
4. Beeper→Zalo in a new portal: the message arrives on Zalo, and the bridge log
   shows no `cannot decrypt … waiting`.
5. Reply, edit and reaction both ways in an encrypted portal.
6. Turn on encryption in an old DM portal. Within seconds the log shows
   `bridge bot is now in encrypted portal`, and both directions work. The first
   message may still need resending.
7. Delete the bridge device from Beeper's device list and restart. The bridge
   should create a new device on its own.
8. The bot management room, if Beeper made it encrypted: commands and replies
   work, and the login QR renders. That proves an encrypted `m.image`.
9. Zalo→Beeper media in an encrypted portal: photo, video with thumbnail, voice
   note (plays as a voice message), file (right name), GIF and sticker all render.
   - This confirms hungryserv accepts the nameless `application/octet-stream`
     upload.
   - It also confirms Beeper renders `file` on `m.sticker`.
10. Beeper→Zalo media from an encrypted portal: photo, video, voice note and file
    arrive on Zalo intact, not as garbage bytes.
11. Backfill (`sync`) into an encrypted portal: history renders with the original
    timestamps and no "unable to decrypt". Check this for both `batch_send`
    (inserted before the oldest message) and `?ts=` sends.
