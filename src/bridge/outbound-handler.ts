// Outbound pipeline: owner's Matrix events in a portal room → Zalo thread.
// Handles text (+reply quote, +edit), images, stickers, voice notes, videos,
// files, reactions, and recalls. Work runs on a per-portal FIFO queue: handle() returns
// as soon as the event is queued, so a slow media send (transcode + upload, up to
// minutes) neither holds the appservice transaction ack — stalling every portal —
// nor lets the owner's next message overtake it within the same conversation.
// Guards against two echo loops:
//   1. bridge-posted events (own phone messages double-puppeted as owner) — skipped via event_id
//   2. selfListen re-delivery of what we just sent — registered with EchoSuppressor
import { imageSize } from "image-size";
import type { Bridge, WeakEvent } from "matrix-appservice-bridge";
import type { EchoMediaKind, EchoSuppressor } from "./echo-suppressor.ts";
import { downloadMatrixMedia } from "./media-handler.ts";
import { decryptAttachment, mediaSource, type EncryptedFile } from "../matrix/e2ee/attachments.ts";
import { mentionsFromUserIds, parseOutboundMentions } from "./mentions.ts";
import { isAnimatedWebp, webpFirstFrame } from "./sticker.ts";
import { resolveOutboundSticker, type ImportedStickerLookup } from "./sticker-packs.ts";
import type { MappingStore, PortalRow } from "./mapping-store.ts";
import { extForMime, isZaloPlayableMp4, Transcoder } from "./transcode.ts";
import { ZCA_UPLOAD_CALLBACK_TTL_MS, ZaloUploadTimeoutError } from "../zalo/errors.ts";
import type { ZaloClient } from "../zalo/zalo-client.ts";
import type { ZaloStickerRef } from "../zalo/types.ts";

/** Removes the Matrix rich-reply fallback ("> <@user> quoted text" lines + blank line). */
export function stripReplyFallback(body: string): string {
  return body.replace(/^(?:>.*\n)+\n?/, "");
}

/**
 * Content marker on messages the bridge double-puppets as the owner (mirroring
 * the owner's own Zalo-app messages into Beeper). The homeserver echoes these
 * events back to the appservice, and the echo can beat the send-response's
 * event_id — so id-based guards race. The marker travels IN the content, so
 * OutboundHandler can drop it deterministically and never loop it back to Zalo.
 */
export const SELF_BRIDGE_MARKER = "com.zalo-bridge.self";

const MIME_EXT: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/apng": "png",
  // Not photos to zca-js: these must keep their real extension so they go out as files
  "image/heic": "heic", "image/heif": "heif", "image/avif": "avif", "image/bmp": "bmp", "image/tiff": "tiff",
  "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm",
  "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/aac": "aac", "audio/wav": "wav",
  "application/pdf": "pdf", "application/zip": "zip", "text/plain": "txt", "text/csv": "csv", "application/json": "json",
  "application/msword": "doc", "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt", "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
};

// zca-js sendMessage routing, by extension: these upload as photos (gif via its
// own gif path) and echo back as chat.photo/chat.gif; everything else is a file.
const ZALO_IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "webp", "gif"]);
// zca-js only attaches a caption to a single jpg/jpeg/png/webp (case-sensitive
// check, "canBeDesc"); for anything else it posts the caption as a separate text
// message first — which then echoes back as text.
const ZALO_DESC_EXTS = new Set(["jpg", "jpeg", "png", "webp"]);
const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024;
const THUMBNAIL_EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/** Matrix media content fields the outbound media path reads. */
interface MatrixMediaContent {
  body?: string;
  filename?: string;
  info?: {
    mimetype?: string;
    duration?: number;
    w?: number;
    h?: number;
    thumbnail_url?: string;
    /** encrypted rooms: the thumbnail as an EncryptedFile instead of thumbnail_url */
    thumbnail_file?: EncryptedFile;
    thumbnail_info?: { mimetype?: string };
  };
  "org.matrix.msc3245.voice"?: unknown;
}

/** Arms echo markers at real send time; `captionEchoesAsText` = caption arrives as its own text echo. */
type EchoArmer = (kind: EchoMediaKind, captionEchoesAsText: boolean) => () => void;

