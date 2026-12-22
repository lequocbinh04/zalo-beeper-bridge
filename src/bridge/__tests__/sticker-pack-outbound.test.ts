// A sticker the owner picks from an imported Zalo pack goes to Zalo as the native
// sticker, whichever carrier Beeper keeps (the copied info, the pack mxc, or the
// image-source-pack reference of an encrypted re-upload). Real store + OutboundHandler.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge, WeakEvent } from "matrix-appservice-bridge";
import { EchoSuppressor } from "../echo-suppressor.ts";
import { MappingStore } from "../mapping-store.ts";
import { OutboundHandler, type OutboundHandlerDeps } from "../outbound-handler.ts";
import { buildImagePack, importedStickerLookup } from "../sticker-packs.ts";

const OWNER = "@owner:beeper.local";
const ROOM = "!room:x";
const PACK_MXC = "mxc://beeper.local/zalo-sticker-5";

let dir: string;
let store: MappingStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sticker-pack-out-"));
  store = new MappingStore(path.join(dir, "test.db"));
  store.insertPortal({ thread_id: "t1", thread_type: "group", room_id: ROOM, name: "G" });
  store.upsertStickerImage({ stickerId: 5, catId: 10, type: 7, mxcUrl: PACK_MXC, mimetype: "image/webp", size: 3 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: (n: string) => (n === "content-type" ? "image/png" : null) },
      body: { async *[Symbol.asyncIterator]() { yield new Uint8Array([1, 2, 3]); } },
    })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function setup(withLookup = true) {
  const intent = { sendMessage: vi.fn(async () => ({ event_id: "$notice" })) };
  const bridge = { getIntent: vi.fn(() => intent) } as unknown as Bridge;
  const zalo = {
    ownId: "999",
    sendSticker: vi.fn(async (_t: string, _tt: string, _s: unknown, onBeforeSend?: () => void) => {
      onBeforeSend?.();
      return "z-sticker";
    }),
    sendImage: vi.fn(async () => ["z-img"]),
  };
  const outbound = new OutboundHandler({
    bridge,
    store,
    zalo,
    echo: new EchoSuppressor(),
    ownerUserId: OWNER,
    mediaMaxBytes: 10_000_000,
    homeserverUrl: "https://hs",
    matrixToken: "tok",
    bridgedEventIds: new Set<string>(),
    ghostPrefix: "zalo_",
    ...(withLookup ? { importedStickers: importedStickerLookup(store) } : {}),
  } as unknown as OutboundHandlerDeps);
  return { outbound, zalo };
}

async function sendSticker(outbound: OutboundHandler, content: Record<string, unknown>, sender = OWNER, eventId = "$stk"): Promise<void> {
  await outbound.handle({ type: "m.sticker", room_id: ROOM, sender, event_id: eventId, content } as WeakEvent);
  await outbound.whenIdle();
}

/** The pack image as the bridge published it — what Beeper copies into the m.sticker. */
const packImage = buildImagePack({ id: 10, name: "P" }, [{ stickerId: 5, catId: 10, type: 7, text: "", mxcUrl: PACK_MXC, mimetype: "image/webp", size: 3 }], "zalo")
  .images.zalo_5 as { url: string; body: string; info: Record<string, unknown> };

describe("outbound stickers from imported Zalo packs", () => {
  it("the image's copied info alone is enough (com.zalo.sticker kept by the client)", async () => {
    const { outbound, zalo } = setup();
    await sendSticker(outbound, { body: packImage.body, url: "mxc://beeper.local/reuploaded", info: packImage.info });
    expect(zalo.sendSticker).toHaveBeenCalledWith("t1", "group", { id: 5, catId: 10, type: 7 }, expect.any(Function));
    expect(zalo.sendImage).not.toHaveBeenCalled();
    expect(store.getZaloTargetByEventId("$stk")).toMatchObject({ zaloMsgId: "z-sticker", direction: "outbound" });
  });

  it("fi.mau.bridged_sticker alone (unknown info keys dropped) resolves, with type from the DB", async () => {
    const { outbound, zalo } = setup();
    const info = { mimetype: "image/webp", "fi.mau.bridged_sticker": packImage.info["fi.mau.bridged_sticker"] };
    await sendSticker(outbound, { body: "sticker", url: "mxc://beeper.local/other", info });
    expect(zalo.sendSticker).toHaveBeenCalledWith("t1", "group", { id: 5, catId: 10, type: 7 }, expect.any(Function));
  });

  it("the pack mxc alone resolves (client sent the pack image as-is, info stripped)", async () => {
    const { outbound, zalo } = setup();
    await sendSticker(outbound, { body: "sticker", url: PACK_MXC, info: { mimetype: "image/webp" } });
    expect(zalo.sendSticker).toHaveBeenCalledWith("t1", "group", { id: 5, catId: 10, type: 7 }, expect.any(Function));
  });

  it("an encrypted re-upload resolves through image_source_packs", async () => {
    const { outbound, zalo } = setup();
    await sendSticker(outbound, {
      body: "sticker",
      file: { url: "mxc://beeper.local/ciphertext", key: {}, iv: "", hashes: {}, v: "v2" },
      info: { mimetype: "image/webp" },
      "com.beeper.msc4459.image_source_packs": { [PACK_MXC]: { room_id: "!space:x", state_key: "zalo_10", shortcode: "zalo_5" } },
    });
    expect(zalo.sendSticker).toHaveBeenCalledWith("t1", "group", { id: 5, catId: 10, type: 7 }, expect.any(Function));
  });

  it("other stickers still go as an image, and nobody but the owner sends", async () => {
    const { outbound, zalo } = setup();
    await sendSticker(outbound, { body: "sticker", url: PACK_MXC, info: { mimetype: "image/webp" } }, "@stranger:beeper.local");
    expect(zalo.sendSticker).not.toHaveBeenCalled();
    await sendSticker(outbound, { body: "😀", url: "mxc://beeper.local/telegram-sticker", info: { mimetype: "image/png", w: 10, h: 10 } }, OWNER, "$tg");
    expect(zalo.sendSticker).not.toHaveBeenCalled();
    expect(zalo.sendImage).toHaveBeenCalledTimes(1);
  });

  it("without the lookup wired, only the explicit identities are used", async () => {
    const { outbound, zalo } = setup(false);
    await sendSticker(outbound, { body: "sticker", url: PACK_MXC, info: { mimetype: "image/png", w: 10, h: 10 } });
    expect(zalo.sendSticker).not.toHaveBeenCalled();
    expect(zalo.sendImage).toHaveBeenCalledTimes(1);
  });
});
