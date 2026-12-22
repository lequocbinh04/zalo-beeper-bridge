// Historical sends: a backfilled Zalo message keeps its REAL timestamp and its place
// in the timeline instead of landing as a brand-new "now" message.
//
// Two mechanisms, both checked against mautrix-go (the stack Beeper's own bridges use):
//
//  1. Beeper batch send — hungryserv advertises `com.beeper.batch_sending` in the
//     unstable_features of /_matrix/client/versions (versions.go BeeperFeatureBatchSending;
//     bridgev2/matrix/connector.go gates Capabilities.BatchSending on it).
//       POST /_matrix/client/unstable/com.beeper.backfill/rooms/{roomId}/batch_send
//       {forward, forward_if_no_messages, send_notification, mark_read_by?,
//        events: [{type, sender, origin_server_ts, event_id, room_id, content}]} → {event_ids}
//     (client.go BeeperBatchSend, requests.go ReqBeeperBatchSend, responses.go
//     RespBeeperBatchSend). It is sent as the appservice bot, carrying each event's
//     real sender. forward=false inserts the batch BEFORE the room's oldest message;
//     forward=true appends. bridgev2/portalbackfill.go sendBatch gives every event a
//     deterministic event_id and stores those ids without reading the response, so
//     hungryserv honours client-chosen ids. We do the same, and still prefer the
//     response ids when present.
//
//  2. Timestamp massaging — on any homeserver, an appservice token may set
//       PUT /_matrix/client/v3/rooms/{roomId}/send/{type}/{txnId}?ts=<ms>   (+ user_id)
//     (client.go SendMessageEvent → ReqSendEvent.Timestamp; bridgev2 sendLegacyBackfill
//     uses it when batch sending is unavailable). It keeps origin_server_ts but always
//     appends, and it cannot suppress notifications.
//
// Notifications follow mautrix-go sendBatch (`SendNotification: !markRead && forceForward`):
// an appended (forward) message notifies — e.g. a friend's message missed while the
// bridge was down for a deploy — unless it is "read": the owner's own message, part of
// a quiet backfill (the `sync` command), or older than the unread threshold
// (mautrix isPastUnreadThreshold). Read messages set mark_read_by=owner; on the ?ts=
// path (which cannot suppress a push) the owner sends a read receipt instead, like
// mautrix sendLegacyBackfill's double-puppet MarkRead. Backward inserts never notify.
//
// E2EE: both are raw requests, so they bypass the MatrixClient.sendEvent choke point
// (e2ee/outgoing.ts) and must encrypt themselves. In an encrypted room the content is
// megolm-encrypted by the bot device first and goes out as m.room.encrypted, exactly
// like mautrix-go: bridgev2/matrix/connector.go BatchSend runs Crypto.Encrypt on every
// batch event (type → m.room.encrypted, sender/timestamp untouched) and
// ASIntent.SendMessage encrypts before the ?ts= send. If encryption fails the send
// fails: history is never written to an encrypted room in plaintext.
import { createHash } from "node:crypto";
import type { Intent } from "matrix-appservice-bridge";
import type { OutgoingEncryptor, RoomClient } from "./e2ee/outgoing.ts";

export const BATCH_SENDING_FEATURE = "com.beeper.batch_sending";

/** Minimal bot-sdk MatrixClient surface: doRequest adds user_id itself when the client impersonates a ghost/owner. */
export interface RawMatrixClient {
  doRequest(method: string, endpoint: string, qs?: Record<string, unknown> | null, body?: unknown): Promise<unknown>;
}

export interface HistoricalMessageRef {
  msgId: string;
  /** real Zalo send time, epoch millis */
  timestamp: number;
  /** the account's own message — already read, never notifies */
  isSelf?: boolean;
  /** quoted message (reply link to a not-yet-sent message of the same backfill) */
  replyToMsgId?: string;
}

