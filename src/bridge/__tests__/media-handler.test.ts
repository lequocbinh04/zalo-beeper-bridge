import { afterEach, describe, expect, it, vi } from "vitest";
import type { Intent } from "matrix-appservice-bridge";
import {
  bridgeInboundFile,
  bridgeInboundGif,
  bridgeInboundSticker,
  bridgeInboundVideo,
  bridgeInboundVoice,
  downloadMatrixMedia,
  fetchMediaCapped,
  formatBytes,
  MediaTooLargeError,
} from "../media-handler.ts";
import type { Transcoder } from "../transcode.ts";

const PNG = new TextEncoder().encode("png-bytes");

/** Minimal fetch Response stand-in: ok/status/headers.get + async-iterable body with cancel(). */
function fakeResponse(status: number, headers: Record<string, string> = {}, chunks: Uint8Array[] = [PNG]): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    body: {
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield chunk;
      },
      cancel: async () => {},
    },
  } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchMediaCapped", () => {
  it("rejects non-https first hops without fetching", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchMediaCapped("http://media.zdn.vn/a.png", 100)).rejects.toThrow(/non-http\(s\)/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects first hops outside the Zalo CDN allowlist", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchMediaCapped("https://169.254.169.254/latest/meta-data/", 100)).rejects.toThrow(/outside Zalo CDN/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a redirect to a non-allowlisted host without fetching it (SSRF)", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(fakeResponse(302, { location: "https://169.254.169.254/latest/meta-data/" }))
      .mockResolvedValue(fakeResponse(200));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchMediaCapped("https://media.zdn.vn/shorten/1", 1000)).rejects.toThrow(/outside Zalo CDN/);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the metadata host was never contacted
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://media.zdn.vn/shorten/1");
  });

  it("rejects redirects to non-http(s) schemes", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(302, { location: "file:///etc/passwd" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchMediaCapped("https://media.zdn.vn/shorten/2", 1000)).rejects.toThrow(/non-http\(s\)/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("follows an allowlisted redirect chain and returns the body", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(fakeResponse(302, { location: "https://cdn2.zadn.vn/real.png" }))
      .mockResolvedValue(fakeResponse(200, { "content-type": "image/png" }));
    vi.stubGlobal("fetch", fetchMock);
    const media = await fetchMediaCapped("https://media.zdn.vn/shorten/3", 1000);
    expect(media.mimetype).toBe("image/png");
    expect(media.buffer.toString()).toBe("png-bytes");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe("https://cdn2.zadn.vn/real.png");
  });

  it("caps redirect hops", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => fakeResponse(302, { location: "https://a.zdn.vn/loop" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchMediaCapped("https://media.zdn.vn/loop0", 1000)).rejects.toThrow(/too many media redirects/);
    expect(fetchMock).toHaveBeenCalledTimes(6); // initial request + 5 allowed hops
  });

  it("enforces the byte cap after redirects", async () => {
    const big = new TextEncoder().encode("x".repeat(500));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(fakeResponse(302, { location: "https://cdn.zadn.vn/big.png" }))
      .mockResolvedValue(fakeResponse(200, { "content-type": "image/png" }, [big]));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchMediaCapped("https://media.zdn.vn/shorten/4", 100)).rejects.toThrow(/size cap/);
  });
});

describe("downloadMatrixMedia", () => {
  it("percent-encodes the server name and media id into the download URL", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200, { "content-type": "image/png" }));
    vi.stubGlobal("fetch", fetchMock);
    await downloadMatrixMedia("https://hs.example.com", "token", "mxc://hs.example.com/Abc/def?x=1#frag", 1000);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "https://hs.example.com/_matrix/client/v1/media/download/hs.example.com/Abc%2Fdef%3Fx%3D1%23frag",
    );
  });

  it("rejects malformed mxc urls without fetching", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(downloadMatrixMedia("https://hs.example.com", "token", "https://not-an-mxc-url", 1000)).rejects.toThrow(/bad mxc/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("enforces the byte cap", async () => {
    const big = new TextEncoder().encode("y".repeat(300));
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200, { "content-type": "image/png" }, [big]));
    vi.stubGlobal("fetch", fetchMock);
    await expect(downloadMatrixMedia("https://hs.example.com", "token", "mxc://hs.example.com/abc", 100)).rejects.toThrow(/size cap/);
  });
});

describe("sticker mxc cache bound", () => {
  it("evicts oldest entries past the cap and keeps recent ones", async () => {
    const uploadContent = vi.fn(async (_buf: Buffer, opts?: { name?: string }) => `mxc://beeper.local/${opts?.name}`);
    const sendEvent = vi.fn(async () => ({ event_id: "$sticker" }));
    const intent = { uploadContent, sendEvent } as unknown as Intent;
    vi.stubGlobal("fetch", vi.fn(async () => fakeResponse(200, { "content-type": "image/png" })));

    for (let id = 1; id <= 250; id++) {
      await bridgeInboundSticker(intent, "!r:x", id, `https://media.zdn.vn/s/${id}.png`, 1000);
    }
    expect(uploadContent).toHaveBeenCalledTimes(250);

    // sticker 1 fell out of the bounded cache → downloaded + uploaded again
    await bridgeInboundSticker(intent, "!r:x", 1, "https://media.zdn.vn/s/1.png", 1000);
    expect(uploadContent).toHaveBeenCalledTimes(251);

    // the most recently used sticker is still cached → no new upload
    await bridgeInboundSticker(intent, "!r:x", 250, "https://media.zdn.vn/s/250.png", 1000);
    expect(uploadContent).toHaveBeenCalledTimes(251);
  });
});

