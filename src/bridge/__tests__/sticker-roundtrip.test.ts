// A Zalo sticker round trip against the REAL store, echo suppressor, normalizer and
// both handlers: Zalo sticker → Beeper m.sticker (carrying its Zalo identity) → the
// owner sends that sticker back → native zca-js sendSticker, the selfListen echo is
// absorbed, and reactions/replies on the sent sticker reach the right Zalo message.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge, WeakEvent } from "matrix-appservice-bridge";
import { EchoSuppressor } from "../echo-suppressor.ts";
import { InboundHandler, type InboundHandlerDeps } from "../inbound-handler.ts";
import { MappingStore } from "../mapping-store.ts";
import { OutboundHandler, type OutboundHandlerDeps } from "../outbound-handler.ts";
import type { PuppetRegistry } from "../puppet-registry.ts";
import type { Transcoder } from "../transcode.ts";
import { normalizeZaloMessage } from "../../zalo/event-normalizer.ts";
import type { RawZaloMessage, ZaloMessage } from "../../zalo/types.ts";

const OWNER = "@owner:beeper.local";
const OWN_UID = "999";
const ROOM = "!room:x";
const STICKER = { id: 18009, catId: 10130, type: 7 };

function rawSticker(msgId: string, isSelf: boolean, cliMsgId: string): ZaloMessage {
  const raw: RawZaloMessage = {
    type: 0,
    threadId: "t1",
    isSelf,
    data: { msgId, cliMsgId, msgType: "chat.sticker", uidFrom: isSelf ? OWN_UID : "u-peer", ts: Date.now(), content: { ...STICKER } },
  };
  return normalizeZaloMessage(raw)!;
}

let dir: string;
let store: MappingStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sticker-test-"));
  store = new MappingStore(path.join(dir, "test.db"));
  store.insertPortal({ thread_id: "t1", thread_type: "user", room_id: ROOM, name: null });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: (n: string) => (n === "content-type" ? "image/webp" : null) },
      body: { async *[Symbol.asyncIterator]() { yield new Uint8Array([1, 2, 3]); } },
    })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const echo = new EchoSuppressor();
  let n = 0;
  const intent = {
    opts: { registered: false },
    sendMessage: vi.fn(async () => ({ event_id: `$msg-${++n}` })),
    sendEvent: vi.fn(async (_room: string, _type: string, _content: Record<string, unknown>) => ({ event_id: `$stk-${++n}` })),
    uploadContent: vi.fn(async () => "mxc://beeper.local/sticker"),
  };
  const bridge = { getIntent: vi.fn(() => intent) } as unknown as Bridge;
  const inbound = new InboundHandler({
    bridge,
    store,
    puppets: { intentFor: () => intent, ensurePuppet: async () => intent, mxidFor: (uid: string) => `@zalo_${uid}:x` } as unknown as PuppetRegistry,
    portals: {
      getOrCreatePortal: async () => ({ room_id: ROOM, thread_id: "t1", thread_type: "user", name: null }),
      ensureGhostInRoom: async () => undefined,
    } as unknown as InboundHandlerDeps["portals"],
    echo,
    ownerUserId: OWNER,
    mediaMaxBytes: 10_000_000,
    resolveGroupName: async () => null,
    resolveStickerUrl: async () => "https://sticker.zdn.vn/18009.webp",
    getOwnZaloId: () => OWN_UID,
    bridgedEventIds: new Set<string>(),
    transcoder: {} as Transcoder,
  });
  // zalo client contract: onBeforeSend fires after the rate-limit wait, right before
  // the send. selfListen can deliver the echo BEFORE the send call returns its msgId —
  // the race the echo marker exists for — so the mock delivers it mid-send.
  const zalo = {
    ownId: OWN_UID,
    sendSticker: vi.fn(async (_t: string, _tt: string, _s: unknown, onBeforeSend?: () => void) => {
      onBeforeSend?.();
      inbound.handle(rawSticker("z-sent", true, "c-sent"));
      await inbound.enqueue("t1", async () => {}); // echo fully processed
      return "z-sent";
    }),
    sendText: vi.fn(async () => ({ msgId: "z-text" })),
    sendImage: vi.fn(async () => ["z-img"]),
    react: vi.fn(async () => {}),
  };
  const outbound = new OutboundHandler({
    bridge,
    store,
    zalo,
    echo,
    ownerUserId: OWNER,
    mediaMaxBytes: 10_000_000,
    homeserverUrl: "https://hs",
    matrixToken: "tok",
    bridgedEventIds: new Set<string>(),
    ghostPrefix: "zalo_",
  } as unknown as OutboundHandlerDeps);
  return { intent, inbound, outbound, zalo };
}

