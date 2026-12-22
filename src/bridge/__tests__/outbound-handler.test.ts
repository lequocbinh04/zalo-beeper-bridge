// Media-path echo-marker lifecycle: markers must arm at real send time (after
// the rate-limit wait, via the onBeforeSend hook) and be disarmed when the send
// fails — otherwise own phone photos/captions stay suppressed (or arrive as
// duplicates when the TTL outlives a queued send).
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WeakEvent } from "matrix-appservice-bridge";
import { OutboundHandler, SELF_BRIDGE_MARKER, type OutboundHandlerDeps } from "../outbound-handler.ts";
import { isAnimatedWebp } from "../sticker.ts";
import { ANIMATED_WEBP } from "./webp-fixtures.ts";
import type { PortalRow } from "../mapping-store.ts";
import { downloadMatrixMedia } from "../media-handler.ts";
import { encryptAttachment, toEncryptedFile } from "../../matrix/e2ee/attachments.ts";
import { ZaloUploadTimeoutError } from "../../zalo/errors.ts";

vi.mock("../media-handler.ts", () => ({
  downloadMatrixMedia: vi.fn(async () => ({ buffer: Buffer.from("fakepng"), mimetype: "image/png" })),
}));

const OWNER = "@owner:beeper.local";
const ROOM = "!room:beeper.local";
const PORTAL: PortalRow = { thread_id: "t1", thread_type: "user", room_id: ROOM, name: null };

function mockEcho() {
  let token = 0;
  return {
    expect: vi.fn(),
    expectImage: vi.fn(),
    expectMedia: vi.fn(() => ++token),
    settleMedia: vi.fn(),
    cancel: vi.fn(),
    cancelImage: vi.fn(),
    cancelMedia: vi.fn(),
    extendMedia: vi.fn(),
    consume: vi.fn(() => false),
    consumeImage: vi.fn(() => false),
    consumeMedia: vi.fn(() => false),
  };
}

/** Transcoder stand-in: everything "unavailable" (null) unless overridden per test. */
function fakeTranscoder() {
  return {
    probe: vi.fn(async (): Promise<unknown> => null),
    toM4aAac: vi.fn(async (): Promise<Buffer | null> => null),
    toOggOpus: vi.fn(async (): Promise<Buffer | null> => null),
    toH264Mp4: vi.fn(async (): Promise<Buffer | null> => null),
    extractThumbnail: vi.fn(async (): Promise<Buffer | null> => null),
  };
}

function makeDeps() {
  const echo = mockEcho();
  // Loose Mock typing: sendImage/sendFile get re-stubbed with the full
  // (threadId, …, caption, onBeforeSend) signature in several tests
  const zalo: { ownId: string } & Record<"sendText" | "sendImage" | "sendFile" | "sendVoice" | "sendVideo" | "sendSticker" | "react" | "recall", ReturnType<typeof vi.fn>> = {
    ownId: "selfuid",
    sendText: vi.fn(async () => ({ msgId: "m1" })),
    sendImage: vi.fn(async () => ["m1"]),
    sendFile: vi.fn(async () => ["m1"]),
    sendVoice: vi.fn(async () => ["m1"]),
    sendVideo: vi.fn(async () => ["m1"]),
    sendSticker: vi.fn(async (..._args: unknown[]): Promise<string | null> => "m1"),
    react: vi.fn(async () => {}),
    recall: vi.fn(async () => {}),
  };
  const transcoder = fakeTranscoder();
  const store = {
    getPortalByRoom: vi.fn(() => PORTAL),
    hasEventId: vi.fn(() => false),
    recordMessage: vi.fn(),
    markOutboundHandled: vi.fn(),
    getQuoteJsonByEventId: vi.fn(() => null),
    getZaloTargetByEventId: vi.fn(() => undefined),
    getPuppetDisplayName: vi.fn(() => null),
  };
  const bridge = { getIntent: () => ({ sendMessage: vi.fn(async () => {}) }) };
  const deps = {
    bridge,
    store,
    zalo,
    echo,
    ownerUserId: OWNER,
    mediaMaxBytes: 1024,
    homeserverUrl: "https://hs",
    matrixToken: "tok",
    bridgedEventIds: new Set<string>(),
    transcoder,
  } as unknown as OutboundHandlerDeps;
  return { deps, echo, zalo, store, transcoder };
}

/** handle() resolves once the event is QUEUED; assert only after the portal queue drains. */
function drained(target: OutboundHandler | OutboundHandlerDeps) {
  const handler = target instanceof OutboundHandler ? target : new OutboundHandler(target);
  return {
    handle: async (event: WeakEvent): Promise<boolean> => {
      const queued = await handler.handle(event);
      await handler.whenIdle();
      return queued;
    },
  };
}

function mediaEvent(body: string, filename = "photo.jpg"): WeakEvent {
  return {
    type: "m.room.message",
    room_id: ROOM,
    sender: OWNER,
    event_id: "$evt1",
    content: {
      msgtype: "m.image",
      body,
      filename,
      url: "mxc://beeper.local/abc",
      info: { mimetype: "image/png" },
    },
  } as unknown as WeakEvent;
}

/** Simulates the zalo client contract: onBeforeSend fires right before the network call. */
function sendImageArmingThen(impl: (onBeforeSend?: () => void) => Promise<string[]>) {
  return vi.fn(async (_tid: string, _tt: string, _data: Buffer, _file: string, _w: number, _h: number, _caption: string, onBeforeSend?: () => void) =>
    impl(onBeforeSend),
  );
}

