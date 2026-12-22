// Transcoder: pure parsing helpers always run; the conversion tests drive the REAL
// ffmpeg/ffprobe (skipped when not installed) so argument mistakes surface here
// rather than on the first live voice note.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { extForMime, isZaloPlayableMp4, parseProbe, Transcoder } from "../transcode.ts";

function hasBinary(bin: string): boolean {
  try {
    execFileSync(bin, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const HAS_FFMPEG = hasBinary("ffmpeg") && hasBinary("ffprobe");

describe("parseProbe", () => {
  it("extracts duration, dimensions and codecs, ignoring cover-art video streams", () => {
    const probe = parseProbe(
      JSON.stringify({
        format: { duration: "4.021", format_name: "mov,mp4,m4a,3gp,3g2,mj2" },
        streams: [
          { codec_type: "video", codec_name: "mjpeg", width: 300, height: 300, disposition: { attached_pic: 1 } },
          { codec_type: "video", codec_name: "h264", width: 1280, height: 720, disposition: { attached_pic: 0 } },
          { codec_type: "audio", codec_name: "aac" },
        ],
      }),
    );
    expect(probe).toEqual({
      durationMs: 4021,
      width: 1280,
      height: 720,
      videoCodec: "h264",
      audioCodec: "aac",
      formatName: "mov,mp4,m4a,3gp,3g2,mj2",
    });
  });

  it("returns null for non-JSON output", () => {
    expect(parseProbe("not json")).toBeNull();
  });
});

describe("isZaloPlayableMp4", () => {
  it("accepts H.264 + AAC (or silent) MP4 only", () => {
    const mp4 = "mov,mp4,m4a,3gp,3g2,mj2";
    expect(isZaloPlayableMp4({ formatName: mp4, videoCodec: "h264", audioCodec: "aac" })).toBe(true);
    expect(isZaloPlayableMp4({ formatName: mp4, videoCodec: "h264" })).toBe(true);
    expect(isZaloPlayableMp4({ formatName: mp4, videoCodec: "hevc", audioCodec: "aac" })).toBe(false);
    expect(isZaloPlayableMp4({ formatName: mp4, videoCodec: "h264", audioCodec: "opus" })).toBe(false);
    expect(isZaloPlayableMp4({ formatName: "matroska,webm", videoCodec: "h264" })).toBe(false);
  });
});

describe("extForMime", () => {
  it("maps known types and falls back otherwise", () => {
    expect(extForMime("audio/ogg; codecs=opus")).toBe("ogg");
    expect(extForMime("video/quicktime")).toBe("mov");
    expect(extForMime("application/x-unknown")).toBe("bin");
    expect(extForMime("application/x-unknown", "mp4")).toBe("mp4");
  });
});

describe("Transcoder without ffmpeg", () => {
  it("resolves null (never throws) when the binaries are missing, warning once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tc = new Transcoder({ ffmpegPath: "/nonexistent/ffmpeg", ffprobePath: "/nonexistent/ffprobe" });
    expect(await tc.toOggOpus(Buffer.from("x"), "m4a")).toBeNull();
    expect(await tc.toM4aAac(Buffer.from("x"), "ogg")).toBeNull();
    expect(await tc.probe(Buffer.from("x"), "mp4")).toBeNull();
    const missingWarnings = warn.mock.calls.filter((c) => String(c[0]).includes("not found"));
    expect(missingWarnings).toHaveLength(2); // one per binary, not per call
    warn.mockRestore();
  });

  it("leaves no temp directories behind", async () => {
    // A private tmp root: counting os.tmpdir() races other test files that
    // transcode in parallel vitest workers (flaked once after merging).
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "transcode-test-"));
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const tc = new Transcoder({ ffmpegPath: "/nonexistent/ffmpeg", tmpRoot: root });
      await tc.toOggOpus(Buffer.from("x"), "m4a");
      vi.mocked(console.warn).mockRestore();
      expect(fs.readdirSync(root)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!HAS_FFMPEG)("Transcoder with real ffmpeg", () => {
  let dir: string;
  let aacM4a: Buffer;
  let mpeg4Avi: Buffer;
  const tc = new Transcoder();

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcode-test-"));
    const gen = (args: string[], out: string): Buffer => {
      execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args, path.join(dir, out)]);
      return fs.readFileSync(path.join(dir, out));
    };
    // A 1s tone as a Zalo-style AAC/M4A voice note
    aacM4a = gen(["-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "aac", "-b:a", "64k"], "voice.m4a");
    // A 1s non-H.264 video (MPEG-4 Part 2 in AVI) with odd dimensions + mp3 audio
    mpeg4Avi = gen(
      [
        "-f", "lavfi", "-i", "testsrc=size=161x91:rate=10:duration=1",
        "-f", "lavfi", "-i", "sine=frequency=220:duration=1",
        "-c:v", "mpeg4", "-c:a", "libmp3lame", "-shortest",
      ],
      "clip.avi",
    );
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("converts an AAC voice note to OGG/Opus", async () => {
    const ogg = await tc.toOggOpus(aacM4a, "m4a");
    expect(ogg?.subarray(0, 4).toString()).toBe("OggS");
    const probe = await tc.probe(ogg!, "ogg");
    expect(probe?.audioCodec).toBe("opus");
    expect(probe?.durationMs).toBeGreaterThan(900);
  });

  it("converts OGG/Opus back to AAC in M4A", async () => {
    const ogg = (await tc.toOggOpus(aacM4a, "m4a"))!;
    const m4a = await tc.toM4aAac(ogg, "ogg");
    const probe = await tc.probe(m4a!, "m4a");
    expect(probe?.audioCodec).toBe("aac");
    expect(probe?.formatName?.split(",")).toContain("m4a");
  });

  it("converts a non-H.264 video to a Zalo-playable MP4", async () => {
    const before = await tc.probe(mpeg4Avi, "avi");
    expect(before && isZaloPlayableMp4(before)).toBe(false);
    const mp4 = await tc.toH264Mp4(mpeg4Avi, "avi");
    const after = await tc.probe(mp4!, "mp4");
    expect(after && isZaloPlayableMp4(after)).toBe(true);
    expect(after?.width).toBe(160); // odd 161 rounded down to even for yuv420p
    expect(after?.height).toBe(90);
  });

  it("extracts a JPEG thumbnail frame", async () => {
    const jpg = await tc.extractThumbnail(mpeg4Avi, "avi");
    expect(jpg?.[0]).toBe(0xff);
    expect(jpg?.[1]).toBe(0xd8);
  });

  it("returns null for undecodable input", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await tc.toOggOpus(Buffer.from("definitely not audio"), "m4a")).toBeNull();
    warn.mockRestore();
  });

  it("caps converted voice duration with -t (a long input is cut, not decoded for hours)", async () => {
    const threePath = path.join(dir, "three.m4a");
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:a", "aac", threePath]);
    const threeSec = fs.readFileSync(threePath);
    const capped = new Transcoder({ maxVoiceSeconds: 1 });
    const ogg = await capped.toOggOpus(threeSec, "m4a");
    const probe = await capped.probe(ogg!, "ogg");
    expect(probe?.durationMs).toBeGreaterThan(800);
    expect(probe?.durationMs).toBeLessThan(1500);
  });

  it("kills a run that exceeds the timeout", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const slow = new Transcoder({ timeoutMs: 1 });
    expect(await slow.toH264Mp4(mpeg4Avi, "avi")).toBeNull();
    warn.mockRestore();
  });
});

// A stand-in ffmpeg (POSIX sh) that records its arguments and timing, then writes
// FAKE_BYTES bytes to the output path (the last argument) — exercises the limits
// and the concurrency gate without real decoding.
describe.skipIf(process.platform === "win32")("Transcoder limits (fake ffmpeg)", () => {
  let dir: string;
  let fakeFfmpeg: string;
  let log: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcode-fake-"));
    log = path.join(dir, "calls.log");
    fakeFfmpeg = path.join(dir, "ffmpeg");
    fs.writeFileSync(
      fakeFfmpeg,
      [
        "#!/bin/sh",
        'echo "start $*" >> "$FAKE_LOG"',
        'sleep "${FAKE_SLEEP:-0}"',
        'for last; do :; done',
        'head -c "${FAKE_BYTES:-10}" /dev/zero > "$last"',
        'echo "end" >> "$FAKE_LOG"',
      ].join("\n"),
      { mode: 0o755 },
    );
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.FAKE_LOG;
    delete process.env.FAKE_SLEEP;
    delete process.env.FAKE_BYTES;
  });

  function freshLog(): void {
    fs.writeFileSync(log, "");
    process.env.FAKE_LOG = log;
  }

  it("passes -t (voice/video caps) and -fs (output cap) to every conversion", async () => {
    freshLog();
    process.env.FAKE_SLEEP = "0";
    process.env.FAKE_BYTES = "10";
    const tc = new Transcoder({ ffmpegPath: fakeFfmpeg, tmpRoot: dir, maxOutputBytes: 5000, maxVoiceSeconds: 900, maxVideoSeconds: 600 });
    expect(await tc.toOggOpus(Buffer.from("x"), "m4a")).toEqual(Buffer.alloc(10));
    await tc.toH264Mp4(Buffer.from("x"), "mov");
    const starts = fs.readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("start"));
    expect(starts[0]).toMatch(/ -t 900 -fs 5000 \S+out\.ogg$/);
    expect(starts[1]).toMatch(/ -t 600 -fs 5000 \S+out\.mp4$/);
  });

  it("rejects output that reaches the size cap (keeps the original instead)", async () => {
    freshLog();
    process.env.FAKE_SLEEP = "0";
    process.env.FAKE_BYTES = "64";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tc = new Transcoder({ ffmpegPath: fakeFfmpeg, tmpRoot: dir, maxOutputBytes: 64 });
    expect(await tc.toOggOpus(Buffer.from("x"), "m4a")).toBeNull();
    expect(warn.mock.calls.some((c) => String(c[0]).includes("cap"))).toBe(true);
    warn.mockRestore();
  });

  it("runs at most maxConcurrent ffmpeg processes at once; the rest queue", async () => {
    freshLog();
    process.env.FAKE_SLEEP = "0.2";
    process.env.FAKE_BYTES = "10";
    const tc = new Transcoder({ ffmpegPath: fakeFfmpeg, tmpRoot: dir, maxConcurrent: 2 });
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => tc.toOggOpus(Buffer.from("x"), "m4a")));
    expect(results.every((r) => r?.byteLength === 10)).toBe(true);
    let running = 0;
    let peak = 0;
    for (const line of fs.readFileSync(log, "utf8").split("\n")) {
      if (line.startsWith("start")) peak = Math.max(peak, ++running);
      else if (line === "end") running--;
    }
    expect(peak).toBe(2);
  });
});
