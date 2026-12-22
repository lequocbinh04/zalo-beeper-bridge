// Outbound pipeline: owner's Matrix events in a portal room → Zalo thread.
// Handles text (+reply quote, +edit), images, voice notes, videos, files,
// reactions, and recalls.
// Guards against two echo loops:
//   1. bridge-posted events (own phone messages double-puppeted as owner) — skipped via event_id
//   2. selfListen re-delivery of what we just sent — registered with EchoSuppressor
import { imageSize } from "image-size";
import type { Bridge, WeakEvent } from "matrix-appservice-bridge";
import type { EchoMediaKind, EchoSuppressor } from "./echo-suppressor.ts";
import { downloadMatrixMedia } from "./media-handler.ts";
import { decryptAttachment, mediaSource, type EncryptedFile } from "../matrix/e2ee/attachments.ts";
import { mentionsFromUserIds, parseOutboundMentions } from "./mentions.ts";
import type { MappingStore, PortalRow } from "./mapping-store.ts";
import { extForMime, isZaloPlayableMp4, Transcoder } from "./transcode.ts";
import type { ZaloClient } from "../zalo/zalo-client.ts";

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
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp",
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

/** Build a `name.ext` filename — zca-js routes attachments by extension. */
export function buildFilename(msgtype: string, nameHint: string | undefined, mimetype: string): `${string}.${string}` {
  const base = (nameHint || msgtype.replace("m.", "")).replace(/[^a-zA-Z0-9._-]/g, "_");
  if (/\.[a-zA-Z0-9]{2,4}$/.test(base)) return base as `${string}.${string}`; // hint already has an extension
  const ext = MIME_EXT[mimetype.split(";")[0]!] ?? (msgtype === "m.image" ? "jpg" : "bin");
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
}

export class OutboundHandler {
  private readonly deps: OutboundHandlerDeps;
  private readonly transcoder: Transcoder;

  constructor(deps: OutboundHandlerDeps) {
    this.deps = deps;
    this.transcoder = deps.transcoder ?? new Transcoder();
  }

  /** Returns true when the event belonged to a portal room (handled or intentionally ignored). */
  async handle(event: WeakEvent): Promise<boolean> {
    if (!event.room_id) return false;
    const portal = this.deps.store.getPortalByRoom(event.room_id);
    if (!portal) return false;

    // Reactions and redactions are owner-only signals against a bridged message
    if (event.type === "m.reaction") return this.handleReaction(event, portal);
    if (event.type === "m.room.redaction") return this.handleRedaction(event, portal);
    if (event.type !== "m.room.message") return true;

    // Deterministic anti-loop: the bridge marks messages it double-puppets as the
    // owner (mirroring the owner's Zalo-app messages). Never send those back to Zalo.
    if ((event.content as Record<string, unknown>)?.[SELF_BRIDGE_MARKER]) return true;

    // Only the owner's own messages bridge outbound; skip bridge-posted echoes
    if (event.sender !== this.deps.ownerUserId) return true;
    // Idempotency + anti-loop: skip our own double-puppet posts (phone messages the
    // bridge mirrored into Beeper) and any transaction retry of an event handled here.
    // In-memory + synchronous, so it wins races the DB-backed hasEventId check can lose.
    if (event.event_id) {
      if (this.deps.bridgedEventIds.has(event.event_id)) return true;
      this.deps.bridgedEventIds.add(event.event_id);
      if (this.deps.bridgedEventIds.size > 5000) {
        for (const id of this.deps.bridgedEventIds) {
          this.deps.bridgedEventIds.delete(id);
          if (this.deps.bridgedEventIds.size <= 4000) break;
        }
      }
    }
    if (event.event_id && this.deps.store.hasEventId(event.event_id)) return true;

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
        await this.handleMedia(event, portal, content.msgtype, source, content as MatrixMediaContent);
        return true;
      }
    }
    if (content.msgtype !== "m.text" || !content.body) {
      await this.notice(event.room_id, "[bridge] this message type is not supported outbound yet");
      return true;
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
      if (result.msgId) this.deps.store.recordMessage(result.msgId, event.room_id, event.event_id ?? null, "outbound");
      else if (event.event_id) this.deps.store.markOutboundHandled(event.event_id, event.room_id);
    } catch (err) {
      this.deps.echo.cancel(portal.thread_id, body);
      await this.notice(event.room_id, `⚠ Failed to deliver to Zalo: ${(err as Error).message}`);
    }
    return true;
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
    const caption = content.filename && content.body && content.body !== content.filename ? content.body : "";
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
      const data = source.file ? decryptAttachment(downloaded.buffer, source.file) : downloaded.buffer;
      // The real type travels in the event; an encrypted download is application/octet-stream
      const mimetype = content.info?.mimetype ?? downloaded.mimetype;
      // m.image keeps the strict filename (a body like "IMG.HEIC" must not reroute a photo as a file)
      const nameHint = msgtype === "m.image" ? content.filename : (content.filename ?? (caption ? undefined : content.body));
      const filename = buildFilename(msgtype, nameHint, mimetype);
      let msgIds: string[];
      if (msgtype === "m.image") {
        let width = 0;
        let height = 0;
        try {
          const dim = imageSize(data);
          width = dim.width ?? 0;
          height = dim.height ?? 0;
        } catch {
          // dimensions optional
        }
        msgIds = await this.deps.zalo.sendImage(portal.thread_id, portal.thread_type, data, filename, width, height, caption, armer("image", true));
      } else if (msgtype === "m.audio" && content["org.matrix.msc3245.voice"] !== undefined) {
        msgIds = await this.sendVoiceNote(portal, data, mimetype, filename, armer);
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
      // If the send failed after the markers armed, disarm them so a real
      // phone-sent message isn't swallowed by the suppressor
      for (const m of armedMedia) this.deps.echo.cancelMedia(portal.thread_id, m.kind, m.token);
      if (captionArmed) this.deps.echo.cancel(portal.thread_id, caption);
      await this.notice(event.room_id!, `⚠ Failed to send ${msgtype.replace("m.", "")} to Zalo: ${(err as Error).message}`);
    }
  }

  /** Plain file attachment via zca-js sendMessage (also the fallback for voice/video). */
  private sendAsFile(portal: PortalRow, data: Buffer, filename: `${string}.${string}`, caption: string, armer: EchoArmer): Promise<string[]> {
    const ext = filename.slice(filename.lastIndexOf(".") + 1);
    const kind: EchoMediaKind = ZALO_IMAGE_EXTS.has(ext.toLowerCase()) ? "image" : "file";
    return this.deps.zalo.sendFile(portal.thread_id, portal.thread_type, data, filename, caption, armer(kind, !ZALO_DESC_EXTS.has(ext)));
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
  ): Promise<string[]> {
    const m4a = await this.transcoder.toM4aAac(data, extForMime(mimetype, "ogg"));
    if (m4a) return this.deps.zalo.sendVoice(portal.thread_id, portal.thread_type, m4a, "voice.m4a", armer("voice", false));
    const srcExt = extForMime(mimetype, "");
    if (srcExt === "m4a" || srcExt === "aac") {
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
      const mp4 = await this.transcoder.toH264Mp4(data, inExt);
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