describe("OutboundHandler media echo markers", () => {
  beforeEach(() => {
    vi.mocked(downloadMatrixMedia).mockClear();
  });

  it("arms expectImage + caption expect via onBeforeSend at real send time, not before the rate-limit wait", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { deps, echo, zalo } = makeDeps();
    zalo.sendImage = sendImageArmingThen(async (onBeforeSend) => {
      await gate; // rate-limit wait in flight
      onBeforeSend?.();
      return ["m1"];
    });
    const handler = new OutboundHandler(deps);

    const done = handler.handle(mediaEvent("my caption"));
    await vi.waitFor(() => expect(zalo.sendImage).toHaveBeenCalledTimes(1));
    // Send queued (limiter pending) → markers must NOT be armed yet, else the
    // suppression window expires before the echo arrives and the send dupes
    expect(echo.expectMedia).not.toHaveBeenCalled();
    expect(echo.expect).not.toHaveBeenCalled();

    release();
    await done;
    await handler.whenIdle();
    expect(echo.expectMedia).toHaveBeenCalledWith("t1", "image");
    expect(echo.expect).toHaveBeenCalledWith("t1", "my caption");
    // success narrows the blind marker to the msgIds the send returned
    expect(echo.settleMedia).toHaveBeenCalledWith("t1", "image", 1, ["m1"]);
  });

  it("cancels the image marker but lets the caption marker expire when the send fails after arming", async () => {
    const { deps, echo, zalo } = makeDeps();
    zalo.sendImage = sendImageArmingThen(async (onBeforeSend) => {
      onBeforeSend?.();
      throw new Error("Zalo 500");
    });
    const handler = new OutboundHandler(deps);

    await drained(handler).handle(mediaEvent("my caption"));
    expect(echo.cancelMedia).toHaveBeenCalledWith("t1", "image", 1);
    // zca-js may have posted the caption before failing — its echo must still be absorbed
    expect(echo.cancel).not.toHaveBeenCalled();
    expect(echo.settleMedia).not.toHaveBeenCalled();
  });

  it("cancels only the image marker when the failed send had no caption", async () => {
    const { deps, echo, zalo } = makeDeps();
    zalo.sendImage = sendImageArmingThen(async (onBeforeSend) => {
      onBeforeSend?.();
      throw new Error("Zalo 500");
    });
    const handler = new OutboundHandler(deps);

    await drained(handler).handle(mediaEvent("photo.jpg")); // body === filename → no caption
    expect(echo.cancelMedia).toHaveBeenCalledWith("t1", "image", 1);
    expect(echo.cancel).not.toHaveBeenCalled();
  });

  it("does not cancel anything when the failure happens before arming (download failed)", async () => {
    const { deps, echo } = makeDeps();
    vi.mocked(downloadMatrixMedia).mockRejectedValueOnce(new Error("download boom"));
    const handler = new OutboundHandler(deps);

    await drained(handler).handle(mediaEvent("my caption"));
    expect(echo.expectMedia).not.toHaveBeenCalled();
    expect(echo.cancelMedia).not.toHaveBeenCalled();
    expect(echo.cancel).not.toHaveBeenCalled();
  });

  it("applies the same arm-at-send-time + cancel-on-failure lifecycle to sendFile", async () => {
    const { deps, echo, zalo } = makeDeps();
    zalo.sendFile = vi.fn(
      async (_tid: string, _tt: string, _data: Buffer, _file: string, _caption: string, onBeforeSend?: () => void) => {
        onBeforeSend?.();
        throw new Error("upload aborted");
      },
    );
    const handler = new OutboundHandler(deps);

    await drained(handler).handle({
      type: "m.room.message",
      room_id: ROOM,
      sender: OWNER,
      event_id: "$evt3",
      content: { msgtype: "m.file", body: "report.pdf", filename: "report.pdf", url: "mxc://beeper.local/v", info: { mimetype: "application/pdf" } },
    } as unknown as WeakEvent);
    expect(echo.expectMedia).toHaveBeenCalledWith("t1", "file"); // armed at send time
    expect(echo.expect).not.toHaveBeenCalled(); // body === filename → no caption marker
    expect(echo.cancelMedia).toHaveBeenCalledWith("t1", "file", 1); // then disarmed on failure
  });

  it("still cancels the text marker when a text send fails", async () => {
    const { deps, echo, zalo } = makeDeps();
    zalo.sendText.mockRejectedValueOnce(new Error("nope"));
    const handler = new OutboundHandler(deps);

    await drained(handler).handle({
      type: "m.room.message",
      room_id: ROOM,
      sender: OWNER,
      event_id: "$evt2",
      content: { msgtype: "m.text", body: "hello" },
    } as unknown as WeakEvent);
    expect(echo.cancel).toHaveBeenCalledWith("t1", "hello");
  });
});

function ownerEvent(content: Record<string, unknown>, eventId = "$media"): WeakEvent {
  return { type: "m.room.message", room_id: ROOM, sender: OWNER, event_id: eventId, content } as unknown as WeakEvent;
}

/** Makes a zalo send mock honour the onBeforeSend contract (last argument). */
function armingSend(result: string[] = ["m-sent"]) {
  return vi.fn(async (...args: unknown[]) => {
    const onBeforeSend = args[args.length - 1];
    if (typeof onBeforeSend === "function") (onBeforeSend as () => void)();
    return result;
  });
}

describe("OutboundHandler files", () => {
  beforeEach(() => {
    vi.mocked(downloadMatrixMedia).mockClear();
  });

  it("treats body as the file name (not a caption) when `filename` is absent (MSC2530)", async () => {
    const { deps, echo, zalo } = makeDeps();
    zalo.sendFile = armingSend();
    await drained(deps).handle(
      ownerEvent({ msgtype: "m.file", body: "report.pdf", url: "mxc://beeper.local/f", info: { mimetype: "application/pdf" } }),
    );
    expect(zalo.sendFile).toHaveBeenCalledWith("t1", "user", expect.any(Buffer), "report.pdf", "", expect.any(Function));
    expect(echo.expect).not.toHaveBeenCalled();
  });

  it("arms a text marker for a file caption — zca-js posts it as a separate message", async () => {
    const { deps, echo, zalo } = makeDeps();
    zalo.sendFile = armingSend(["m-cap", "m-file"]);
    await drained(deps).handle(
      ownerEvent({ msgtype: "m.file", body: "see attached", filename: "report.pdf", url: "mxc://beeper.local/f", info: { mimetype: "application/pdf" } }),
    );
    expect(echo.expectMedia).toHaveBeenCalledWith("t1", "file");
    expect(echo.expect).toHaveBeenCalledWith("t1", "see attached");
    expect(echo.settleMedia).toHaveBeenCalledWith("t1", "file", 1, ["m-cap", "m-file"]);
  });

  it("arms an IMAGE marker when an m.file is a jpg (zca-js uploads it as a photo)", async () => {
    const { deps, echo, zalo } = makeDeps();
    zalo.sendFile = armingSend();
    await drained(deps).handle(
      ownerEvent({ msgtype: "m.file", body: "scan.jpg", url: "mxc://beeper.local/f", info: { mimetype: "image/jpeg" } }),
    );
    expect(echo.expectMedia).toHaveBeenCalledWith("t1", "image");
  });

  it("sends non-voice m.audio as a file", async () => {
    const { deps, echo, zalo } = makeDeps();
    zalo.sendFile = armingSend();
    await drained(deps).handle(
      ownerEvent({ msgtype: "m.audio", body: "song.mp3", url: "mxc://beeper.local/a", info: { mimetype: "audio/mpeg" } }),
    );
    expect(zalo.sendVoice).not.toHaveBeenCalled();
    expect(zalo.sendFile).toHaveBeenCalledWith("t1", "user", expect.any(Buffer), "song.mp3", "", expect.any(Function));
    expect(echo.expectMedia).toHaveBeenCalledWith("t1", "file");
  });
});

