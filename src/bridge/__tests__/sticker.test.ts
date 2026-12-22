import { describe, expect, it } from "vitest";
import { imageSize } from "image-size";
import { isAnimatedWebp, parseZaloStickerRef, stickerIdentity, webpFirstFrame, ZALO_STICKER_KEY } from "../sticker.ts";
import { ANIMATED_WEBP } from "./webp-fixtures.ts";

describe("Zalo sticker identity", () => {
  it("round-trips through the m.sticker content key, omitting an unknown type", () => {
    expect(stickerIdentity({ id: 18009, catId: 10130, type: 7 })).toEqual({ id: 18009, catId: 10130, type: 7 });
    expect(stickerIdentity({ id: 46, catId: 10 })).toEqual({ id: 46, catId: 10 });
    expect(parseZaloStickerRef({ [ZALO_STICKER_KEY]: stickerIdentity({ id: 18009, catId: 10130, type: 7 }) })).toEqual({ id: 18009, catId: 10130, type: 7 });
  });

  it("tolerates numeric strings, zca-js's `cateId` spelling and catId 0", () => {
    expect(parseZaloStickerRef({ [ZALO_STICKER_KEY]: { id: "18009", cateId: "10130", type: "7" } })).toEqual({ id: 18009, catId: 10130, type: 7 });
    expect(parseZaloStickerRef({ [ZALO_STICKER_KEY]: { id: 5, catId: 0 } })).toEqual({ id: 5, catId: 0 });
  });

  it("is null for other stickers and malformed values", () => {
    expect(parseZaloStickerRef({ body: "😀", url: "mxc://x/y" })).toBeNull();
    for (const bad of [null, "18009", [1, 2], { id: 0, catId: 1 }, { id: 1 }, { id: 1.5, catId: 1 }, { id: -3, catId: 1 }]) {
      expect(parseZaloStickerRef({ [ZALO_STICKER_KEY]: bad })).toBeNull();
    }
  });
});

describe("animated WebP → still", () => {
  for (const [name, b64] of Object.entries(ANIMATED_WEBP)) {
    it(`extracts the first frame of a ${name} animation as a valid static WebP`, () => {
      const animated = Buffer.from(b64, "base64");
      expect(isAnimatedWebp(animated)).toBe(true);
      const still = webpFirstFrame(animated)!;
      expect(still).not.toBeNull();
      expect(isAnimatedWebp(still)).toBe(false);
      expect(still.toString("latin1", 0, 4)).toBe("RIFF");
      expect(still.readUInt32LE(4)).toBe(still.length - 8); // RIFF size matches
      expect(still.toString("latin1", 8, 12)).toBe("WEBP");
      expect(still.includes(Buffer.from("ANMF"))).toBe(false);
      expect(imageSize(still)).toMatchObject({ type: "webp", width: 6, height: 4 });
    });
  }

  it("leaves static images alone and rejects truncated files", () => {
    const still = webpFirstFrame(Buffer.from(ANIMATED_WEBP.lossless, "base64"))!;
    expect(isAnimatedWebp(still)).toBe(false);
    expect(webpFirstFrame(still)).toBeNull();
    expect(isAnimatedWebp(Buffer.from("GIF89a"))).toBe(false);
    const animated = Buffer.from(ANIMATED_WEBP.lossyAlpha, "base64");
    expect(webpFirstFrame(animated.subarray(0, 60))).toBeNull();
  });
});
