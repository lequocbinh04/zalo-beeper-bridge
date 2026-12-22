# Zalo sticker packs in Beeper

How Beeper Desktop imports and shows sticker packs, why our bridge can't use the
Settings → Stickers "+" menu, and what the bridge does instead. Researched on
2026-12-22 against Beeper Desktop (Electron bundle under `/Applications/Beeper Desktop.app`,
read as data, never run), its native client SDK `@beeper/beeper-client-sdk` (Go,
mautrix-go v0.34.0 inside), mautrix-go v0.34.0, mautrix-telegram, and bbctl v0.15.0.

## TL;DR

* The "+" menu can't list Zalo. Desktop only shows an account there when **all** of
  these hold, and a self-hosted, non-official bridge fails the second one no matter
  what the bridge serves:
  1. the bridge's provisioning capabilities say `image_pack_import: true`;
  2. the account's network has `m.sticker` in Desktop's **built-in** feature table
     (generic self-hosted bridges get the `generic` table, which has no `m.sticker`);
  3. the account is CONNECTED.
* bbctl's websocket proxy also sends every proxied provisioning request as **PUT**, so a
  bridge behind `bbctl proxy` can't tell bridgev2's `GET /v3/image_pack/import` (preview)
  apart from `POST` (import).
* **What we do instead:** the bot command `stickers import <id>` creates a bridgev2-style
  *personal filtering space* and publishes Zalo packs into it as `m.room.image_pack` state.
  Desktop counts packs in such spaces as **installed**: they show in Settings → Stickers
  (with "Use in all chats" and "Uninstall") and in the sticker picker of every Zalo chat,
  because portals are children of that space. A sticker picked from one of these packs goes
  to Zalo as a **native** Zalo sticker.

## 1. How Desktop decides which accounts the "+" menu lists

Renderer (`build/renderer/App-*.js`, de-minified names in brackets):

```js
// [eligibleImportAccount] – one entry in the "+" menu
gje = e => {
  let t = e?.bridgeAccountID;
  if (e && t
      && e.provisioningCapabilities?.imagePackImport          // (1)
      && rv(mje(e.platformName), Y.Sticker)                   // (2)
      && I.bridgeStore.isAccountConnected(e.bridgeID, t))     // (3)
    return { bridgeID: e.bridgeID, accountID: t, label: e.accountDisplayName, network: pje(e.platformName) }
}
yje = () => I.accountsStore.orderedAccounts.flatMap(e => gje(e.ai) ?? [])   // the "+" list
```

(1) `imagePackImport` is `provisioningCapabilities.image_pack_import === true`. The main
process loads it once per bridge with `sdk.getProvisioningCapabilities(bridgeID)` (native
SDK, `MatrixClient.GetProvisioningCapabilities`) for every bridge account whose state isn't
UNCONFIGURED, and caches it in IndexedDB (`provisioningCapabilities` key, only cached on
success).

(2) is the blocker. `mje(platformName)` returns
`Mv[W5e[platformName]].defaultFeatures`, or `Mv.generic.defaultFeatures` if the name isn't
known. `rv(features, "m.sticker")` is true only if `features.file["m.sticker"]` exists.
For a self-hosted bridge, `platformName = G5e(provider, bridge.type, bridgeID)`
= `z5e[type] ?? V5e[bridgeID] ?? "bridge-generic"`. `z5e` and `V5e` are hardcoded tables of
official networks (telegram, whatsapp, facebookgo, …). `sh-zalo`, with no type or an
unknown one, becomes `bridge-generic` → `generic` features, and those list image, audio,
video, voice, GIF and file, but **no `m.sticker`**. The only way to pass would be to claim
another network's type (e.g. `telegram`), which would brand Zalo as Telegram everywhere.
Not an option.

`com.beeper.room_features` doesn't matter here (the check uses only the static table), so
our portals advertising `m.sticker` doesn't help.

## 2. The provisioning protocol (for reference)

mautrix-go `bridgev2/matrix/provisioning.go`, mounted at `/_matrix/provision`:

