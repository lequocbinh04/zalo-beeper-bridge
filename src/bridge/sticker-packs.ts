// Zalo sticker packs in Beeper (docs/sticker-packs.md). Beeper Desktop's Settings →
// Stickers "+" menu only offers official networks, so packs are published the other way
// it reads them: as `m.room.image_pack` state in a bridgev2-style "personal filtering
// space" (an m.space whose m.bridge says `personal_filtering_space`). Desktop lists packs
// there as installed, and offers them in the sticker picker of every room under the space
// — so Zalo portals are added as space children. Each pack image carries its Zalo identity
// (`fi.mau.bridged_sticker` + `com.zalo.sticker`), and the bridge DB maps every uploaded
// mxc back to its sticker, so a sticker picked from these packs goes to Zalo natively.
import { imageSize } from "image-size";
import type { Bridge, WeakEvent } from "matrix-appservice-bridge";
import { fetchMediaCapped, type FetchedMedia } from "./media-handler.ts";
import type { MappingStore, StickerImageRow } from "./mapping-store.ts";
import { parseZaloStickerRef, stickerIdentity, ZALO_STICKER_KEY } from "./sticker.ts";
import type { NetworkBranding } from "../matrix/network-branding.ts";
import type { ZaloPackSticker, ZaloStickerCategory } from "../zalo/sticker-catalog.ts";
import type { ZaloStickerRef } from "../zalo/types.ts";

export const IMAGE_PACK_EVENT_TYPE = "m.room.image_pack";
const UNSTABLE_IMAGE_PACK_EVENT_TYPE = "im.ponies.room_emotes";
/** Per-image sticker identity (mautrix-go event.BridgedSticker, a known FileInfo field). */
export const BRIDGED_STICKER_KEY = "fi.mau.bridged_sticker";
/** Pack-level origin (event.BridgedStickerPack): enables "Copy Stickers URL" and "Uninstall". */
export const BRIDGED_PACK_KEY = "fi.mau.bridged_pack";
/** `{mxc: {room_id, state_key, shortcode}}` on a sticker picked from a pack (MSC4459). */
export const IMAGE_SOURCE_PACKS_KEY = "com.beeper.msc4459.image_source_packs";
/** Top-level pack key with the Zalo category it was imported from. */
export const ZALO_STICKER_PACK_KEY = "com.zalo.sticker_pack";
/** Identifies a Zalo pack in `fi.mau.bridged_*` (`zalo://sticker-pack/<catId>`). */
export const STICKER_PACK_URL_PREFIX = "zalo://sticker-pack/";
/** bridgev2 provisionutil.MaxPackBytes: one state event stays below this. */
export const MAX_PACK_BYTES = 62 * 1024;
/** bridge_kv key of the sticker space room id */
export const STICKER_SPACE_KEY = "sticker_space_room";

export function packStateKey(catId: number): string {
  return `zalo_${catId}`;
}

export function packUrl(catId: number): string {
  return `${STICKER_PACK_URL_PREFIX}${catId}`;
}

function packUrlCatId(url: unknown): number | undefined {
  if (typeof url !== "string" || !url.startsWith(STICKER_PACK_URL_PREFIX)) return undefined;
  const rest = url.slice(STICKER_PACK_URL_PREFIX.length);
  return /^\d{1,15}$/.test(rest) ? Number(rest) : undefined;
}

export function stickerShortcode(stickerId: number): string {
  return `zalo_${stickerId}`;
}

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Pack content
// ---------------------------------------------------------------------------

/** One uploaded sticker as it goes into a pack. */
export interface PackImage {
  stickerId: number;
  catId: number;
  type?: number;
  text: string;
  mxcUrl: string;
  mimetype: string;
  size: number;
  width?: number;
  height?: number;
}

export interface ImagePackContent {
  pack: Obj & { display_name: string };
  images: Record<string, Obj>;
  [key: string]: unknown;
}