describe("OutboundHandler voice notes", () => {
  const voiceContent = {
    msgtype: "m.audio",
    body: "Voice message",
    url: "mxc://beeper.local/voice",
    info: { mimetype: "audio/ogg", duration: 2300 },
    "org.matrix.msc3245.voice": {},
    "org.matrix.msc1767.audio": { duration: 2300 },
  };

  it("transcodes OGG/Opus to M4A and sends a native Zalo voice note", async () => {
    const { deps, echo, zalo, store, transcoder } = makeDeps();
    const m4a = Buffer.from("m4a-bytes");
    transcoder.toM4aAac.mockResolvedValueOnce(m4a);
    zalo.sendVoice = armingSend(["m-voice"]);

    await drained(deps).handle(ownerEvent(voiceContent, "$voice"));

    expect(transcoder.toM4aAac).toHaveBeenCalledWith(expect.any(Buffer), "ogg");
    expect(zalo.sendVoice).toHaveBeenCalledWith("t1", "user", m4a, "voice.m4a", expect.any(Function));
    expect(zalo.sendFile).not.toHaveBeenCalled();
    expect(echo.expectMedia).toHaveBeenCalledWith("t1", "voice");
    expect(echo.expect).not.toHaveBeenCalled(); // "Voice message" body is not a caption
    expect(echo.settleMedia).toHaveBeenCalledWith("t1", "voice", 1, ["m-voice"]);
    expect(store.recordMessage).toHaveBeenCalledWith("m-voice", ROOM, "$voice", "outbound");
  });

  it("sends AAC input as-is when ffmpeg is unavailable", async () => {
    const { deps, zalo } = makeDeps();
    zalo.sendVoice = armingSend();
    await drained(deps).handle(ownerEvent({ ...voiceContent, info: { mimetype: "audio/mp4" } }));
    expect(zalo.sendVoice).toHaveBeenCalledWith("t1", "user", expect.any(Buffer), "voice.m4a", expect.any(Function));
  });

  it("falls back to an audio file when OGG can't be converted", async () => {
    const { deps, echo, zalo } = makeDeps();
    zalo.sendFile = armingSend();
    await drained(deps).handle(ownerEvent(voiceContent));
    expect(zalo.sendVoice).not.toHaveBeenCalled();
    expect(zalo.sendFile).toHaveBeenCalledWith("t1", "user", expect.any(Buffer), "Voice_message.ogg", "", expect.any(Function));
    expect(echo.expectMedia).toHaveBeenCalledWith("t1", "file");
  });

  it("cancels the voice marker when sendVoice fails after arming", async () => {
    const { deps, echo, zalo, transcoder } = makeDeps();
    transcoder.toM4aAac.mockResolvedValueOnce(Buffer.from("m4a"));
    zalo.sendVoice = vi.fn(async (_t: string, _tt: string, _d: Buffer, _f: string, onBeforeSend?: () => void) => {
      onBeforeSend?.();
      throw new Error("forward failed");
    });
    await drained(deps).handle(ownerEvent(voiceContent));
    expect(echo.cancelMedia).toHaveBeenCalledWith("t1", "voice", 1);
    expect(echo.settleMedia).not.toHaveBeenCalled();
  });
});