| Route | Handler |
|---|---|
| `GET /v3/capabilities` | `net.GetCapabilities().Provisioning` → `{resolve_identifier, group_creation, image_pack_import}` |
| `GET /v3/image_pack/list?login_id=` | `StickerImportingNetworkAPI.ListImagePacks` → `[]ImagePackMetadata` |
| `GET /v3/image_pack/import?pack_url=&login_id=` | preview: `DownloadImagePack` → pack content |
| `POST /v3/image_pack/import?pack_url=&login_id=` | import: `DownloadImagePack`, `SplitPack` (62 KiB per event), then `Bot.SendState(spaceRoom, "m.room.image_pack", shortcode[.NNN], …)` → `{room_id, event_id(s), state_key(s)}` |

Auth (`AuthMiddleware`): `Authorization: Bearer <shared_secret>`, or a Matrix access token
checked with `/whoami` for the `?user_id=` user when `allow_matrix_auth` is on. bbctl's
bridgev2 template sets `shared_secret` to the account's asmux `login_token` and
`allow_matrix_auth: true`.

Transport for self-hosted bridges: hungryserv → appservice websocket command `http_proxy`
(`HTTPProxyRequest{method, path, query, headers, body}`) → `bbctl proxy`
`proxyWebsocketRequest`, which does `baseURL.JoinPath(path)`, keeps `query` and `headers`
as-is, but builds the request with **`http.MethodPut`**, dropping `method` (true in v0.15.0
and on main). A bridgev2 bridge running its own websocket goes through
`AppService.WebsocketHTTPProxy`, which keeps the method. So even with (2) solved, a bridge
behind `bbctl proxy` would get preview and import as the same PUT.

The Desktop calls: `sdk.listImagePacks(bridgeID, accountID)`,
`sdk.previewImagePack(bridgeID, accountID, url)`, `sdk.importImagePack(bridgeID, accountID, url)`.
The list is filtered to packs with `fi.mau.bridged_pack.url` and `sticker` usage.

## 3. What Desktop treats as an installed pack

Main process (`build/main/app-locales-*.mjs`, table `mx_image_packs`, filled from
`m.room.image_pack` / `im.ponies.room_emotes` state in any synced room):

```sql
-- Settings → Stickers ("installed")
SELECT … FROM mx_image_packs p JOIN threads t ON t.threadID = p.roomID
WHERE t.room_type = 'm.space'
  AND json_extract(t.thread, '$.extra.bridge."com.beeper.room_type.v2"') = 'personal_filtering_space'
-- ownerID = $.extra.bridge.channel."fi.mau.receiver"
-- …plus every pack listed in the m.image_pack.rooms account data ("Use in all chats")

-- Sticker picker in a room: packs in the room and its ancestor spaces (space_children,
-- depth ≤ 5), plus the m.image_pack.rooms packs, plus the personal m.image_pack.
```

`extra.bridge` is the room's `m.bridge` state content (only `m.bridge`, sent by a bridge
user). So a room counts as a personal filtering space when it's created with
`creation_content.type = "m.space"` and its `m.bridge` has
`"com.beeper.room_type.v2": "personal_filtering_space"`. That's what bridgev2's
`UserLogin.GetSpaceRoom` creates (owner at PL 50, bot at 9001; portals added with
`m.space.child` + `via`). Spaces get the pseudo-account `$space`, so they don't show up as
chats.

The Settings → Stickers page per pack: "Show all stickers", "Copy Stickers URL" (if
`fi.mau.bridged_pack`), "Use in all chats" (toggles the pack in `m.image_pack.rooms`),
"Uninstall" (if `fi.mau.bridged_pack`: sends `{}` as the pack's state, so the owner needs
power to send state in the space).

## 4. What Desktop sends when a pack sticker is picked

`StickerPicker` → `composer.addFileBuffers([{buffer, mimeType, size, fileName,
stickerID: image.url, stickerPackImage: {body, info: image.info, source:{roomID, stateKey,
shortcode}, packSource}}])`. Desktop downloads the sticker and hands the bytes to the SDK,
which builds the `m.sticker`. In encrypted rooms it has to re-upload, so the `url` can
differ from the pack's mxc. The image's `info` (a mautrix-go `FileInfo`: known
`fi.mau.bridged_sticker` field plus unknown keys kept in `Extra`) and
`com.beeper.msc4459.image_source_packs` (`{mxc: {room_id, state_key, shortcode}}`) carry the
identity.

## 5. What the bridge publishes

Space (created lazily by the first `stickers import`, id kept in the bridge DB):