/**
 * `filename` with its extension lower-cased when zca-js would upload it as a photo
 * (jpg/jpeg/png/webp/gif), else null. zca-js lower-cases the extension for the
 * upload but compares it case-sensitively for its gif and caption paths, so
 * "IMG.GIF" would otherwise leave as a file while we expect an image echo.
 */
export function zaloPhotoFilename(filename: `${string}.${string}`): `${string}.${string}` | null {
  const dot = filename.lastIndexOf(".");
  const ext = filename.slice(dot + 1).toLowerCase();
  return ZALO_IMAGE_EXTS.has(ext) ? (`${filename.slice(0, dot)}.${ext}` as `${string}.${string}`) : null;
}

/** m.image, and m.sticker (a non-Zalo sticker goes to Zalo as a photo). */
function isImageMsgtype(msgtype: string): boolean {
  return msgtype === "m.image" || msgtype === "m.sticker";
}

/** Build a `name.ext` filename — zca-js routes attachments by extension. */
export function buildFilename(msgtype: string, nameHint: string | undefined, mimetype: string): `${string}.${string}` {
  const base = (nameHint || msgtype.replace("m.", "")).replace(/[^a-zA-Z0-9._-]/g, "_");
  if (/\.[a-zA-Z0-9]{2,4}$/.test(base)) return base as `${string}.${string}`; // hint already has an extension
  const ext = MIME_EXT[mimetype.split(";")[0]!] ?? (isImageMsgtype(msgtype) ? "jpg" : "bin");
  return `${base}.${ext}` as `${string}.${string}`;
}

export interface OutboundHandlerDeps {
  bridge: Bridge;
  store: MappingStore;
  zalo: ZaloClient;
  echo: EchoSuppressor;
  ownerUserId: string;
  mediaMaxBytes: number;
  homeserverUrl: string;
  matrixToken: string;
  /** event_ids the bridge must never send outbound: its own double-puppet posts
   * (shared with InboundHandler) + events already handled here (retry idempotency). */
  bridgedEventIds: Set<string>;
  /** Ghost MXID prefix derived from the registration (see deriveGhostPrefix). */
  ghostPrefix: string;
  /** ffmpeg wrapper for voice/video conversion (defaults to PATH binaries). */
  transcoder?: Transcoder;
  /** Stickers from imported Zalo packs (sticker-packs.ts), so they go out natively. */
  importedStickers?: ImportedStickerLookup;
}

export class OutboundHandler {
  private readonly deps: OutboundHandlerDeps;
  private readonly transcoder: Transcoder;
  /** room_id → tail of that portal's send chain (FIFO; a failure never breaks it). */
  private readonly portalQueues = new Map<string, Promise<void>>();

  constructor(deps: OutboundHandlerDeps) {
    this.deps = deps;
    this.transcoder = deps.transcoder ?? new Transcoder();
  }

  /**
   * Returns true when the event belonged to a portal room (handled or intentionally
   * ignored). Resolves once the event is QUEUED — the Zalo send itself runs on the
   * portal's queue (see whenIdle).
   */
  async handle(event: WeakEvent): Promise<boolean> {
    if (!event.room_id) return false;
    const portal = this.deps.store.getPortalByRoom(event.room_id);
    if (!portal) return false;
    if (!this.admit(event)) return true;
    // Reactions/redactions queue too: one aimed at a video still uploading must wait
    // until that video has a Zalo msgId to target.
    this.enqueue(portal.room_id, `${event.type} ${event.event_id ?? ""}`, () => this.dispatch(event, portal));
    return true;
  }

  /** Resolves once every portal queue has drained (tests; graceful shutdown). */
  async whenIdle(): Promise<void> {
    while (this.portalQueues.size) await Promise.all([...this.portalQueues.values()]);
  }

  private enqueue(roomId: string, label: string, work: () => Promise<unknown>): void {
    const prior = this.portalQueues.get(roomId) ?? Promise.resolve();
    const next = prior
      .then(work)
      .then(
        () => undefined,
        (err: unknown) => console.error(`[outbound] ${label} failed:`, err instanceof Error ? err.message : err),
      )
      .finally(() => {
        if (this.portalQueues.get(roomId) === next) this.portalQueues.delete(roomId);
      });
    this.portalQueues.set(roomId, next);
  }