export interface HistoricalSenderDeps {
  /** Non-impersonating appservice bot client: /versions and batch_send are made as the bot. */
  botClient: () => RawMatrixClient;
  /** Oldest point of the room's bridged timeline (null = nothing bridged there yet). */
  getOldestBridgedTs: (roomId: string) => number | null;
  /** Persist a backfilled message's real Zalo time (feeds getOldestBridgedTs). */
  recordZaloTs: (msgId: string, zaloTs: number) => void;
  /** Server part of deterministic event ids (mautrix uses the network's hostname). */
  eventIdServer?: string;
  /** E2EE on (BridgeCrypto): encrypts history for encrypted rooms; returns null for
   * plaintext rooms and throws when the room's state is unknown (fail closed). */
  encryptor?: OutgoingEncryptor;
  /** Owner MXID: mark_read_by for history that counts as read. */
  ownerUserId?: string;
  /** Owner (double-puppet) client: read receipts for read history on the ?ts= path. */
  ownerClient?: () => RawMatrixClient;
  /** History older than this counts as read (no push). 0 = never by age. Default 24h. */
  unreadThresholdMs?: number;
  /** Waits between /versions retries while the answer is unknown (tests shorten it). */
  probeBackoffMs?: readonly number[];
  debugLog?: (message: string, ...args: unknown[]) => void;
}

/** Transient /versions failures are retried with backoff (holding history ~15s) before any downgrade. */
const PROBE_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000] as const;
/** Still unknown after the backoff: ts sends, but re-probe this soon rather than minutes later. */
const UNKNOWN_RECHECK_MS = 30_000;
const DEFAULT_UNREAD_THRESHOLD_MS = 24 * 3600_000;
/** Bound on the dispatched-history registry (msgId → quiet), oldest evicted. */
const PENDING_LIMIT = 5_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * mautrix-go GenerateDeterministicEventID: `$` + base64url(sha256(roomId \0 messageId \0 partId)) + `:` + server.
 * Deterministic per Zalo message part, so re-sending the same history is idempotent.
 */
export function deterministicEventId(roomId: string, msgId: string, part: number, server: string): string {
  const hash = createHash("sha256").update(`${roomId}\0${msgId}\0${part}`).digest("base64url");
  return `$${hash}:${server}`;
}

/**
 * Order history so it comes out chronological once sent. Appends (ts sends, and batch
 * forward sends) must go oldest-first. A backward batch is inserted BEFORE the room's
 * current oldest message, so history older than everything bridged must go newest-first:
 * each insert then lands just before the one sent previously.
 */
export function orderForBackfill<T extends HistoricalMessageRef>(messages: T[], oldestBridgedTs: number | null, batchSend: boolean): T[] {
  const ascending = [...messages].sort((a, b) => a.timestamp - b.timestamp);
  if (!batchSend || oldestBridgedTs === null) return ascending;
  const older = ascending.filter((m) => m.timestamp < oldestBridgedTs).reverse();
  const newer = ascending.filter((m) => m.timestamp >= oldestBridgedTs);
  return [...older, ...newer];
}

type HttpError = { statusCode?: number; errcode?: string; body?: { errcode?: string } } | null;

/** The endpoint itself is missing (vs. a transient/permission failure that must surface). */
function isUnsupportedEndpoint(err: unknown): boolean {
  const e = err as HttpError;
  return e?.statusCode === 404 || e?.statusCode === 405 || e?.errcode === "M_UNRECOGNIZED" || e?.body?.errcode === "M_UNRECOGNIZED";
}

/** batch_send refused for this room — e.g. the bot is not a member (DM portals are ghost-created). */
function isForbidden(err: unknown): boolean {
  const e = err as HttpError;
  return e?.statusCode === 403 || e?.errcode === "M_FORBIDDEN" || e?.body?.errcode === "M_FORBIDDEN";
}

/** A real answer from the server (4xx other than 429), as opposed to network/5xx/rate-limit noise. */
function isDefinitiveFailure(err: unknown): boolean {
  const status = (err as HttpError)?.statusCode;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 429;
}

