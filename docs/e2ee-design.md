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
| `attachments.ts` | Matrix encrypted attachments (AES-256-CTR, SHA-256, JWK). Ready for media code. |

Key behaviours:

- **Fail closed.** If a room's encryption state can't be read, or the crypto device
  is not ready, sends to that room throw instead of going out in plaintext.
  Unencrypted rooms are unaffected.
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
  Beeper, the bridge sees the `m.room.encryption` event, starts encrypting, and on
  the first send invites and joins the bot if it is missing.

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
- **Media is not encrypted until the media code calls `attachments.ts`.** Until
  then, a photo bridged into an encrypted room sends its event body encrypted, but
  the file itself is uploaded in plaintext. See §5.

## 5. Media integration points (for the media and outbound code)

Helpers in `src/matrix/e2ee/attachments.ts`:

- `encryptAttachment`
- `decryptAttachment`
- `toEncryptedFile`
- `withEncryptedFile`
- `mediaSource`
- `ENCRYPTED_UPLOAD_MIMETYPE`

To ask whether a room is encrypted, call
`BridgeCrypto.isRoomEncrypted(intent.matrixClient, roomId)`, passing the *sending*
intent's client. To give handlers access, inject a dependency from `index.ts`:

```ts
isRoomEncrypted: (client, roomId) => e2ee ? e2ee.isRoomEncrypted(client, roomId) : Promise.resolve(false)
```

1. **Zalo→Matrix uploads** (`src/bridge/media-handler.ts`: `bridgeInboundPhoto`,
   and any video/file/voice uploaders the rewrite adds):
   - When the room is encrypted:
     1. `const { ciphertext, info } = encryptAttachment(buffer)`.
     2. `mxc = await intent.uploadContent(ciphertext, { type: ENCRYPTED_UPLOAD_MIMETYPE, name })`.
     3. Send `withEncryptedFile(content, toEncryptedFile(info, mxc))`.
   - Keep `info.mimetype`, `size`, `w` and `h` as the *plaintext* values; they
     travel inside the encrypted event.
   - Thumbnails: pass the encrypted thumbnail as the third argument.
2. **Stickers** (`bridgeInboundSticker`): the mxc cache must be keyed per
   encrypted or plain room. An encrypted upload can't be reused as a plain `url`,
   and vice versa. Whether Beeper renders `file` on `m.sticker` is unverified; if
   in doubt, send the sticker as an encrypted `m.image`.
3. **Matrix→Zalo downloads** (`src/bridge/outbound-handler.ts` `handleMedia`):
   - It already reads `file.url`, but today it would forward **ciphertext** to
     Zalo.
   - Use `const src = mediaSource(content)`, download `src.mxc` with
     `downloadMatrixMedia`, and if `src.file` is set, run
     `decryptAttachment(data, src.file)`.
   - Take the mimetype from `content.info.mimetype`. The download reports
     `application/octet-stream`.
4. **Login QR** (`src/matrix/bot-commands.ts`, the `uploadContent(png …)` call):
   - If the management room is encrypted, upload the QR as an encrypted
     attachment. The QR grants Zalo account access, so it shouldn't sit in
     plaintext on Beeper's media repo.
5. **Avatars and the network logo** (`uploadAvatar` and `network-branding.ts`)
   stay plain. Profile and state media are never encrypted in Matrix.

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
6. Turn on encryption in an old DM portal. The bot is invited and joins, and both
   directions work.
7. Delete the bridge device from Beeper's device list and restart. The bridge
   should create a new device on its own.
8. The bot management room, if Beeper made it encrypted: commands and replies work.