describe("OutboundHandler video", () => {
  beforeEach(() => {
    vi.mocked(downloadMatrixMedia).mockClear();
  });

  const h264 = { formatName: "mov,mp4,m4a,3gp,3g2,mj2", videoCodec: "h264", audioCodec: "aac", durationMs: 4000, width: 640, height: 360 };

  it("sends an H.264 MP4 natively with the Matrix thumbnail and caption, without transcoding", async () => {
    const { deps, echo, zalo, transcoder } = makeDeps();
    transcoder.probe.mockResolvedValueOnce(h264);
    zalo.sendVideo = armingSend(["m-video"]);

    await drained(deps).handle(
      ownerEvent({
        msgtype: "m.video",
        body: "look at this",
        filename: "clip.mp4",
        url: "mxc://beeper.local/v",
        info: { mimetype: "video/mp4", duration: 4100, w: 1280, h: 720, thumbnail_url: "mxc://beeper.local/thumb", thumbnail_info: { mimetype: "image/jpeg" } },
      }),
    );

    expect(transcoder.toH264Mp4).not.toHaveBeenCalled();
    expect(transcoder.extractThumbnail).not.toHaveBeenCalled();
    expect(vi.mocked(downloadMatrixMedia).mock.calls.map((c) => c[2])).toEqual(["mxc://beeper.local/v", "mxc://beeper.local/thumb"]);
    expect(zalo.sendVideo).toHaveBeenCalledWith(
      "t1",
      "user",
      expect.objectContaining({ filename: "clip.mp4", thumbnailFilename: "thumb.jpg", durationMs: 4100, width: 1280, height: 720, caption: "look at this" }),
      expect.any(Function),
    );
    expect(echo.expectMedia).toHaveBeenCalledWith("t1", "video");
    expect(echo.expect).not.toHaveBeenCalled(); // caption rides inside the video message
    expect(echo.settleMedia).toHaveBeenCalledWith("t1", "video", 1, ["m-video"]);
  });

  it("transcodes non-H.264 video and extracts a thumbnail frame when Matrix has none", async () => {
    const { deps, zalo, transcoder } = makeDeps();
    const mp4 = Buffer.from("h264-mp4");
    const frame = Buffer.from("jpeg-frame");
    transcoder.probe.mockResolvedValueOnce({ ...h264, formatName: "mov,mp4,m4a,3gp,3g2,mj2", videoCodec: "hevc" });
    transcoder.toH264Mp4.mockResolvedValueOnce(mp4);
    transcoder.extractThumbnail.mockResolvedValueOnce(frame);
    zalo.sendVideo = armingSend();

    await drained(deps).handle(
      ownerEvent({ msgtype: "m.video", body: "IMG_1.MOV", url: "mxc://beeper.local/v", info: { mimetype: "video/quicktime" } }),
    );

    expect(transcoder.toH264Mp4).toHaveBeenCalledWith(expect.any(Buffer), "mov");
    expect(transcoder.extractThumbnail).toHaveBeenCalledWith(mp4, "mp4");
    expect(zalo.sendVideo).toHaveBeenCalledWith(
      "t1",
      "user",
      expect.objectContaining({ video: mp4, filename: "IMG_1.mp4", thumbnail: frame, durationMs: 4000, width: 640, height: 360, caption: "" }),
      expect.any(Function),
    );
  });

  it("falls back to a file send when the video can't be made playable", async () => {
    const { deps, echo, zalo, transcoder } = makeDeps();
    transcoder.probe.mockResolvedValueOnce({ ...h264, videoCodec: "vp9", formatName: "matroska,webm" });
    zalo.sendFile = armingSend();

    await drained(deps).handle(
      ownerEvent({ msgtype: "m.video", body: "clip.webm", url: "mxc://beeper.local/v", info: { mimetype: "video/webm" } }),
    );

    expect(zalo.sendVideo).not.toHaveBeenCalled();
    expect(zalo.sendFile).toHaveBeenCalledWith("t1", "user", expect.any(Buffer), "clip.webm", "", expect.any(Function));
    expect(echo.expectMedia).toHaveBeenCalledWith("t1", "file");
  });

  it("sends an image/gif m.video (fi.mau.gif) as a native Zalo GIF, not a transcoded clip", async () => {
    const { deps, echo, zalo, transcoder } = makeDeps();
    zalo.sendImage = armingSend(["m-gif"]);
    await drained(deps).handle(
      ownerEvent({ msgtype: "m.video", body: "party", url: "mxc://beeper.local/g", info: { mimetype: "image/gif", "fi.mau.gif": true } }),
    );
    expect(transcoder.toH264Mp4).not.toHaveBeenCalled();
    expect(zalo.sendVideo).not.toHaveBeenCalled();
    expect(zalo.sendImage).toHaveBeenCalledWith("t1", "user", expect.any(Buffer), "image.gif", 0, 0, "", expect.any(Function));
    expect(echo.expectMedia).toHaveBeenCalledWith("t1", "image");
  });

  it("falls back to a file send when no thumbnail can be produced", async () => {
    const { deps, zalo } = makeDeps(); // no ffprobe → trusts video/mp4; no ffmpeg → no frame
    zalo.sendFile = armingSend();
    await drained(deps).handle(
      ownerEvent({ msgtype: "m.video", body: "clip.mp4", url: "mxc://beeper.local/v", info: { mimetype: "video/mp4" } }),
    );
    expect(zalo.sendVideo).not.toHaveBeenCalled();
    expect(zalo.sendFile).toHaveBeenCalledWith("t1", "user", expect.any(Buffer), "clip.mp4", "", expect.any(Function));
  });
});