function fakeIntent() {
  const uploadContent = vi.fn(async (_buf: Buffer, opts?: { name?: string }) => `mxc://beeper.local/${opts?.name}`);
  const sendMessage = vi.fn(async (_room: string, _content: Record<string, unknown>) => ({ event_id: "$media" }));
  return { intent: { uploadContent, sendMessage } as unknown as Intent, uploadContent, sendMessage };
}

function fakeTranscoder(overrides: Partial<Record<keyof Transcoder, unknown>> = {}) {
  return {
    probe: vi.fn(async () => null),
    toOggOpus: vi.fn(async () => null),
    toM4aAac: vi.fn(async () => null),
    toH264Mp4: vi.fn(async () => null),
    extractThumbnail: vi.fn(async () => null),
    ...overrides,
  } as unknown as Transcoder & Record<"probe" | "toOggOpus" | "extractThumbnail", ReturnType<typeof vi.fn>>;
}

/** Routes fetches by URL substring → canned responses. */
function stubFetchByUrl(routes: Record<string, Response>) {
  const fetchMock = vi.fn(async (url: URL | string) => {
    const key = Object.keys(routes).find((k) => String(url).includes(k));
    if (!key) throw new Error(`unexpected fetch ${String(url)}`);
    return routes[key]!;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("bridgeInboundVoice", () => {
  it("transcodes to OGG/Opus and flags the event as an MSC3245 voice message", async () => {
    stubFetchByUrl({ "voice.zdn.vn": fakeResponse(200, { "content-type": "audio/mp4" }) });
    const { intent, uploadContent, sendMessage } = fakeIntent();
    const tc = fakeTranscoder({
      probe: vi.fn(async () => ({ durationMs: 3210 })),
      toOggOpus: vi.fn(async () => Buffer.from("ogg-opus")),
    });

    await bridgeInboundVoice(intent, "!r:x", { url: "https://voice.zdn.vn/a.m4a" }, 1000, tc, { "com.zalo-bridge.self": true });

    expect(tc.toOggOpus).toHaveBeenCalledWith(expect.any(Buffer), "m4a");
    expect(uploadContent).toHaveBeenCalledWith(Buffer.from("ogg-opus"), { type: "audio/ogg", name: "zalo-voice.ogg" });
    expect(sendMessage).toHaveBeenCalledWith("!r:x", {
      msgtype: "m.audio",
      body: "Voice message",
      filename: "zalo-voice.ogg",
      url: "mxc://beeper.local/zalo-voice.ogg",
      info: { mimetype: "audio/ogg", size: 8, duration: 3210 },
      "org.matrix.msc1767.audio": { duration: 3210 },
      "org.matrix.msc3245.voice": {},
      "com.zalo-bridge.self": true,
    });
  });

  it("falls back to the original AAC file when ffmpeg fails, keeping the voice flags", async () => {
    stubFetchByUrl({ "voice.zdn.vn": fakeResponse(200, { "content-type": "application/octet-stream" }) });
    const { intent, sendMessage } = fakeIntent();
    const tc = fakeTranscoder();

    await bridgeInboundVoice(intent, "!r:x", { url: "https://voice.zdn.vn/a.m4a", durationMs: 1500 }, 1000, tc);

    expect(tc.probe).not.toHaveBeenCalled(); // duration came with the payload
    const content = sendMessage.mock.calls[0]?.[1];
    expect(content).toMatchObject({
      msgtype: "m.audio",
      filename: "zalo-voice.m4a",
      info: { mimetype: "audio/mp4", duration: 1500 },
      "org.matrix.msc3245.voice": {},
      "org.matrix.msc1767.audio": { duration: 1500 },
    });
  });

  it("refuses up front when the declared size exceeds the cap", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { intent } = fakeIntent();
    const err = await bridgeInboundVoice(intent, "!r:x", { url: "https://voice.zdn.vn/a.m4a", size: 5000 }, 1000, fakeTranscoder()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MediaTooLargeError);
    expect((err as MediaTooLargeError).size).toBe(5000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("bridgeInboundVideo", () => {
  it("posts m.video with payload metadata and the Zalo thumbnail", async () => {
    stubFetchByUrl({
      "video.zdn.vn": fakeResponse(200, { "content-type": "video/mp4" }),
      "thumb.zdn.vn": fakeResponse(200, { "content-type": "image/jpeg" }),
    });
    const { intent, sendMessage } = fakeIntent();
    const tc = fakeTranscoder();

    await bridgeInboundVideo(
      intent,
      "!r:x",
      { url: "https://video.zdn.vn/v.mp4", thumbUrl: "https://thumb.zdn.vn/t.jpg", width: 720, height: 1280, durationMs: 5500, caption: "clip" },
      1000,
      tc,
    );

    expect(tc.probe).not.toHaveBeenCalled();
    expect(tc.extractThumbnail).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith("!r:x", {
      msgtype: "m.video",
      body: "clip",
      filename: "zalo-video.mp4",
      url: "mxc://beeper.local/zalo-video.mp4",
      info: {
        mimetype: "video/mp4",
        size: 9,
        duration: 5500,
        w: 720,
        h: 1280,
        thumbnail_url: "mxc://beeper.local/zalo-video-thumb.jpg",
        thumbnail_info: { mimetype: "image/jpeg", size: 9 },
      },
    });
  });

  it("probes missing metadata and extracts a frame when there is no thumbnail", async () => {
    stubFetchByUrl({ "video.zdn.vn": fakeResponse(200, { "content-type": "application/octet-stream" }) });
    const { intent, sendMessage } = fakeIntent();
    const tc = fakeTranscoder({
      probe: vi.fn(async () => ({ durationMs: 4000, width: 640, height: 360 })),
      extractThumbnail: vi.fn(async () => Buffer.from("jpeg")),
    });

    await bridgeInboundVideo(intent, "!r:x", { url: "https://video.zdn.vn/v.mp4" }, 1000, tc);

    expect(tc.extractThumbnail).toHaveBeenCalledWith(expect.any(Buffer), "mp4");
    expect(sendMessage.mock.calls[0]?.[1]).toMatchObject({
      msgtype: "m.video",
      body: "zalo-video.mp4",
      info: { mimetype: "video/mp4", duration: 4000, w: 640, h: 360, thumbnail_info: { mimetype: "image/jpeg", size: 4 } },
    });
    expect(sendMessage.mock.calls[0]?.[1]).not.toHaveProperty("filename");
  });

  it("throws MediaTooLargeError when the streamed body exceeds the cap", async () => {
    stubFetchByUrl({ "video.zdn.vn": fakeResponse(200, { "content-type": "video/mp4" }, [new Uint8Array(2000)]) });
    const { intent } = fakeIntent();
    await expect(bridgeInboundVideo(intent, "!r:x", { url: "https://video.zdn.vn/v.mp4" }, 1000, fakeTranscoder())).rejects.toBeInstanceOf(
      MediaTooLargeError,
    );
  });
});

describe("bridgeInboundFile", () => {
  it("posts m.file with the original name, inferring the mimetype from the extension", async () => {
    stubFetchByUrl({ "f1.zdn.vn": fakeResponse(200, { "content-type": "application/octet-stream" }) });
    const { intent, uploadContent, sendMessage } = fakeIntent();

    await bridgeInboundFile(intent, "!r:x", { url: "https://f1.zdn.vn/file/abc", name: "Báo cáo.pdf", size: 9 }, 1000);

    expect(uploadContent).toHaveBeenCalledWith(expect.any(Buffer), { type: "application/pdf", name: "Báo cáo.pdf" });
    expect(sendMessage).toHaveBeenCalledWith("!r:x", {
      msgtype: "m.file",
      body: "Báo cáo.pdf",
      filename: "Báo cáo.pdf",
      url: "mxc://beeper.local/Báo cáo.pdf",
      info: { mimetype: "application/pdf", size: 9 },
    });
  });
});

describe("bridgeInboundGif", () => {
  it("posts an image/gif as m.image", async () => {
    stubFetchByUrl({ "gif.zdn.vn": fakeResponse(200, { "content-type": "image/gif" }) });
    const { intent, sendMessage } = fakeIntent();
    await bridgeInboundGif(intent, "!r:x", { url: "https://gif.zdn.vn/g.gif", width: 200, height: 150 }, 1000);
    expect(sendMessage.mock.calls[0]?.[1]).toMatchObject({ msgtype: "m.image", body: "zalo-gif.gif", info: { mimetype: "image/gif", w: 200, h: 150 } });
  });

  it("posts an MP4-served GIF as a looping muted m.video", async () => {
    stubFetchByUrl({ "gif.zdn.vn": fakeResponse(200, { "content-type": "video/mp4" }) });
    const { intent, sendMessage } = fakeIntent();
    await bridgeInboundGif(intent, "!r:x", { url: "https://gif.zdn.vn/g.mp4" }, 1000);
    expect(sendMessage.mock.calls[0]?.[1]).toMatchObject({
      msgtype: "m.video",
      info: { mimetype: "video/mp4", "fi.mau.gif": true, "fi.mau.loop": true, "fi.mau.autoplay": true },
    });
  });
});

describe("formatBytes", () => {
  it("formats sizes for too-large notices", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2 KB");
    expect(formatBytes(12.3 * 1024 * 1024)).toBe("12.3 MB");
  });
});
