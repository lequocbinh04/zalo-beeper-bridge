// ffmpeg/ffprobe helper for the media pipelines. Zalo and Beeper disagree on
// formats: Zalo voice notes are AAC/M4A while Beeper's voice player expects
// OGG/Opus (and vice versa outbound), and Zalo only plays H.264/AAC MP4 video.
//
// Every operation is best-effort: a missing binary, a timeout or a codec error
// resolves to null so callers can fall back to the original file instead of
// dropping the message. Work happens in a private temp dir (ffmpeg needs seekable
// files for MP4 in/out) that is always removed afterwards.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface TranscoderOptions {
  ffmpegPath?: string;
  ffprobePath?: string;
  /** Hard cap per ffmpeg/ffprobe run; the process is SIGKILLed past it. */
  timeoutMs?: number;
  /** Parent dir for per-run scratch dirs (default os.tmpdir()); tests isolate it. */
  tmpRoot?: string;
}

export interface MediaProbe {
  durationMs?: number;
  width?: number;
  height?: number;
  videoCodec?: string;
  audioCodec?: string;
  /** ffprobe format_name, e.g. "mov,mp4,m4a,3gp,3g2,mj2" */
  formatName?: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;
// ffprobe JSON for a single file is a few KB; the cap only guards against a
// pathological container listing thousands of streams.
const PROBE_MAX_BUFFER = 4 * 1024 * 1024;

const MIME_EXT: Record<string, string> = {
  "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "video/3gpp": "3gp", "video/x-matroska": "mkv",
  "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/m4a": "m4a", "audio/aac": "aac", "audio/mpeg": "mp3", "audio/ogg": "ogg",
  "audio/opus": "opus", "audio/webm": "webm", "audio/amr": "amr", "audio/wav": "wav", "audio/x-wav": "wav",
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp",
};

/** File extension for a mimetype (ffmpeg temp names, upload names); "bin" lets ffmpeg sniff. */
export function extForMime(mimetype: string, fallback = "bin"): string {
  return MIME_EXT[mimetype.split(";")[0]!.trim().toLowerCase()] ?? fallback;
}

interface ExecError extends Error {
  code?: string | number;
  killed?: boolean;
  stderr?: string;
}

/** Sanitizes an extension hint: it becomes part of a temp file name. */
function safeExt(ext: string): string {
  const clean = ext.replace(/^\./, "").toLowerCase();
  return /^[a-z0-9]{1,5}$/.test(clean) ? clean : "bin";
}

function positiveInt(value: unknown): number | undefined {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}

export class Transcoder {
  private readonly ffmpegPath: string;
  private readonly ffprobePath: string;
  private readonly timeoutMs: number;
  private readonly tmpRoot: string;
  // Missing-binary warnings are logged once per binary — a bridge without ffmpeg
  // would otherwise warn on every voice note for months.
  private readonly warnedMissing = new Set<string>();

  constructor(opts: TranscoderOptions = {}) {
    this.ffmpegPath = opts.ffmpegPath || "ffmpeg";
    this.ffprobePath = opts.ffprobePath || "ffprobe";
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.tmpRoot = opts.tmpRoot ?? os.tmpdir();
  }

  /** Duration/dimensions/codecs of a media buffer, or null when ffprobe is unavailable or fails. */
  async probe(input: Buffer, ext: string): Promise<MediaProbe | null> {
    return this.withTempDir(async (dir) => {
      const inPath = path.join(dir, `in.${safeExt(ext)}`);
      await fs.writeFile(inPath, input);
      const stdout = await this.run(this.ffprobePath, [
        "-v", "error",
        "-print_format", "json",
        "-show_format",
        "-show_streams",
        inPath,
      ]);
      if (stdout === null) return null;
      return parseProbe(stdout);
    });
  }

  /** Zalo voice (AAC/M4A) → OGG/Opus mono, the format Beeper's voice-note player expects. */
  async toOggOpus(input: Buffer, ext: string): Promise<Buffer | null> {
    return this.convert(input, ext, "ogg", ["-vn", "-c:a", "libopus", "-b:a", "32k", "-ac", "1", "-ar", "48000", "-application", "voip"]);
  }

  /** Beeper voice (usually OGG/Opus) → AAC in an M4A container, what Zalo's sendVoice plays. */
  async toM4aAac(input: Buffer, ext: string): Promise<Buffer | null> {
    return this.convert(input, ext, "m4a", ["-vn", "-c:a", "aac", "-b:a", "64k", "-ac", "1", "-ar", "44100", "-movflags", "+faststart"]);
  }