describe("OutboundHandler media from encrypted rooms (EncryptedFile under `file`)", () => {
  beforeEach(() => {
    vi.mocked(downloadMatrixMedia).mockReset();
  });

  /** Encrypts `plain` like a Beeper client would; the "media repo" serves the ciphertext. */
  function encryptedUpload(plain: Buffer, mxc: string) {
    const { ciphertext, info } = encryptAttachment(plain);
    return { ciphertext, file: toEncryptedFile(info, mxc) };
  }

  function serve(objects: Record<string, Buffer>) {
    vi.mocked(downloadMatrixMedia).mockImplementation(async (_hs, _tok, mxc) => {
      const buffer = objects[mxc];
      if (!buffer) throw new Error(`unexpected download ${mxc}`);
      return { buffer, mimetype: "application/octet-stream" };
    });
  }

  function captureNotices(deps: OutboundHandlerDeps) {
    const sendMessage = vi.fn(async (_room: string, _content: Record<string, unknown>) => ({ event_id: "$notice" }));
    (deps as unknown as { bridge: unknown }).bridge = { getIntent: () => ({ sendMessage }) };
    return sendMessage;
  }

  it("decrypts an image before sending it to Zalo (never forwards ciphertext)", async () => {
    const { deps, zalo } = makeDeps();
    const plain = Buffer.from("real-photo-bytes");
    const up = encryptedUpload(plain, "mxc://beeper.local/encimg");
    serve({ "mxc://beeper.local/encimg": up.ciphertext });
    zalo.sendImage = armingSend(["m-img"]);

    await drained(deps).handle(ownerEvent({ msgtype: "m.image", body: "IMG.jpg", file: up.file, info: { mimetype: "image/jpeg" } }));

    expect(vi.mocked(downloadMatrixMedia).mock.calls[0]?.[2]).toBe("mxc://beeper.local/encimg");
    const sent = zalo.sendImage.mock.calls[0]?.[2] as Buffer;
    expect(sent.equals(plain)).toBe(true);
    expect(sent.equals(up.ciphertext)).toBe(false);
  });

  it("takes the mimetype from the event, not the octet-stream download (file routing)", async () => {
    const { deps, zalo } = makeDeps();
    const plain = Buffer.from("%PDF-1.7");
    const up = encryptedUpload(plain, "mxc://beeper.local/encpdf");
    serve({ "mxc://beeper.local/encpdf": up.ciphertext });
    zalo.sendFile = armingSend();

    await drained(deps).handle(ownerEvent({ msgtype: "m.file", body: "contract", file: up.file, info: { mimetype: "application/pdf" } }));

    expect(zalo.sendFile).toHaveBeenCalledWith("t1", "user", plain, "contract.pdf", "", expect.any(Function));
  });

  it("refuses a download whose hash does not match (tampered media repo): nothing reaches Zalo", async () => {
    const { deps, zalo, echo } = makeDeps();
    const notices = captureNotices(deps);
    const up = encryptedUpload(Buffer.from("real-photo-bytes"), "mxc://beeper.local/tampered");
    const tampered = Buffer.from(up.ciphertext);
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    serve({ "mxc://beeper.local/tampered": tampered });

    await drained(deps).handle(ownerEvent({ msgtype: "m.image", body: "x.jpg", file: up.file, info: { mimetype: "image/jpeg" } }));

    expect(zalo.sendImage).not.toHaveBeenCalled();
    expect(echo.expectMedia).not.toHaveBeenCalled();
    expect(notices.mock.calls[0]?.[1]?.body).toMatch(/hash mismatch/);
  });

  it("decrypts a voice note before transcoding it", async () => {
    const { deps, zalo, transcoder } = makeDeps();
    const ogg = Buffer.from("OggS-opus");
    const up = encryptedUpload(ogg, "mxc://beeper.local/encvoice");
    serve({ "mxc://beeper.local/encvoice": up.ciphertext });
    transcoder.toM4aAac.mockResolvedValueOnce(Buffer.from("m4a"));
    zalo.sendVoice = armingSend();

    await drained(deps).handle(
      ownerEvent({ msgtype: "m.audio", body: "Voice message", file: up.file, info: { mimetype: "audio/ogg" }, "org.matrix.msc3245.voice": {} }),
    );

    expect(transcoder.toM4aAac).toHaveBeenCalledWith(ogg, "ogg");
  });

  it("decrypts the video and its thumbnail_file", async () => {
    const { deps, zalo, transcoder } = makeDeps();
    const video = Buffer.from("h264-video");
    const thumb = Buffer.from("thumb-jpeg");
    const v = encryptedUpload(video, "mxc://beeper.local/encv");
    const t = encryptedUpload(thumb, "mxc://beeper.local/enct");
    serve({ "mxc://beeper.local/encv": v.ciphertext, "mxc://beeper.local/enct": t.ciphertext });
    transcoder.probe.mockResolvedValueOnce({ formatName: "mov,mp4,m4a,3gp,3g2,mj2", videoCodec: "h264", audioCodec: "aac", durationMs: 1000, width: 2, height: 2 });
    zalo.sendVideo = armingSend();

    await drained(deps).handle(
      ownerEvent({ msgtype: "m.video", body: "clip.mp4", file: v.file, info: { mimetype: "video/mp4", thumbnail_file: t.file, thumbnail_info: { mimetype: "image/jpeg" } } }),
    );

    expect(vi.mocked(downloadMatrixMedia).mock.calls.map((c) => c[2])).toEqual(["mxc://beeper.local/encv", "mxc://beeper.local/enct"]);
    expect(transcoder.extractThumbnail).not.toHaveBeenCalled();
    expect(zalo.sendVideo).toHaveBeenCalledWith("t1", "user", expect.objectContaining({ video, thumbnail: thumb, thumbnailFilename: "thumb.jpg" }), expect.any(Function));
  });

  it("falls back to an ffmpeg frame when the encrypted thumbnail fails its hash check", async () => {
    const { deps, zalo, transcoder } = makeDeps();
    const video = Buffer.from("h264-video");
    const v = encryptedUpload(video, "mxc://beeper.local/encv");
    const t = encryptedUpload(Buffer.from("thumb-jpeg"), "mxc://beeper.local/enct");
    serve({ "mxc://beeper.local/encv": v.ciphertext, "mxc://beeper.local/enct": Buffer.from("garbage") });
    transcoder.probe.mockResolvedValueOnce({ formatName: "mov,mp4,m4a,3gp,3g2,mj2", videoCodec: "h264", audioCodec: "aac", durationMs: 1000, width: 2, height: 2 });
    transcoder.extractThumbnail.mockResolvedValueOnce(Buffer.from("frame"));
    zalo.sendVideo = armingSend();

    await drained(deps).handle(
      ownerEvent({ msgtype: "m.video", body: "clip.mp4", file: v.file, info: { mimetype: "video/mp4", thumbnail_file: t.file, thumbnail_info: { mimetype: "image/jpeg" } } }),
    );

    expect(transcoder.extractThumbnail).toHaveBeenCalledWith(video, "mp4");
    const sent = zalo.sendVideo.mock.calls[0]?.[2] as { thumbnail: Buffer };
    expect(sent.thumbnail.toString()).toBe("frame");
  });
});

function useDefaultDownload(): void {
  vi.mocked(downloadMatrixMedia).mockReset();
  vi.mocked(downloadMatrixMedia).mockImplementation(async () => ({ buffer: Buffer.from("fakepng"), mimetype: "image/png" }));
}

function noticeSpy(deps: OutboundHandlerDeps) {
  const sendMessage = vi.fn(async (_room: string, _content: Record<string, unknown>) => ({ event_id: "$notice" }));
  (deps as unknown as { bridge: unknown }).bridge = { getIntent: () => ({ sendMessage }) };
  return sendMessage;
}

const fileEvent = (eventId: string, roomId = ROOM) =>
  ({ ...ownerEvent({ msgtype: "m.file", body: "a.pdf", url: "mxc://beeper.local/f", info: { mimetype: "application/pdf" } }, eventId), room_id: roomId }) as WeakEvent;
const textEvent = (eventId: string, body: string, roomId = ROOM) => ({ ...ownerEvent({ msgtype: "m.text", body }, eventId), room_id: roomId }) as WeakEvent;

function gated() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release };
}

