// Stickers in both directions. A Zalo sticker bridged into Beeper carries its Zalo
// identity in the m.sticker content, so sending it back (or forwarding it to another
// portal) re-sends the real Zalo sticker. Every other sticker (Beeper's own,
// Messenger, Telegram) goes to Zalo as a photo; animated WebP becomes a still.
import type { ZaloStickerRef } from "../zalo/types.ts";

/**
 * m.sticker content key holding what zca-js sendSticker needs ({id, catId, type}).
 * In encrypted rooms it's encrypted with the rest of the content, like any field.
 */
export const ZALO_STICKER_KEY = "com.zalo.sticker";

/** The `com.zalo.sticker` value for a Zalo sticker. `type` is left out when unknown. */
export function stickerIdentity(ref: ZaloStickerRef): Record<string, number> {
  return { id: ref.id, catId: ref.catId, ...(ref.type !== undefined ? { type: ref.type } : {}) };
}

function int(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : undefined;
  if (typeof value === "string" && /^\d{1,15}$/.test(value)) return Number(value);
  return undefined;
}

/**
 * The Zalo sticker an m.sticker content refers to, or null for any other sticker.
 * Tolerant of numeric strings and `cateId` (zca-js's spelling) in case a client
 * re-serialises the content.
 */
export function parseZaloStickerRef(content: Record<string, unknown>): ZaloStickerRef | null {
  const raw = content[ZALO_STICKER_KEY];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = int(r.id);
  const catId = int(r.catId ?? r.cateId);
  const type = int(r.type);
  if (id === undefined || id <= 0 || catId === undefined) return null;
  return type !== undefined && type > 0 ? { id, catId, type } : { id, catId };
}

function fourcc(data: Buffer, offset: number): string {
  return data.toString("latin1", offset, offset + 4);
}

/** True for a WebP whose VP8X header sets the animation flag. */
export function isAnimatedWebp(data: Buffer): boolean {
  return (
    data.length >= 21 &&
    fourcc(data, 0) === "RIFF" &&
    fourcc(data, 8) === "WEBP" &&
    fourcc(data, 12) === "VP8X" &&
    (data[20]! & 0x02) !== 0
  );
}

/** A RIFF chunk with its padding byte (chunks are padded to an even size). */
function chunk(id: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.write(id, 0, "latin1");
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload, payload.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}

function riffWebp(chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from("WEBP", "latin1"), ...chunks]);
  const header = Buffer.alloc(8);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

/**
 * The first frame of an animated WebP as a static WebP, or null if the file
 * can't be parsed. Zalo's photo path isn't known to handle animated WebP, and
 * ffmpeg can't decode it, so a still is the safe fallback. The frame's own
 * bitstream is reused as-is (no re-encode): VP8L carries its alpha, while
 * lossy VP8 with an ALPH chunk needs a VP8X header that declares alpha.
 */
export function webpFirstFrame(data: Buffer): Buffer | null {
  if (!isAnimatedWebp(data)) return null;
  const end = Math.min(data.length, 8 + data.readUInt32LE(4));
  let off = 12;
  while (off + 8 <= end) {
    const id = fourcc(data, off);
    const size = data.readUInt32LE(off + 4);
    const body = off + 8;
    if (body + size > end) return null;
    if (id === "ANMF") {
      if (size < 16) return null;
      const width = 1 + data.readUIntLE(body + 6, 3);
      const height = 1 + data.readUIntLE(body + 9, 3);
      let alpha: Buffer | null = null;
      let p = body + 16;
      while (p + 8 <= body + size) {
        const sub = fourcc(data, p);
        const subSize = data.readUInt32LE(p + 4);
        if (p + 8 + subSize > body + size) return null;
        const payload = data.subarray(p + 8, p + 8 + subSize);
        if (sub === "ALPH") alpha = payload;
        else if (sub === "VP8L") return riffWebp([chunk("VP8L", payload)]);
        else if (sub === "VP8 ") {
          if (!alpha) return riffWebp([chunk("VP8 ", payload)]);
          const vp8x = Buffer.alloc(10);
          vp8x[0] = 0x10; // alpha flag
          vp8x.writeUIntLE(width - 1, 4, 3);
          vp8x.writeUIntLE(height - 1, 7, 3);
          return riffWebp([chunk("VP8X", vp8x), chunk("ALPH", alpha), chunk("VP8 ", payload)]);
        }
        p += 8 + subSize + (subSize % 2);
      }
      return null; // first frame carries no bitstream
    }
    off = body + size + (size % 2);
  }
  return null;
}