  /** Any video → H.264/AAC MP4 (yuv420p, even dimensions, faststart) — the only video Zalo plays inline. */
  async toH264Mp4(input: Buffer, ext: string): Promise<Buffer | null> {
    return this.convert(input, ext, "mp4", [
      "-c:v", "libx264",
      "-preset", "veryfast",
      "-crf", "23",
      "-pix_fmt", "yuv420p",
      // libx264 + yuv420p reject odd dimensions
      "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
      "-c:a", "aac",
      "-b:a", "128k",
      "-movflags", "+faststart",
    ]);
  }

  /** A representative JPEG frame (max 720px wide) for a video thumbnail. */
  async extractThumbnail(input: Buffer, ext: string): Promise<Buffer | null> {
    // `thumbnail` picks the most representative of the first frames, avoiding the
    // black first frame many phone videos start with.
    return this.convert(input, ext, "jpg", ["-vf", "thumbnail,scale='min(720,iw)':-2", "-frames:v", "1", "-q:v", "3"]);
  }

  private async convert(input: Buffer, inExt: string, outExt: string, args: string[]): Promise<Buffer | null> {
    return this.withTempDir(async (dir) => {
      const inPath = path.join(dir, `in.${safeExt(inExt)}`);
      const outPath = path.join(dir, `out.${outExt}`);
      await fs.writeFile(inPath, input);
      const ok = await this.run(this.ffmpegPath, ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", inPath, ...args, outPath]);
      if (ok === null) return null;
      const out = await fs.readFile(outPath).catch(() => null);
      // ffmpeg can exit 0 yet write nothing (e.g. no decodable stream)
      return out && out.byteLength > 0 ? out : null;
    });
  }

  /** Runs a binary without a shell; resolves stdout, or null on any failure (logged). */
  private run(bin: string, args: string[]): Promise<string | null> {
    return new Promise((resolve) => {
      execFile(
        bin,
        args,
        { timeout: this.timeoutMs, killSignal: "SIGKILL", maxBuffer: PROBE_MAX_BUFFER, windowsHide: true },
        (err, stdout) => {
          if (!err) {
            resolve(stdout);
            return;
          }
          const e = err as ExecError;
          if (e.code === "ENOENT") {
            if (!this.warnedMissing.has(bin)) {
              this.warnedMissing.add(bin);
              console.warn(`[transcode] ${bin} not found — media is bridged without conversion (set media.ffmpegPath/ffprobePath)`);
            }
          } else if (e.killed) {
            console.warn(`[transcode] ${path.basename(bin)} timed out after ${this.timeoutMs}ms`);
          } else {
            console.warn(`[transcode] ${path.basename(bin)} failed:`, (e.stderr || e.message).toString().trim().slice(0, 500));
          }
          resolve(null);
        },
      );
    });
  }

  private async withTempDir<T>(fn: (dir: string) => Promise<T | null>): Promise<T | null> {
    let dir: string | null = null;
    try {
      dir = await fs.mkdtemp(path.join(this.tmpRoot, "zalo-bridge-media-"));
      return await fn(dir);
    } catch (err) {
      console.warn("[transcode] temp file handling failed:", (err as Error).message);
      return null;
    } finally {
      if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/** Extracts the fields the bridge needs from `ffprobe -print_format json` output. */
export function parseProbe(json: string): MediaProbe | null {
  let parsed: { format?: { duration?: string; format_name?: string }; streams?: Array<Record<string, unknown>> };
  try {
    parsed = JSON.parse(json) as typeof parsed;
  } catch {
    return null;
  }
  const streams = parsed.streams ?? [];
  // Cover art in audio files shows up as a video stream flagged attached_pic
  const video = streams.find(
    (s) => s.codec_type === "video" && (s.disposition as { attached_pic?: number } | undefined)?.attached_pic !== 1,
  );
  const audio = streams.find((s) => s.codec_type === "audio");
  const seconds = Number(parsed.format?.duration ?? video?.duration ?? audio?.duration);
  return {
    durationMs: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : undefined,
    width: positiveInt(video?.width),
    height: positiveInt(video?.height),
    videoCodec: typeof video?.codec_name === "string" ? video.codec_name : undefined,
    audioCodec: typeof audio?.codec_name === "string" ? audio.codec_name : undefined,
    formatName: parsed.format?.format_name,
  };
}

/** True when Zalo can play the file inline as-is: MP4 container, H.264 video, AAC or no audio. */
export function isZaloPlayableMp4(probe: MediaProbe): boolean {
  const isMp4 = (probe.formatName ?? "").split(",").includes("mp4");
  return isMp4 && probe.videoCodec === "h264" && (!probe.audioCodec || probe.audioCodec === "aac");
}
