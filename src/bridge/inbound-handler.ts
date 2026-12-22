// Inbound pipeline: ZaloMessage → dedup → puppet → portal → Matrix event.
// Per-thread promise chains preserve message order (appservice-style concurrency
// would otherwise interleave async sends within one conversation).
import type { Bridge, Intent } from "matrix-appservice-bridge";
import { echoKindForContent, type EchoSuppressor } from "./echo-suppressor.ts";
import {
  bridgeInboundFile,
  bridgeInboundGif,
  bridgeInboundPhoto,
  bridgeInboundSticker,
  bridgeInboundVideo,
  bridgeInboundVoice,
  formatBytes,
  MediaTooLargeError,
} from "./media-handler.ts";
import { buildInboundMentions } from "./mentions.ts";
import { SELF_BRIDGE_MARKER } from "./outbound-handler.ts";
import type { MappingStore } from "./mapping-store.ts";
import type { PortalManager } from "./portal-manager.ts";
import type { PuppetRegistry } from "./puppet-registry.ts";
import type { Transcoder } from "./transcode.ts";
import type { RoomEncryptionCheck } from "../matrix/e2ee/room-media.ts";
import type { ZaloMessage } from "../zalo/types.ts";

export interface InboundHandlerDeps {
  bridge: Bridge;
  store: MappingStore;
  puppets: PuppetRegistry;
  portals: PortalManager;
  echo: EchoSuppressor;
  ownerUserId: string;
  mediaMaxBytes: number;
  resolveGroupName: (threadId: string) => Promise<string | null>;
  resolveStickerUrl: (stickerId: number) => Promise<string | null>;
  /** own Zalo uid, to map a self-mention to the owner MXID (null until logged in) */
  getOwnZaloId: () => string | null;
  /** shared with OutboundHandler: event_ids the bridge posted as the owner
   * (own phone messages) so they are never sent back to Zalo (anti-loop). */
  bridgedEventIds: Set<string>;
  /** ffmpeg wrapper for voice-note conversion (defaults to PATH binaries). */
  transcoder?: Transcoder;
  /** Historical messages (connect replay, history sync): wraps the sending intent so
   * every post keeps the real Zalo timestamp/order (see matrix/historical-send.ts). */
  wrapHistoricalIntent?: (intent: Intent, msg: ZaloMessage) => Intent;
  /** E2EE on: is this portal encrypted? Media uploads there become encrypted
   * attachments (BridgeCrypto.isRoomEncrypted). Unset = E2EE off, plain uploads. */
  isRoomEncrypted?: RoomEncryptionCheck;
}

export class InboundHandler {
  private readonly deps: InboundHandlerDeps;
  private readonly threadQueues = new Map<string, Promise<void>>();

  constructor(deps: InboundHandlerDeps) {
    this.deps = deps;
  }

  /** Entry point — serializes per thread, never throws (errors are logged). */
  handle(msg: ZaloMessage): void {
    void this.enqueue(msg.threadId, () => this.process(msg), `inbound ${msg.msgId}`);
  }

  /**
   * Runs work in a thread's queue, after everything already queued there — a recall
   * must never overtake the message it targets. Resolves when done; never rejects.
   */
  enqueue(threadId: string, work: () => Promise<void>, label = "task"): Promise<void> {
    const prior = this.threadQueues.get(threadId) ?? Promise.resolve();
    const next = prior
      .then(work)
      .catch((err) => console.error(`[bridge] ${label} failed:`, err instanceof Error ? err.message : err))
      .finally(() => {
        if (this.threadQueues.get(threadId) === next) this.threadQueues.delete(threadId);
      });
    this.threadQueues.set(threadId, next);
    return next;
  }