  /**
   * Synchronous gate, run BEFORE queueing so a transaction retry of an event still
   * waiting in the queue is recognised as a duplicate. False = drop the event.
   */
  private admit(event: WeakEvent): boolean {
    // Reactions and redactions are owner-only signals checked by their handlers
    if (event.type === "m.reaction" || event.type === "m.room.redaction") return true;
    // Stickers are their own event type but get exactly the message guards below
    if (event.type !== "m.room.message" && event.type !== "m.sticker") return false;

    // Deterministic anti-loop: the bridge marks messages it double-puppets as the
    // owner (mirroring the owner's Zalo-app messages). Never send those back to Zalo.
    if ((event.content as Record<string, unknown>)?.[SELF_BRIDGE_MARKER]) return false;

    // Only the owner's own messages bridge outbound; skip bridge-posted echoes
    if (event.sender !== this.deps.ownerUserId) return false;
    // Idempotency + anti-loop: skip our own double-puppet posts (phone messages the
    // bridge mirrored into Beeper) and any transaction retry of an event handled here.
    // In-memory + synchronous, so it wins races the DB-backed hasEventId check can lose.
    if (event.event_id) {
      if (this.deps.bridgedEventIds.has(event.event_id)) return false;
      this.deps.bridgedEventIds.add(event.event_id);
      if (this.deps.bridgedEventIds.size > 5000) {
        for (const id of this.deps.bridgedEventIds) {
          this.deps.bridgedEventIds.delete(id);
          if (this.deps.bridgedEventIds.size <= 4000) break;
        }
      }
    }
    return !(event.event_id && this.deps.store.hasEventId(event.event_id));
  }

  private async dispatch(event: WeakEvent, portal: PortalRow): Promise<void> {
    if (event.type === "m.reaction") await this.handleReaction(event, portal);
    else if (event.type === "m.room.redaction") await this.handleRedaction(event, portal);
    else if (event.type === "m.sticker") await this.handleSticker(event, portal);
    else await this.handleMessage(event, portal);
  }

  /**
   * m.sticker → Zalo. A sticker the bridge brought in from Zalo carries its Zalo
   * identity (ZALO_STICKER_KEY), and one picked from an imported Zalo pack carries it
   * in its info or maps back by mxc (resolveOutboundSticker): both go out as the real
   * Zalo sticker. Any other sticker (Beeper, Messenger, Telegram) goes out as a photo,
   * via the media path: same download, decryption in encrypted rooms, echo markers and
   * msgId records. A sticker sent as a reply goes without the quote (sendSticker takes none).
   */
  private async handleSticker(event: WeakEvent, portal: PortalRow): Promise<void> {
    const content = (event.content ?? {}) as Record<string, unknown>;
    const source = mediaSource(content);
    const native = resolveOutboundSticker(content, this.deps.importedStickers);
    if (native) {
      const error = await this.sendNativeSticker(event, portal, native);
      if (!error) return;
      if (!source) {
        await this.notice(portal.room_id, `⚠ Failed to send sticker to Zalo: ${error.message}`);
        return;
      }
      console.warn(`[outbound] native Zalo sticker ${native.id} failed (${error.message}) — sending its image instead`);
    }
    if (!source) {
      await this.notice(portal.room_id, "[bridge] this sticker has no image to send to Zalo");
      return;
    }
    // Neither caption nor file name: a sticker's body is its description ("😀", "sticker")
    const media: MatrixMediaContent = { info: (content as MatrixMediaContent).info };
    const mimetype = media.info?.mimetype ?? "";
    // Video stickers (Telegram webm) take the video path; Lottie/JSON etc. go as a file
    const msgtype = mimetype.startsWith("video/") ? "m.video" : mimetype && !mimetype.startsWith("image/") ? "m.file" : "m.sticker";
    await this.handleMedia(event, portal, msgtype, source, msgtype === "m.sticker" ? media : { ...media, body: "sticker" });
  }

