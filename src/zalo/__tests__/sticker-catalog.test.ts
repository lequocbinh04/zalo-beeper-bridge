// Zalo sticker catalog parsers, and the ZaloClient calls built on them (the
// `personalized/list` call goes through zca-js `custom`, registered once per session).
import { describe, expect, it, vi } from "vitest";
import type { API } from "zca-js";
import {
  parseCategoryStickers,
  parseOwnStickerCategoryIds,
  parseSearchStickerCategoryIds,
  parseStickerCategoryInfo,
} from "../sticker-catalog.ts";
import { ZaloClient } from "../zalo-client.ts";

describe("parseOwnStickerCategoryIds", () => {
  it("keeps Zalo's order and drops the built-in pack 0 and duplicates", () => {
    expect(parseOwnStickerCategoryIds({ sticker_cates: [61900, 12815, 0, 61900], version: 7 })).toEqual([61900, 12815]);
  });

  it("accepts numeric strings, objects and camelCase", () => {
    expect(parseOwnStickerCategoryIds({ stickerCates: ["10130", { cate_id: 42 }, { cateId: "7" }, { id: 9 }, "x", -3, null] })).toEqual([10130, 42, 7, 9]);
  });

  it("unwraps a `data` envelope and returns [] for anything else", () => {
    expect(parseOwnStickerCategoryIds({ data: { sticker_cates: [5] } })).toEqual([5]);
    expect(parseOwnStickerCategoryIds(null)).toEqual([]);
    expect(parseOwnStickerCategoryIds({ version: 1 })).toEqual([]);
    expect(parseOwnStickerCategoryIds("nope")).toEqual([]);
  });
});

describe("parseStickerCategoryInfo", () => {
  it("reads name, icon and count", () => {
    expect(parseStickerCategoryInfo({ id: 10130, name: " Quỳnh Aka ", totalImage: 24, iconUrl: "https://zalo-api.zadn.vn/icon.png" }, 10130)).toEqual({
      id: 10130,
      name: "Quỳnh Aka",
      totalImage: 24,
      iconUrl: "https://zalo-api.zadn.vn/icon.png",
    });
  });

  it("falls back to thumbImg and a generic name; rejects another pack's info", () => {
    expect(parseStickerCategoryInfo({ thumbImg: "https://x.zdn.vn/t.png" }, 5)).toEqual({ id: 5, name: "Zalo stickers 5", iconUrl: "https://x.zdn.vn/t.png" });
    expect(parseStickerCategoryInfo({ id: 6, name: "other" }, 5)).toBeNull();
    expect(parseStickerCategoryInfo([], 5)).toBeNull();
  });
});

describe("parseCategoryStickers", () => {
  it("prefers the animated WebP, keeps type and text, skips duplicates and foreign stickers", () => {
    const stickers = parseCategoryStickers(
      [
        { id: 1, cateId: 10, type: 7, text: "hi", stickerUrl: "https://s.zdn.vn/1.png", stickerWebpUrl: "https://s.zdn.vn/1.webp" },
        { id: 2, cateId: 10, type: 7, text: "", stickerUrl: "https://s.zdn.vn/2.png", stickerWebpUrl: null },
        { id: 1, cateId: 10, type: 7 },
        { id: 3, cateId: 99, type: 7, stickerUrl: "https://s.zdn.vn/3.png" },
        { cateId: 10 },
        "junk",
      ],
      10,
    );
    expect(stickers).toEqual([
      { id: 1, catId: 10, type: 7, text: "hi", imageUrl: "https://s.zdn.vn/1.webp" },
      { id: 2, catId: 10, type: 7, text: "", imageUrl: "https://s.zdn.vn/2.png" },
    ]);
  });

  it("handles snake_case and a missing image", () => {
    expect(parseCategoryStickers([{ sticker_id: "8", cate_id: 10 }], 10)).toEqual([{ id: 8, catId: 10, text: "", imageUrl: null }]);
    expect(parseCategoryStickers({ nothing: true }, 10)).toEqual([]);
  });
});

describe("parseSearchStickerCategoryIds", () => {
  it("returns distinct pack ids in order", () => {
    expect(parseSearchStickerCategoryIds([{ sticker_id: 1, cate_id: 5 }, { sticker_id: 2, cate_id: 5 }, { sticker_id: 3, cate_id: 9 }, {}])).toEqual([5, 9]);
    expect(parseSearchStickerCategoryIds(undefined)).toEqual([]);
  });
});

describe("ZaloClient sticker catalog calls", () => {
  function clientWithApi(api: Record<string, unknown>): ZaloClient {
    const client = new ZaloClient({ credsPath: "/tmp/unused-creds.json", messagesPerMinute: 6000 });
    (client as unknown as { api: API }).api = api as unknown as API;
    return client;
  }

  it("calls sticker/personalized/list through a custom API registered once", async () => {
    const requests: string[] = [];
    const utils = {
      makeURL: (base: string, params?: Record<string, string>) => (params ? `${base}?params=${params.params}` : `${base}?zpw_ver=1`),
      encodeAES: (data: string) => `enc(${data})`,
      request: vi.fn(async (url: string) => {
        requests.push(url);
        return { url } as unknown as Response;
      }),
      resolve: vi.fn(async () => ({ sticker_cates: [61900, 0, "12815"] })),
    };
    // As in zca-js: the service map is on the API object, the context has none
    const ctx = { imei: "imei-1" };
    const api: Record<string, unknown> = {
      zpwServiceMap: { sticker: ["https://sticker.zalo.me"] },
      custom: vi.fn((name: string, callback: (props: unknown) => unknown) => {
        // zca-js defines a non-configurable property: a second registration would throw
        Object.defineProperty(api, name, { value: (props: unknown) => callback({ ctx, utils, props }), configurable: false });
      }),
    };
    const client = clientWithApi(api);
    expect(await client.getOwnStickerCategoryIds()).toEqual([61900, 12815]);
    expect(await client.getOwnStickerCategoryIds()).toEqual([61900, 12815]);
    expect(api.custom).toHaveBeenCalledTimes(1);
    expect(requests[0]).toBe('https://sticker.zalo.me/api/message/sticker/personalized/list?zpw_ver=1?params=enc({"imei":"imei-1"})');
  });

  it("maps getStickerCategoryInfo / getStickerCategoryDetail / searchSticker", async () => {
    const api = {
      getStickerCategoryInfo: vi.fn(async () => ({ id: 10, name: "Pack" })),
      getStickerCategoryDetail: vi.fn(async () => [{ id: 1, cateId: 10, type: 7, stickerWebpUrl: "https://s.zdn.vn/1.webp" }]),
      searchSticker: vi.fn(async () => [{ sticker_id: 1, cate_id: 10 }]),
    };
    const client = clientWithApi(api);
    expect(await client.getStickerCategory(10)).toEqual({ id: 10, name: "Pack" });
    expect(await client.getStickerCategoryStickers(10)).toEqual([{ id: 1, catId: 10, type: 7, text: "", imageUrl: "https://s.zdn.vn/1.webp" }]);
    expect(await client.searchStickerCategoryIds("hi")).toEqual([10]);
    expect(api.searchSticker).toHaveBeenCalledWith("hi", 50);
  });

  it("refuses when logged out", async () => {
    const client = new ZaloClient({ credsPath: "/tmp/unused-creds.json", messagesPerMinute: 6000 });
    await expect(client.getOwnStickerCategoryIds()).rejects.toThrow("Not logged in");
    await expect(client.getStickerCategoryStickers(1)).rejects.toThrow("Not logged in");
  });
});
