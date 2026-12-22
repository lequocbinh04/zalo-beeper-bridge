// Zalo sticker packs → Beeper: pack conversion (bridgev2 shape + SplitPack), the
// personal filtering space, the import / refresh / remove flows against the real store,
// the owner-only uninstall signal, outbound resolution, and the `stickers` command.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge, WeakEvent } from "matrix-appservice-bridge";
import { MappingStore } from "../mapping-store.ts";
import {
  buildImagePack,
  importedStickerLookup,
  resolveOutboundSticker,
  runStickerCommand,
  splitImagePack,
  StickerPackManager,
  STICKER_SPACE_KEY,
  type ImportedStickerLookup,
  type PackImage,
  type StickerPackSource,
} from "../sticker-packs.ts";
import { ANIMATED_WEBP } from "./webp-fixtures.ts";
import type { ZaloPackSticker } from "../../zalo/sticker-catalog.ts";

const OWNER = "@owner:beeper.local";
const BOT = "@sh-zalobot:beeper.local";
const SPACE = "!space:beeper.local";
const BRANDING = { name: "Zalo", logoPath: "/nonexistent.png", networkId: "zalo", stateKey: "beeper.local/sh-zalo" };

function image(stickerId: number, extra: Partial<PackImage> = {}): PackImage {
  return { stickerId, catId: 10, type: 7, text: "", mxcUrl: `mxc://beeper.local/s${stickerId}`, mimetype: "image/webp", size: 100, width: 130, height: 130, ...extra };
}

describe("buildImagePack", () => {
  it("builds a bridgev2-style sticker pack with each sticker's Zalo identity in its info", () => {
    const content = buildImagePack({ id: 10, name: "Quỳnh" }, [image(1, { text: "hi" }), image(2, { type: undefined, width: undefined })], "zalo", "mxc://beeper.local/icon");
    expect(content.pack).toEqual({
      display_name: "Quỳnh",
      avatar_url: "mxc://beeper.local/icon",
      usage: ["sticker"],
      attribution: "Imported from Zalo",
      "fi.mau.bridged_pack": { network: "zalo", url: "zalo://sticker-pack/10" },
    });
    expect(content["com.zalo.sticker_pack"]).toEqual({ id: 10, name: "Quỳnh" });
    expect(content.images.zalo_1).toEqual({
      url: "mxc://beeper.local/s1",
      body: "hi",
      info: {
        mimetype: "image/webp",
        size: 100,
        w: 130,
        h: 130,
        "fi.mau.bridged_sticker": { network: "zalo", id: "1", pack_url: "zalo://sticker-pack/10" },
        "com.zalo.sticker": { id: 1, catId: 10, type: 7 },
      },
    });
    expect(content.images.zalo_2).toMatchObject({ body: "sticker", info: { "com.zalo.sticker": { id: 2, catId: 10 } } });
    expect((content.images.zalo_2!.info as Record<string, unknown>).w).toBeUndefined();
  });
});

describe("splitImagePack", () => {
  const big = buildImagePack({ id: 10, name: "Big" }, Array.from({ length: 300 }, (_, i) => image(1000 + i)), "zalo");

  it("keeps a small pack in one event under its shortcode", () => {
    const small = buildImagePack({ id: 10, name: "Small" }, [image(1)], "zalo");
    expect(splitImagePack(small, "zalo_10")).toEqual([{ stateKey: "zalo_10", content: small }]);
  });

  it("splits a big pack like bridgev2: .NNN keys, every part under the limit, combined_pack markers", () => {
    const parts = splitImagePack(big, "zalo_10");
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.map((p) => p.stateKey)).toEqual(parts.map((_, i) => (i === 0 ? "zalo_10" : `zalo_10.${String(i).padStart(3, "0")}`)));
    parts.forEach((part, i) => {
      expect(Buffer.byteLength(JSON.stringify(part.content))).toBeLessThan(62 * 1024);
      expect(part.content).toMatchObject({
        "fi.mau.combined_pack_key": "zalo_10",
        "fi.mau.combined_pack_index": i,
        "fi.mau.combined_pack_count": parts.length,
        "com.zalo.sticker_pack": { id: 10, name: "Big" },
        pack: { display_name: `Big (part ${i + 1})`, "fi.mau.bridged_pack": { network: "zalo", url: "zalo://sticker-pack/10" } },
      });
    });
    const keys = parts.flatMap((p) => Object.keys(p.content.images as object));
    expect(keys.sort()).toEqual(Object.keys(big.images).sort());
  });
});