describe("OutboundHandler per-portal queue", () => {
  beforeEach(useDefaultDownload);

  it("handle() resolves once queued, while the slow media send is still running", async () => {
    const { deps, zalo, store } = makeDeps();
    const { gate, release } = gated();
    zalo.sendFile = vi.fn(async () => {
      await gate; // transcode/upload taking minutes
      return ["m-file"];
    });
    const handler = new OutboundHandler(deps);

    await handler.handle(fileEvent("$f")); // the transaction ack is not held hostage
    await vi.waitFor(() => expect(zalo.sendFile).toHaveBeenCalled());
    expect(store.recordMessage).not.toHaveBeenCalled();

    release();
    await handler.whenIdle();
    expect(store.recordMessage).toHaveBeenCalledWith("m-file", ROOM, "$f", "outbound");
  });

  it("keeps FIFO order within a portal: a text sent after a file waits for it", async () => {
    const { deps, zalo } = makeDeps();
    const { gate, release } = gated();
    const order: string[] = [];
    zalo.sendFile = vi.fn(async () => {
      order.push("file:start");
      await gate;
      order.push("file:end");
      return ["m-file"];
    });
    zalo.sendText = vi.fn(async () => {
      order.push("text");
      return { msgId: "m-text" };
    });
    const handler = new OutboundHandler(deps);

    await handler.handle(fileEvent("$1"));
    await handler.handle(textEvent("$2", "after the file"));
    await vi.waitFor(() => expect(order).toEqual(["file:start"]));
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(["file:start"]); // the text did not overtake

    release();
    await handler.whenIdle();
    expect(order).toEqual(["file:start", "file:end", "text"]);
  });

  it("does not hold up other portals", async () => {
    const { deps, zalo, store } = makeDeps();
    const OTHER: PortalRow = { thread_id: "t2", thread_type: "user", room_id: "!other:beeper.local", name: null };
    store.getPortalByRoom.mockImplementation((roomId?: string) => (roomId === OTHER.room_id ? OTHER : PORTAL));
    const { gate, release } = gated();
    zalo.sendFile = vi.fn(async () => {
      await gate;
      return ["m-file"];
    });
    const handler = new OutboundHandler(deps);

    await handler.handle(fileEvent("$slow"));
    await handler.handle(textEvent("$fast", "other chat", OTHER.room_id));
    await vi.waitFor(() => expect(zalo.sendText).toHaveBeenCalledWith("t2", "user", "other chat", undefined, expect.any(Function), []));

    release();
    await handler.whenIdle();
  });

  it("survives a task that throws: later events in the portal still go out", async () => {
    const { deps, zalo, store } = makeDeps();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    store.getZaloTargetByEventId.mockImplementationOnce(() => {
      throw new Error("db locked");
    });
    const handler = new OutboundHandler(deps);

    await handler.handle({ type: "m.reaction", room_id: ROOM, sender: OWNER, event_id: "$r", content: { "m.relates_to": { event_id: "$x", key: "👍" } } } as unknown as WeakEvent);
    await handler.handle(textEvent("$t", "still delivered"));
    await handler.whenIdle();

    expect(zalo.sendText).toHaveBeenCalledWith("t1", "user", "still delivered", undefined, expect.any(Function), []);
    expect(error.mock.calls.some((c) => String(c[0]).includes("m.reaction"))).toBe(true);
    error.mockRestore();
  });

  it("drops a transaction retry of an event that is still waiting in the queue", async () => {
    const { deps, zalo } = makeDeps();
    const { gate, release } = gated();
    zalo.sendFile = vi.fn(async () => {
      await gate;
      return ["m-file"];
    });
    const handler = new OutboundHandler(deps);

    await handler.handle(fileEvent("$dup"));
    await handler.handle(fileEvent("$dup")); // homeserver redelivered the transaction
    release();
    await handler.whenIdle();
    expect(zalo.sendFile).toHaveBeenCalledTimes(1);
  });
});

describe("OutboundHandler m.image routing", () => {
  beforeEach(useDefaultDownload);

  it("sends a HEIC image as a file, armed with a FILE marker (that is how it echoes back)", async () => {
    const { deps, echo, zalo } = makeDeps();
    zalo.sendFile = armingSend();
    await drained(deps).handle(
      ownerEvent({ msgtype: "m.image", body: "IMG_1.HEIC", filename: "IMG_1.HEIC", url: "mxc://beeper.local/h", info: { mimetype: "image/heic" } }),
    );
    expect(zalo.sendImage).not.toHaveBeenCalled();
    expect(zalo.sendFile).toHaveBeenCalledWith("t1", "user", expect.any(Buffer), "IMG_1.HEIC", "", expect.any(Function));
    expect(echo.expectMedia).toHaveBeenCalledWith("t1", "file");
  });

  it("names an untitled image/heic .heic (not .jpg, which zca-js would treat as a photo)", async () => {
    const { deps, zalo } = makeDeps();
    zalo.sendFile = armingSend();
    await drained(deps).handle(ownerEvent({ msgtype: "m.image", body: "image", url: "mxc://beeper.local/h", info: { mimetype: "image/heic" } }));
    expect(zalo.sendFile).toHaveBeenCalledWith("t1", "user", expect.any(Buffer), "image.heic", "", expect.any(Function));
  });

  it("lower-cases an uppercase .GIF so zca-js takes its gif path and the image marker matches", async () => {
    const { deps, echo, zalo } = makeDeps();
    zalo.sendImage = armingSend();
    await drained(deps).handle(
      ownerEvent({ msgtype: "m.image", body: "ANIM.GIF", filename: "ANIM.GIF", url: "mxc://beeper.local/g", info: { mimetype: "image/gif" } }),
    );
    expect(zalo.sendImage.mock.calls[0]?.[3]).toBe("ANIM.gif");
    expect(echo.expectMedia).toHaveBeenCalledWith("t1", "image");
  });

  it("normalises the extension on the file path too (m.file named SCAN.JPG)", async () => {
    const { deps, echo, zalo } = makeDeps();
    zalo.sendFile = armingSend();
    await drained(deps).handle(
      ownerEvent({ msgtype: "m.file", body: "see scan", filename: "SCAN.JPG", url: "mxc://beeper.local/s", info: { mimetype: "image/jpeg" } }),
    );
    expect(zalo.sendFile).toHaveBeenCalledWith("t1", "user", expect.any(Buffer), "SCAN.jpg", "see scan", expect.any(Function));
    expect(echo.expectMedia).toHaveBeenCalledWith("t1", "image");
    expect(echo.expect).not.toHaveBeenCalled(); // a jpg caption rides on the photo, no separate text echo
  });
});