  /** zca-js sendSticker; returns the error instead of throwing so the caller can fall back. */
  private async sendNativeSticker(event: WeakEvent, portal: PortalRow, sticker: ZaloStickerRef): Promise<Error | null> {
    const armed: number[] = [];
    try {
      const msgId = await this.deps.zalo.sendSticker(portal.thread_id, portal.thread_type, sticker, () => {
        armed.push(this.deps.echo.expectMedia(portal.thread_id, "sticker"));
      });
      // The msgId → event mapping makes reactions, recall and replies work on it
      if (msgId) this.deps.store.recordMessage(msgId, portal.room_id, event.event_id ?? null, "outbound");
      else if (event.event_id) this.deps.store.markOutboundHandled(event.event_id, portal.room_id);
      for (const token of armed) this.deps.echo.settleMedia(portal.thread_id, "sticker", token, msgId ? [msgId] : []);
      return null;
    } catch (err) {
      for (const token of armed) this.deps.echo.cancelMedia(portal.thread_id, "sticker", token);
      return err instanceof Error ? err : new Error(String(err));
    }
  }

  private async handleMessage(event: WeakEvent, portal: PortalRow): Promise<void> {
    const roomId = portal.room_id;
    const content = event.content as {
      msgtype?: string;
      body?: string;
      formatted_body?: string;
      "m.mentions"?: { user_ids?: string[] };
      "m.new_content"?: { body?: string; formatted_body?: string; "m.mentions"?: { user_ids?: string[] } };
      "m.relates_to"?: { rel_type?: string; event_id?: string; "m.in_reply_to"?: { event_id?: string } };
    };

    // Media: plain `url`, or in encrypted rooms an EncryptedFile under `file` whose
    // download is ciphertext and must be decrypted before it goes anywhere near Zalo
    if (content.msgtype === "m.image" || content.msgtype === "m.video" || content.msgtype === "m.file" || content.msgtype === "m.audio") {
      const source = mediaSource(content as Record<string, unknown>);
      if (source) {
        // A GIF (fi.mau.gif) can arrive as m.video still in image/gif form: the image path
        // posts it as a native animated Zalo GIF, where the video path would make an MP4 clip
        const mime = (content as MatrixMediaContent).info?.mimetype?.split(";")[0]?.trim().toLowerCase();
        const msgtype = content.msgtype === "m.video" && mime === "image/gif" ? "m.image" : content.msgtype;
        await this.handleMedia(event, portal, msgtype, source, content as MatrixMediaContent);
        return;
      }
    }
    if (content.msgtype !== "m.text" || !content.body) {
      await this.notice(roomId, "[bridge] this message type is not supported outbound yet");
      return;
    }

    let body = content.body;
    let quote;

    const isEdit = content["m.relates_to"]?.rel_type === "m.replace";
    // Matrix edits: Zalo has no edit API — send the corrected text as a fresh message
    if (isEdit) {
      body = content["m.new_content"]?.body ?? body.replace(/^\* /, "");
    }

    // Matrix replies: resolve the quoted Zalo message and strip the "> ..." fallback lines
    const repliedEventId = content["m.relates_to"]?.["m.in_reply_to"]?.event_id;
    if (repliedEventId) {
      body = stripReplyFallback(body);
      const quoteJson = this.deps.store.getQuoteJsonByEventId(repliedEventId);
      if (quoteJson) {
        try {
          quote = JSON.parse(quoteJson);
        } catch {
          quote = undefined;
        }
      }
    }

    // @mentions → Zalo mentions on the FINAL body. Beeper sends m.mentions.user_ids
    // without a formatted_body pill, so that's the primary source; pills are a fallback.
    const userIds = (isEdit ? content["m.new_content"]?.["m.mentions"] : content["m.mentions"])?.user_ids ?? [];
    const uidFromMxid = (mxid: string): string | null => {
      if (mxid === this.deps.ownerUserId) return this.deps.zalo.ownId;
      const m = new RegExp(`^@${this.deps.ghostPrefix}(.+):`).exec(mxid);
      return m ? m[1]! : null;
    };
    let mentions = mentionsFromUserIds(body, userIds, (mxid) => {
      const uid = uidFromMxid(mxid);
      if (!uid) return null;
      const name = mxid === this.deps.ownerUserId ? null : this.deps.store.getPuppetDisplayName(uid);
      return name ? { uid, name } : null;
    });
    if (mentions.length === 0) {
      const formattedBody = isEdit ? content["m.new_content"]?.formatted_body : content.formatted_body;
      mentions = parseOutboundMentions(body, formattedBody, uidFromMxid);
    }

    try {
      // expect() runs via onBeforeSend AFTER the rate-limit wait — the suppression
      // TTL must start at real send time or bursts outlive it (duplicate echoes)
      let result;
      try {
        result = await this.deps.zalo.sendText(
          portal.thread_id,
          portal.thread_type,
          body,
          quote,
          () => this.deps.echo.expect(portal.thread_id, body),
          mentions,
        );
      } catch (quoteErr) {
        if (!quote) throw quoteErr;
        // A stale/incompatible quote payload can be rejected — degrade to a plain send
        console.warn("[outbound] quoted send failed, retrying without quote:", (quoteErr as Error).message);
        result = await this.deps.zalo.sendText(
          portal.thread_id,
          portal.thread_type,
          body,
          undefined,
          () => this.deps.echo.expect(portal.thread_id, body),
          mentions,
        );
      }
      if (result.msgId) this.deps.store.recordMessage(result.msgId, roomId, event.event_id ?? null, "outbound");
      else if (event.event_id) this.deps.store.markOutboundHandled(event.event_id, roomId);
    } catch (err) {
      this.deps.echo.cancel(portal.thread_id, body);
      await this.notice(roomId, `⚠ Failed to deliver to Zalo: ${(err as Error).message}`);
    }
  }

