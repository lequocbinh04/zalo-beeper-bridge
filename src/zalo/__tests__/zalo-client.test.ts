// ZaloClient control-plane rate-limit routing (react/undo/sendSeen/typing),
// send-time onBeforeSend ordering, logout-during-wait safety, and the undo →
// recall event normalization. api/rate limiter are stubbed/injected.
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { API } from "zca-js";
import { ZaloClient, parsePinnedConversationId, type ZaloRecallEvent } from "../zalo-client.ts";
import type { RateLimiter } from "../rate-limiter.ts";
import { ZaloUploadTimeoutError } from "../errors.ts";

type FakeLimiter = { acquire: ReturnType<typeof vi.fn> };

function fakeLimiter(): FakeLimiter {
  return { acquire: vi.fn(async () => {}) };
}

function stubApi() {
  const listener = new EventEmitter() as EventEmitter & { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> };
  listener.start = vi.fn();
  listener.stop = vi.fn();
  return {
    api: {
      listener,
      getOwnId: vi.fn(() => "selfuid"),
      sendMessage: vi.fn(async () => ({ message: { msgId: "m1" } })),
      addReaction: vi.fn(async () => ({})),
      undo: vi.fn(async () => ({})),
      sendSeenEvent: vi.fn(async () => ({})),
      sendTypingEvent: vi.fn(async () => ({})),
    } as unknown as API,
    listener,
  };
}

function setApi(client: ZaloClient, api: API | null): void {
  (client as unknown as { api: API | null }).api = api;
}

function makeClient(opts: Partial<ConstructorParameters<typeof ZaloClient>[0]> = {}): { client: ZaloClient; limiter: FakeLimiter } {
  const limiter = fakeLimiter();
  const client = new ZaloClient({
    credsPath: "/tmp/unused-creds.json",
    messagesPerMinute: 6000,
    ...opts,
    // AFTER the spread so an explicitly injected limiter isn't clobbered
    rateLimiter: (opts.rateLimiter as RateLimiter | undefined) ?? (limiter as unknown as RateLimiter),
  });
  return { client, limiter };
}