describe("resolveOutboundSticker", () => {
  const lookup: ImportedStickerLookup = {
    stickerById: (id) => (id === 5 ? { id: 5, catId: 10, type: 7 } : null),
    stickerByMxc: (mxc) => (mxc === "mxc://beeper.local/s5" ? { id: 5, catId: 10, type: 7 } : null),
  };

  it("keeps the identity of a sticker that came in from Zalo", () => {
    expect(resolveOutboundSticker({ "com.zalo.sticker": { id: 1, catId: 2, type: 3 } }, lookup)).toEqual({ id: 1, catId: 2, type: 3 });
  });

  it("reads com.zalo.sticker from the copied pack info, filling a missing type from the DB", () => {
    expect(resolveOutboundSticker({ info: { "com.zalo.sticker": { id: 9, catId: 10, type: 4 } } })).toEqual({ id: 9, catId: 10, type: 4 });
    expect(resolveOutboundSticker({ info: { "com.zalo.sticker": { id: 5, catId: 10 } } }, lookup)).toEqual({ id: 5, catId: 10, type: 7 });
  });

  it("reads fi.mau.bridged_sticker with a Zalo pack URL only", () => {
    const bridged = (id: string, packUrl: string) => ({ info: { "fi.mau.bridged_sticker": { network: "zalo", id, pack_url: packUrl } } });
    expect(resolveOutboundSticker(bridged("5", "zalo://sticker-pack/10"), lookup)).toEqual({ id: 5, catId: 10, type: 7 });
    expect(resolveOutboundSticker(bridged("6", "zalo://sticker-pack/10"), lookup)).toEqual({ id: 6, catId: 10 });
    expect(resolveOutboundSticker(bridged("6", "https://t.me/addstickers/foo"), lookup)).toBeNull();
    expect(resolveOutboundSticker(bridged("x", "zalo://sticker-pack/10"), lookup)).toBeNull();
  });

  it("maps the pack mxc back, also through image_source_packs when the client re-uploaded", () => {
    expect(resolveOutboundSticker({ url: "mxc://beeper.local/s5" }, lookup)).toEqual({ id: 5, catId: 10, type: 7 });
    const reuploaded = { file: { url: "mxc://beeper.local/encrypted" }, "com.beeper.msc4459.image_source_packs": { "mxc://beeper.local/s5": { room_id: SPACE, state_key: "zalo_10", shortcode: "zalo_5" } } };
    expect(resolveOutboundSticker(reuploaded, lookup)).toEqual({ id: 5, catId: 10, type: 7 });
  });

  it("leaves any other sticker alone", () => {
    expect(resolveOutboundSticker({ url: "mxc://beeper.local/telegram", info: { mimetype: "image/webp" } }, lookup)).toBeNull();
    expect(resolveOutboundSticker({ url: "mxc://beeper.local/s5" })).toBeNull(); // no lookup wired
  });
});

// ---------------------------------------------------------------------------

let dir: string;
let store: MappingStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sticker-packs-test-"));
  store = new MappingStore(path.join(dir, "test.db"));
  store.insertPortal({ thread_id: "t1", thread_type: "user", room_id: "!dm:beeper.local", name: null });
  store.insertPortal({ thread_id: "g1", thread_type: "group", room_id: "!group:beeper.local", name: "G" });
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const STICKERS: ZaloPackSticker[] = [
  { id: 1, catId: 10, type: 7, text: "hi", imageUrl: "https://s.zdn.vn/1.webp" },
  { id: 2, catId: 10, type: 7, text: "", imageUrl: "https://s.zdn.vn/2.webp" },
  { id: 3, catId: 10, type: 7, text: "", imageUrl: null },
];