  private async process(msg: ZaloMessage): Promise<void> {
    // Echo of our OWN Beeper-sent message (outbound already recorded its msgId first,
    // so hasMessage is true before the echo path below can run): backfill the quote
    // payload + cliMsgId the send response lacked, so replying to / recalling our own
    // message works. Then drop it (already visible in Beeper).
    if (msg.isSelf && this.deps.store.hasMessage(msg.msgId)) {
      this.deps.store.recordMessage(
        msg.msgId,
        this.deps.store.getPortalByThread(msg.threadId)?.room_id ?? "",
        null,
        "outbound",
        msg.quotable ? JSON.stringify(msg.quotable) : null,
        msg.cliMsgId ?? null,
      );
      return;
    }
    if (this.deps.store.hasMessage(msg.msgId)) return; // duplicate listener event

    // Our own send echoed back by selfListen → already visible in Beeper, don't repost.
    // The echo's own msgId makes the match exact: a phone-typed message with the same
    // short text carries a DIFFERENT msgId and must not be swallowed as an echo.
    // History (sync, reconnect replay) is never an echo of an in-flight send — an old
    // self-sent "ok" or photo must not consume the marker the real echo needs.
    const maybeEcho = msg.isSelf && !msg.historical;
    const isTextEcho = maybeEcho && msg.content.kind === "text" && this.deps.echo.consume(msg.threadId, msg.content.text, msg.msgId);
    // Media echoes (photo/gif, voice, video, file) consume the marker of the matching kind
    const echoKind = maybeEcho ? echoKindForContent(msg.content.kind) : null;
    const isMediaEcho = echoKind !== null && this.deps.echo.consumeMedia(msg.threadId, echoKind, msg.msgId);
    if (isTextEcho || isMediaEcho) {
      // The echo carries the cliMsgId our send response lacked (needed for recall)
      // and a full quotable payload (needed to reply to our own Beeper-sent message)
      this.deps.store.recordMessage(
        msg.msgId,
        this.deps.store.getPortalByThread(msg.threadId)?.room_id ?? "",
        null,
        "outbound",
        msg.quotable ? JSON.stringify(msg.quotable) : null,
        msg.cliMsgId ?? null,
      );
      return;
    }

    const portal = await this.deps.portals.getOrCreatePortal({
      threadId: msg.threadId,
      threadType: msg.threadType,
      senderId: msg.isSelf ? msg.threadId : msg.senderId, // self-DM: portal peer is the thread, not us
      senderName: msg.isSelf ? undefined : msg.senderName,
      resolveGroupName: this.deps.resolveGroupName,
    });

    const liveIntent = msg.isSelf ? this.intentForSelf() : await this.intentForSender(msg, portal.room_id);
    // History keeps its real Zalo time and order (and stays silent) instead of posting
    // as "now": the wrapper re-routes sendMessage/sendEvent, so no case below changes.
    const intent = msg.historical && this.deps.wrapHistoricalIntent ? this.deps.wrapHistoricalIntent(liveIntent, msg) : liveIntent;

    // Extra content fields merged into every post. For our own (double-puppeted)
    // messages this marks them so OutboundHandler never loops them back to Zalo.
    // Zalo quote → Matrix reply: map the quoted msgId to its bridged Matrix event.
    const extra: Record<string, unknown> = {};
    if (msg.isSelf) extra[SELF_BRIDGE_MARKER] = true;
    if (msg.replyToMsgId) {
      const target = this.deps.store.getEventByZaloMsgId(msg.replyToMsgId);
      if (target?.eventId) extra["m.relates_to"] = { "m.in_reply_to": { event_id: target.eventId } };
    }

    let eventId: string | null = null;
    switch (msg.content.kind) {
      case "text": {
        const textContent: Record<string, unknown> = { msgtype: "m.text", body: msg.content.text, ...extra };
        // @mentions → matrix.to pills + m.mentions so Beeper renders and notifies
        if (msg.mentions?.length) {
          const ownId = this.deps.getOwnZaloId();
          const { formattedBody, userIds } = buildInboundMentions(msg.content.text, msg.mentions, (uid) =>
            uid === ownId ? this.deps.ownerUserId : this.deps.puppets.mxidFor(uid),
          );
          textContent.format = "org.matrix.custom.html";
          textContent.formatted_body = formattedBody;
          textContent["m.mentions"] = { user_ids: userIds };
        }
        const r = await intent.sendMessage(portal.room_id, textContent);
        eventId = r.event_id;
        break;
      }
      case "photo": {
        try {
          const r = await bridgeInboundPhoto(intent, portal.room_id, msg.content, this.deps.mediaMaxBytes, extra, this.deps.isRoomEncrypted);
          eventId = r.eventId;
        } catch (err) {
          const r = await intent.sendMessage(portal.room_id, {
            msgtype: "m.notice",
            body: `[Zalo photo could not be bridged: ${(err as Error).message}]`,
            ...extra,
          });
          eventId = r.event_id;
        }
        break;
      }
      case "sticker": {
        try {
          const url = await this.deps.resolveStickerUrl(msg.content.id);
          if (!url) throw new Error("sticker image unavailable");
          const r = await bridgeInboundSticker(intent, portal.room_id, msg.content.id, url, this.deps.mediaMaxBytes, extra, this.deps.isRoomEncrypted);
          eventId = r.eventId;
        } catch {
          const r = await intent.sendMessage(portal.room_id, { msgtype: "m.notice", body: "[Zalo sticker]", ...extra });
          eventId = r.event_id;
        }
        break;
      }
      case "video": {
        try {
          const r = await bridgeInboundVideo(intent, portal.room_id, msg.content, this.deps.mediaMaxBytes, this.deps.transcoder, extra, this.deps.isRoomEncrypted);
          eventId = r.eventId;
        } catch (err) {
          eventId = await this.postMediaFallback(intent, portal.room_id, "video", msg.content.url, err, extra);
        }
        break;
      }
      case "voice": {
        try {
          const r = await bridgeInboundVoice(intent, portal.room_id, msg.content, this.deps.mediaMaxBytes, this.deps.transcoder, extra, this.deps.isRoomEncrypted);
          eventId = r.eventId;
        } catch (err) {
          eventId = await this.postMediaFallback(intent, portal.room_id, "voice message", msg.content.url, err, extra);
        }
        break;
      }
      case "file": {
        try {
          const r = await bridgeInboundFile(intent, portal.room_id, msg.content, this.deps.mediaMaxBytes, extra, this.deps.isRoomEncrypted);
          eventId = r.eventId;
        } catch (err) {
          eventId = await this.postMediaFallback(intent, portal.room_id, `file "${msg.content.name}"`, msg.content.url, err, extra);
        }
        break;
      }
      case "gif": {
        try {
          const r = await bridgeInboundGif(intent, portal.room_id, msg.content, this.deps.mediaMaxBytes, extra, this.deps.isRoomEncrypted);
          eventId = r.eventId;
        } catch (err) {
          eventId = await this.postMediaFallback(intent, portal.room_id, "GIF", msg.content.url, err, extra);
        }
        break;
      }
      case "link": {
        const { url, title } = msg.content;
        const body = title && !title.includes(url) ? `${title}\n${url}` : url;
        const r = await intent.sendMessage(portal.room_id, { msgtype: "m.text", body, ...extra });
        eventId = r.event_id;
        break;
      }
      case "contact": {
        const { name, phone } = msg.content;
        const who = [name, phone].filter(Boolean).join(" · ");
        const r = await intent.sendMessage(portal.room_id, {
          msgtype: "m.text",
          body: who ? `[Zalo contact card] ${who}` : "[Zalo contact card]",
          ...extra,
        });
        eventId = r.event_id;
        break;
      }
      case "location": {
        const { latitude, longitude, title, description } = msg.content;
        const geoUri = `geo:${latitude},${longitude}`;
        const label = [title, description].filter(Boolean).join(" — ") || "Location";
        const body = `${label}\nhttps://maps.google.com/?q=${latitude},${longitude}`;
        const r = await intent.sendMessage(portal.room_id, {
          msgtype: "m.location",
          body,
          geo_uri: geoUri,
          "org.matrix.msc3488.location": { uri: geoUri, ...(title ? { description: title } : {}) },
          "org.matrix.msc1767.text": body,
          ...extra,
        });
        eventId = r.event_id;
        break;
      }
      case "unsupported": {
        const r = await intent.sendMessage(portal.room_id, {
          msgtype: "m.notice",
          body: `[Zalo message type not supported by bridge: ${msg.content.msgType}]`,
          ...extra,
        });
        eventId = r.event_id;
        break;
      }
    }
    // Own phone messages are posted as the owner and will round-trip back to the
    // appservice; mark the event so OutboundHandler never re-sends it to Zalo.
    if (msg.isSelf && eventId) this.deps.bridgedEventIds.add(eventId);
    this.deps.store.recordMessage(
      msg.msgId,
      portal.room_id,
      eventId,
      msg.isSelf ? "outbound" : "inbound",
      msg.quotable ? JSON.stringify(msg.quotable) : null,
      msg.cliMsgId ?? null,
      msg.senderId,
      msg.rawMsgType ?? null,
    );
  }

