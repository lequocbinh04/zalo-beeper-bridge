// Fixtures mirror live shapes captured in Phase 1 (spike/raw-events.ndjson,
// documented in plans/.../reports/phase-01-spike-findings.md), identifiers anonymized.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { normalizeZaloMessage } from "../event-normalizer.ts";
import type { RawZaloMessage } from "../types.ts";

const dmText: RawZaloMessage = {
  type: 0,
  threadId: "1111111111111111111",
  isSelf: false,
  data: {
    msgId: "7998805079701",
    msgType: "webchat",
    uidFrom: "1111111111111111111",
    dName: "Test Sender",
    ts: "1782964481836",
    content: "xin chào",
  },
};

describe("normalizeZaloMessage", () => {
  it("normalizes DM text and captures the quotable payload", () => {
    const m = normalizeZaloMessage(dmText);
    expect(m).toEqual({
      msgId: "7998805079701",
      threadId: "1111111111111111111",
      threadType: "user",
      senderId: "1111111111111111111",
      senderName: "Test Sender",
      timestamp: 1782964481836,
      isSelf: false,
      content: { kind: "text", text: "xin chào" },
      rawMsgType: "webchat",
      quotable: {
        content: "xin chào",
        msgType: "webchat",
        propertyExt: null,
        uidFrom: "1111111111111111111",
        msgId: "7998805079701",
        cliMsgId: "",
        ts: "1782964481836",
        ttl: 0,
      },
    });
  });

  it("normalizes group text with type=1", () => {
    const m = normalizeZaloMessage({
      ...dmText,
      type: 1,
      threadId: "2222222222222222222",
      data: { ...dmText.data, content: "Lô" },
    });
    expect(m?.threadType).toBe("group");
    expect(m?.threadId).toBe("2222222222222222222");
    expect(m?.senderId).toBe("1111111111111111111"); // uidFrom stays the puppet key
    expect(m?.content).toEqual({ kind: "text", text: "Lô" });
  });

  it("normalizes chat.photo with dimensions from params JSON", () => {
    const m = normalizeZaloMessage({
      ...dmText,
      data: {
        ...dmText.data,
        msgType: "chat.photo",
        content: {
          href: "https://photo-stal-19.zdn.vn/x/y.jpg",
          thumb: "https://photo-stal-19.zdn.vn/x/y-thumb.jpg",
          params: '{"height":4032,"width":3024,"hd":"https://cdn/hd.jpg"}',
        },
      },
    });
    expect(m?.content).toEqual({
      kind: "photo",
      url: "https://photo-stal-19.zdn.vn/x/y.jpg",
      thumbUrl: "https://photo-stal-19.zdn.vn/x/y-thumb.jpg",
      width: 3024,
      height: 4032,
    });
  });

  it("keeps photo without dimensions when params is malformed", () => {
    const m = normalizeZaloMessage({
      ...dmText,
      data: { ...dmText.data, msgType: "chat.photo", content: { href: "https://cdn/p.jpg", params: "{broken" } },
    });
    expect(m?.content).toMatchObject({ kind: "photo", url: "https://cdn/p.jpg", width: undefined });
  });

  it("normalizes chat.sticker to id+catId+type (what sendSticker needs)", () => {
    const m = normalizeZaloMessage({
      ...dmText,
      data: { ...dmText.data, msgType: "chat.sticker", content: { id: 18009, catId: 10130, type: 7 } },
    });
    expect(m?.content).toEqual({ kind: "sticker", id: 18009, catId: 10130, type: 7 });
  });

  it("marks unknown msgTypes unsupported and marks isSelf", () => {
    const m = normalizeZaloMessage({
      ...dmText,
      isSelf: true,
      data: { ...dmText.data, msgType: "chat.voice", content: { something: true } },
    });
    expect(m?.isSelf).toBe(true);
    expect(m?.content).toEqual({ kind: "unsupported", msgType: "chat.voice" });
  });

  it("returns null when msgId is missing", () => {
    const m = normalizeZaloMessage({ ...dmText, data: { ...dmText.data, msgId: "" } });
    expect(m).toBeNull();
  });
});