function setup(opts: { addPortalsToSpace?: boolean; ownerJoined?: boolean; stickers?: ZaloPackSticker[] } = {}) {
  const state: Array<{ room: string; type: string; key: string; content: Record<string, unknown> }> = [];
  let uploads = 0;
  const intent = {
    createRoom: vi.fn(async (_opts: { options: Record<string, unknown> }) => ({ room_id: SPACE })),
    sendStateEvent: vi.fn(async (room: string, type: string, key: string, content: Record<string, unknown>) => {
      state.push({ room, type, key, content });
      return "$state";
    }),
    uploadContent: vi.fn(async (_data: Buffer, info: { name: string }) => `mxc://beeper.local/up${++uploads}-${info.name}`),
  };
  const ownerIntent = { opts: { registered: false }, join: vi.fn(async () => undefined) };
  const bot = {
    getUserId: () => BOT,
    getJoinedMembers: vi.fn(async () => (opts.ownerJoined === false ? { [BOT]: {} } : { [BOT]: {}, [OWNER]: {} })),
  };
  const bridge = { getIntent: (userId?: string) => (userId === OWNER ? ownerIntent : intent), getBot: () => bot } as unknown as Bridge;
  const zalo: StickerPackSource = {
    isLoggedIn: true,
    ownId: "999",
    getOwnStickerCategoryIds: vi.fn(async () => [10, 20]),
    getStickerCategory: vi.fn(async (catId: number) => (catId === 10 ? { id: 10, name: "Quỳnh", iconUrl: "https://s.zdn.vn/icon.png" } : { id: catId, name: `Pack ${catId}` })),
    getStickerCategoryStickers: vi.fn(async () => opts.stickers ?? STICKERS),
    searchStickerCategoryIds: vi.fn(async () => [20]),
  };
  const fetchMedia = vi.fn(async (url: string) => {
    if (url.includes("icon")) return { buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]), mimetype: "application/octet-stream" };
    return { buffer: Buffer.from(ANIMATED_WEBP.lossless, "base64"), mimetype: "image/webp" };
  });
  const manager = new StickerPackManager({
    bridge,
    store,
    zalo,
    ownerUserId: OWNER,
    branding: BRANDING,
    serverName: "beeper.local",
    mediaMaxBytes: 1_000_000,
    addPortalsToSpace: opts.addPortalsToSpace ?? true,
    maxStickersPerPack: 200,
    fetchMedia,
  });
  return { manager, intent, ownerIntent, state, zalo, fetchMedia };
}