  /**
   * Media that can't be re-hosted still reaches Beeper as a link to the Zalo CDN
   * copy: too big for mediaMaxBytes → a plain message with the link; any other
   * failure → a notice with the reason (CDN links can expire, so best-effort).
   */
  private async postMediaFallback(
    intent: Pick<Intent, "sendMessage">,
    roomId: string,
    what: string,
    url: string,
    err: unknown,
    extra: Record<string, unknown>,
  ): Promise<string> {
    if (err instanceof MediaTooLargeError) {
      const size = err.size ? ` (${formatBytes(err.size)})` : "";
      const r = await intent.sendMessage(roomId, {
        msgtype: "m.text",
        body: `[Zalo ${what} too large to bridge${size}]\n${url}`,
        ...extra,
      });
      return r.event_id;
    }
    const r = await intent.sendMessage(roomId, {
      msgtype: "m.notice",
      body: `[Zalo ${what} could not be bridged: ${(err as Error)?.message ?? String(err)}]\n${url}`,
      ...extra,
    });
    return r.event_id;
  }

  private async intentForSender(msg: ZaloMessage, roomId: string) {
    const intent = await this.deps.puppets.ensurePuppet(msg.senderId, msg.senderName);
    if (msg.threadType === "group") {
      await this.deps.portals.ensureGhostInRoom(msg.senderId, roomId, msg.senderName);
    }
    return intent;
  }

  /**
   * Own messages sent from the phone: double-puppet as the owner so they appear
   * in Beeper on the right-hand side. The owner is a real account OUTSIDE the
   * appservice namespace, so we must NOT call ensureRegistered (that 403s / tries
   * to register an existing external user). hungryserv lets the as_token act as
   * the owner directly (verified: whoami?user_id=owner → 200), so we just use the
   * intent and let the first real send confirm/deny capability.
   */
  private intentForSelf() {
    const intent = this.deps.bridge.getIntent(this.deps.ownerUserId);
    // Owner is a real account outside the @sh-zalo_* namespace: registering it
    // returns M_EXCLUSIVE (not swallowed for non-bot users) and disables the whole
    // path. Mark it pre-registered so ensureRegistered no-ops; the as_token can
    // still impersonate the owner to send (hungryserv single-tenant).
    (intent as unknown as { opts: { registered: boolean } }).opts.registered = true;
    return intent;
  }
}