  private async handleMedia(
    event: WeakEvent,
    portal: PortalRow,
    msgtype: string,
    source: { mxc: string; file?: EncryptedFile },
    content: MatrixMediaContent,
  ): Promise<void> {
    if (event.sender !== this.deps.ownerUserId) return;
    if (event.event_id && this.deps.store.hasEventId(event.event_id)) return;
    // MSC2530 caption: only when `filename` is present and body differs from it.
    // Without `filename`, body IS the file name — sending it as a caption would post
    // a stray "report.pdf" text before every file from older clients.
    const caption = msgtype !== "m.sticker" && content.filename && content.body && content.body !== content.filename ? content.body : "";
    // Echo markers arm at REAL send time — the zalo client invokes onBeforeSend
    // after its rate-limit wait, immediately before the send. Arming before the
    // wait (the queue can hold a send for many seconds) would let the suppression
    // window expire before the selfListen echo arrives, and the account's own send
    // would come back as a duplicate. Tracked so a failed send disarms exactly what
    // was armed, and a successful one narrows its marker to the real msgIds.
    const armedMedia: Array<{ kind: EchoMediaKind; token: number }> = [];
    let captionArmed = false;
    const armer: EchoArmer = (kind, captionEchoesAsText) => () => {
      armedMedia.push({ kind, token: this.deps.echo.expectMedia(portal.thread_id, kind) });
      if (caption && captionEchoesAsText) {
        this.deps.echo.expect(portal.thread_id, caption);
        captionArmed = true;
      }
    };
    try {
      // Authenticated-media download via fetch (bot-sdk's downloadContent 400s on Beeper's R2 redirect)
      const downloaded = await downloadMatrixMedia(this.deps.homeserverUrl, this.deps.matrixToken, source.mxc, this.deps.mediaMaxBytes);
      // Encrypted attachment: the hash is verified before decrypting, and a mismatch
      // throws (→ failure notice) — ciphertext is never forwarded to Zalo.
      let data = source.file ? decryptAttachment(downloaded.buffer, source.file) : downloaded.buffer;
      // The real type travels in the event; an encrypted download is application/octet-stream
      const mimetype = content.info?.mimetype ?? downloaded.mimetype;
      if (msgtype === "m.sticker" && isAnimatedWebp(data)) {
        // Zalo's photo path isn't known to take animated WebP (and ffmpeg can't
        // decode it to make a GIF): send the first frame as a still sticker image
        const still = webpFirstFrame(data);
        if (still) data = still;
        else console.warn("[outbound] animated WebP sticker could not be parsed — sending it as-is");
      }
      // m.image names itself from `filename` only — its body is usually a caption or a generic label
      const nameHint = isImageMsgtype(msgtype) ? content.filename : (content.filename ?? (caption ? undefined : content.body));
      const filename = buildFilename(msgtype, nameHint, mimetype);
      let msgIds: string[];
      // Only formats zca-js really uploads as a photo take the photo path; HEIC/BMP/
      // AVIF etc. would be uploaded — and echoed back — as files, dodging the image marker.
      // A GIF sticker stays animated: zca-js sends .gif through its own gif path.
      const photoName = isImageMsgtype(msgtype) ? zaloPhotoFilename(filename) : null;
      if (photoName) {
        let width = 0;
        let height = 0;
        try {
          const dim = imageSize(data);
          width = dim.width ?? 0;
          height = dim.height ?? 0;
        } catch {
          // dimensions optional
        }
        msgIds = await this.deps.zalo.sendImage(portal.thread_id, portal.thread_type, data, photoName, width, height, caption, armer("image", true));
      } else if (isImageMsgtype(msgtype)) {
        msgIds = await this.sendAsFile(portal, data, filename, caption, armer);
      } else if (msgtype === "m.audio" && content["org.matrix.msc3245.voice"] !== undefined) {
        msgIds = await this.sendVoiceNote(portal, data, mimetype, filename, armer, content.info?.duration);
      } else if (msgtype === "m.video") {
        msgIds = await this.sendNativeVideo(portal, data, mimetype, filename, caption, content, armer);
      } else {
        // m.file and non-voice m.audio
        msgIds = await this.sendAsFile(portal, data, filename, caption, armer);
      }
      // Record msgIds for echo dedup; first carries the Matrix event_id so redacting recalls it on Zalo
      msgIds.forEach((msgId, i) => this.deps.store.recordMessage(msgId, portal.room_id, i === 0 ? (event.event_id ?? null) : null, "outbound"));
      if (msgIds.length === 0 && event.event_id) this.deps.store.markOutboundHandled(event.event_id, portal.room_id);
      for (const m of armedMedia) this.deps.echo.settleMedia(portal.thread_id, m.kind, m.token, msgIds);
    } catch (err) {
      const what = msgtype.replace("m.", "");
      if (err instanceof ZaloUploadTimeoutError) {
        // Timeout ≠ failure: zca-js can't be cancelled and still posts the attachment
        // if Zalo's file_done arrives late (its callback lives 5 min). Keep absorbing
        // that echo instead of letting it land as a duplicate.
        for (const m of armedMedia) this.deps.echo.extendMedia(portal.thread_id, m.kind, m.token, ZCA_UPLOAD_CALLBACK_TTL_MS);
        await this.notice(
          portal.room_id,
          `⚠ Zalo has not confirmed the ${what} upload yet — it may still arrive within 5 minutes. Check Zalo before resending: ${err.message}`,
        );
        return;
      }
      // A send that failed after the markers armed: disarm the media marker so a real
      // phone-sent file isn't swallowed. The caption marker is deliberately left to
      // expire on its own (3s): zca-js posts a file's caption BEFORE uploading the
      // file, so the caption may well have been delivered and its echo still due.
      for (const m of armedMedia) this.deps.echo.cancelMedia(portal.thread_id, m.kind, m.token);
      const captionNote = captionArmed ? " (the caption may already have been delivered)" : "";
      await this.notice(portal.room_id, `⚠ Failed to send ${what} to Zalo${captionNote}: ${(err as Error).message}`);
    }
  }

