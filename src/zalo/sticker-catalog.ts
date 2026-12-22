// Parsers for Zalo's sticker catalog responses (the account's own packs, a pack's info,
// a pack's stickers). The shapes come from zca-js types plus third-party clients and
// aren't documented, so every parser accepts camelCase and snake_case keys, numeric
// strings, and drops whatever it can't read instead of throwing.

/** A Zalo sticker category ("pack"). */
export interface ZaloStickerCategory {
  id: number;
  name: string;
  iconUrl?: string;
  totalImage?: number;
}

/** One sticker of a category, with what sendSticker needs and the image to show. */
export interface ZaloPackSticker {
  id: number;
  catId: number;
  type?: number;
  /** Zalo's description of the sticker; often empty */
  text: string;
  /** Animated WebP when Zalo has one, else the static image; null when neither is given. */
  imageUrl: string | null;
}

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Positive safe integer from a number or digit string, else undefined. */
function posInt(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  if (typeof value === "string" && /^\d{1,15}$/.test(value)) {
    const n = Number(value);
    return n > 0 ? n : undefined;
  }
  return undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** zca-js resolve() normally unwraps `data`, but tolerate a wrapped payload too. */
function unwrap(data: unknown): unknown {
  return isObj(data) && "data" in data && !("sticker_cates" in data) && !("id" in data) ? data.data : data;
}

/**
 * Category ids of the account's own sticker packs, in Zalo's order, from
 * `/api/message/sticker/personalized/list` (`{sticker_cates: [61900, 12815, 0], ...}`).
 * Id 0 (Zalo's built-in pack, which can't be fetched) and duplicates are dropped.
 */
export function parseOwnStickerCategoryIds(data: unknown): number[] {
  const body = unwrap(data);
  const list = isObj(body) ? (body.sticker_cates ?? body.stickerCates ?? body.cates) : body;
  if (!Array.isArray(list)) return [];
  const ids: number[] = [];
  for (const entry of list) {
    const id = isObj(entry) ? posInt(entry.cate_id ?? entry.cateId ?? entry.id ?? entry.cid) : posInt(entry);
    if (id !== undefined && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** `getStickerCategoryInfo` (category/detail) → the pack's name and icon. */
export function parseStickerCategoryInfo(data: unknown, catId: number): ZaloStickerCategory | null {
  const body = unwrap(data);
  if (!isObj(body)) return null;
  const id = posInt(body.id ?? body.cid ?? body.cateId) ?? catId;
  if (id !== catId) return null;
  const iconUrl = str(body.iconUrl) ?? str(body.thumbImg) ?? str(body.thumbUrl) ?? str(body.iconPreview);
  const totalImage = posInt(body.totalImage ?? body.total_image);
  return {
    id,
    name: str(body.name) ?? `Zalo stickers ${catId}`,
    ...(iconUrl ? { iconUrl } : {}),
    ...(totalImage !== undefined ? { totalImage } : {}),
  };
}

/** `getStickerCategoryDetail` (category/sticker_detail) → the pack's stickers, deduplicated. */
export function parseCategoryStickers(data: unknown, catId: number): ZaloPackSticker[] {
  const body = unwrap(data);
  const list = Array.isArray(body) ? body : isObj(body) && Array.isArray(body.stickers) ? body.stickers : [];
  const stickers: ZaloPackSticker[] = [];
  const seen = new Set<number>();
  for (const entry of list) {
    if (!isObj(entry)) continue;
    const id = posInt(entry.id ?? entry.sticker_id ?? entry.stickerId);
    if (id === undefined || seen.has(id)) continue;
    const entryCat = posInt(entry.cateId ?? entry.cate_id ?? entry.catId);
    if (entryCat !== undefined && entryCat !== catId) continue; // belongs to another pack
    seen.add(id);
    const type = posInt(entry.type);
    stickers.push({
      id,
      catId,
      ...(type !== undefined ? { type } : {}),
      text: str(entry.text) ?? "",
      imageUrl: str(entry.stickerWebpUrl) ?? str(entry.sticker_webp_url) ?? str(entry.stickerUrl) ?? str(entry.sticker_url) ?? null,
    });
  }
  return stickers;
}

/** `searchSticker` results (`[{sticker_id, cate_id, type}]`) → distinct category ids. */
export function parseSearchStickerCategoryIds(data: unknown): number[] {
  const body = unwrap(data);
  if (!Array.isArray(body)) return [];
  const ids: number[] = [];
  for (const entry of body) {
    if (!isObj(entry)) continue;
    const id = posInt(entry.cate_id ?? entry.cateId ?? entry.catId);
    if (id !== undefined && !ids.includes(id)) ids.push(id);
  }
  return ids;
}
