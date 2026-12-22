// InboundHandler against a REAL SQLite store + mocked Matrix side — verifies the
// direction recorded per message (own phone messages = outbound) and the
// msgId-exact echo suppression end to end.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge } from "matrix-appservice-bridge";
import { EchoSuppressor } from "../echo-suppressor.ts";
import { InboundHandler } from "../inbound-handler.ts";
import type { InboundHandlerDeps } from "../inbound-handler.ts";
import { MappingStore } from "../mapping-store.ts";
import type { PuppetRegistry } from "../puppet-registry.ts";
import type { Transcoder } from "../transcode.ts";
import type { ZaloContent, ZaloMessage } from "../../zalo/types.ts";

const OWNER = "@owner:beeper.local";
const OWN_UID = "999";
const ROOM = "!room:x";

function makeDeps(store: MappingStore): InboundHandlerDeps & {
  portals: { getOrCreatePortal: ReturnType<typeof vi.fn> };
  intent: { sendMessage: ReturnType<typeof vi.fn>; uploadContent: ReturnType<typeof vi.fn> };
} {
  let n = 0;
  const intent = {
    opts: { registered: false },
    sendMessage: vi.fn(async (_room: string, _content: Record<string, unknown>) => ({ event_id: `$ev-${++n}` })),
    uploadContent: vi.fn(async () => "mxc://beeper.local/up"),
  };
  const bridge = { getIntent: vi.fn(() => intent) } as unknown as Bridge;
  const portals = {
    getOrCreatePortal: vi.fn(async () => ({ room_id: ROOM, thread_id: "t1", thread_type: "user", name: null })),
    ensureGhostInRoom: vi.fn(async () => undefined),
  };
  const puppets = {
    intentFor: vi.fn(() => intent),
    ensurePuppet: vi.fn(async () => intent),
    mxidFor: (uid: string) => `@sh-zalo_${uid}:beeper.local`,
  } as unknown as PuppetRegistry;
  return {
    bridge,
    store,
    puppets,
    portals: portals as unknown as InboundHandlerDeps["portals"] & { getOrCreatePortal: ReturnType<typeof vi.fn> },
    echo: new EchoSuppressor(),
    ownerUserId: OWNER,
    mediaMaxBytes: 10_000_000,
    resolveGroupName: async () => null,
    resolveStickerUrl: async () => null,
    getOwnZaloId: () => OWN_UID,
    bridgedEventIds: new Set<string>(),
    // ffmpeg "unavailable": media is bridged unconverted
    transcoder: {
      probe: vi.fn(async () => null),
      toOggOpus: vi.fn(async () => null),
      extractThumbnail: vi.fn(async () => null),
    } as unknown as Transcoder,
    intent,
  };
}

function selfText(msgId: string, text: string): ZaloMessage {
  return {
    msgId,
    threadId: "t1",
    threadType: "user",
    senderId: OWN_UID,
    timestamp: Date.now(),
    isSelf: true,
    content: { kind: "text", text },
  };
}

function peerText(msgId: string, text: string): ZaloMessage {
  return { ...selfText(msgId, text), isSelf: false, senderId: "u-peer", senderName: "Peer" };
}

let dir: string;
let store: MappingStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "inbound-test-"));
  store = new MappingStore(path.join(dir, "test.db"));
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("InboundHandler direction recording", () => {
  it("records the owner's own phone-mirrored message as OUTBOUND", async () => {
    const deps = makeDeps(store);
    new InboundHandler(deps).handle(selfText("m-phone1", "typed on the phone"));
    await vi.waitFor(() => expect(store.hasMessage("m-phone1")).toBe(true));

    const eventId = store.getEventByZaloMsgId("m-phone1")?.eventId;
    expect(eventId).toBe("$ev-1");
    expect(store.getZaloTargetByEventId(eventId!)?.direction).toBe("outbound");
    // outbound messages must never become seen targets (owner receipt to self is bogus)
    expect(store.getSeenTargetByEventId(eventId!)).toBeNull();
  });

  it("records a peer's message as INBOUND", async () => {
    const deps = makeDeps(store);
    new InboundHandler(deps).handle(peerText("m-peer1", "hello"));
    await vi.waitFor(() => expect(store.hasMessage("m-peer1")).toBe(true));

    const eventId = store.getEventByZaloMsgId("m-peer1")?.eventId;
    const target = store.getSeenTargetByEventId(eventId!);
    expect(target?.senderId).toBe("u-peer");
  });
});