  /** Plain file attachment via zca-js sendMessage (also the fallback for voice/video). */
  private sendAsFile(portal: PortalRow, data: Buffer, filename: `${string}.${string}`, caption: string, armer: EchoArmer): Promise<string[]> {
    // An image extension makes zca-js upload it as a photo; normalise its case so
    // zca-js's case-sensitive gif/caption checks agree with the marker kind we arm
    const photoName = zaloPhotoFilename(filename);
    const name = photoName ?? filename;
    const ext = name.slice(name.lastIndexOf(".") + 1);
    const kind: EchoMediaKind = photoName ? "image" : "file";
    return this.deps.zalo.sendFile(portal.thread_id, portal.thread_type, data, name, caption, armer(kind, !ZALO_DESC_EXTS.has(ext)));
  }

  /**
   * Beeper voice message (usually OGG/Opus) → native Zalo voice note, which must be
   * AAC/M4A. Without a working ffmpeg, AAC input is sent as-is; anything else still
   * reaches Zalo, as a plain audio file.
   */
  private async sendVoiceNote(
    portal: PortalRow,
    data: Buffer,
    mimetype: string,
    filename: `${string}.${string}`,
    armer: EchoArmer,
    durationMs: number | undefined,
  ): Promise<string[]> {
    // Past the voice cap ffmpeg would truncate (-t): send the whole thing as a file instead
    const tooLong = durationMs !== undefined && durationMs > this.transcoder.maxVoiceSeconds * 1000;
    const m4a = tooLong ? null : await this.transcoder.toM4aAac(data, extForMime(mimetype, "ogg"));
    if (m4a) return this.deps.zalo.sendVoice(portal.thread_id, portal.thread_type, m4a, "voice.m4a", armer("voice", false));
    const srcExt = extForMime(mimetype, "");
    if (!tooLong && (srcExt === "m4a" || srcExt === "aac")) {
      return this.deps.zalo.sendVoice(portal.thread_id, portal.thread_type, data, `voice.${srcExt}`, armer("voice", false));
    }
    console.warn(`[outbound] voice note (${mimetype}) could not be converted to AAC — sending as an audio file`);
    return this.sendAsFile(portal, data, filename, "", armer);
  }