describe("StickerPackManager", () => {
  it("creates a personal filtering space with the owner joined at creation, then publishes the pack", async () => {
    const { manager, intent, state, ownerIntent } = setup();
    const result = await manager.importPack(10);
    expect(result).toEqual({ catId: 10, name: "Quỳnh", stickers: 2, failed: 1, parts: 1 });

    const options = intent.createRoom.mock.calls[0]![0].options;
    expect(options).toMatchObject({
      preset: "private_chat",
      creation_content: { type: "m.space" },
      invite: [OWNER],
      power_level_content_override: { users: { [BOT]: 100, [OWNER]: 50 } },
      "com.beeper.auto_join_invites": true,
      "com.beeper.initial_members": [OWNER],
    });
    const bridgeInfo = {
      bridgebot: BOT,
      creator: BOT,
      protocol: { id: "zalo", displayname: "Zalo", external_url: "https://zalo.me" },
      channel: { id: "__personal_filtering_space__", "fi.mau.receiver": "999" },
      "com.beeper.room_type.v2": "personal_filtering_space",
    };
    expect(options.initial_state).toEqual([
      { type: "m.bridge", state_key: "beeper.local/sh-zalo", content: bridgeInfo },
      { type: "m.bridge", state_key: "", content: bridgeInfo },
      { type: "uk.half-shot.bridge", state_key: "beeper.local/sh-zalo", content: bridgeInfo },
      { type: "uk.half-shot.bridge", state_key: "", content: bridgeInfo },
    ]);
    expect(store.getBridgeValue(STICKER_SPACE_KEY)).toBe(SPACE);
    expect(ownerIntent.join).not.toHaveBeenCalled(); // already joined at creation

    const pack = state.find((s) => s.type === "m.room.image_pack")!;
    expect(pack).toMatchObject({ room: SPACE, key: "zalo_10" });
    expect(pack.content.pack).toMatchObject({ display_name: "Quỳnh", avatar_url: expect.stringContaining("zalo-sticker-pack.png") });
    const images = pack.content.images as Record<string, { url: string; info: Record<string, unknown> }>;
    expect(Object.keys(images)).toEqual(["zalo_1", "zalo_2"]);
    expect(images.zalo_1!.info).toMatchObject({ mimetype: "image/webp", w: 6, h: 4, "com.zalo.sticker": { id: 1, catId: 10, type: 7 } });

    // both portals became space children, and the mxc maps back to the sticker
    expect(state.filter((s) => s.type === "m.space.child").map((s) => [s.room, s.key, s.content])).toEqual([
      [SPACE, "!dm:beeper.local", { via: ["beeper.local"] }],
      [SPACE, "!group:beeper.local", { via: ["beeper.local"] }],
    ]);
    expect(importedStickerLookup(store).stickerByMxc(images.zalo_1!.url)).toEqual({ id: 1, catId: 10, type: 7 });
    expect(store.getStickerPack(10)).toEqual({ catId: 10, name: "Quỳnh", stateKeys: ["zalo_10"], stickerCount: 2 });
  });

  it("joins the owner itself when the homeserver ignored initial_members", async () => {
    const { manager, ownerIntent } = setup({ ownerJoined: false });
    await manager.importPack(10);
    expect(ownerIntent.join).toHaveBeenCalledWith(SPACE);
    expect(ownerIntent.opts.registered).toBe(true);
  });

  it("refreshes without re-uploading, reuses the space, and blanks parts a smaller pack no longer needs", async () => {
    const { manager, intent, state, fetchMedia } = setup();
    await manager.importPack(10);
    store.upsertStickerPack({ catId: 10, name: "Quỳnh", stateKeys: ["zalo_10", "zalo_10.001"], stickerCount: 300 });
    const uploadsBefore = intent.uploadContent.mock.calls.length;
    const fetchesBefore = fetchMedia.mock.calls.length;
    state.length = 0;
    await manager.importPack(10);
    expect(intent.createRoom).toHaveBeenCalledTimes(1);
    expect(intent.uploadContent.mock.calls.length - uploadsBefore).toBe(1); // only the pack icon
    expect(fetchMedia.mock.calls.length - fetchesBefore).toBe(1);
    expect(state.filter((s) => s.type === "m.room.image_pack").map((s) => [s.key, Object.keys(s.content).length > 0])).toEqual([
      ["zalo_10", true],
      ["zalo_10.001", false],
    ]);
    expect(state.some((s) => s.type === "m.space.child")).toBe(false); // portals already children
  });

  it("removes a pack by blanking its state", async () => {
    const { manager, state } = setup();
    expect(await manager.removePack(10)).toBe(false);
    await manager.importPack(10);
    state.length = 0;
    expect(await manager.removePack(10)).toBe(true);
    expect(state).toEqual([{ room: SPACE, type: "m.room.image_pack", key: "zalo_10", content: {} }]);
    expect(store.getStickerPack(10)).toBeNull();
  });

  it("fails cleanly when no sticker can be fetched, before creating anything for an empty pack", async () => {
    const empty = setup({ stickers: [] });
    await expect(empty.manager.importPack(10)).rejects.toThrow("no stickers");
    expect(empty.intent.createRoom).not.toHaveBeenCalled();

    const broken = setup({ stickers: [{ id: 3, catId: 10, text: "", imageUrl: null }] });
    await expect(broken.manager.importPack(10)).rejects.toThrow("could be downloaded");
    expect(store.getStickerPack(10)).toBeNull();
  });

  it("does not touch portals when addPortalsToSpace is off; new portals join once a space exists", async () => {
    const off = setup({ addPortalsToSpace: false });
    await off.manager.importPack(10);
    expect(off.state.some((s) => s.type === "m.space.child")).toBe(false);

    const on = setup();
    expect(await on.manager.addPortalToSpace("!new:beeper.local")).toBe(true); // space exists (shared store)
    expect(await on.manager.addPortalToSpace("!new:beeper.local")).toBe(false);
  });

  it("forgets a pack the OWNER uninstalled in Beeper, and ignores anyone else", async () => {
    const { manager } = setup();
    await manager.importPack(10);
    const uninstall = (sender: string, content: Record<string, unknown> = {}) =>
      manager.handleSpaceEvent({ type: "m.room.image_pack", room_id: SPACE, sender, state_key: "zalo_10", content } as unknown as WeakEvent);

    expect(uninstall("@stranger:beeper.local")).toBe(true);
    expect(store.getStickerPack(10)).not.toBeNull();
    expect(uninstall(OWNER, { images: {} })).toBe(true); // not a blank
    expect(store.getStickerPack(10)).not.toBeNull();
    expect(uninstall(OWNER)).toBe(true);
    expect(store.getStickerPack(10)).toBeNull();

    expect(manager.handleSpaceEvent({ type: "m.room.message", room_id: SPACE, sender: OWNER, content: { body: "stickers" } } as unknown as WeakEvent)).toBe(false);
    expect(manager.handleSpaceEvent({ type: "m.room.image_pack", room_id: "!other:x", sender: OWNER, state_key: "zalo_10", content: {} } as unknown as WeakEvent)).toBe(false);
  });

  it("resume() re-joins the owner and adds portals created while the space was unreachable", async () => {
    const { manager, state } = setup({ ownerJoined: false });
    await manager.resume(); // no space yet: nothing happens
    expect(state).toEqual([]);
    store.setBridgeValue(STICKER_SPACE_KEY, SPACE);
    await manager.resume();
    expect(state.filter((s) => s.type === "m.space.child")).toHaveLength(2);
  });
});