async function send(outbound: OutboundHandler, event: Partial<WeakEvent>): Promise<void> {
  await outbound.handle({ room_id: ROOM, sender: OWNER, ...event } as WeakEvent);
  await outbound.whenIdle();
}

describe("Zalo sticker round trip", () => {
  it("a received sticker sent back from Beeper goes out as the same native Zalo sticker, without a duplicate echo", async () => {
    const { intent, inbound, outbound, zalo } = setup();

    // 1. a contact sends a sticker: Beeper gets an m.sticker carrying the Zalo identity
    inbound.handle(rawSticker("z-in", false, "c-in"));
    await vi.waitFor(() => expect(store.hasMessage("z-in")).toBe(true));
    const [, type, received] = intent.sendEvent.mock.calls[0]!;
    expect(type).toBe("m.sticker");
    expect(received).toMatchObject({ url: "mxc://beeper.local/sticker", "com.zalo.sticker": STICKER });

    // 2. the owner sends that sticker from Beeper (same content, new event)
    await send(outbound, { type: "m.sticker", event_id: "$own", content: { ...received } });
    expect(zalo.sendSticker).toHaveBeenCalledWith("t1", "user", STICKER, expect.any(Function));
    expect(zalo.sendImage).not.toHaveBeenCalled(); // native, not re-uploaded as a photo
    expect(store.getZaloTargetByEventId("$own")).toMatchObject({ zaloMsgId: "z-sent", direction: "outbound" });

    // 3. the selfListen echo (delivered mid-send) was absorbed, its cliMsgId kept
    expect(store.getZaloTargetByEventId("$own")?.cliMsgId).toBe("c-sent");
    expect(intent.sendEvent).toHaveBeenCalledTimes(1); // no duplicate sticker in Beeper
    inbound.handle(rawSticker("z-sent", true, "c-sent")); // a late re-delivery too
    await inbound.enqueue("t1", async () => {});
    expect(intent.sendEvent).toHaveBeenCalledTimes(1);

    // 4. a sticker sent later from the phone is NOT swallowed by that marker
    inbound.handle(rawSticker("z-phone", true, "c-phone"));
    await vi.waitFor(() => expect(store.hasMessage("z-phone")).toBe(true));
    expect(intent.sendEvent).toHaveBeenCalledTimes(2);

    // 5. reacting to / replying to the sent sticker targets its Zalo message
    await send(outbound, { type: "m.reaction", event_id: "$r", content: { "m.relates_to": { rel_type: "m.annotation", event_id: "$own", key: "❤️" } } });
    expect(zalo.react).toHaveBeenCalledWith("t1", "user", "z-sent", "c-sent", "❤️");
    await send(outbound, {
      type: "m.room.message",
      event_id: "$reply",
      content: { msgtype: "m.text", body: "> <@owner:beeper.local> sticker\n\nnice", "m.relates_to": { "m.in_reply_to": { event_id: "$own" } } },
    });
    expect(zalo.sendText).toHaveBeenCalledWith("t1", "user", "nice", expect.objectContaining({ msgId: "z-sent", msgType: "chat.sticker" }), expect.any(Function), []);
  });

  it("a received sticker the owner replies to is quoted like any other message", async () => {
    const { intent, inbound, outbound, zalo } = setup();
    inbound.handle(rawSticker("z-in", false, "c-in"));
    await vi.waitFor(() => expect(store.hasMessage("z-in")).toBe(true));
    const stickerEvent = (await intent.sendEvent.mock.results[0]!.value) as { event_id: string };

    await send(outbound, {
      type: "m.room.message",
      event_id: "$reply",
      content: { msgtype: "m.text", body: "haha", "m.relates_to": { "m.in_reply_to": { event_id: stickerEvent.event_id } } },
    });
    expect(zalo.sendText).toHaveBeenCalledWith("t1", "user", "haha", expect.objectContaining({ msgId: "z-in", msgType: "chat.sticker" }), expect.any(Function), []);
  });
});