describe("InboundHandler echo suppression", () => {
  it("suppresses the selfListen echo when the armed marker's msgId matches", async () => {
    const deps = makeDeps(store);
    const handler = new InboundHandler(deps);
    deps.echo.expect("t1", "ok", { msgId: "m-send1" });

    handler.handle(selfText("m-send1", "ok"));
    await vi.waitFor(() => expect(store.hasMessage("m-send1")).toBe(true));

    // dropped before the Matrix side: backfilled as outbound (cliMsgId/quote path), nothing posted
    expect(deps.portals.getOrCreatePortal).not.toHaveBeenCalled();
  });

  it("does NOT swallow a phone-typed message with the same text but a different msgId", async () => {
    const deps = makeDeps(store);
    const handler = new InboundHandler(deps);
    deps.echo.expect("t1", "ok", { msgId: "m-send1" });

    handler.handle(selfText("m-phone9", "ok")); // user typed "ok" on their phone
    await vi.waitFor(() => expect(deps.portals.getOrCreatePortal).toHaveBeenCalled());

    expect(store.hasMessage("m-phone9")).toBe(true);
    expect(store.getZaloTargetByEventId("$ev-1")?.direction).toBe("outbound");
  });

  it("still suppresses when the marker was armed blind (text fallback, fresh window)", async () => {
    const deps = makeDeps(store);
    const handler = new InboundHandler(deps);
    deps.echo.expect("t1", "ok"); // no msgId known at arm time

    handler.handle(selfText("m-send2", "ok"));
    await vi.waitFor(() => expect(store.hasMessage("m-send2")).toBe(true));

    expect(deps.portals.getOrCreatePortal).not.toHaveBeenCalled();
  });
});

function withContent(base: ZaloMessage, content: ZaloContent): ZaloMessage {
  return { ...base, content };
}

describe("InboundHandler media echo suppression", () => {
  it("drops the selfListen echo of a Beeper-sent voice note (blind marker)", async () => {
    const deps = makeDeps(store);
    deps.echo.expectMedia("t1", "voice");

    new InboundHandler(deps).handle(withContent(selfText("m-voice1", ""), { kind: "voice", url: "https://voice.zdn.vn/a.m4a" }));
    await vi.waitFor(() => expect(store.hasMessage("m-voice1")).toBe(true));

    expect(deps.portals.getOrCreatePortal).not.toHaveBeenCalled();
  });

  it("drops a video/file echo once the marker was settled to its msgId", async () => {
    const deps = makeDeps(store);
    const handler = new InboundHandler(deps);
    deps.echo.settleMedia("t1", "video", deps.echo.expectMedia("t1", "video"), ["m-vid"]);
    deps.echo.settleMedia("t1", "file", deps.echo.expectMedia("t1", "file"), ["m-file"]);

    handler.handle(withContent(selfText("m-vid", ""), { kind: "video", url: "https://video.zdn.vn/v.mp4" }));
    handler.handle(withContent(selfText("m-file", ""), { kind: "file", url: "https://f.zdn.vn/f", name: "a.pdf" }));
    await vi.waitFor(() => expect(store.hasMessage("m-file")).toBe(true));

    expect(store.hasMessage("m-vid")).toBe(true);
    expect(deps.portals.getOrCreatePortal).not.toHaveBeenCalled();
  });

  it("does NOT swallow a phone-sent voice note when only a video marker is armed", async () => {
    const deps = makeDeps(store);
    deps.echo.expectMedia("t1", "video");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));

    new InboundHandler(deps).handle(withContent(selfText("m-voice2", ""), { kind: "voice", url: "https://voice.zdn.vn/b.m4a" }));
    await vi.waitFor(() => expect(store.hasMessage("m-voice2")).toBe(true));

    expect(deps.portals.getOrCreatePortal).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe("InboundHandler history vs echo markers", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a historical self photo/text never consumes the marker of an in-flight Beeper send", async () => {
    const deps = makeDeps(store);
    const handler = new InboundHandler(deps);
    deps.echo.expectMedia("t1", "image"); // Beeper photo upload in flight
    deps.echo.expect("t1", "ok"); // Beeper text in flight
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));

    // sync / reconnect replay delivers OLD self-sent messages
    handler.handle({ ...withContent(selfText("m-old-photo", ""), { kind: "photo", url: "https://photo.zdn.vn/old.jpg" }), historical: true });
    handler.handle({ ...selfText("m-old-ok", "ok"), historical: true });
    await vi.waitFor(() => expect(store.hasMessage("m-old-ok")).toBe(true));
    expect(deps.portals.getOrCreatePortal).toHaveBeenCalled(); // bridged as history, not dropped

    // ...so the REAL echoes are still recognised and dropped
    expect(deps.echo.consumeMedia("t1", "image", "m-live-photo")).toBe(true);
    expect(deps.echo.consume("t1", "ok", "m-live-ok")).toBe(true);
  });
});