describe("OutboundHandler send failures", () => {
  beforeEach(useDefaultDownload);

  it("on an upload timeout keeps the echo marker alive for zca-js's 5-minute window and says it may still arrive", async () => {
    const { deps, echo, zalo } = makeDeps();
    const notices = noticeSpy(deps);
    zalo.sendFile = vi.fn(async (...args: unknown[]) => {
      (args[args.length - 1] as () => void)();
      throw new ZaloUploadTimeoutError("sending a.pdf timed out after 180s");
    });

    await drained(deps).handle(fileEvent("$late"));

    expect(echo.extendMedia).toHaveBeenCalledWith("t1", "file", 1, 5 * 60_000);
    expect(echo.cancelMedia).not.toHaveBeenCalled();
    expect(notices.mock.calls[0]?.[1]?.body).toMatch(/may still arrive/);
  });

  it("leaves a file caption's marker armed when the file fails after zca-js posted the caption", async () => {
    const { deps, echo, zalo } = makeDeps();
    const notices = noticeSpy(deps);
    zalo.sendFile = vi.fn(async (...args: unknown[]) => {
      (args[args.length - 1] as () => void)();
      throw new Error('File extension "exe" is not allowed');
    });

    await drained(deps).handle(
      ownerEvent({ msgtype: "m.file", body: "the installer", filename: "setup.exe", url: "mxc://beeper.local/e", info: { mimetype: "application/octet-stream" } }),
    );

    expect(echo.expect).toHaveBeenCalledWith("t1", "the installer");
    expect(echo.cancel).not.toHaveBeenCalled(); // its echo may still be on the way
    expect(echo.cancelMedia).toHaveBeenCalledWith("t1", "file", 1);
    expect(notices.mock.calls[0]?.[1]?.body).toMatch(/caption may already have been delivered/);
  });

  it("sends an over-long voice note as a file instead of truncating it", async () => {
    const { deps, zalo, transcoder } = makeDeps();
    Object.assign(transcoder, { maxVoiceSeconds: 60 });
    zalo.sendFile = armingSend();
    await drained(deps).handle(
      ownerEvent({ msgtype: "m.audio", body: "Voice message", url: "mxc://beeper.local/v", info: { mimetype: "audio/ogg", duration: 61_000 }, "org.matrix.msc3245.voice": {} }),
    );
    expect(transcoder.toM4aAac).not.toHaveBeenCalled();
    expect(zalo.sendVoice).not.toHaveBeenCalled();
    expect(zalo.sendFile).toHaveBeenCalled();
  });

  it("does not re-encode a non-playable video longer than the video cap", async () => {
    const { deps, zalo, transcoder } = makeDeps();
    Object.assign(transcoder, { maxVideoSeconds: 600 });
    transcoder.probe.mockResolvedValueOnce({ formatName: "mov,mp4,m4a,3gp,3g2,mj2", videoCodec: "hevc", durationMs: 700_000 });
    zalo.sendFile = armingSend();
    await drained(deps).handle(ownerEvent({ msgtype: "m.video", body: "long.mov", url: "mxc://beeper.local/v", info: { mimetype: "video/quicktime" } }));
    expect(transcoder.toH264Mp4).not.toHaveBeenCalled();
    expect(zalo.sendFile).toHaveBeenCalledWith("t1", "user", expect.any(Buffer), "long.mov", "", expect.any(Function));
  });
});

