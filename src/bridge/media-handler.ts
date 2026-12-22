// Inbound media pipeline: Zalo CDN URL → download → Matrix content repo → Matrix
// media event (m.image / m.video / m.audio voice note / m.file / m.sticker).
// With E2EE on, uploads into encrypted rooms (thumbnails included) are encrypted
// attachments referenced by `file` / `thumbnail_file` (matrix/e2ee/room-media.ts):
// every bridgeInbound* takes the room check as its last argument.
// Phase 1 verified the CDN is public (no session headers), but URLs may expire —
// always download immediately on event receipt.
import { imageSize } from "image-size";
import type { Intent } from "matrix-appservice-bridge";
import { mediaRef, mustEncryptMedia, thumbnailRef, uploadRoomMedia, type RoomEncryptionCheck, type UploadedMedia } from "../matrix/e2ee/room-media.ts";
import { stickerIdentity, ZALO_STICKER_KEY } from "./sticker.ts";
import { extForMime, Transcoder } from "./transcode.ts";
import type { ZaloStickerRef } from "../zalo/types.ts";

export interface InboundPhoto {
  url: string;
  width?: number;
  height?: number;
  caption?: string;
}

export interface MediaResult {
  eventId: string;
}

const FETCH_TIMEOUT_MS = 30_000;
// Media URLs come from message payloads (contact-influenced input) — restrict
// to Zalo CDN hosts over https to close SSRF toward localhost/LAN.
const ALLOWED_HOST_SUFFIXES = [".zdn.vn", ".zadn.vn"];
// Redirects are followed manually so EVERY hop's host is re-validated against the
// allowlist — auto-follow would let a Zalo-controlled shortener bounce the bridge
// onto arbitrary hosts (cloud metadata, localhost).
const MAX_REDIRECT_HOPS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface FetchedMedia {
  buffer: Buffer;
  mimetype: string;
}

/** Media larger than the bridge's mediaMaxBytes — callers post a link instead. */
export class MediaTooLargeError extends Error {
  /** declared size when known up front (bytes) */
  readonly size: number | undefined;

  constructor(maxBytes: number, size?: number) {
    super(`media exceeds size cap (>${maxBytes} bytes)`);
    this.name = "MediaTooLargeError";
    this.size = size;
  }
}

function isAllowedMediaHost(hostname: string): boolean {
  return ALLOWED_HOST_SUFFIXES.some((s) => hostname.endsWith(s));
}

/**
 * Every hop of a media fetch must land on the Zalo CDN allowlist. The first hop
 * keeps the original https-only rule; redirect hops may downgrade to http (still
 * allowlisted hosts) but never to a non-http(s) scheme.
 */
function validateMediaHop(url: URL, isFirstHop: boolean): void {
  const schemeOk = url.protocol === "https:" || (!isFirstHop && url.protocol === "http:");
  if (!schemeOk) throw new Error(`refusing non-http(s) media URL (${url.protocol})`);
  if (!isAllowedMediaHost(url.hostname)) {
    throw new Error(`refusing media host outside Zalo CDN (${url.hostname})`);
  }
}

/** Stream a response body with a hard byte cap — content-length can be spoofed. */
async function collectCapped(body: AsyncIterable<Uint8Array>, maxBytes: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > maxBytes) throw new MediaTooLargeError(maxBytes);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Download Matrix media (mxc://) via the authenticated media endpoint.
 * Beeper serves media behind auth + a redirect to R2; matrix-bot-sdk's
 * downloadContent forwards the Authorization header to R2 and gets a 400.
 * Native fetch strips auth on the cross-origin redirect, so it works.
 * The server name and media id are percent-encoded — a crafted media id must not
 * be able to inject path/query segments into the homeserver URL.
 */
export async function downloadMatrixMedia(
  homeserverUrl: string,
  accessToken: string,
  mxcUrl: string,
  maxBytes: number,
): Promise<FetchedMedia> {
  const match = /^mxc:\/\/([^/]+)\/(.+)$/.exec(mxcUrl);
  if (!match) throw new Error(`bad mxc url: ${mxcUrl}`);
  const [, server, mediaId] = match; // both groups always match when the regex does
  const url = `${homeserverUrl}/_matrix/client/v1/media/download/${encodeURIComponent(server!)}/${encodeURIComponent(mediaId!)}`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`matrix media download failed: HTTP ${response.status}`);
  if (!response.body) throw new Error("matrix media download returned no body");
  return {
    buffer: await collectCapped(response.body as AsyncIterable<Uint8Array>, maxBytes),
    mimetype: response.headers.get("content-type")?.split(";")[0] ?? "application/octet-stream",
  };
}