describe("InboundHandler media rendering", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("posts a link instead of a file larger than mediaMaxBytes", async () => {
    const deps = makeDeps(store);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    new InboundHandler({ ...deps, mediaMaxBytes: 1000 }).handle(
      withContent(peerText("m-big", ""), { kind: "file", url: "https://f.zdn.vn/big", name: "big.zip", size: 5 * 1024 * 1024 }),
    );
    await vi.waitFor(() => expect(store.hasMessage("m-big")).toBe(true));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(deps.intent.sendMessage).toHaveBeenCalledWith(ROOM, {
      msgtype: "m.text",
      body: '[Zalo file "big.zip" too large to bridge (5.0 MB)]\nhttps://f.zdn.vn/big',
    });
  });

  it("posts a notice with the link when a video download fails", async () => {
    const deps = makeDeps(store);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ECONNRESET"); }));
    new InboundHandler(deps).handle(withContent(peerText("m-vfail", ""), { kind: "video", url: "https://video.zdn.vn/v.mp4" }));
    await vi.waitFor(() => expect(store.hasMessage("m-vfail")).toBe(true));

    expect(deps.intent.sendMessage).toHaveBeenCalledWith(ROOM, {
      msgtype: "m.notice",
      body: "[Zalo video could not be bridged: ECONNRESET]\nhttps://video.zdn.vn/v.mp4",
    });
  });

  it("bridges a voice note as an MSC3245 m.audio event", async () => {
    const deps = makeDeps(store);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: (n: string) => (n === "content-type" ? "audio/mp4" : null) },
        body: { async *[Symbol.asyncIterator]() { yield new Uint8Array([1, 2, 3]); } },
      })),
    );
    new InboundHandler(deps).handle(withContent(peerText("m-voice3", ""), { kind: "voice", url: "https://voice.zdn.vn/c.m4a", durationMs: 2000 }));
    await vi.waitFor(() => expect(store.hasMessage("m-voice3")).toBe(true));

    expect(deps.intent.sendMessage.mock.calls[0]?.[1]).toMatchObject({
      msgtype: "m.audio",
      "org.matrix.msc3245.voice": {},
      "org.matrix.msc1767.audio": { duration: 2000 },
    });
  });

  it("passes the room-encryption check to every media kind: uploads become encrypted attachments", async () => {
    const deps = makeDeps(store);
    const sendEvent = vi.fn(async (_room: string, _type: string, _content: Record<string, unknown>) => ({ event_id: "$sticker" }));
    const matrixClient = { doRequest: vi.fn() };
    Object.assign(deps.intent, { sendEvent, matrixClient });
    const isRoomEncrypted = vi.fn(async () => true);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL | string) => ({
        ok: true,
        status: 200,
        headers: { get: (n: string) => (n !== "content-type" ? null : String(url).includes("video") ? "video/mp4" : "image/png") },
        body: { async *[Symbol.asyncIterator]() { yield new Uint8Array([1, 2, 3]); } },
      })),
    );
    const handler = new InboundHandler({ ...deps, isRoomEncrypted, resolveStickerUrl: async () => "https://s.zdn.vn/st.png" });
    const kinds: ZaloContent[] = [
      { kind: "photo", url: "https://p.zdn.vn/a.png" },
      { kind: "sticker", id: 77, catId: 1 },
      { kind: "video", url: "https://video.zdn.vn/v.mp4", width: 1, height: 1, durationMs: 1 },
      { kind: "voice", url: "https://voice.zdn.vn/v.m4a", durationMs: 1 },
      { kind: "file", url: "https://f.zdn.vn/f", name: "f.pdf" },
      { kind: "gif", url: "https://g.zdn.vn/g.gif" },
    ];
    kinds.forEach((content, i) => handler.handle(withContent(peerText(`m-enc${i}`, ""), content)));
    await vi.waitFor(() => expect(store.hasMessage(`m-enc${kinds.length - 1}`)).toBe(true));

    expect(isRoomEncrypted).toHaveBeenCalledTimes(kinds.length);
    expect(isRoomEncrypted).toHaveBeenCalledWith(matrixClient, ROOM);
    const posted = [...deps.intent.sendMessage.mock.calls.map((c) => c[1]), ...sendEvent.mock.calls.map((c) => c[2])];
    expect(posted).toHaveLength(kinds.length);
    for (const content of posted) {
      expect(content).not.toHaveProperty("url");
      expect(content.file).toMatchObject({ v: "v2", url: expect.stringMatching(/^mxc:/) });
    }
    for (const call of deps.intent.uploadContent.mock.calls as unknown as Array<[Buffer, { type?: string; name?: string }]>) {
      expect(call[1]).toEqual({ type: "application/octet-stream" });
    }
  });

  it("renders a location as m.location with a geo URI", async () => {
    const deps = makeDeps(store);
    new InboundHandler(deps).handle(
      withContent(peerText("m-loc", ""), { kind: "location", latitude: 10.7725, longitude: 106.698, title: "Chợ Bến Thành" }),
    );
    await vi.waitFor(() => expect(store.hasMessage("m-loc")).toBe(true));

    expect(deps.intent.sendMessage).toHaveBeenCalledWith(ROOM, {
      msgtype: "m.location",
      body: "Chợ Bến Thành\nhttps://maps.google.com/?q=10.7725,106.698",
      geo_uri: "geo:10.7725,106.698",
      "org.matrix.msc3488.location": { uri: "geo:10.7725,106.698", description: "Chợ Bến Thành" },
      "org.matrix.msc1767.text": "Chợ Bến Thành\nhttps://maps.google.com/?q=10.7725,106.698",
    });
  });

  it("renders links as title + URL text and contact cards as text", async () => {
    const deps = makeDeps(store);
    const handler = new InboundHandler(deps);
    handler.handle(withContent(peerText("m-link", ""), { kind: "link", url: "https://zalo.me", title: "Zalo" }));
    handler.handle(withContent(peerText("m-card", ""), { kind: "contact", name: "Lan", phone: "0909" }));
    await vi.waitFor(() => expect(store.hasMessage("m-card")).toBe(true));

    expect(deps.intent.sendMessage).toHaveBeenCalledWith(ROOM, { msgtype: "m.text", body: "Zalo\nhttps://zalo.me" });
    expect(deps.intent.sendMessage).toHaveBeenCalledWith(ROOM, { msgtype: "m.text", body: "[Zalo contact card] Lan · 0909" });
  });
});
