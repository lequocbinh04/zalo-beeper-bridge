// Suppresses the selfListen echo of messages the bridge just sent to Zalo.
//
// When the owner types in Beeper → we send to Zalo → zca-js selfListen delivers
// that same message back with isSelf=true. Without suppression it would be
// re-posted into the portal as a duplicate. msgId from the send response can lag
// the echo, so when the msgId is known we match on it EXACTLY; only markers armed
// without a msgId fall back to a (threadId, content) match. That fallback window
// is kept very short: a phone-typed message with the same short text ("ok") as a
// recent Beeper send must not be swallowed for long.
import type { ZaloContent } from "../zalo/types.ts";

const TTL_MS = 3_000;
// Media markers arm right before the send call, but sendImage/sendFile upload
// INSIDE that call (zca-js sendMessage uploads, then waits for Zalo's websocket
// "file_done" before posting) — a multi-MB upload easily outlives 3s. So media
// markers stay blind for the whole in-flight window and are narrowed to the exact
// msgIds (settleMedia) or removed (cancelMedia) the moment the send settles.
// Must exceed ZaloClient's upload timeout so a slow-but-successful send can't dupe.
export const MEDIA_INFLIGHT_TTL_MS = 200_000;

/** What an outbound media send comes back as through selfListen. */
export type EchoMediaKind = "image" | "voice" | "video" | "file" | "sticker";

interface PendingEcho {
  text: string;
  /** Zalo msgId of the send we're guarding — exact-match key when known. */
  msgId: string | null;
  expiresAt: number;
}

export interface EchoExpectOpts {
  /** msgId returned by the send, when already known at arm time. */
  msgId?: string;
  /** Override the default suppression window (ms). */
  ttlMs?: number;
}

interface PendingMedia {
  /** Identifies this marker so settle/cancel touch exactly the send that armed it. */
  token: number;
  /** Exact-match keys; empty = blind (absorbs any echo of this kind while fresh). */
  msgIds: string[];
  expiresAt: number;
}

export class EchoSuppressor {
  private readonly pending = new Map<string, PendingEcho[]>();
  // Outbound media has neither a pre-send msgId nor a known CDN url, so guard by a
  // per-(kind, thread) "media just sent" window: mediaKey(kind, threadId) → markers.
  // Kinds are kept apart so a Beeper-sent voice note can't swallow a phone photo.
  private readonly pendingMedia = new Map<string, PendingMedia[]>();
  private nextToken = 1;

  /** Arm BEFORE sending media (we don't yet know its msgId or CDN url). Returns a
   * token for settleMedia/cancelMedia. */
  expectMedia(threadId: string, kind: EchoMediaKind, opts?: EchoExpectOpts): number {
    const key = mediaKey(kind, threadId);
    const now = Date.now();
    const list = (this.pendingMedia.get(key) ?? []).filter((e) => e.expiresAt > now);
    const token = this.nextToken++;
    list.push({ token, msgIds: opts?.msgId ? [opts.msgId] : [], expiresAt: now + (opts?.ttlMs ?? MEDIA_INFLIGHT_TTL_MS) });
    this.pendingMedia.set(key, list);
    return token;
  }

  /** True (consuming one marker) when a self media message of this kind is our own
   * echo. Prefers exact msgId equality; a blind marker absorbs any echo of the
   * kind while it is still fresh. */
  consumeMedia(threadId: string, kind: EchoMediaKind, msgId?: string): boolean {
    const key = mediaKey(kind, threadId);
    const list = this.pendingMedia.get(key);
    if (!list) return false;
    const now = Date.now();
    let idx = -1;
    if (msgId) {
      idx = list.findIndex((e) => e.expiresAt > now && e.msgIds.includes(msgId));
      if (idx === -1) idx = list.findIndex((e) => e.expiresAt > now && e.msgIds.length === 0);
    } else {
      idx = list.findIndex((e) => e.expiresAt > now);
    }
    const fresh = list.filter((e) => e.expiresAt > now && e !== list[idx]);
    if (fresh.length) this.pendingMedia.set(key, fresh);
    else this.pendingMedia.delete(key);
    return idx !== -1;
  }

  /**
   * The send armed with `token` succeeded: stop absorbing arbitrary echoes. With
   * msgIds the marker narrows to exactly those (a phone-sent file in the same
   * thread is no longer at risk); without, it stays blind only for the short
   * post-send window the echo normally lands in. No-op if already consumed.
   */
  settleMedia(threadId: string, kind: EchoMediaKind, token: number, msgIds: string[]): void {
    const marker = this.pendingMedia.get(mediaKey(kind, threadId))?.find((e) => e.token === token);
    if (!marker) return;
    if (msgIds.length) marker.msgIds = [...msgIds];
    marker.expiresAt = Math.min(marker.expiresAt, Date.now() + TTL_MS);
  }