describe("stickers command", () => {
  const report = vi.fn(async () => undefined);

  it("lists the account's packs with import state", async () => {
    const { manager } = setup();
    await manager.importPack(10);
    const reply = await runStickerCommand(manager, [], report);
    expect(reply).toContain("• 10 — Quỳnh ✓ in Beeper");
    expect(reply).toContain("• 20 — Pack 20\n");
  });

  it("imports several packs, reporting progress and per-pack results", async () => {
    const { manager } = setup();
    report.mockClear();
    const reply = await runStickerCommand(manager, ["import", "10", "20"], report);
    expect(report).toHaveBeenCalledWith("Importing Zalo sticker pack 10…");
    expect(reply).toMatch(/✓ Quỳnh \(10\): 2 stickers, 1 skipped\n✓ Pack 20 \(20\): 2 stickers, 1 skipped/);
  });

  it("imports all own packs", async () => {
    const { manager, zalo } = setup();
    await runStickerCommand(manager, ["import", "all"], report);
    expect(zalo.getStickerCategoryStickers).toHaveBeenCalledWith(10);
    expect(zalo.getStickerCategoryStickers).toHaveBeenCalledWith(20);
  });

  it("searches and removes; bad arguments get the usage", async () => {
    const { manager } = setup();
    expect(await runStickerCommand(manager, ["search", "xin", "chào"], report)).toContain('Packs with stickers for "xin chào":\n• 20 — Pack 20');
    expect(await runStickerCommand(manager, ["remove", "10"], report)).toBe("Pack 10 isn't imported.");
    for (const args of [["import"], ["import", "abc"], ["remove"], ["remove", "1", "2"], ["search"], ["bogus"], ["list", "x"]]) {
      expect(await runStickerCommand(manager, args, report)).toMatch(/^Usage:/);
    }
  });
});
