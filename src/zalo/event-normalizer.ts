// Raw zca-js message → ZaloMessage. All zca-js payload quirks live here.
import type { RawZaloMessage, ZaloContent, ZaloMessage } from "./types.ts";

/** chat.photo content shape observed in fixtures */
interface PhotoContent {
  href?: string;
  thumb?: string;
  params?: string; // JSON string: {width, height, hd, ...}
  title?: string; // Zalo puts the photo caption here
  description?: string;
}

interface StickerContent {
  id?: number;
  catId?: number;
  type?: number; // needed by sendSticker to send it back; absent in phone-sync rows
}

/**
 * Generic attachment content (zca-js TAttachmentContent). Every field is optional
 * on the wire, and `params` is usually a JSON *string* (sometimes an object).
 * Media URLs live in `href`, thumbnails in `thumb` — the same convention as chat.photo.
 */
interface AttachmentContent {
  title?: unknown;
  description?: unknown;
  href?: unknown;
  thumb?: unknown;
  action?: unknown;
  params?: unknown;
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** First positive finite number among the candidates (numeric strings accepted — Zalo sends fileSize as a string). */
function posNum(...values: unknown[]): number | undefined {
  for (const v of values) {
    const n = typeof v === "string" && v.trim() ? Number(v) : v;
    if (typeof n === "number" && Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

/** First finite number (sign allowed — coordinates) among the candidates. */
function finiteNum(...values: unknown[]): number | undefined {
  for (const v of values) {
    const n = typeof v === "string" && v.trim() ? Number(v) : v;
    if (typeof n === "number" && Number.isFinite(n)) return n;
  }
  return undefined;
}

function parseParams(params: unknown): Record<string, unknown> {
  if (isRecord(params)) return params;
  if (typeof params !== "string" || !params) return {};
  try {
    const parsed: unknown = JSON.parse(params);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * The media shapes below come from what zca-js SENDS (sendVideo/sendVoice msgInfo,
 * uploadAttachment file params) — receivers are expected to get the same fields,
 * but no live fixture confirms it yet. ZaloClient hands raw payloads of these kinds
 * to its debugLog sink (logging.level=debug only: they carry unauthenticated CDN
 * links, phone numbers and coordinates) so live testing can capture the real shape.
 */
const UNVERIFIED_SHAPE_KINDS: ReadonlySet<ZaloContent["kind"]> = new Set(["video", "voice", "file", "gif", "link", "contact", "location", "unsupported"]);

/** True for kinds whose raw payload is worth capturing at debug level. */
export function hasUnverifiedShape(kind: ZaloContent["kind"]): boolean {
  return UNVERIFIED_SHAPE_KINDS.has(kind);
}

/** lat/lng from the usual key spellings, at the top level or under a nested `location` object. */
function coordsFrom(obj: Record<string, unknown>): { latitude: number; longitude: number } | null {
  const nested = isRecord(obj.location) ? obj.location : {};
  const latitude = finiteNum(obj.latitude, obj.lat, nested.latitude, nested.lat);
  const longitude = finiteNum(obj.longitude, obj.lng, obj.lon, obj.long, nested.longitude, nested.lng, nested.lon, nested.long);
  if (latitude === undefined || longitude === undefined) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || (latitude === 0 && longitude === 0)) return null;
  return { latitude, longitude };
}

/** "…q=10.77,106.69…" / "…@10.77,106.69…" style map links. */
function coordsFromUrl(url: string | undefined): { latitude: number; longitude: number } | null {
  if (!url) return null;
  const m = /(-?\d{1,2}\.\d+)\s*(?:,|%2C)\s*(-?\d{1,3}\.\d+)/i.exec(url);
  if (!m) return null;
  return coordsFrom({ latitude: m[1], longitude: m[2] });
}

function normalizeAttachment(msgType: string, c: AttachmentContent): ZaloContent | null {
  const p = parseParams(c.params);
  const href = str(c.href);
  const title = str(c.title);
  const description = str(c.description);

  // sendVideo msgInfo: {videoUrl, thumbUrl, duration(ms), width, height, fileSize, title}
  if (msgType.startsWith("chat.video")) {
    const url = href ?? str(p.videoUrl) ?? str(p.fileUrl);
    if (url) {
      return {
        kind: "video",
        url,
        thumbUrl: str(c.thumb) ?? str(p.thumbUrl) ?? str(p.thumb),
        width: posNum(p.video_width, p.width),
        height: posNum(p.video_height, p.height),
        durationMs: posNum(p.duration),
        size: posNum(p.fileSize, p.totalSize, p.size),
        caption: title,
      };
    }
  }

  // sendVoice msgInfo: {voiceUrl, m4aUrl, fileSize} — no duration on the send side
  if (msgType === "chat.voice") {
    const url = href ?? str(p.m4aUrl) ?? str(p.voiceUrl);
    if (url) return { kind: "voice", url, durationMs: posNum(p.duration), size: posNum(p.fileSize, p.totalSize, p.size) };
  }

  // share.file params mirror zca-js GroupTopicFileMessageParams.extra:
  // {fileSize, checksum, checksumSha, fileExt, fdata, fType}; title is the file name
  if (msgType === "share.file") {
    if (href) {
      const ext = str(p.fileExt)?.replace(/^\./, "");
      const name = title ?? str(p.fileName) ?? (ext ? `zalo-file.${ext}` : "zalo-file");
      return { kind: "file", url: href, name, size: posNum(p.fileSize, p.totalSize, p.size) };
    }
  }

  // sendMessage gif params: {fileName, totalSize, width, height, msg, thumb}
  if (msgType === "chat.gif") {
    const url = href ?? str(p.url) ?? str(p.gifUrl);
    if (url) {
      return {
        kind: "gif",
        url,
        thumbUrl: str(c.thumb) ?? str(p.thumb),
        width: posNum(p.width),
        height: posNum(p.height),
        caption: title ?? str(p.msg),
      };
    }
  }

  // chat.location.new: no zca-js sender exists to derive the shape from, so look for
  // coordinates wherever they plausibly live; unidentifiable payloads degrade to a link.
  if (msgType.includes("location")) {
    const coords = coordsFrom(p) ?? coordsFrom(c) ?? coordsFromUrl(href);
    if (coords) return { kind: "location", ...coords, title, description };
  }

  // Contact cards (sendCard msgInfo: {contactUid, qrCodeUrl, phone}) arrive as
  // chat.recommended; links share that msgType, so only claim it when the payload
  // actually names a contact.
  if (msgType === "chat.recommended") {
    const action = str(c.action) ?? "";
    const rawUid = p.contactUid ?? p.contactUID; // uids may arrive as numbers
    const uid = typeof rawUid === "number" ? String(rawUid) : str(rawUid);
    if (uid || /user|contact/i.test(action)) {
      return { kind: "contact", name: title, uid, phone: str(p.phone) ?? str(p.phoneNumber) };
    }
  }

  // Link/card types (chat.recommended, chat.link, chat.ecard, ...) carry an href +
  // title/description — render as a readable link instead of an "unsupported" notice.
  if (href) return { kind: "link", url: href, title: title ?? description };
  return null;
}

function normalizeContent(msgType: string, content: unknown): ZaloContent {
  if (msgType === "webchat" && typeof content === "string") {
    return { kind: "text", text: content };
  }
  if (msgType === "chat.photo" && typeof content === "object" && content !== null) {
    const photo = content as PhotoContent;
    if (photo.href) {
      let width: number | undefined;
      let height: number | undefined;
      try {
        const params = JSON.parse(photo.params ?? "{}") as { width?: number; height?: number };
        width = params.width;
        height = params.height;
      } catch {
        // params malformed — dimensions are optional
      }
      return { kind: "photo", url: photo.href, thumbUrl: photo.thumb, width, height, caption: photo.title || photo.description || undefined };
    }
  }
  if (msgType === "chat.sticker" && typeof content === "object" && content !== null) {
    const sticker = content as StickerContent;
    if (typeof sticker.id === "number" && typeof sticker.catId === "number") {
      return { kind: "sticker", id: sticker.id, catId: sticker.catId, ...(typeof sticker.type === "number" ? { type: sticker.type } : {}) };
    }
  }
  if (isRecord(content)) {
    const normalized = normalizeAttachment(msgType, content as AttachmentContent);
    if (normalized) return normalized;
  }
  return { kind: "unsupported", msgType };
}

/** Returns null for events that carry no bridgeable message (missing ids). */
export function normalizeZaloMessage(raw: RawZaloMessage): ZaloMessage | null {
  const d = raw.data;
  // uidFrom is the Phase 4 puppet key — never let "undefined" become a ghost id
  if (!d?.msgId || !raw.threadId || !d.uidFrom) return null;
  const content = normalizeContent(d.msgType, d.content);
  return {
    msgId: String(d.msgId),
    threadId: raw.threadId,
    threadType: raw.type === 1 ? "group" : "user",
    senderId: String(d.uidFrom),
    senderName: d.dName || undefined,
    timestamp: Number(d.ts) || Date.now(),
    isSelf: raw.isSelf === true,
    content,
    cliMsgId: d.cliMsgId != null ? String(d.cliMsgId) : undefined,
    rawMsgType: d.msgType,
    // Any message can be quoted later (Matrix reply → Zalo quote): keep the raw content
    quotable: {
      content: d.content,
      msgType: d.msgType,
      propertyExt: d.propertyExt ?? null,
      uidFrom: String(d.uidFrom),
      msgId: String(d.msgId),
      cliMsgId: String(d.cliMsgId ?? ""),
      ts: String(d.ts),
      ttl: d.ttl ?? 0,
    },
    // Zalo quote → the quoted message's global msgId (Matrix reply mapping)
    replyToMsgId: d.quote?.globalMsgId != null ? String(d.quote.globalMsgId) : undefined,
    mentions: d.mentions?.map((m) => ({ uid: String(m.uid), pos: m.pos, len: m.len })),
  };
}