describe("ZaloClient control-plane rate limiting", () => {
  it("routes react, recall, sendSeen and typing through the rate limiter", async () => {
    const { client, limiter } = makeClient();
    const { api } = stubApi();
    setApi(client, api);

    await client.react("t1", "user", "m1", "c1", ":-)");
    await client.recall("t1", "user", "m1", "c1");
    await client.sendSeen("t1", "user", "m1", "c1", "peer", "webchat");
    await client.sendTypingToZalo("t1", "user");

    expect(limiter.acquire).toHaveBeenCalledTimes(4);
    expect(api.addReaction).toHaveBeenCalledTimes(1);
    expect(api.undo).toHaveBeenCalledTimes(1);
    expect(api.sendSeenEvent).toHaveBeenCalledTimes(1);
    expect(api.sendTypingEvent).toHaveBeenCalledTimes(1);
  });

  it("does not call the limiter when not logged in", async () => {
    const { client, limiter } = makeClient();
    await expect(client.sendText("t1", "user", "hi")).rejects.toThrow("Not logged in");
    await expect(client.react("t1", "user", "m1", "c1", ":-)")).rejects.toThrow("Not logged in");
    await expect(client.recall("t1", "user", "m1", "c1")).rejects.toThrow("Not logged in");
    await client.sendSeen("t1", "user", "m1", "c1", "peer", "webchat"); // best-effort: silent no-op
    await client.sendTypingToZalo("t1", "user");
    expect(limiter.acquire).not.toHaveBeenCalled();
  });

  it("aborts a send when logout happens during the rate-limit wait", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { client } = makeClient({ rateLimiter: { acquire: vi.fn(() => gate) } as unknown as RateLimiter });
    const { api } = stubApi();
    setApi(client, api);

    const pending = client.sendText("t1", "user", "hello").catch((err: Error) => err);
    const pendingImage = client.sendImage("t1", "user", Buffer.from("x"), "a.png", 1, 1).catch((err: Error) => err);
    const pendingSeen = client.sendSeen("t1", "user", "m1", "c1", "peer", "webchat");

    setApi(client, null); // logout mid-wait
    release();
    const textErr = await pending;
    const imageErr = await pendingImage;
    await pendingSeen;

    expect((textErr as Error).message).toBe("Not logged in");
    expect((imageErr as Error).message).toBe("Not logged in");
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(api.sendSeenEvent).not.toHaveBeenCalled();
  });

  it("fires onBeforeSend only after the rate-limit wait, right before the network call", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { client } = makeClient({ rateLimiter: { acquire: vi.fn(() => gate) } as unknown as RateLimiter });
    const { api } = stubApi();
    setApi(client, api);
    const onBeforeSend = vi.fn();

    const pending = client.sendText("t1", "user", "hello", undefined, onBeforeSend);
    await Promise.resolve(); // let the queued acquire settle
    expect(onBeforeSend).not.toHaveBeenCalled();
    expect(api.sendMessage).not.toHaveBeenCalled();

    release();
    await pending;
    expect(onBeforeSend).toHaveBeenCalledTimes(1);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("fires onBeforeSend after the wait for image sends too", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { client } = makeClient({ rateLimiter: { acquire: vi.fn(() => gate) } as unknown as RateLimiter });
    const { api } = stubApi();
    setApi(client, api);
    const onBeforeSend = vi.fn();

    const pending = client.sendImage("t1", "user", Buffer.from("x"), "a.png", 1, 1, "cap", onBeforeSend);
    await Promise.resolve();
    expect(onBeforeSend).not.toHaveBeenCalled();

    release();
    const ids = await pending;
    expect(ids).toEqual(["m1"]);
    expect(onBeforeSend).toHaveBeenCalledTimes(1);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe("ZaloClient undo (recall) normalization", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function startWithUndo(opts: Partial<ConstructorParameters<typeof ZaloClient>[0]> = {}) {
    const { client, limiter } = makeClient(opts);
    const { api, listener } = stubApi();
    setApi(client, api);
    client.startListening();
    return { client, listener, limiter };
  }

  it("normalizes a user-thread undo from a peer into a recall event", () => {
    const onRecall = vi.fn();
    const { client, listener } = startWithUndo({ onRecall });
    const emitted: ZaloRecallEvent[] = [];
    client.on("recall", (e) => emitted.push(e));

    // Shape after zca-js Undo construction (uidFrom/idTo already resolved)
    listener.emit("undo", {
      threadId: "peer1",
      isGroup: false,
      isSelf: false,
      data: { msgId: "100", cliMsgId: "200", uidFrom: "peer1", idTo: "selfuid", content: { deleteMsg: 100, cliMsgId: 200, globalMsgId: 42 } },
    });

    expect(onRecall).toHaveBeenCalledTimes(1);
    expect(onRecall).toHaveBeenCalledWith({
      threadId: "peer1",
      threadType: "user",
      msgId: "100",
      cliMsgId: "200",
      isSelf: false,
      actorId: "peer1",
    });
    expect(emitted).toEqual(onRecall.mock.calls.map((c) => c[0]));
  });

  it("normalizes a self group-thread undo (own recall from any device)", () => {
    const onRecall = vi.fn();
    const { listener } = startWithUndo({ onRecall });

    listener.emit("undo", {
      threadId: "grid1",
      isGroup: true,
      isSelf: true,
      data: { msgId: "300", cliMsgId: "400", uidFrom: "selfuid", idTo: "grid1", content: { deleteMsg: 300, cliMsgId: 400 } },
    });

    expect(onRecall).toHaveBeenCalledWith({
      threadId: "grid1",
      threadType: "group",
      msgId: "300",
      cliMsgId: "400",
      isSelf: true,
      actorId: "selfuid",
    });
  });

  it("falls back to data.msgId when content.deleteMsg is absent", () => {
    const onRecall = vi.fn();
    const { listener } = startWithUndo({ onRecall });

    listener.emit("undo", {
      threadId: "peer2",
      isGroup: false,
      isSelf: false,
      data: { msgId: "777", cliMsgId: "888", uidFrom: "peer2", content: {} },
    });

    expect(onRecall).toHaveBeenCalledWith(expect.objectContaining({ msgId: "777", cliMsgId: "888" }));
  });

  it("ignores malformed undo payloads", () => {
    const onRecall = vi.fn();
    const { client, listener } = startWithUndo({ onRecall });
    const emitted: unknown[] = [];
    client.on("recall", (e) => emitted.push(e));

    listener.emit("undo", { data: {} });
    listener.emit("undo", { threadId: "t", isGroup: false, data: {} }); // no msgId anywhere

    expect(onRecall).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(0);
  });
});

// Voice/video go through uploadAttachment (CDN url) + sendVoice/sendVideo. URL
// fields per zca-js: video/others → fileUrl (from the file_done ws event), image →
// normalUrl/hdUrl/thumbUrl.
describe("ZaloClient native voice/video sends", () => {
  function mediaApi() {
    const { api } = stubApi();
    const calls: string[] = [];
    const extra = {
      uploadAttachment: vi.fn(async (sources: Array<{ filename: string }>) => {
        calls.push("upload");
        return sources.map((s) =>
          s.filename.endsWith(".jpg")
            ? { fileType: "image", normalUrl: "https://photo.zdn.vn/thumb-normal.jpg", hdUrl: "https://photo.zdn.vn/thumb-hd.jpg", thumbUrl: "https://photo.zdn.vn/t.jpg" }
            : { fileType: s.filename.endsWith(".mp4") ? "video" : "others", fileUrl: `https://files.zdn.vn/${s.filename}`, fileId: "1" },
        );
      }),
      sendVoice: vi.fn(async () => {
        calls.push("sendVoice");
        return { msgId: "v1" };
      }),
      sendVideo: vi.fn(async () => {
        calls.push("sendVideo");
        return { msgId: 777 };
      }),
    };
    Object.assign(api, extra);
    return { api: api as API & typeof extra, calls };
  }

  it("sendVoice uploads the m4a, arms after the upload, and posts its fileUrl", async () => {
    const { client, limiter } = makeClient();
    const { api, calls } = mediaApi();
    setApi(client, api);
    const onBeforeSend = vi.fn(() => calls.push("arm"));

    const ids = await client.sendVoice("g1", "group", Buffer.from("m4a"), "voice.m4a", onBeforeSend);

    expect(ids).toEqual(["v1"]);
    expect(limiter.acquire).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["upload", "arm", "sendVoice"]);
    expect(api.uploadAttachment).toHaveBeenCalledWith([{ data: Buffer.from("m4a"), filename: "voice.m4a", metadata: { totalSize: 3 } }], "g1", 1);
    expect(api.sendVoice).toHaveBeenCalledWith({ voiceUrl: "https://files.zdn.vn/voice.m4a" }, "g1", 1);
  });

  it("sendVideo uploads video + thumbnail together and posts fileUrl + normalUrl", async () => {
    const { client } = makeClient();
    const { api, calls } = mediaApi();
    setApi(client, api);
    const onBeforeSend = vi.fn(() => calls.push("arm"));

    const ids = await client.sendVideo(
      "u1",
      "user",
      {
        video: Buffer.from("mp4"),
        filename: "clip.mp4",
        thumbnail: Buffer.from("jpg"),
        thumbnailFilename: "thumb.jpg",
        thumbnailWidth: 320,
        thumbnailHeight: 180,
        durationMs: 5500.4,
        width: 1280,
        height: 720,
        caption: "hi",
      },
      onBeforeSend,
    );

    expect(ids).toEqual(["777"]);
    expect(calls).toEqual(["upload", "arm", "sendVideo"]);
    expect(api.uploadAttachment.mock.calls[0]?.[0]).toEqual([
      { data: Buffer.from("mp4"), filename: "clip.mp4", metadata: { totalSize: 3 } },
      { data: Buffer.from("jpg"), filename: "thumb.jpg", metadata: { totalSize: 3, width: 320, height: 180 } },
    ]);
    expect(api.sendVideo).toHaveBeenCalledWith(
      {
        videoUrl: "https://files.zdn.vn/clip.mp4",
        thumbnailUrl: "https://photo.zdn.vn/thumb-normal.jpg",
        msg: "hi",
        duration: 5500,
        width: 1280,
        height: 720,
      },
      "u1",
      0,
    );
  });

  it("does not arm or send when the upload yields no fileUrl", async () => {
    const { client } = makeClient();
    const { api } = mediaApi();
    api.uploadAttachment.mockResolvedValueOnce([{ fileType: "others" }] as never);
    setApi(client, api);
    const onBeforeSend = vi.fn();

    await expect(client.sendVoice("u1", "user", Buffer.from("x"), "voice.m4a", onBeforeSend)).rejects.toThrow(/no fileUrl/);
    expect(onBeforeSend).not.toHaveBeenCalled();
    expect(api.sendVoice).not.toHaveBeenCalled();
  });

  it("times out an upload whose file_done confirmation never arrives", async () => {
    vi.useFakeTimers();
    try {
      const { client } = makeClient({ uploadTimeoutMs: 1_000 });
      const { api } = mediaApi();
      api.uploadAttachment.mockImplementationOnce(() => new Promise(() => {})); // listener never confirms
      setApi(client, api);
      const onBeforeSend = vi.fn();

      const pending = client.sendVoice("u1", "user", Buffer.from("x"), "voice.m4a", onBeforeSend).catch((e: Error) => e);
      await vi.advanceTimersByTimeAsync(1_001);
      expect(((await pending) as Error).message).toMatch(/timed out/);
      expect(onBeforeSend).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds sendFile (upload + file_done wait inside sendMessage) by the same timeout", async () => {
    vi.useFakeTimers();
    try {
      const { client } = makeClient({ uploadTimeoutMs: 1_000 });
      const { api } = stubApi();
      vi.mocked(api.sendMessage).mockImplementationOnce(() => new Promise(() => {}));
      setApi(client, api);

      const pending = client.sendFile("u1", "user", Buffer.from("x"), "a.pdf").catch((e: Error) => e);
      await vi.advanceTimersByTimeAsync(1_001);
      expect(((await pending) as Error).message).toMatch(/sending a\.pdf timed out/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts voice/video sends when logout happens during the rate-limit wait", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { client } = makeClient({ rateLimiter: { acquire: vi.fn(() => gate) } as unknown as RateLimiter });
    const { api } = mediaApi();
    setApi(client, api);

    const pending = client.sendVoice("u1", "user", Buffer.from("x"), "voice.m4a").catch((e: Error) => e);
    setApi(client, null);
    release();
    expect(((await pending) as Error).message).toBe("Not logged in");
    expect(api.uploadAttachment).not.toHaveBeenCalled();
  });
});

describe("ZaloClient upload safety", () => {
  function withSharefile(api: API, sharefile: Record<string, unknown>): void {
    Object.assign(api, { getContext: () => ({ settings: { features: { sharefile } } }) });
  }

  it("rejects a restricted extension BEFORE arming or posting (zca-js would post the caption first)", async () => {
    const { client } = makeClient();
    const { api } = stubApi();
    withSharefile(api, { restricted_ext_file: ["exe", "bat"], max_size_share_file_v3: 1024 });
    setApi(client, api);
    const onBeforeSend = vi.fn();

    await expect(client.sendFile("u1", "user", Buffer.from("MZ"), "setup.EXE", "the installer", onBeforeSend)).rejects.toThrow(/\.exe/);
    expect(onBeforeSend).not.toHaveBeenCalled();
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("rejects a file over Zalo's share-size limit up front", async () => {
    const { client } = makeClient();
    const { api } = stubApi();
    withSharefile(api, { restricted_ext_file: [], max_size_share_file_v3: 1 });
    setApi(client, api);

    await expect(client.sendFile("u1", "user", Buffer.alloc(1024 * 1024 + 1), "big.zip")).rejects.toThrow(/1MB/);
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("still sends when the account settings are unavailable (zca-js enforces them itself)", async () => {
    const { client } = makeClient();
    const { api } = stubApi(); // no getContext
    setApi(client, api);
    await expect(client.sendFile("u1", "user", Buffer.from("x"), "a.pdf")).resolves.toEqual(["m1"]);
  });

  it("bounds sendImage by the upload timeout and reports it as a ZaloUploadTimeoutError", async () => {
    vi.useFakeTimers();
    try {
      const { client } = makeClient({ uploadTimeoutMs: 1_000 });
      const { api } = stubApi();
      vi.mocked(api.sendMessage).mockImplementationOnce(() => new Promise(() => {}));
      setApi(client, api);

      const pending = client.sendImage("u1", "user", Buffer.from("x"), "a.jpg", 1, 1).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1_001);
      const err = await pending;
      expect(err).toBeInstanceOf(ZaloUploadTimeoutError);
      expect((err as Error).message).toMatch(/sending a\.jpg timed out/);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ZaloClient pinned conversations", () => {
  it("decodes Zalo's u<uid> / g<groupId> pin ids", () => {
    expect(parsePinnedConversationId("u4399822674733002765")).toEqual({ threadId: "4399822674733002765", threadType: "user" });
    expect(parsePinnedConversationId("g6129031862345678901")).toEqual({ threadId: "6129031862345678901", threadType: "group" });
    for (const bad of ["4399822674733002765", "x123", "u", "g12a", "U123", "", 42, null]) {
      expect(parsePinnedConversationId(bad)).toBeNull();
    }
  });

  it("returns typed, prefix-stripped threads and skips unknown formats at debug level", async () => {
    const debugLog = vi.fn();
    const { client } = makeClient({ debugLog });
    const api = { getPinConversations: vi.fn(async () => ({ conversations: ["u111", "g222", "x333", "u111", 444], version: 1 })) };
    setApi(client, api as unknown as API);

    expect(await client.getPinnedThreadIds()).toEqual([
      { threadId: "111", threadType: "user" },
      { threadId: "222", threadType: "group" },
    ]);
    expect(debugLog).toHaveBeenCalledTimes(2);
    expect(debugLog).toHaveBeenCalledWith(expect.stringContaining('"x333"'));
  });

  it("returns [] when the pin list cannot be fetched", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { client } = makeClient();
    setApi(client, { getPinConversations: vi.fn(async () => Promise.reject(new Error("down"))) } as unknown as API);
    expect(await client.getPinnedThreadIds()).toEqual([]);
    warn.mockRestore();
  });
});

describe("ZaloClient.sendSticker", () => {
  function stickerApi(api: API, details: unknown[] = []) {
    const sendSticker = vi.fn(async () => ({ msgId: 4242 }));
    const getStickersDetail = vi.fn(async () => details);
    Object.assign(api, { sendSticker, getStickersDetail });
    return { sendSticker, getStickersDetail };
  }

  it("sends {id, cateId, type} natively after the rate-limit wait, onBeforeSend right before the send", async () => {
    const { client, limiter } = makeClient();
    const { api } = stubApi();
    const { sendSticker, getStickersDetail } = stickerApi(api);
    setApi(client, api);
    const order: string[] = [];
    limiter.acquire.mockImplementation(async () => void order.push("acquire"));
    sendSticker.mockImplementation(async () => {
      order.push("send");
      return { msgId: 4242 };
    });

    const msgId = await client.sendSticker("g1", "group", { id: 18009, catId: 10130, type: 7 }, () => order.push("armed"));

    expect(msgId).toBe("4242");
    expect(sendSticker).toHaveBeenCalledWith({ id: 18009, cateId: 10130, type: 7 }, "g1", 1); // ThreadType.Group
    expect(order).toEqual(["acquire", "armed", "send"]);
    expect(getStickersDetail).not.toHaveBeenCalled();
  });

  it("looks the type up with getStickersDetail when the sticker came without one (phone-synced history)", async () => {
    const { client, limiter } = makeClient();
    const { api } = stubApi();
    const { sendSticker, getStickersDetail } = stickerApi(api, [{ id: 46, cateId: 10, type: 3 }]);
    setApi(client, api);

    await client.sendSticker("u1", "user", { id: 46, catId: 10 });

    expect(getStickersDetail).toHaveBeenCalledWith(46);
    expect(sendSticker).toHaveBeenCalledWith({ id: 46, cateId: 10, type: 3 }, "u1", 0);
    expect(limiter.acquire).toHaveBeenCalledTimes(2); // lookup + send are both rate-limited
  });

  it("fails before arming when Zalo knows no such sticker", async () => {
    const { client } = makeClient();
    const { api } = stubApi();
    const { sendSticker } = stickerApi(api, []);
    setApi(client, api);
    const onBeforeSend = vi.fn();

    await expect(client.sendSticker("u1", "user", { id: 46, catId: 10 }, onBeforeSend)).rejects.toThrow(/no details for sticker 46/);
    expect(onBeforeSend).not.toHaveBeenCalled();
    expect(sendSticker).not.toHaveBeenCalled();
  });

  it("never sends on an api that logged out during the rate-limit wait", async () => {
    const { client, limiter } = makeClient();
    const { api } = stubApi();
    const { sendSticker } = stickerApi(api);
    setApi(client, api);
    limiter.acquire.mockImplementation(async () => setApi(client, null));

    await expect(client.sendSticker("u1", "user", { id: 1, catId: 1, type: 7 })).rejects.toThrow("Not logged in");
    expect(sendSticker).not.toHaveBeenCalled();
  });
});