describe("OutboundHandler stickers (m.sticker)", () => {
  const ZALO_STICKER = { id: 18009, catId: 10130, type: 7 };

  function stickerEvent(content: Record<string, unknown>, extra: Partial<WeakEvent> = {}): WeakEvent {
    return { type: "m.sticker", room_id: ROOM, sender: OWNER, event_id: "$stk", content, ...extra } as unknown as WeakEvent;
  }

  /** sendSticker honouring the onBeforeSend contract (4th argument). */
  function armingSticker(result: string | null = "m-stk") {
    return vi.fn(async (_t: unknown, _tt: unknown, _s: unknown, onBeforeSend?: () => void) => {
      onBeforeSend?.();
      return result;
    });
  }

  function serveBytes(bytes: Buffer, mimetype = "image/webp") {
    vi.mocked(downloadMatrixMedia).mockReset();
    vi.mocked(downloadMatrixMedia).mockImplementation(async () => ({ buffer: bytes, mimetype }));
  }

  beforeEach(useDefaultDownload);

  it("sends a sticker that came from Zalo back as the native Zalo sticker: echo marker, msgId → event, no download", async () => {
    const { deps, zalo, echo, store } = makeDeps();
    zalo.sendSticker = armingSticker("m-stk");

    await drained(deps).handle(stickerEvent({ body: "sticker", url: "mxc://beeper.local/s", info: { mimetype: "image/webp" }, "com.zalo.sticker": ZALO_STICKER }));

    expect(zalo.sendSticker).toHaveBeenCalledWith("t1", "user", ZALO_STICKER, expect.any(Function));
    expect(echo.expectMedia).toHaveBeenCalledWith("t1", "sticker");
    expect(echo.settleMedia).toHaveBeenCalledWith("t1", "sticker", 1, ["m-stk"]);
    expect(store.recordMessage).toHaveBeenCalledWith("m-stk", ROOM, "$stk", "outbound");
    expect(downloadMatrixMedia).not.toHaveBeenCalled();
    expect(zalo.sendImage).not.toHaveBeenCalled();
  });

  it("encrypted room: a Zalo sticker (EncryptedFile under `file`) still goes native — nothing is downloaded", async () => {
    const { deps, zalo } = makeDeps();
    zalo.sendSticker = armingSticker();
    const { info } = encryptAttachment(Buffer.from("sticker-bytes"));

    await drained(deps).handle(stickerEvent({ body: "sticker", file: toEncryptedFile(info, "mxc://beeper.local/enc"), info: { mimetype: "image/webp" }, "com.zalo.sticker": ZALO_STICKER }));

    expect(zalo.sendSticker).toHaveBeenCalledWith("t1", "user", ZALO_STICKER, expect.any(Function));
    expect(downloadMatrixMedia).not.toHaveBeenCalled();
  });

  it("sends a Beeper/Messenger sticker as a photo with no caption, armed as an image", async () => {
    const { deps, zalo, echo, store } = makeDeps();
    zalo.sendImage = armingSend(["m-img"]);

    await drained(deps).handle(stickerEvent({ body: "😀 grinning", url: "mxc://beeper.local/m", info: { mimetype: "image/png", w: 128, h: 128 } }));

    expect(zalo.sendSticker).not.toHaveBeenCalled();
    expect(zalo.sendImage).toHaveBeenCalledWith("t1", "user", Buffer.from("fakepng"), "sticker.png", 0, 0, "", expect.any(Function));
    expect(echo.expectMedia).toHaveBeenCalledWith("t1", "image");
    expect(echo.expect).not.toHaveBeenCalled(); // no caption text echo
    expect(store.recordMessage).toHaveBeenCalledWith("m-img", ROOM, "$stk", "outbound");
  });

  it("keeps a GIF sticker a GIF (zca-js's gif path)", async () => {
    const { deps, zalo } = makeDeps();
    const gif = Buffer.from("GIF89a-animated");
    serveBytes(gif, "image/gif");
    zalo.sendImage = armingSend();

    await drained(deps).handle(stickerEvent({ body: "party", url: "mxc://beeper.local/g", info: { mimetype: "image/gif" } }));

    expect(zalo.sendImage).toHaveBeenCalledWith("t1", "user", gif, "sticker.gif", expect.any(Number), expect.any(Number), "", expect.any(Function));
  });

  it("turns an animated WebP sticker into a still frame", async () => {
    const { deps, zalo } = makeDeps();
    serveBytes(Buffer.from(ANIMATED_WEBP.lossyAlpha, "base64"));
    zalo.sendImage = armingSend();

    await drained(deps).handle(stickerEvent({ body: "wave", url: "mxc://beeper.local/w", info: { mimetype: "image/webp" } }));

    const [, , data, name, w, h] = zalo.sendImage.mock.calls[0]!;
    expect(name).toBe("sticker.webp");
    expect(isAnimatedWebp(data as Buffer)).toBe(false);
    expect([w, h]).toEqual([6, 4]);
  });

  it("encrypted room: decrypts a foreign sticker before sending it (never the ciphertext)", async () => {
    const { deps, zalo } = makeDeps();
    const plain = Buffer.from("plain-sticker-png");
    const { ciphertext, info } = encryptAttachment(plain);
    serveBytes(ciphertext, "application/octet-stream");
    zalo.sendImage = armingSend();

    await drained(deps).handle(stickerEvent({ body: "cat", file: toEncryptedFile(info, "mxc://beeper.local/encst"), info: { mimetype: "image/png" } }));

    const sent = zalo.sendImage.mock.calls[0]?.[2] as Buffer;
    expect(sent.equals(plain)).toBe(true);
    expect(zalo.sendImage.mock.calls[0]?.[3]).toBe("sticker.png");
  });

  it("falls back to the sticker image when the native send fails, disarming the sticker marker", async () => {
    const { deps, zalo, echo } = makeDeps();
    zalo.sendSticker = vi.fn(async (_t: unknown, _tt: unknown, _s: unknown, onBeforeSend?: () => void) => {
      onBeforeSend?.();
      throw new Error("sticker not found");
    });
    zalo.sendImage = armingSend(["m-img"]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await drained(deps).handle(stickerEvent({ body: "sticker", url: "mxc://beeper.local/s", info: { mimetype: "image/png" }, "com.zalo.sticker": ZALO_STICKER }));
    warn.mockRestore();

    expect(echo.cancelMedia).toHaveBeenCalledWith("t1", "sticker", 1);
    expect(zalo.sendImage).toHaveBeenCalledWith("t1", "user", expect.any(Buffer), "sticker.png", 0, 0, "", expect.any(Function));
  });

  it("video stickers take the video path (no ffmpeg here → a file)", async () => {
    const { deps, zalo } = makeDeps();
    zalo.sendFile = armingSend();

    await drained(deps).handle(stickerEvent({ body: "🙂", url: "mxc://beeper.local/v", info: { mimetype: "video/webm" } }));

    expect(zalo.sendFile).toHaveBeenCalledWith("t1", "user", expect.any(Buffer), "sticker.webm", "", expect.any(Function));
  });

  it("loop guards: bridge-posted, non-owner, already-handled and retried stickers never reach Zalo", async () => {
    const { deps, zalo, store } = makeDeps();
    const handler = drained(new OutboundHandler(deps));
    const content = { body: "sticker", url: "mxc://beeper.local/s", info: { mimetype: "image/webp" }, "com.zalo.sticker": ZALO_STICKER };

    // the bridge's own double-puppet post of a phone-sent sticker
    await handler.handle(stickerEvent({ ...content, [SELF_BRIDGE_MARKER]: true }, { event_id: "$mirror" }));
    // a contact's sticker (ghost sender)
    await handler.handle(stickerEvent(content, { event_id: "$ghost", sender: "@zalo_123:beeper.local" }));
    // an event the bridge posted itself
    deps.bridgedEventIds.add("$posted");
    await handler.handle(stickerEvent(content, { event_id: "$posted" }));
    // already in the message table (handled before a restart)
    store.hasEventId.mockImplementationOnce(() => true);
    await handler.handle(stickerEvent(content, { event_id: "$old" }));
    expect(zalo.sendSticker).not.toHaveBeenCalled();

    // a transaction retry of a real one is sent once
    await handler.handle(stickerEvent(content, { event_id: "$new" }));
    await handler.handle(stickerEvent(content, { event_id: "$new" }));
    expect(zalo.sendSticker).toHaveBeenCalledTimes(1);
    expect(zalo.sendImage).not.toHaveBeenCalled();
  });
});
