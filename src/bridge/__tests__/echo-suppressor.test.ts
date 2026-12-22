import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { echoKindForContent, EchoSuppressor, MEDIA_INFLIGHT_TTL_MS } from "../echo-suppressor.ts";

describe("EchoSuppressor", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("consumes a matching echo exactly once", () => {
    const echo = new EchoSuppressor();
    echo.expect("t1", "hello");
    expect(echo.consume("t1", "hello")).toBe(true);
    expect(echo.consume("t1", "hello")).toBe(false); // already consumed
  });

  it("does not suppress a different message on the same thread", () => {
    const echo = new EchoSuppressor();
    echo.expect("t1", "hello");
    expect(echo.consume("t1", "world")).toBe(false);
    expect(echo.consume("t1", "hello")).toBe(true); // untouched by the miss
  });

  it("scopes suppression per thread", () => {
    const echo = new EchoSuppressor();
    echo.expect("t1", "hi");
    expect(echo.consume("t2", "hi")).toBe(false);
  });

  it("expires entries after the short TTL window (phone-typed dupes survive it)", () => {
    const echo = new EchoSuppressor();
    echo.expect("t1", "ok");
    vi.advanceTimersByTime(3_001);
    expect(echo.consume("t1", "ok")).toBe(false); // a phone-typed "ok" after this is NOT an echo
  });

  it("honours a per-expect ttlMs override", () => {
    const echo = new EchoSuppressor();
    echo.expect("t1", "hi", { ttlMs: 100 });
    vi.advanceTimersByTime(101);
    expect(echo.consume("t1", "hi")).toBe(false);
  });

  it("handles duplicate identical sends (two echoes expected)", () => {
    const echo = new EchoSuppressor();
    echo.expect("t1", "ok");
    echo.expect("t1", "ok");
    expect(echo.consume("t1", "ok")).toBe(true);
    expect(echo.consume("t1", "ok")).toBe(true);
    expect(echo.consume("t1", "ok")).toBe(false);
  });

  describe("msgId-exact matching", () => {
    it("consumes by msgId even when the text differs", () => {
      const echo = new EchoSuppressor();
      echo.expect("t1", "hello", { msgId: "m1" });
      expect(echo.consume("t1", "hello", "m1")).toBe(true);
    });

    it("does NOT swallow a phone-typed message with the same text but a different msgId", () => {
      const echo = new EchoSuppressor();
      echo.expect("t1", "ok", { msgId: "m-send" });
      expect(echo.consume("t1", "ok", "m-phone")).toBe(false); // real user message — keep it
      expect(echo.consume("t1", "ok", "m-send")).toBe(true); // the real echo still suppressed
    });

    it("prefers msgId over text when both sides have one", () => {
      const echo = new EchoSuppressor();
      echo.expect("t1", "first", { msgId: "m1" });
      // same msgId, different text → still our echo
      expect(echo.consume("t1", "second", "m1")).toBe(true);
    });

    it("falls back to text when the marker was armed without a msgId", () => {
      const echo = new EchoSuppressor();
      echo.expect("t1", "ok");
      expect(echo.consume("t1", "ok", "m-echo")).toBe(true);
    });

    it("falls back to text when the caller has no msgId", () => {
      const echo = new EchoSuppressor();
      echo.expect("t1", "ok", { msgId: "m1" });
      expect(echo.consume("t1", "ok")).toBe(true);
    });

    it("text fallback still expires within the 3s window", () => {
      const echo = new EchoSuppressor();
      echo.expect("t1", "ok", { msgId: "m1" });
      vi.advanceTimersByTime(3_001);
      expect(echo.consume("t1", "ok")).toBe(false);
    });
  });

  describe("images", () => {
    it("consumes an image echo within the short TTL", () => {
      const echo = new EchoSuppressor();
      echo.expectImage("t1");
      expect(echo.consumeImage("t1")).toBe(true);
      expect(echo.consumeImage("t1")).toBe(false); // once only
    });

    it("expires image markers after 3s", () => {
      const echo = new EchoSuppressor();
      echo.expectImage("t1");
      vi.advanceTimersByTime(3_001);
      expect(echo.consumeImage("t1")).toBe(false);
    });

    it("prefers exact msgId, falling back to blind markers only", () => {
      const echo = new EchoSuppressor();
      echo.expectImage("t1", { msgId: "im1" });
      expect(echo.consumeImage("t1", "im-other")).toBe(false); // different image — not ours
      expect(echo.consumeImage("t1", "im1")).toBe(true);
    });

    it("a blind marker absorbs any image echo", () => {
      const echo = new EchoSuppressor();
      echo.expectImage("t1");
      expect(echo.consumeImage("t1", "whatever")).toBe(true);
    });

    it("cancelImage drops the marker after a failed send", () => {
      const echo = new EchoSuppressor();
      echo.expectImage("t1");
      echo.cancelImage("t1");
      expect(echo.consumeImage("t1")).toBe(false);
    });
  });

  it("cancel removes a pending marker so a failed send doesn't swallow real messages", () => {
    const echo = new EchoSuppressor();
    echo.expect("t1", "hello");
    echo.cancel("t1", "hello");
    expect(echo.consume("t1", "hello")).toBe(false);
  });

  describe("media kinds (voice / video / file)", () => {
    it("keeps kinds apart: a voice marker never swallows a phone-sent photo or file", () => {
      const echo = new EchoSuppressor();
      echo.expectMedia("t1", "voice");
      expect(echo.consumeMedia("t1", "image", "m-photo")).toBe(false);
      expect(echo.consumeMedia("t1", "file", "m-file")).toBe(false);
      expect(echo.consumeMedia("t1", "voice", "m-voice")).toBe(true);
    });

    it("stays blind for the whole in-flight window (uploads happen inside the send)", () => {
      const echo = new EchoSuppressor();
      echo.expectMedia("t1", "file");
      vi.advanceTimersByTime(60_000); // a slow multi-MB upload
      expect(echo.consumeMedia("t1", "file", "m-file")).toBe(true);
    });

    it("expires after MEDIA_INFLIGHT_TTL_MS", () => {
      const echo = new EchoSuppressor();
      echo.expectMedia("t1", "video");
      vi.advanceTimersByTime(MEDIA_INFLIGHT_TTL_MS + 1);
      expect(echo.consumeMedia("t1", "video")).toBe(false);
    });

    it("settleMedia narrows a blind marker to the sent msgIds", () => {
      const echo = new EchoSuppressor();
      const token = echo.expectMedia("t1", "video");
      echo.settleMedia("t1", "video", token, ["m-sent"]);
      expect(echo.consumeMedia("t1", "video", "m-phone")).toBe(false); // phone-sent video survives
      expect(echo.consumeMedia("t1", "video", "m-sent")).toBe(true);
    });

    it("settleMedia without msgIds keeps the marker blind only for the short window", () => {
      const echo = new EchoSuppressor();
      const token = echo.expectMedia("t1", "voice");
      echo.settleMedia("t1", "voice", token, []);
      vi.advanceTimersByTime(3_001);
      expect(echo.consumeMedia("t1", "voice", "m-any")).toBe(false);
    });

    it("settleMedia is a no-op once the echo already consumed the marker", () => {
      const echo = new EchoSuppressor();
      const first = echo.expectMedia("t1", "file");
      echo.expectMedia("t1", "file"); // a second, concurrent send
      expect(echo.consumeMedia("t1", "file", "m-a")).toBe(true); // echo beat the send response
      echo.settleMedia("t1", "file", first, ["m-a"]);
      // the concurrent send's marker is untouched and still blind
      expect(echo.consumeMedia("t1", "file", "m-b")).toBe(true);
    });

    it("cancelMedia removes exactly the failed send's marker", () => {
      const echo = new EchoSuppressor();
      const failed = echo.expectMedia("t1", "file");
      const ok = echo.expectMedia("t1", "file");
      echo.settleMedia("t1", "file", ok, ["m-ok"]);
      echo.cancelMedia("t1", "file", failed);
      expect(echo.consumeMedia("t1", "file", "m-phone")).toBe(false); // no blind marker left
      expect(echo.consumeMedia("t1", "file", "m-ok")).toBe(true);
    });

    it("extendMedia keeps a timed-out send's marker blind through zca-js's late-delivery window", () => {
      const echo = new EchoSuppressor();
      const token = echo.expectMedia("t1", "file");
      vi.advanceTimersByTime(180_000); // the upload timed out here
      echo.extendMedia("t1", "file", token, 5 * 60_000);
      vi.advanceTimersByTime(4 * 60_000); // past MEDIA_INFLIGHT_TTL_MS, inside the extension
      expect(echo.consumeMedia("t1", "file", "m-late")).toBe(true);
    });

    it("cancelMedia without a token drops the oldest marker", () => {
      const echo = new EchoSuppressor();
      echo.expectMedia("t1", "voice");
      echo.cancelMedia("t1", "voice");
      expect(echo.consumeMedia("t1", "voice")).toBe(false);
    });

    it("expectImage/consumeImage share the image kind with expectMedia", () => {
      const echo = new EchoSuppressor();
      echo.expectMedia("t1", "image");
      expect(echo.consumeImage("t1", "m-photo")).toBe(true);
    });
  });

  it("maps inbound content kinds to the outbound marker they consume", () => {
    expect(echoKindForContent("photo")).toBe("image");
    expect(echoKindForContent("gif")).toBe("image"); // Beeper GIF → image path → chat.gif
    expect(echoKindForContent("voice")).toBe("voice");
    expect(echoKindForContent("video")).toBe("video");
    expect(echoKindForContent("file")).toBe("file");
    expect(echoKindForContent("text")).toBeNull();
    expect(echoKindForContent("location")).toBeNull();
  });
});