  /**
   * Beeper video → native, inline-playable Zalo video (sendVideo). Zalo only plays
   * H.264/AAC MP4, so anything else is transcoded first; the thumbnail is the Matrix
   * one when usable, else a frame extracted with ffmpeg. When either step is
   * impossible (no ffmpeg) the video still goes out as a downloadable file.
   */
  private async sendNativeVideo(
    portal: PortalRow,
    data: Buffer,
    mimetype: string,
    filename: `${string}.${string}`,
    caption: string,
    content: MatrixMediaContent,
    armer: EchoArmer,
  ): Promise<string[]> {
    const inExt = extForMime(mimetype, "mp4");
    const probe = await this.transcoder.probe(data, inExt);
    // No ffprobe: trust the declared type (Beeper clients send phone MP4s as video/mp4)
    const playable = probe ? isZaloPlayableMp4(probe) : mimetype === "video/mp4";
    let video = data;
    if (!playable) {
      // Past the video cap ffmpeg would truncate (-t) — and burn minutes of CPU first
      const durationMs = probe?.durationMs ?? content.info?.duration;
      const tooLong = durationMs !== undefined && durationMs > this.transcoder.maxVideoSeconds * 1000;
      const mp4 = tooLong ? null : await this.transcoder.toH264Mp4(data, inExt);
      if (!mp4) {
        console.warn(`[outbound] video (${mimetype}) could not be converted to H.264 MP4 — sending as a file`);
        return this.sendAsFile(portal, data, filename, caption, armer);
      }
      video = mp4;
    }
    const thumb = await this.videoThumbnail(content, video);
    const base = filename.slice(0, filename.lastIndexOf(".")) || "video";
    if (!thumb) {
      console.warn("[outbound] no video thumbnail available (no Matrix thumbnail, ffmpeg unavailable) — sending as a file");
      return this.sendAsFile(portal, video, `${base}.mp4`, caption, armer);
    }
    return this.deps.zalo.sendVideo(
      portal.thread_id,
      portal.thread_type,
      {
        video,
        filename: `${base}.mp4`,
        thumbnail: thumb.buffer,
        thumbnailFilename: `thumb.${thumb.ext}`,
        thumbnailWidth: thumb.width,
        thumbnailHeight: thumb.height,
        durationMs: content.info?.duration ?? probe?.durationMs ?? 0,
        width: content.info?.w ?? probe?.width ?? 0,
        height: content.info?.h ?? probe?.height ?? 0,
        caption,
      },
      // the caption rides inside the video message (sendVideo title) — no text echo
      armer("video", false),
    );
  }