export class HistoricalSender {
  private readonly deps: HistoricalSenderDeps;
  private readonly server: string;
  private batchSupport: { value: boolean; checkedAt: number; definitive: boolean } | null = null;
  private probe: Promise<boolean> | null = null;
  /** Rooms where batch_send was refused (403): their history goes via ?ts= for this run. */
  private readonly batchForbiddenRooms = new Set<string>();
  /** Dispatched-but-maybe-unsent history: msgId → quiet. Feeds reply links + notification policy. */
  private readonly pending = new Map<string, { quiet: boolean }>();

  constructor(deps: HistoricalSenderDeps) {
    this.deps = deps;
    this.server = deps.eventIdServer ?? "zalo.me";
  }

  /**
   * Register history about to be queued (SyncManager.dispatchHistory). `quiet` marks a
   * user-requested bulk backfill: read on arrival, no pushes. Also lets a backward
   * reply link to a quoted message of the same backfill that is sent after it.
   */
  notePending(messages: readonly HistoricalMessageRef[], opts: { quiet: boolean }): void {
    for (const msg of messages) {
      this.pending.delete(msg.msgId); // re-insert at newest position
      this.pending.set(msg.msgId, { quiet: opts.quiet });
    }
    while (this.pending.size > PENDING_LIMIT) {
      const oldest = this.pending.keys().next();
      if (oldest.done) break;
      this.pending.delete(oldest.value);
    }
  }

  /**
   * Feature detection via /versions; a real answer is cached for the run. While the
   * answer is unknown (network/5xx) the probe retries with backoff — history waits
   * instead of being downgraded to out-of-order, notifying ?ts= sends by one blip.
   */
  async supportsBatchSend(): Promise<boolean> {
    const cached = this.batchSupport;
    if (cached && (cached.definitive || Date.now() - cached.checkedAt < UNKNOWN_RECHECK_MS)) return cached.value;
    this.probe ??= this.probeVersions().finally(() => {
      this.probe = null;
    });
    return this.probe;
  }

  private async probeVersions(): Promise<boolean> {
    const backoff = this.deps.probeBackoffMs ?? PROBE_BACKOFF_MS;
    let lastError: unknown;
    for (let attempt = 0; attempt <= backoff.length; attempt++) {
      if (attempt > 0) await sleep(backoff[attempt - 1] ?? 0);
      try {
        const res = (await this.deps.botClient().doRequest("GET", "/_matrix/client/versions")) as {
          unstable_features?: Record<string, unknown>;
        } | null;
        const value = res?.unstable_features?.[BATCH_SENDING_FEATURE] === true;
        this.batchSupport = { value, checkedAt: Date.now(), definitive: true };
        console.log(`[backfill] homeserver ${value ? "supports" : "does not advertise"} ${BATCH_SENDING_FEATURE}; history uses ${value ? "batch_send" : "ts-massaged sends"}`);
        return value;
      } catch (err) {
        if (isDefinitiveFailure(err)) {
          this.batchSupport = { value: false, checkedAt: Date.now(), definitive: true };
          console.warn(`[backfill] /versions refused (HTTP ${(err as HttpError)?.statusCode}) — ts-massaged sends`);
          return false;
        }
        lastError = err;
      }
    }
    // Still unknown after holding history through the backoff: keep it flowing via ?ts=,
    // but re-probe soon so one bad minute doesn't decide a whole replay.
    this.batchSupport = { value: false, checkedAt: Date.now(), definitive: false };
    console.warn(`[backfill] /versions still failing (${(lastError as Error)?.message ?? lastError}) — ts-massaged sends, re-probing in ${UNKNOWN_RECHECK_MS / 1000}s`);
    return false;
  }

  /** mautrix: read (no push, mark_read_by) when it's our own, a quiet backfill, or past the unread threshold. */
  private countsAsRead(msg: HistoricalMessageRef): boolean {
    if (msg.isSelf === true || this.pending.get(msg.msgId)?.quiet === true) return true;
    const threshold = this.deps.unreadThresholdMs ?? DEFAULT_UNREAD_THRESHOLD_MS;
    return threshold > 0 && Date.now() - msg.timestamp > threshold;
  }