* `creation_content: {type: "m.space"}`, preset `private_chat`, name `Zalo stickers`,
  owner invited **and** joined at creation (`com.beeper.auto_join_invites` +
  `com.beeper.initial_members`, as portals do), power levels bot 100 / owner 50;
* `m.bridge` + `uk.half-shot.bridge` (state keys `beeper.local/sh-zalo` and `""`):
  `{bridgebot, creator, protocol: {id: "zalo", …}, channel: {id: "__personal_filtering_space__",
  "fi.mau.receiver": <own Zalo uid>}, "com.beeper.room_type.v2": "personal_filtering_space"}`;
* `m.space.child` (`via: ["beeper.local"]`) for every portal, and for each new portal as it
  is created (`stickers.addPortalsToSpace`, default on). This is what makes the packs show
  in every Zalo chat's picker.

One `m.room.image_pack` per Zalo category, state key `zalo_<catId>` (split into
`zalo_<catId>.001`… above 62 KiB exactly like bridgev2's `SplitPack`, with
`fi.mau.combined_pack_*` keys):

```json
{
  "pack": {
    "display_name": "<category name>", "avatar_url": "mxc://…", "usage": ["sticker"],
    "attribution": "Imported from Zalo",
    "fi.mau.bridged_pack": {"network": "zalo", "url": "zalo://sticker-pack/<catId>"}
  },
  "images": {
    "zalo_<stickerId>": {
      "url": "mxc://…", "body": "<sticker text or 'sticker'>",
      "info": {
        "mimetype": "image/webp", "size": 1234, "w": 130, "h": 130,
        "fi.mau.bridged_sticker": {"network": "zalo", "id": "<stickerId>", "pack_url": "zalo://sticker-pack/<catId>"},
        "com.zalo.sticker": {"id": 0, "catId": 0, "type": 0}
      }
    }
  },
  "com.zalo.sticker_pack": {"id": 0, "name": "<category name>"}
}
```

Images are the same files inbound stickers use (`getStickerCategoryDetail` →
`stickerWebpUrl || stickerUrl`, the animated WebP, not the sprite sheet), uploaded plain
(public Zalo art; the space isn't encrypted).

Outbound: an owner `m.sticker` in a portal resolves to a Zalo sticker by, in order:
`content["com.zalo.sticker"]` (stickers that came in from Zalo), then
`info["com.zalo.sticker"]`, then `info["fi.mau.bridged_sticker"]` with a
`zalo://sticker-pack/` URL, then the pack mxc (`url`, or a key of
`com.beeper.msc4459.image_source_packs`) looked up in the bridge DB. A match goes out with
`api.sendSticker`. Anything else still goes as an image, as before.

Zalo side: the account's own packs come from `GET {sticker}/api/message/sticker/personalized/list`
(`params = AES({imei})` → `{sticker_cates: [catId…], version, expired_time}`). zca-js
2.4.0 has no wrapper for it, so it goes through `api.custom`. Names and icons come from
`getStickerCategoryInfo`, stickers from `getStickerCategoryDetail`. Category `0` is
Zalo's built-in pack and can't be fetched, so it's skipped.

## 6. Not verified (no live account or client was used)

* The exact `personalized/list` response shape comes from a third-party Zalo client
  (`ngxccc/alolite`). The parser accepts numbers, numeric strings and
  `{cate_id|cateId|id}` objects. If it ever returns nothing, `stickers search <word>`
  (zca-js `searchSticker`) finds pack ids, and `stickers import <id>` works with any id,
  including the `catId` in a received sticker's `com.zalo.sticker`.
* What exactly the native SDK puts into the outgoing `m.sticker` (whether `info` keeps
  `com.zalo.sticker`, whether the mxc is reused). The resolver tries every carrier
  listed above, so any one of them is enough.
* Whether Desktop shows a pack's owner label: it does only for "+"-eligible accounts,
  so Zalo packs show without an account label.
* Whether hungryserv honours `power_level_content_override` and `creation_content.type`
  on bot-created rooms as it does for bridgev2's spaces (same request shape), and how
  quickly Desktop's state sync picks up a newly created space. If the packs don't show
  after an import, restarting Beeper Desktop makes it refetch space state
  (`[ImagePackBackfill]`).
* Zalo's API wasn't called. Nothing was run against the server or a real Beeper account.