// Media shapes are DERIVED from zca-js send payloads (sendVideo/sendVoice msgInfo,
// uploadAttachment file params), not captured live — these pin the tolerant parsing.
describe("normalizeZaloMessage media kinds", () => {
  // Normalization is pure: raw payload capture lives behind ZaloClient's debugLog sink
  beforeAll(() => {
    vi.spyOn(console, "debug").mockImplementation(() => {
      throw new Error("normalizer must not log to the console");
    });
  });
  afterAll(() => {
    vi.mocked(console.debug).mockRestore();
  });

  const withContent = (msgType: string, content: unknown) =>
    normalizeZaloMessage({ ...dmText, data: { ...dmText.data, msgType, content } })?.content;

  it("normalizes chat.video.msg with params dimensions/duration and title caption", () => {
    expect(
      withContent("chat.video.msg", {
        title: "xem nè",
        href: "https://video-dl.zdn.vn/v/1.mp4",
        thumb: "https://photo-stal.zdn.vn/v/1.jpg",
        params: JSON.stringify({ duration: 5500, video_width: 720, video_height: 1280, fileSize: "1048576" }),
      }),
    ).toEqual({
      kind: "video",
      url: "https://video-dl.zdn.vn/v/1.mp4",
      thumbUrl: "https://photo-stal.zdn.vn/v/1.jpg",
      width: 720,
      height: 1280,
      durationMs: 5500,
      size: 1048576,
      caption: "xem nè",
    });
  });

  it("accepts width/height spellings and object params for video", () => {
    expect(withContent("chat.video.msg", { href: "https://v.zdn.vn/2.mp4", params: { width: 1280, height: 720 } })).toMatchObject({
      kind: "video",
      width: 1280,
      height: 720,
      durationMs: undefined,
      caption: undefined,
    });
  });

  it("normalizes chat.voice from href, falling back to m4aUrl/voiceUrl in params", () => {
    expect(withContent("chat.voice", { href: "https://voice.zdn.vn/a.m4a", params: '{"duration":3200}' })).toEqual({
      kind: "voice",
      url: "https://voice.zdn.vn/a.m4a",
      durationMs: 3200,
      size: undefined,
    });
    expect(withContent("chat.voice", { href: "", params: '{"m4aUrl":"https://voice.zdn.vn/b.m4a","fileSize":2048}' })).toEqual({
      kind: "voice",
      url: "https://voice.zdn.vn/b.m4a",
      durationMs: undefined,
      size: 2048,
    });
  });

  it("normalizes share.file with the title as file name and string fileSize", () => {
    expect(
      withContent("share.file", {
        title: "Báo cáo.pdf",
        href: "https://f1.zdn.vn/file/abc",
        params: JSON.stringify({ fileSize: "52341", checksum: "x", fileExt: "pdf", fdata: "{}", fType: 1 }),
      }),
    ).toEqual({ kind: "file", url: "https://f1.zdn.vn/file/abc", name: "Báo cáo.pdf", size: 52341 });
  });

  it("names an untitled share.file from fileExt", () => {
    expect(withContent("share.file", { href: "https://f1.zdn.vn/file/x", params: '{"fileExt":"docx"}' })).toMatchObject({ name: "zalo-file.docx" });
  });

  it("normalizes chat.gif", () => {
    expect(withContent("chat.gif", { href: "https://gif.zdn.vn/g.gif", thumb: "https://gif.zdn.vn/g.jpg", params: '{"width":200,"height":150}' })).toEqual({
      kind: "gif",
      url: "https://gif.zdn.vn/g.gif",
      thumbUrl: "https://gif.zdn.vn/g.jpg",
      width: 200,
      height: 150,
      caption: undefined,
    });
  });

  it("normalizes links (chat.link / chat.recommended) to a link with title", () => {
    expect(withContent("chat.link", { title: "Zalo", description: "desc", href: "https://zalo.me", action: "recommened.link" })).toEqual({
      kind: "link",
      url: "https://zalo.me",
      title: "Zalo",
    });
    expect(withContent("chat.recommended", { description: "only desc", href: "https://example.com" })).toEqual({
      kind: "link",
      url: "https://example.com",
      title: "only desc",
    });
  });

  it("recognizes contact cards by contactUid or a user action", () => {
    expect(withContent("chat.recommended", { title: "Lan", params: '{"contactUid":"123","phone":"0909"}', href: "https://qr" })).toEqual({
      kind: "contact",
      name: "Lan",
      uid: "123",
      phone: "0909",
    });
    expect(withContent("chat.recommended", { title: "Minh", action: "recommened.user", params: "{}" })).toMatchObject({ kind: "contact", name: "Minh" });
  });

  it("extracts location coordinates from params, top-level fields or a map URL", () => {
    expect(withContent("chat.location.new", { title: "Chợ Bến Thành", params: '{"latitude":10.7725,"longitude":106.698}' })).toEqual({
      kind: "location",
      latitude: 10.7725,
      longitude: 106.698,
      title: "Chợ Bến Thành",
      description: undefined,
    });
    expect(withContent("chat.location.new", { lat: "21.0285", lng: "105.8542" })).toMatchObject({ kind: "location", latitude: 21.0285, longitude: 105.8542 });
    expect(withContent("chat.location.new", { href: "https://maps.google.com/?q=16.0544,108.2022" })).toMatchObject({
      kind: "location",
      latitude: 16.0544,
      longitude: 108.2022,
    });
  });

  it("degrades an unidentifiable location to a link, or unsupported without one", () => {
    expect(withContent("chat.location.new", { title: "Somewhere", href: "https://zalo.me/loc/abc" })).toEqual({
      kind: "link",
      url: "https://zalo.me/loc/abc",
      title: "Somewhere",
    });
    expect(withContent("chat.location.new", { title: "Somewhere", params: '{"lat":999,"lng":0}' })).toEqual({
      kind: "unsupported",
      msgType: "chat.location.new",
    });
  });
});