/** `m.room.image_pack` content for a Zalo pack, shaped like a bridgev2 import. */
export function buildImagePack(category: ZaloStickerCategory, images: PackImage[], networkId: string, avatarUrl?: string): ImagePackContent {
  const url = packUrl(category.id);
  const content: ImagePackContent = {
    pack: {
      display_name: category.name,
      ...(avatarUrl ? { avatar_url: avatarUrl } : {}),
      usage: ["sticker"],
      attribution: "Imported from Zalo",
      [BRIDGED_PACK_KEY]: { network: networkId, url },
    },
    images: {},
    [ZALO_STICKER_PACK_KEY]: { id: category.id, name: category.name },
  };
  for (const image of images) {
    const ref: ZaloStickerRef = { id: image.stickerId, catId: image.catId, ...(image.type !== undefined ? { type: image.type } : {}) };
    content.images[stickerShortcode(image.stickerId)] = {
      url: image.mxcUrl,
      body: image.text || "sticker",
      info: {
        mimetype: image.mimetype,
        size: image.size,
        ...(image.width ? { w: image.width } : {}),
        ...(image.height ? { h: image.height } : {}),
        [BRIDGED_STICKER_KEY]: { network: networkId, id: String(image.stickerId), pack_url: url },
        [ZALO_STICKER_KEY]: stickerIdentity(ref),
      },
    };
  }
  return content;
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/**
 * Splits a pack over several state events when it's too big for one, exactly like
 * bridgev2's provisionutil.SplitPack: part 0 keeps the shortcode as state key, later
 * parts get `.001`, `.002`…, and every part carries `fi.mau.combined_pack_*` so Beeper
 * shows them as one pack.
 */
export function splitImagePack(content: ImagePackContent, shortcode: string, maxBytes = MAX_PACK_BYTES): Array<{ stateKey: string; content: Obj }> {
  if (byteLength(content) < maxBytes) return [{ stateKey: shortcode, content }];
  const { images, pack, ...extra } = content;
  const base: Obj = {
    ...extra,
    pack,
    images: {},
    "fi.mau.combined_pack_key": shortcode,
    "fi.mau.combined_pack_index": 0,
    "fi.mau.combined_pack_count": 0,
  };
  const baseSize = byteLength(base);
  if (baseSize > maxBytes / 3) throw new Error(`pack metadata is too large: ${baseSize} bytes`);
  const parts: Obj[] = [];
  let current: Record<string, Obj> = {};
  let size = baseSize;
  const flush = (): void => {
    if (Object.keys(current).length === 0) return;
    parts.push({
      ...base,
      images: current,
      "fi.mau.combined_pack_index": parts.length,
      pack: { ...pack, display_name: `${pack.display_name} (part ${parts.length + 1})` },
    });
    current = {};
    size = baseSize;
  };
  for (const key of Object.keys(images).sort()) {
    const next = byteLength(images[key]) + Buffer.byteLength(key, "utf8") + 4;
    if (size + next > maxBytes) flush();
    current[key] = images[key]!;
    size += next;
  }
  flush();
  return parts.map((part, i) => ({
    stateKey: i === 0 ? shortcode : `${shortcode}.${String(i).padStart(3, "0")}`,
    content: { ...part, "fi.mau.combined_pack_count": parts.length },
  }));
}

// ---------------------------------------------------------------------------
// Outbound: m.sticker → Zalo sticker
// ---------------------------------------------------------------------------

/** Where outbound looks up stickers the bridge imported (MappingStore in production). */
export interface ImportedStickerLookup {
  stickerById(stickerId: number): ZaloStickerRef | null;
  stickerByMxc(mxcUrl: string): ZaloStickerRef | null;
}

function refFromRow(row: StickerImageRow | null): ZaloStickerRef | null {
  if (!row) return null;
  return { id: row.stickerId, catId: row.catId, ...(row.type !== undefined ? { type: row.type } : {}) };
}

/** ImportedStickerLookup over the bridge DB. */
export function importedStickerLookup(store: Pick<MappingStore, "getStickerImage" | "getStickerImageByMxc">): ImportedStickerLookup {
  return {
    stickerById: (id) => refFromRow(store.getStickerImage(id)),
    stickerByMxc: (mxc) => refFromRow(store.getStickerImageByMxc(mxc)),
  };
}

/** `fi.mau.bridged_sticker` of a Zalo pack sticker → its ref (no `type`: not carried there). */
function parseBridgedSticker(value: unknown): ZaloStickerRef | null {
  if (!isObj(value)) return null;
  const catId = packUrlCatId(value.pack_url);
  const id = typeof value.id === "string" && /^\d{1,15}$/.test(value.id) ? Number(value.id) : undefined;
  if (catId === undefined || id === undefined || id <= 0) return null;
  return { id, catId };
}

/**
 * The Zalo sticker an outbound m.sticker stands for, or null for any other sticker.
 * Tried in order: the identity of a sticker that came in from Zalo; the pack image's
 * info as Beeper copies it into the sticker (`com.zalo.sticker`, then
 * `fi.mau.bridged_sticker`); the pack mxc (`url`, or the image-source-pack keys when the
 * client re-uploaded it, as it must in encrypted rooms) looked up in the bridge DB.
 */
export function resolveOutboundSticker(content: Obj, lookup?: ImportedStickerLookup): ZaloStickerRef | null {
  const direct = parseZaloStickerRef(content);
  if (direct) return direct;
  const info = isObj(content.info) ? content.info : null;
  if (info) {
    const fromInfo = parseZaloStickerRef(info);
    if (fromInfo) return fromInfo.type !== undefined ? fromInfo : (lookup?.stickerById(fromInfo.id) ?? fromInfo);
    const bridged = parseBridgedSticker(info[BRIDGED_STICKER_KEY]);
    if (bridged) return lookup?.stickerById(bridged.id) ?? bridged;
  }
  if (!lookup) return null;
  if (typeof content.url === "string") {
    const hit = lookup.stickerByMxc(content.url);
    if (hit) return hit;
  }
  const sources = content[IMAGE_SOURCE_PACKS_KEY];
  if (isObj(sources)) {
    for (const mxc of Object.keys(sources)) {
      const hit = lookup.stickerByMxc(mxc);
      if (hit) return hit;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// The space and the packs in it
// ---------------------------------------------------------------------------

/** The Zalo calls the manager needs (ZaloClient in production). */
export interface StickerPackSource {
  readonly isLoggedIn: boolean;
  readonly ownId: string | null;
  getOwnStickerCategoryIds(): Promise<number[]>;
  getStickerCategory(catId: number): Promise<ZaloStickerCategory | null>;
  getStickerCategoryStickers(catId: number): Promise<ZaloPackSticker[]>;
  searchStickerCategoryIds(keyword: string): Promise<number[]>;
}

export interface StickerPackManagerDeps {
  bridge: Bridge;
  store: MappingStore;
  zalo: StickerPackSource;
  ownerUserId: string;
  branding: NetworkBranding;
  /** homeserver name for `m.space.child` via, e.g. beeper.local */
  serverName: string;
  mediaMaxBytes: number;
  /** add portals as space children so the packs show in their sticker picker */
  addPortalsToSpace: boolean;
  maxStickersPerPack: number;
  /** tests inject a fake; production downloads from the Zalo CDN allowlist */
  fetchMedia?: (url: string, maxBytes: number) => Promise<FetchedMedia>;
}

export interface ImportResult {
  catId: number;
  name: string;
  stickers: number;
  failed: number;
  parts: number;
}

/** First bytes → image mimetype, for CDNs that answer with a generic content-type. */
function sniffImageMime(data: Buffer, declared: string): string {
  if (declared.startsWith("image/")) return declared;
  if (data.length >= 12 && data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (data.length >= 8 && data.readUInt32BE(0) === 0x89504e47) return "image/png";
  if (data.length >= 6 && data.toString("latin1", 0, 3) === "GIF") return "image/gif";
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  return declared;
}

const EXT_FOR_MIME: Record<string, string> = { "image/webp": "webp", "image/png": "png", "image/gif": "gif", "image/jpeg": "jpg" };

/** Content of the space's m.bridge: bridgev2's UserLogin.spaceBridgeInfo. */
export function spaceBridgeInfo(botMxid: string, branding: NetworkBranding, ownZaloId: string): Obj {
  return {
    bridgebot: botMxid,
    creator: botMxid,
    protocol: { id: branding.networkId, displayname: branding.name, external_url: "https://zalo.me" },
    channel: { id: "__personal_filtering_space__", "fi.mau.receiver": ownZaloId },
    "com.beeper.room_type.v2": "personal_filtering_space",
  };
}

export class StickerPackManager {
  private readonly deps: StickerPackManagerDeps;
  private spaceCreation: Promise<string> | null = null;
  /** imports/removals run one at a time: they rewrite the same space state */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(deps: StickerPackManagerDeps) {
    this.deps = deps;
  }

  get spaceRoomId(): string | null {
    return this.deps.store.getBridgeValue(STICKER_SPACE_KEY);
  }

  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** The sticker space, created on first use. */
  async ensureSpace(): Promise<string> {
    const existing = this.spaceRoomId;
    if (existing) return existing;
    if (!this.spaceCreation) {
      this.spaceCreation = this.createSpace().finally(() => {
        this.spaceCreation = null;
      });
    }
    return this.spaceCreation;
  }

  private async createSpace(): Promise<string> {
    const ownId = this.deps.zalo.ownId;
    if (!ownId) throw new Error("log in to Zalo first");
    const { bridge, branding, ownerUserId } = this.deps;
    const botMxid = bridge.getBot().getUserId();
    const info = spaceBridgeInfo(botMxid, branding, ownId);
    const stateKeys = branding.stateKey ? [branding.stateKey, ""] : [""];
    const initialState = ["m.bridge", "uk.half-shot.bridge"].flatMap((type) => stateKeys.map((key) => ({ type, state_key: key, content: info })));
    const { room_id } = await bridge.getIntent().createRoom({
      options: {
        visibility: "private",
        preset: "private_chat",
        name: `${branding.name} stickers`,
        topic: `Your ${branding.name} sticker packs, imported by the bridge`,
        creation_content: { type: "m.space" },
        invite: [ownerUserId],
        // Owner at 50 like bridgev2's space: enough to send state, i.e. Beeper's "Uninstall"
        power_level_content_override: { users: { [botMxid]: 100, [ownerUserId]: 50 } },
        initial_state: initialState,
        // Joined at creation, like portals: an invite alone may never be accepted
        "com.beeper.auto_join_invites": true,
        "com.beeper.initial_members": [ownerUserId],
      },
    });
    this.deps.store.setBridgeValue(STICKER_SPACE_KEY, room_id);
    console.log(`[stickers] created sticker space ${room_id}`);
    await this.ensureOwnerInSpace(room_id);
    return room_id;
  }

  /** Same double-puppet join as PortalManager.ensureOwnerJoined, for homeservers without initial_members. */
  private async ensureOwnerInSpace(roomId: string): Promise<void> {
    const { bridge, ownerUserId } = this.deps;
    try {
      const joined = await bridge.getBot().getJoinedMembers(roomId);
      if (joined && ownerUserId in joined) return;
    } catch {
      // probe failed: try the join anyway
    }
    try {
      const intent = bridge.getIntent(ownerUserId);
      const opts = (intent as unknown as { opts?: { registered?: boolean } }).opts;
      if (opts) opts.registered = true;
      await intent.join(roomId);
    } catch (err) {
      console.warn(`[stickers] owner could not be joined to the sticker space ${roomId} (accept the invite in Beeper):`, (err as Error).message);
    }
  }

  /** Adds one portal to the space (no-op when disabled, already done, or no space yet). */
  async addPortalToSpace(roomId: string): Promise<boolean> {
    if (!this.deps.addPortalsToSpace) return false;
    const space = this.spaceRoomId;
    if (!space || this.deps.store.isStickerSpaceChild(roomId)) return false;
    await this.deps.bridge.getIntent().sendStateEvent(space, "m.space.child", roomId, { via: [this.deps.serverName] });
    this.deps.store.markStickerSpaceChild(roomId);
    return true;
  }

  /** Adds every portal not yet in the space; returns how many were added. */
  async addAllPortals(): Promise<number> {
    let added = 0;
    for (const portal of this.deps.store.getAllPortals()) {
      try {
        if (await this.addPortalToSpace(portal.room_id)) added++;
      } catch (err) {
        console.warn(`[stickers] adding ${portal.room_id} to the sticker space failed:`, (err as Error).message);
      }
    }
    return added;
  }

  /** Startup: when a space exists, make sure the owner is in it and every portal is a child. */
  async resume(): Promise<void> {
    const space = this.spaceRoomId;
    if (!space) return;
    await this.ensureOwnerInSpace(space);
    const added = await this.addAllPortals();
    if (added) console.log(`[stickers] added ${added} portal(s) to the sticker space`);
  }

  /** The account's own packs, with names and whether each is imported. */
  async listOwnPacks(): Promise<Array<{ catId: number; name: string; total?: number; imported: boolean }>> {
    const ids = await this.deps.zalo.getOwnStickerCategoryIds();
    return this.describe(ids);
  }

  /** Packs that have stickers matching a keyword. */
  async searchPacks(keyword: string): Promise<Array<{ catId: number; name: string; total?: number; imported: boolean }>> {
    const ids = await this.deps.zalo.searchStickerCategoryIds(keyword);
    return this.describe(ids.slice(0, 10));
  }

  private async describe(ids: number[]): Promise<Array<{ catId: number; name: string; total?: number; imported: boolean }>> {
    const packs = [];
    for (const catId of ids.slice(0, 60)) {
      const category = await this.deps.zalo.getStickerCategory(catId).catch(() => null);
      packs.push({
        catId,
        name: category?.name ?? `pack ${catId}`,
        ...(category?.totalImage !== undefined ? { total: category.totalImage } : {}),
        imported: this.deps.store.getStickerPack(catId) !== null,
      });
    }
    return packs;
  }

  /** Imports (or refreshes) one Zalo pack into the space. */
  importPack(catId: number): Promise<ImportResult> {
    return this.serialize(() => this.doImport(catId));
  }

  private async doImport(catId: number): Promise<ImportResult> {
    const { zalo, store, bridge, branding } = this.deps;
    if (!zalo.isLoggedIn) throw new Error("log in to Zalo first");
    const category = (await zalo.getStickerCategory(catId)) ?? { id: catId, name: `Zalo stickers ${catId}` };
    const stickers = (await zalo.getStickerCategoryStickers(catId)).slice(0, this.deps.maxStickersPerPack);
    if (stickers.length === 0) throw new Error(`Zalo returned no stickers for pack ${catId}`);
    const space = await this.ensureSpace();

    const images: PackImage[] = [];
    let failed = 0;
    for (const sticker of stickers) {
      try {
        images.push(await this.uploadSticker(sticker));
      } catch (err) {
        failed++;
        console.warn(`[stickers] sticker ${sticker.id} of pack ${catId} skipped:`, (err as Error).message);
      }
    }
    if (images.length === 0) throw new Error(`none of the ${stickers.length} stickers of pack ${catId} could be downloaded`);
    const avatar = (await this.uploadIcon(category.iconUrl)) ?? images[0]!.mxcUrl;

    const parts = splitImagePack(buildImagePack(category, images, branding.networkId, avatar), packStateKey(catId));
    const intent = bridge.getIntent();
    for (const part of parts) await intent.sendStateEvent(space, IMAGE_PACK_EVENT_TYPE, part.stateKey, part.content);
    // A refresh that needs fewer parts than before blanks the leftovers
    const stateKeys = parts.map((p) => p.stateKey);
    for (const stale of store.getStickerPack(catId)?.stateKeys ?? []) {
      if (!stateKeys.includes(stale)) await intent.sendStateEvent(space, IMAGE_PACK_EVENT_TYPE, stale, {});
    }
    store.upsertStickerPack({ catId, name: category.name, stateKeys, stickerCount: images.length });
    await this.addAllPortals();
    return { catId, name: category.name, stickers: images.length, failed, parts: parts.length };
  }

  /** Uploads a sticker image once; later imports reuse the stored mxc. */
  private async uploadSticker(sticker: ZaloPackSticker): Promise<PackImage> {
    const { store } = this.deps;
    const known = store.getStickerImage(sticker.id);
    const type = sticker.type ?? known?.type;
    if (known) {
      const row: StickerImageRow = { ...known, catId: sticker.catId, ...(type !== undefined ? { type } : {}) };
      store.upsertStickerImage(row);
      return { ...row, stickerId: sticker.id, text: sticker.text };
    }
    if (!sticker.imageUrl) throw new Error("no image URL");
    const fetchMedia = this.deps.fetchMedia ?? fetchMediaCapped;
    const { buffer, mimetype: declared } = await fetchMedia(sticker.imageUrl, this.deps.mediaMaxBytes);
    const mimetype = sniffImageMime(buffer, declared);
    if (!mimetype.startsWith("image/")) throw new Error(`not an image (${declared})`);
    let width: number | undefined;
    let height: number | undefined;
    try {
      const dims = imageSize(buffer);
      width = dims.width;
      height = dims.height;
    } catch {
      // unknown dimensions: the pack entry just goes without w/h
    }
    const mxcUrl = await this.deps.bridge
      .getIntent()
      .uploadContent(buffer, { type: mimetype, name: `zalo-sticker-${sticker.id}.${EXT_FOR_MIME[mimetype] ?? "img"}` });
    const row: StickerImageRow = {
      stickerId: sticker.id,
      catId: sticker.catId,
      ...(type !== undefined ? { type } : {}),
      mxcUrl,
      mimetype,
      size: buffer.byteLength,
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
    };
    store.upsertStickerImage(row);
    return { ...row, text: sticker.text };
  }

  /** The pack icon as the pack avatar; null when it can't be fetched (the first sticker stands in). */
  private async uploadIcon(iconUrl: string | undefined): Promise<string | null> {
    if (!iconUrl) return null;
    try {
      const fetchMedia = this.deps.fetchMedia ?? fetchMediaCapped;
      const { buffer, mimetype: declared } = await fetchMedia(iconUrl, this.deps.mediaMaxBytes);
      const mimetype = sniffImageMime(buffer, declared);
      if (!mimetype.startsWith("image/")) return null;
      return await this.deps.bridge.getIntent().uploadContent(buffer, { type: mimetype, name: `zalo-sticker-pack.${EXT_FOR_MIME[mimetype] ?? "img"}` });
    } catch (err) {
      console.warn("[stickers] pack icon unavailable:", (err as Error).message);
      return null;
    }
  }

  /** Removes an imported pack from the space; false when it wasn't imported. */
  removePack(catId: number): Promise<boolean> {
    return this.serialize(async () => {
      const pack = this.deps.store.getStickerPack(catId);
      const space = this.spaceRoomId;
      if (!pack || !space) return false;
      const intent = this.deps.bridge.getIntent();
      for (const key of pack.stateKeys) await intent.sendStateEvent(space, IMAGE_PACK_EVENT_TYPE, key, {});
      this.deps.store.deleteStickerPack(catId);
      return true;
    });
  }

  /**
   * Events in the sticker space. The owner's "Uninstall" in Beeper blanks the pack's
   * state events: forget the pack so `stickers` lists it as not imported. Returns true
   * when the event was a pack event in the space (nothing else to do with it).
   */
  handleSpaceEvent(event: WeakEvent): boolean {
    const space = this.spaceRoomId;
    if (!space || event.room_id !== space) return false;
    if (event.type !== IMAGE_PACK_EVENT_TYPE && event.type !== UNSTABLE_IMAGE_PACK_EVENT_TYPE) return false;
    if (event.sender !== this.deps.ownerUserId || typeof event.state_key !== "string") return true;
    const content = isObj(event.content) ? event.content : {};
    if (Object.keys(content).length > 0) return true;
    const pack = this.deps.store.getStickerPacks().find((p) => p.stateKeys.includes(event.state_key as string));
    if (pack) {
      this.deps.store.deleteStickerPack(pack.catId);
      console.log(`[stickers] pack ${pack.catId} uninstalled from Beeper`);
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// Bot command: stickers [list | import <id…|all> | remove <id> | search <word>]
// ---------------------------------------------------------------------------

export const STICKERS_USAGE = [
  "Usage:",
  "  stickers — list your Zalo sticker packs",
  "  stickers import <pack id> [<pack id>…] | all — add packs to Beeper (again to refresh)",
  "  stickers remove <pack id> — take a pack out of Beeper",
  "  stickers search <word> — find packs by a sticker keyword",
].join("\n");

function formatPacks(packs: Array<{ catId: number; name: string; total?: number; imported: boolean }>): string {
  return packs.map((p) => `• ${p.catId} — ${p.name}${p.total ? ` (${p.total})` : ""}${p.imported ? " ✓ in Beeper" : ""}`).join("\n");
}

function packIds(args: string[]): number[] | null {
  if (args.length === 0) return null;
  const ids = args.map((a) => (/^\d{1,15}$/.test(a) ? Number(a) : NaN));
  return ids.every((id) => Number.isSafeInteger(id) && id > 0) ? [...new Set(ids)] : null;
}

/** Runs one `stickers …` command; progress goes to `report`, the result is the final reply. */
export async function runStickerCommand(manager: StickerPackManager, args: string[], report: (text: string) => Promise<void>): Promise<string> {
  const [sub = "list", ...rest] = args;
  switch (sub) {
    case "list": {
      if (rest.length) return STICKERS_USAGE;
      const packs = await manager.listOwnPacks();
      if (packs.length === 0) return "Zalo lists no sticker packs for this account. Find one with 'stickers search <word>', then 'stickers import <pack id>'.";
      return `Your Zalo sticker packs:\n${formatPacks(packs)}\n\nAdd one to Beeper with 'stickers import <pack id>' (or 'stickers import all').`;
    }
    case "search": {
      if (rest.length === 0) return STICKERS_USAGE;
      const packs = await manager.searchPacks(rest.join(" "));
      return packs.length ? `Packs with stickers for "${rest.join(" ")}":\n${formatPacks(packs)}` : `No Zalo stickers found for "${rest.join(" ")}".`;
    }
    case "import": {
      let ids: number[] | null;
      if (rest.length === 1 && rest[0] === "all") {
        ids = (await manager.listOwnPacks()).map((p) => p.catId);
        if (ids.length === 0) return "Zalo lists no sticker packs for this account.";
      } else {
        ids = packIds(rest);
        if (!ids) return STICKERS_USAGE;
      }
      const lines: string[] = [];
      for (const catId of ids) {
        await report(`Importing Zalo sticker pack ${catId}…`);
        try {
          const r = await manager.importPack(catId);
          lines.push(`✓ ${r.name} (${catId}): ${r.stickers} stickers${r.failed ? `, ${r.failed} skipped` : ""}`);
        } catch (err) {
          lines.push(`✗ pack ${catId}: ${(err as Error).message}`);
        }
      }
      return `${lines.join("\n")}\n\nThe packs are in Beeper under Settings → Stickers and in the sticker picker of your Zalo chats ("Use in all chats" there adds them everywhere). Stickers sent from them arrive in Zalo as Zalo stickers.`;
    }
    case "remove": {
      const ids = packIds(rest);
      if (!ids || ids.length !== 1) return STICKERS_USAGE;
      return (await manager.removePack(ids[0]!)) ? `Removed pack ${ids[0]} from Beeper.` : `Pack ${ids[0]} isn't imported.`;
    }
    default:
      return STICKERS_USAGE;
  }
}