/** Guarded download: https-only first hop, Zalo CDN hosts on EVERY hop, hard timeout, streamed byte cap. */
export async function fetchMediaCapped(url: string, maxBytes: number): Promise<FetchedMedia> {
  let current = new URL(url);
  validateMediaHop(current, true);

  for (let hop = 0; ; hop++) {
    if (hop > MAX_REDIRECT_HOPS) throw new Error(`too many media redirects (>${MAX_REDIRECT_HOPS})`);
    const response = await fetch(current, { redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      try {
        await response.body?.cancel(); // release the socket; redirect bodies are never read
      } catch {
        // draining the redirect body is best-effort
      }
      if (!location) throw new Error(`media redirect ${response.status} without Location header`);
      const next = new URL(location, current); // relative Locations resolve against the current hop
      validateMediaHop(next, false); // re-validate BEFORE fetching — never touch an unvalidated host
      current = next;
      continue;
    }

    if (!response.ok) throw new Error(`media download failed: HTTP ${response.status}`);
    if (!response.body) throw new Error("media download returned no body");
    return {
      buffer: await collectCapped(response.body as AsyncIterable<Uint8Array>, maxBytes),
      mimetype: response.headers.get("content-type")?.split(";")[0] ?? "application/octet-stream",
    };
  }
}

// Sticker upload cache — the same sticker id is sent many times; upload once per run.
// Bounded because the bridge process runs for months and sticker ids are
// contact-influenced unbounded input: insertion-order eviction past the cap.
// Keyed per sticker AND per room kind: a plain mxc must never be referenced from an
// encrypted room (the repo would hold the plaintext), and an encrypted upload is
// useless as a plain `url`. The encrypted entry keeps the whole EncryptedFile (key
// included) so it can be re-sent to any encrypted room, as mautrix-telegram does
// with its re-upload cache; the sticker art itself is public Zalo content.
const STICKER_CACHE_MAX_ENTRIES = 200;
type StickerUpload = { media: UploadedMedia; mimetype: string; size: number };
const stickerUploadCache = new Map<string, StickerUpload>();

function stickerCacheKey(stickerId: number, encrypted: boolean): string {
  return `${encrypted ? "enc" : "plain"}:${stickerId}`;
}

function rememberSticker(key: string, entry: StickerUpload): void {
  stickerUploadCache.delete(key); // re-insert at newest position on refresh
  stickerUploadCache.set(key, entry);
  while (stickerUploadCache.size > STICKER_CACHE_MAX_ENTRIES) {
    const oldest = stickerUploadCache.keys().next();
    if (oldest.done) break;
    stickerUploadCache.delete(oldest.value);
  }
}

/**
 * Renders a Zalo sticker as a native Matrix m.sticker event. In encrypted rooms it
 * carries `file` instead of `url`, like the stickers mautrix bridges send to Beeper.
 * The Zalo identity rides along under ZALO_STICKER_KEY so the owner sending (or
 * forwarding) this sticker from Beeper re-sends the real Zalo sticker.
 */
export async function bridgeInboundSticker(
  intent: Intent,
  roomId: string,
  sticker: ZaloStickerRef,
  imageUrl: string,
  maxBytes: number,
  extra?: Record<string, unknown>,
  isRoomEncrypted?: RoomEncryptionCheck,
): Promise<MediaResult> {
  const encrypted = await mustEncryptMedia(isRoomEncrypted, intent.matrixClient, roomId);
  const key = stickerCacheKey(sticker.id, encrypted);
  let cached = stickerUploadCache.get(key);
  if (!cached) {
    const { buffer, mimetype } = await fetchMediaCapped(imageUrl, maxBytes);
    const media = await uploadRoomMedia(intent, buffer, { type: mimetype, name: `zalo-sticker-${sticker.id}` }, encrypted);
    cached = { media, mimetype, size: buffer.byteLength };
    rememberSticker(key, cached);
  }
  const { event_id } = await intent.sendEvent(roomId, "m.sticker", {
    body: "sticker",
    ...mediaRef(cached.media),
    info: { mimetype: cached.mimetype, size: cached.size },
    [ZALO_STICKER_KEY]: stickerIdentity(sticker),
    ...extra,
  });
  return { eventId: event_id };
}

export async function bridgeInboundPhoto(
  intent: Intent,
  roomId: string,
  photo: InboundPhoto,
  maxBytes: number,
  extra?: Record<string, unknown>,
  isRoomEncrypted?: RoomEncryptionCheck,
): Promise<MediaResult> {
  const encrypted = await mustEncryptMedia(isRoomEncrypted, intent.matrixClient, roomId);
  const { buffer, mimetype } = await fetchMediaCapped(photo.url, maxBytes);
  const ext = mimetype.split("/")[1]?.split(";")[0] ?? "jpg";
  const media = await uploadRoomMedia(intent, buffer, { type: mimetype, name: `zalo-photo.${ext}` }, encrypted);
  // MSC2530 caption: body = caption, filename = the actual file name (kept distinct)
  const content: Record<string, unknown> = {
    msgtype: "m.image",
    body: photo.caption || `zalo-photo.${ext}`,
    ...mediaRef(media),
    info: {
      mimetype,
      size: buffer.byteLength,
      ...(photo.width ? { w: photo.width } : {}),
      ...(photo.height ? { h: photo.height } : {}),
    },
  };
  if (photo.caption) content.filename = `zalo-photo.${ext}`;
  Object.assign(content, extra);
  const { event_id } = await intent.sendMessage(roomId, content);
  return { eventId: event_id };
}

// ---------------------------------------------------------------------------
// Video, voice notes, files and GIFs (Zalo → Beeper)
// ---------------------------------------------------------------------------

export interface InboundVideo {
  url: string;
  thumbUrl?: string;
  width?: number;
  height?: number;
  durationMs?: number;
  size?: number;
  caption?: string;
}

export interface InboundVoice {
  url: string;
  durationMs?: number;
  size?: number;
}

export interface InboundFile {
  url: string;
  name: string;
  size?: number;
}

export interface InboundGif {
  url: string;
  width?: number;
  height?: number;
  caption?: string;
}

// Thumbnails are small; never let one eat the whole media budget
const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024;

const EXT_MIME: Record<string, string> = {
  pdf: "application/pdf", zip: "application/zip", rar: "application/vnd.rar", "7z": "application/x-7z-compressed",
  txt: "text/plain", csv: "text/csv", json: "application/json",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic",
  mp4: "video/mp4", mov: "video/quicktime", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", wav: "audio/wav",
};

let sharedTranscoder: Transcoder | null = null;
/** Callers normally inject the configured Transcoder; fall back to PATH binaries. */
function transcoderOrDefault(transcoder: Transcoder | undefined): Transcoder {
  if (transcoder) return transcoder;
  sharedTranscoder ??= new Transcoder();
  return sharedTranscoder;
}

/** CDN downloads often come back as application/octet-stream — trust the file extension then. */
function mimeForFile(name: string, served: string): string {
  if (served && served !== "application/octet-stream") return served;
  const ext = /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toLowerCase();
  return (ext && EXT_MIME[ext]) || served || "application/octet-stream";
}

/** Download with the size cap enforced up front when Zalo declared the size. */
async function fetchInbound(url: string, maxBytes: number, declaredSize?: number): Promise<FetchedMedia> {
  if (declaredSize !== undefined && declaredSize > maxBytes) throw new MediaTooLargeError(maxBytes, declaredSize);
  return fetchMediaCapped(url, maxBytes);
}

/**
 * Best-effort: download a thumbnail from the Zalo CDN (or extract a frame) and upload
 * it — encrypted, and referenced as `thumbnail_file`, when the video's room is.
 */
async function uploadVideoThumbnail(
  intent: Intent,
  video: Buffer,
  videoExt: string,
  thumbUrl: string | undefined,
  transcoder: Transcoder,
  encrypted: boolean,
): Promise<Record<string, unknown> | null> {
  let thumb: FetchedMedia | null = null;
  if (thumbUrl) {
    try {
      thumb = await fetchMediaCapped(thumbUrl, THUMBNAIL_MAX_BYTES);
    } catch (err) {
      console.warn("[media] video thumbnail download failed:", (err as Error).message);
    }
  }
  if (!thumb) {
    const frame = await transcoder.extractThumbnail(video, videoExt);
    if (frame) thumb = { buffer: frame, mimetype: "image/jpeg" };
  }
  if (!thumb) return null;
  const info: Record<string, unknown> = { mimetype: thumb.mimetype, size: thumb.buffer.byteLength };
  try {
    const dim = imageSize(thumb.buffer);
    if (dim.width) info.w = dim.width;
    if (dim.height) info.h = dim.height;
  } catch {
    // dimensions optional
  }
  const media = await uploadRoomMedia(intent, thumb.buffer, { type: thumb.mimetype, name: `zalo-video-thumb.${extForMime(thumb.mimetype, "jpg")}` }, encrypted);
  return { ...thumbnailRef(media), thumbnail_info: info };
}

/** Zalo video → m.video with duration/dimensions (payload, else ffprobe) and a thumbnail. */
export async function bridgeInboundVideo(
  intent: Intent,
  roomId: string,
  video: InboundVideo,
  maxBytes: number,
  transcoder?: Transcoder,
  extra?: Record<string, unknown>,
  isRoomEncrypted?: RoomEncryptionCheck,
): Promise<MediaResult> {
  const tc = transcoderOrDefault(transcoder);
  const encrypted = await mustEncryptMedia(isRoomEncrypted, intent.matrixClient, roomId);
  const fetched = await fetchInbound(video.url, maxBytes, video.size);
  const mimetype = fetched.mimetype.startsWith("video/") ? fetched.mimetype : "video/mp4";
  const ext = extForMime(mimetype, "mp4");
  let { width, height, durationMs } = video;
  if (!width || !height || !durationMs) {
    const probe = await tc.probe(fetched.buffer, ext);
    width ||= probe?.width;
    height ||= probe?.height;
    durationMs ||= probe?.durationMs;
  }
  const thumbnail = await uploadVideoThumbnail(intent, fetched.buffer, ext, video.thumbUrl, tc, encrypted).catch((err: Error) => {
    console.warn("[media] video thumbnail failed:", err.message);
    return null;
  });
  const filename = `zalo-video.${ext}`;
  const media = await uploadRoomMedia(intent, fetched.buffer, { type: mimetype, name: filename }, encrypted);
  const content: Record<string, unknown> = {
    msgtype: "m.video",
    body: video.caption || filename,
    ...mediaRef(media),
    info: {
      mimetype,
      size: fetched.buffer.byteLength,
      ...(durationMs ? { duration: Math.round(durationMs) } : {}),
      ...(width ? { w: width } : {}),
      ...(height ? { h: height } : {}),
      ...(thumbnail ?? {}),
    },
  };
  if (video.caption) content.filename = filename; // MSC2530: body is the caption
  Object.assign(content, extra);
  const { event_id } = await intent.sendMessage(roomId, content);
  return { eventId: event_id };
}

/**
 * Zalo voice note (AAC/M4A) → native Beeper voice message: OGG/Opus (what the
 * voice-note player expects) flagged with MSC3245. If ffmpeg is unavailable or
 * fails, the original file is sent with the same flags so it still plays as audio.
 */
export async function bridgeInboundVoice(
  intent: Intent,
  roomId: string,
  voice: InboundVoice,
  maxBytes: number,
  transcoder?: Transcoder,
  extra?: Record<string, unknown>,
  isRoomEncrypted?: RoomEncryptionCheck,
): Promise<MediaResult> {
  const tc = transcoderOrDefault(transcoder);
  const encrypted = await mustEncryptMedia(isRoomEncrypted, intent.matrixClient, roomId);
  const fetched = await fetchInbound(voice.url, maxBytes, voice.size);
  // Zalo voice is AAC; the CDN may not say so
  const srcMime = fetched.mimetype.startsWith("audio/") ? fetched.mimetype : "audio/mp4";
  const srcExt = extForMime(srcMime, "m4a");
  let durationMs = voice.durationMs;
  if (!durationMs) durationMs = (await tc.probe(fetched.buffer, srcExt))?.durationMs;
  // Past the voice cap ffmpeg would silently truncate (-t): keep the whole original instead
  const tooLong = durationMs !== undefined && durationMs > tc.maxVoiceSeconds * 1000;
  const ogg = tooLong ? null : await tc.toOggOpus(fetched.buffer, srcExt);
  const audio = ogg ?? fetched.buffer;
  const mimetype = ogg ? "audio/ogg" : srcMime;
  const filename = `zalo-voice.${ogg ? "ogg" : srcExt}`;
  const media = await uploadRoomMedia(intent, audio, { type: mimetype, name: filename }, encrypted);
  const duration = durationMs ? Math.round(durationMs) : undefined;
  const content: Record<string, unknown> = {
    msgtype: "m.audio",
    // body === filename: a differing body would be an MSC2530 caption, shown under every voice note
    body: filename,
    ...mediaRef(media),
    info: { mimetype, size: audio.byteLength, ...(duration ? { duration } : {}) },
    "org.matrix.msc1767.audio": duration ? { duration } : {},
    "org.matrix.msc3245.voice": {},
    ...extra,
  };
  const { event_id } = await intent.sendMessage(roomId, content);
  return { eventId: event_id };
}

/** Zalo shared file → m.file with the original file name. */
export async function bridgeInboundFile(
  intent: Intent,
  roomId: string,
  file: InboundFile,
  maxBytes: number,
  extra?: Record<string, unknown>,
  isRoomEncrypted?: RoomEncryptionCheck,
): Promise<MediaResult> {
  const encrypted = await mustEncryptMedia(isRoomEncrypted, intent.matrixClient, roomId);
  const fetched = await fetchInbound(file.url, maxBytes, file.size);
  const mimetype = mimeForFile(file.name, fetched.mimetype);
  const media = await uploadRoomMedia(intent, fetched.buffer, { type: mimetype, name: file.name }, encrypted);
  const { event_id } = await intent.sendMessage(roomId, {
    msgtype: "m.file",
    body: file.name,
    filename: file.name,
    ...mediaRef(media),
    info: { mimetype, size: fetched.buffer.byteLength },
    ...extra,
  });
  return { eventId: event_id };
}

/**
 * Zalo GIF → m.image (image/gif). Some GIF sources are served as MP4; those go out
 * as a looping, muted m.video with the fi.mau.* hints Beeper uses to render GIFs.
 */
export async function bridgeInboundGif(
  intent: Intent,
  roomId: string,
  gif: InboundGif,
  maxBytes: number,
  extra?: Record<string, unknown>,
  isRoomEncrypted?: RoomEncryptionCheck,
): Promise<MediaResult> {
  const encrypted = await mustEncryptMedia(isRoomEncrypted, intent.matrixClient, roomId);
  const fetched = await fetchInbound(gif.url, maxBytes);
  const isVideo = fetched.mimetype.startsWith("video/");
  const mimetype = isVideo || fetched.mimetype.startsWith("image/") ? fetched.mimetype : "image/gif";
  const filename = `zalo-gif.${extForMime(mimetype, "gif")}`;
  const media = await uploadRoomMedia(intent, fetched.buffer, { type: mimetype, name: filename }, encrypted);
  const content: Record<string, unknown> = {
    msgtype: isVideo ? "m.video" : "m.image",
    body: gif.caption || filename,
    ...mediaRef(media),
    info: {
      mimetype,
      size: fetched.buffer.byteLength,
      ...(gif.width ? { w: gif.width } : {}),
      ...(gif.height ? { h: gif.height } : {}),
      ...(isVideo ? { "fi.mau.gif": true, "fi.mau.loop": true, "fi.mau.autoplay": true, "fi.mau.hide_controls": true, "fi.mau.no_audio": true } : {}),
    },
  };
  if (gif.caption) content.filename = filename;
  Object.assign(content, extra);
  const { event_id } = await intent.sendMessage(roomId, content);
  return { eventId: event_id };
}

/** "12.3 MB" — for too-large notices. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}