  /**
   * The send armed with `token` timed out but may still be delivered late (zca-js
   * can't be cancelled): keep the marker blind for `ttlMs` more so that late echo
   * is absorbed instead of posting as a duplicate. No-op if already consumed.
   */
  extendMedia(threadId: string, kind: EchoMediaKind, token: number, ttlMs: number): void {
    const marker = this.pendingMedia.get(mediaKey(kind, threadId))?.find((e) => e.token === token);
    if (!marker) return;
    marker.expiresAt = Math.max(marker.expiresAt, Date.now() + ttlMs);
  }

  /** Removes a pending media marker — call when a send FAILED so a real phone-sent
   * file isn't wrongly swallowed. Without a token the oldest marker is dropped. */
  cancelMedia(threadId: string, kind: EchoMediaKind, token?: number): void {
    const key = mediaKey(kind, threadId);
    const list = this.pendingMedia.get(key);
    if (!list) return;
    const idx = token === undefined ? 0 : list.findIndex((e) => e.token === token);
    if (idx !== -1) list.splice(idx, 1); // markers expire in arm order; oldest first
    if (!list.length) this.pendingMedia.delete(key);
  }

  /** Arm BEFORE sending an image — short fixed window (see expectMedia for sends
   * that upload inside the call). */
  expectImage(threadId: string, opts?: EchoExpectOpts): void {
    this.expectMedia(threadId, "image", { msgId: opts?.msgId, ttlMs: opts?.ttlMs ?? TTL_MS });
  }

  /** True (consuming one marker) when a self photo in this thread is our own echo. */
  consumeImage(threadId: string, msgId?: string): boolean {
    return this.consumeMedia(threadId, "image", msgId);
  }

  /** Removes the oldest pending image marker (failed image send). */
  cancelImage(threadId: string): void {
    this.cancelMedia(threadId, "image");
  }

  /** Call right before sending to Zalo. Pass the send's msgId when known so the
   * echo can be matched exactly instead of by text. */
  expect(threadId: string, text: string, opts?: EchoExpectOpts): void {
    const list = (this.pending.get(threadId) ?? []).filter((e) => e.expiresAt > Date.now());
    list.push({ text, msgId: opts?.msgId ?? null, expiresAt: Date.now() + (opts?.ttlMs ?? TTL_MS) });
    this.pending.set(threadId, list);
  }

  /** Removes one pending entry — call when a send FAILED so a real phone-typed
   * message with identical text isn't wrongly swallowed. */
  cancel(threadId: string, text: string): void {
    const list = this.pending.get(threadId);
    if (!list) return;
    const idx = list.findIndex((e) => e.text === text);
    if (idx !== -1) list.splice(idx, 1);
    if (!list.length) this.pending.delete(threadId);
  }

  /** Returns true (and consumes the entry) when this self-message is our own echo.
   * Exact msgId equality wins when both sides know one (a different msgId means a
   * different message — never swallowed); otherwise fall back to (threadId, text)
   * while the marker is still fresh. */
  consume(threadId: string, text: string, msgId?: string): boolean {
    const list = this.pending.get(threadId);
    if (!list) return false;
    const now = Date.now();
    const idx = list.findIndex((e) => e.expiresAt > now && this.matches(e, text, msgId));
    // Drop expired entries opportunistically
    const fresh = list.filter((e) => e.expiresAt > now && e !== list[idx]);
    if (fresh.length) this.pending.set(threadId, fresh);
    else this.pending.delete(threadId);
    return idx !== -1;
  }

  /** Exact msgId match when both sides carry one; text match otherwise. */
  private matches(entry: PendingEcho, text: string, msgId?: string): boolean {
    if (entry.msgId && msgId) return entry.msgId === msgId;
    return entry.text === text;
  }
}

function mediaKey(kind: EchoMediaKind, threadId: string): string {
  return `${kind}\u0000${threadId}`;
}

/**
 * Which outbound media marker an inbound self message would consume. A Beeper GIF
 * goes out through the image path but Zalo files it as chat.gif, so gif ↔ image.
 */
export function echoKindForContent(kind: ZaloContent["kind"]): EchoMediaKind | null {
  switch (kind) {
    case "photo":
    case "gif":
      return "image";
    case "voice":
      return "voice";
    case "video":
      return "video";
    case "file":
      return "file";
    case "sticker": // a native Zalo sticker sent from Beeper (sendSticker)
      return "sticker";
    default:
      return null;
  }
}