  /**
   * Backward history goes newest-first, so a reply is sent before the message it quotes
   * and InboundHandler finds no event to link. When the quote is part of the same
   * backfill, its batch_send event id is deterministic (part 0): link to it up front.
   */
  private linkPendingReply(roomId: string, content: Record<string, unknown>, msg: HistoricalMessageRef): Record<string, unknown> {
    if (!msg.replyToMsgId || content["m.relates_to"] !== undefined || !this.pending.has(msg.replyToMsgId)) return content;
    return { ...content, "m.relates_to": { "m.in_reply_to": { event_id: deterministicEventId(roomId, msg.replyToMsgId, 0, this.server) } } };
  }

  /**
   * Same intent, but sendMessage/sendEvent/sendText carry the message's real
   * timestamp (and go through batch_send when available). Everything else —
   * uploadContent, matrixClient, userId, ... — passes straight through, so every
   * content kind in InboundHandler benefits without per-case changes.
   */
  wrap(intent: Intent, msg: HistoricalMessageRef): Intent {
    let part = 0; // one Zalo message can become several Matrix events (e.g. a fallback notice)
    const send = (roomId: string, type: string, content: Record<string, unknown>) => this.send(intent, roomId, type, content, msg, part++);
    return new Proxy(intent, {
      get(target, prop) {
        if (prop === "sendEvent") return send;
        if (prop === "sendMessage") return (roomId: string, content: Record<string, unknown>) => send(roomId, "m.room.message", content);
        if (prop === "sendText") return (roomId: string, text: string) => send(roomId, "m.room.message", { msgtype: "m.text", body: text });
        // Bind to the real intent: its methods use private fields a Proxy receiver lacks
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  private async send(
    intent: Intent,
    roomId: string,
    type: string,
    content: Record<string, unknown>,
    msg: HistoricalMessageRef,
    part: number,
  ): Promise<{ event_id: string }> {
    // Same preconditions Intent.sendEvent establishes (both are cached no-ops when already true)
    await intent.ensureRegistered();
    await intent.join(roomId);
    const markRead = this.countsAsRead(msg);
    const useBatch = !this.batchForbiddenRooms.has(roomId) && (await this.supportsBatchSend());
    // Deterministic reply ids only exist on the batch route
    const linked = useBatch ? this.linkPendingReply(roomId, content, msg) : content;
    // Encrypt once, before sending: the ts fallback re-uses the same sealed event
    const sealed = await this.seal(intent, roomId, type, linked);
    let eventId: string;
    if (useBatch) {
      try {
        eventId = await this.batchSend(intent.userId, roomId, sealed.type, sealed.content, msg, part, markRead);
      } catch (err) {
        if (isUnsupportedEndpoint(err)) {
          // Advertised but not routed (proxy/old server): stop trying for this run
          this.batchSupport = { value: false, checkedAt: Date.now(), definitive: true };
          console.warn("[backfill] batch_send endpoint unavailable — falling back to ts-massaged sends");
        } else if (isForbidden(err)) {
          // The bot is not in ghost-created (non-E2EE) DM portals; joining it would change
          // the DM's membership, so this room's history goes through the sender's own client.
          this.batchForbiddenRooms.add(roomId);
          console.warn(`[backfill] batch_send forbidden in ${roomId} — ts-massaged sends there`);
        } else {
          throw err;
        }
        // A pre-linked reply id would dangle on the ts route: re-seal the original content
        const fallback = linked === content ? sealed : await this.seal(intent, roomId, type, content);
        eventId = await this.timestampedSend(intent, roomId, fallback.type, fallback.content, msg, part, markRead);
      }
    } else {
      eventId = await this.timestampedSend(intent, roomId, sealed.type, sealed.content, msg, part, markRead);
    }
    this.deps.recordZaloTs(msg.msgId, msg.timestamp);
    return { event_id: eventId };
  }

  /**
   * m.room.encrypted content for encrypted rooms (encrypted by the bot device, checked
   * with the SENDING intent's client like live sends), else the event unchanged.
   */
  private async seal(intent: Intent, roomId: string, type: string, content: Record<string, unknown>): Promise<{ type: string; content: Record<string, unknown> }> {
    const encryptor = this.deps.encryptor;
    if (!encryptor) return { type, content };
    const encrypted = await encryptor.encryptForSend(intent.matrixClient as unknown as RoomClient, roomId, type, content);
    return encrypted ? { type: "m.room.encrypted", content: encrypted } : { type, content };
  }

  private async batchSend(
    sender: string,
    roomId: string,
    type: string,
    content: Record<string, unknown>,
    msg: HistoricalMessageRef,
    part: number,
    markRead: boolean,
  ): Promise<string> {
    // Older than everything bridged → insert before it. Anything else appends: a gap
    // in the middle of the timeline cannot be filled in place, but keeps its real time.
    const oldest = this.deps.getOldestBridgedTs(roomId);
    const forward = oldest === null || msg.timestamp >= oldest;
    const eventId = deterministicEventId(roomId, msg.msgId, part, this.server);
    const body = {
      forward,
      // mautrix: a backward batch into an empty room is forward-filled instead
      forward_if_no_messages: !forward,
      // mautrix sendBatch: appended unread history pings (missed while the bridge was
      // down); read history and backward inserts never do
      send_notification: forward && !markRead,
      ...(markRead && this.deps.ownerUserId ? { mark_read_by: this.deps.ownerUserId } : {}),
      events: [{ type, sender, origin_server_ts: msg.timestamp, event_id: eventId, room_id: roomId, content }],
    };
    this.deps.debugLog?.(`[backfill] batch_send ${msg.msgId}#${part} → ${roomId} (${forward ? "forward" : "backward"}, ts ${msg.timestamp}, ${markRead ? "read" : "unread"})`);
    const res = (await this.deps.botClient().doRequest(
      "POST",
      `/_matrix/client/unstable/com.beeper.backfill/rooms/${encodeURIComponent(roomId)}/batch_send`,
      null,
      body,
    )) as { event_ids?: unknown } | null;
    const returned = Array.isArray(res?.event_ids) ? (res.event_ids as unknown[])[0] : undefined;
    return typeof returned === "string" && returned ? returned : eventId;
  }

  private async timestampedSend(
    intent: Intent,
    roomId: string,
    type: string,
    content: Record<string, unknown>,
    msg: HistoricalMessageRef,
    part: number,
    markRead: boolean,
  ): Promise<string> {
    // Deterministic txnId: a retried send of the same message part is deduplicated
    // by the homeserver instead of posting a duplicate.
    const txnId = `zalo-hist-${msg.msgId}-${part}`;
    const path = `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/${encodeURIComponent(type)}/${encodeURIComponent(txnId)}`;
    this.deps.debugLog?.(`[backfill] ts send ${msg.msgId}#${part} → ${roomId} (ts ${msg.timestamp})`);
    const client = intent.matrixClient as unknown as RawMatrixClient;
    const res = (await client.doRequest("PUT", path, { ts: String(msg.timestamp) }, content)) as { event_id?: unknown } | null;
    if (typeof res?.event_id !== "string") throw new Error("homeserver returned no event_id for a historical send");
    // ?ts= cannot suppress the push; for read history at least clear the unread state
    // (own messages are read by definition — the owner sent them)
    if (markRead && !msg.isSelf) await this.markReadAsOwner(roomId, res.event_id);
    return res.event_id;
  }

  private async markReadAsOwner(roomId: string, eventId: string): Promise<void> {
    const owner = this.deps.ownerClient;
    if (!owner) return;
    try {
      await owner().doRequest("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(eventId)}`, null, {});
    } catch (err) {
      console.warn(`[backfill] marking ${eventId} read failed:`, (err as Error).message ?? err);
    }
  }
}