  /** Matrix thumbnail when it's a jpg/png/webp Zalo can take, else an ffmpeg frame; null if neither works. */
  private async videoThumbnail(
    content: MatrixMediaContent,
    video: Buffer,
  ): Promise<{ buffer: Buffer; ext: string; width: number; height: number } | null> {
    let buffer: Buffer | null = null;
    let ext = "jpg";
    const thumbSource = mediaSource({ url: content.info?.thumbnail_url, file: content.info?.thumbnail_file });
    if (thumbSource) {
      try {
        const dl = await downloadMatrixMedia(this.deps.homeserverUrl, this.deps.matrixToken, thumbSource.mxc, THUMBNAIL_MAX_BYTES);
        const thumbExt = THUMBNAIL_EXT[content.info?.thumbnail_info?.mimetype ?? dl.mimetype];
        if (thumbExt) {
          // thumbnail_file: decrypt (hash-checked); a bad one falls back to an ffmpeg frame below
          buffer = thumbSource.file ? decryptAttachment(dl.buffer, thumbSource.file) : dl.buffer;
          ext = thumbExt;
        }
      } catch (err) {
        console.warn("[outbound] Matrix video thumbnail unusable (download or decryption failed):", (err as Error).message);
      }
    }
    if (!buffer) {
      buffer = await this.transcoder.extractThumbnail(video, "mp4");
      ext = "jpg";
    }
    if (!buffer) return null;
    let width = 0;
    let height = 0;
    try {
      const dim = imageSize(buffer);
      width = dim.width ?? 0;
      height = dim.height ?? 0;
    } catch {
      // dimensions optional
    }
    return { buffer, ext, width, height };
  }

  private async handleReaction(event: WeakEvent, portal: PortalRow): Promise<boolean> {
    if (event.sender !== this.deps.ownerUserId) return true;
    const relates = (event.content as { "m.relates_to"?: { event_id?: string; key?: string } })["m.relates_to"];
    if (!relates?.event_id || !relates.key) return true;
    const target = this.deps.store.getZaloTargetByEventId(relates.event_id);
    if (!target) return true;
    try {
      // Zalo accepts cliMsgId 0 when unknown (verified live against the undo/react endpoints)
      await this.deps.zalo.react(portal.thread_id, portal.thread_type, target.zaloMsgId, target.cliMsgId ?? "0", relates.key);
    } catch (err) {
      console.warn("outbound reaction failed:", (err as Error).message);
    }
    return true;
  }

  private async handleRedaction(event: WeakEvent, portal: PortalRow): Promise<boolean> {
    if (event.sender !== this.deps.ownerUserId) return true;
    const redacts = (event as { redacts?: string }).redacts ?? (event.content as { redacts?: string }).redacts;
    if (!redacts) return true;
    const target = this.deps.store.getZaloTargetByEventId(redacts);
    if (!target) return true; // not a bridged message
    // Zalo can only recall the account's OWN messages (same rule as the app)
    if (target.direction !== "outbound") {
      await this.notice(portal.room_id, "[bridge] Zalo only allows recalling your own messages");
      return true;
    }
    try {
      // cliMsgId 0 is accepted by Zalo's undo endpoint (verified live: status 0)
      await this.deps.zalo.recall(portal.thread_id, portal.thread_type, target.zaloMsgId, target.cliMsgId ?? "0");
      // Persist only now: Zalo's echo of this recall is then ignored, and a crash before
      // this line leaves it unmarked so the redelivered redaction retries the recall
      this.deps.store.markRecalled(target.zaloMsgId);
    } catch (err) {
      await this.notice(portal.room_id, `⚠ Zalo recall failed: ${(err as Error).message}`);
    }
    return true;
  }

  private async notice(roomId: string, body: string): Promise<void> {
    // Best-effort: the bot isn't a member of DM portals (created by the ghost), so
    // a notice there fails to join — never let that bubble up as a handler error
    await this.deps.bridge
      .getIntent()
      .sendMessage(roomId, { msgtype: "m.notice", body })
      .catch((err: Error) => console.warn(`notice to ${roomId} failed:`, err.message));
  }
}
