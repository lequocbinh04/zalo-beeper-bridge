// Zalo→Beeper recalls: a message recalled ("unsent") in Zalo is redacted in Matrix —
// as the sender's ghost, as the owner (double puppet) for the account's own messages,
// and as the bridge bot when neither works.
//
// Both recall directions share one idempotency flag, message.recalled, claimed
// atomically in the store:
//  - Zalo recall → we redact AS THE OWNER → hungryserv delivers that redaction back to
//    the appservice, where OutboundHandler would recall it on Zalo a second time. We
//    claim the flag BEFORE redacting (plus a content marker and the redaction's
//    event_id in bridgedEventIds), and filterOwnerRedaction() drops the echo.
//  - Beeper redaction → OutboundHandler recalls on Zalo → Zalo echoes an isSelf undo.
//    OutboundHandler sets the flag only once zalo.recall SUCCEEDED (a crash before that
//    lets the redelivered redaction retry); while it runs the message is held in an
//    in-memory in-flight set, so an echo that beats the recall's response is ignored too.
import type { Bridge, WeakEvent } from "matrix-appservice-bridge";
import { SELF_BRIDGE_MARKER } from "./outbound-handler.ts";
import type { MappingStore, MessageDirection, RecallTarget } from "./mapping-store.ts";
import type { PuppetRegistry } from "./puppet-registry.ts";
import type { ZaloRecallEvent } from "../zalo/zalo-client.ts";

const REDACT_REASON = "Recalled on Zalo";
const BRIDGED_IDS_SOFT_CAP = 5000;

/** bot-sdk MatrixClient surface used for the redaction (doRequest adds user_id when impersonating). */
interface RedactingClient {
  doRequest(method: string, endpoint: string, qs?: Record<string, unknown> | null, body?: unknown): Promise<unknown>;
}

export interface RecallHandlerDeps {
  bridge: Bridge;
  store: MappingStore;
  puppets: Pick<PuppetRegistry, "intentFor">;
  ownerUserId: string;
  /** own Zalo uid (null until logged in) — classifies own vs. others' messages */
  getOwnZaloId: () => string | null;
  /** shared with In/OutboundHandler: event_ids the bridge itself posted as the owner */
  bridgedEventIds: Set<string>;
  debugLog?: (message: string, ...args: unknown[]) => void;
}

export type RecallOutcome = "redacted" | "already-recalled" | "tombstoned" | "no-event" | "failed";

export class RecallHandler {
  private readonly deps: RecallHandlerDeps;
  /** Zalo msgIds whose Beeper-initiated recall is running in OutboundHandler right now. */
  private readonly ownerRecallsInFlight = new Set<string>();

  constructor(deps: RecallHandlerDeps) {
    this.deps = deps;
  }

  /** Mirror one Zalo recall. Run it in the thread's inbound queue so it never overtakes its message. */
  async handleZaloRecall(ev: ZaloRecallEvent): Promise<RecallOutcome> {
    const { store } = this.deps;
    const portal = store.getPortalByThread(ev.threadId);
    let target = store.getRecallTarget(ev.msgId);
    if (!target && portal && ev.cliMsgId && ev.cliMsgId !== "0") {
      target = store.getRecallTargetByCliMsgId(ev.cliMsgId, portal.room_id);
    }

    if (!target) {
      // Never bridged — predates the bridge, or the recall arrived first (history replay).
      // A recalled tombstone makes hasMessage() true, so the original is never posted later.
      const direction: MessageDirection = ev.isSelf || ev.actorId === this.deps.getOwnZaloId() ? "outbound" : "inbound";
      store.recordRecallTombstone(ev.msgId, portal?.room_id ?? "", direction);
      this.deps.debugLog?.(`[recall] ${ev.msgId} in ${ev.threadId} was never bridged — tombstoned`);
      return "tombstoned";
    }

    if (this.ownerRecallsInFlight.has(target.zaloMsgId)) {
      // Zalo's echo of a recall the owner started in Beeper (beat zalo.recall's response):
      // the Matrix event is already redacted — record it, redact nothing.
      store.markRecalled(target.zaloMsgId);
      return "already-recalled";
    }
    // Claim first: a duplicate undo, the echo of a completed Beeper-initiated recall, or
    // our own redaction coming back all lose this claim.
    if (!store.markRecalled(target.zaloMsgId)) return "already-recalled";
    if (!target.eventId) return "no-event";

    if (await this.redact({ ...target, eventId: target.eventId }, ev)) return "redacted";
    // Nobody could redact: release the claim so a later replay of this undo retries
    store.clearRecalled(target.zaloMsgId);
    return "failed";
  }

  /**
   * Gate for owner redactions on their way to OutboundHandler. Returns true when the
   * event must be dropped: a redaction the bridge made itself (mirroring a Zalo recall),
   * an already-recalled message, or a redelivery while its recall is still running.
   * Otherwise the message is marked in flight (until releaseOwnerRedaction) and
   * OutboundHandler recalls it on Zalo — persisting "recalled" only on success.
   */
  filterOwnerRedaction(event: WeakEvent): boolean {
    if (event.type !== "m.room.redaction" || event.sender !== this.deps.ownerUserId) return false;
    const content = (event.content ?? {}) as Record<string, unknown>;
    if (content[SELF_BRIDGE_MARKER]) return true;
    if (event.event_id && this.deps.bridgedEventIds.has(event.event_id)) return true;
    const target = this.targetOf(event);
    if (!target) return false; // not a bridged message — OutboundHandler ignores it
    if (target.recalled) return true; // our own redaction echoing back, or a completed recall's redelivery
    if (this.ownerRecallsInFlight.has(target.zaloMsgId)) return true;
    this.ownerRecallsInFlight.add(target.zaloMsgId);
    return false;
  }

  /** Call once OutboundHandler finished with an owner redaction (success or not). */
  releaseOwnerRedaction(event: WeakEvent): void {
    if (event.type !== "m.room.redaction" || event.sender !== this.deps.ownerUserId) return;
    const target = this.targetOf(event);
    if (target) this.ownerRecallsInFlight.delete(target.zaloMsgId);
  }

  private targetOf(event: WeakEvent): RecallTarget | null {
    const content = (event.content ?? {}) as Record<string, unknown>;
    // Room v11 moved `redacts` into content; older versions keep it top-level
    const redacts = (event as { redacts?: unknown }).redacts ?? content.redacts;
    return typeof redacts === "string" && redacts ? this.deps.store.getRecallTargetByEventId(redacts) : null;
  }

  private async redact(target: RecallTarget & { eventId: string }, ev: ZaloRecallEvent): Promise<boolean> {
    const ownId = this.deps.getOwnZaloId();
    const isOwnMessage = target.direction === "outbound" || (ownId !== null && target.senderId === ownId);
    const attempts: Array<{ who: string; client: () => RedactingClient }> = [];
    if (isOwnMessage) {
      attempts.push({ who: "owner", client: () => this.clientOf(this.deps.bridge.getIntent(this.deps.ownerUserId)) });
    } else {
      // The original sender can always redact their own event; the actor may be a group
      // admin recalling someone else's message, so the stored sender wins.
      const senderId = target.senderId ?? (ev.actorId || null);
      if (senderId && senderId !== ownId) {
        attempts.push({ who: `ghost ${senderId}`, client: () => this.clientOf(this.deps.puppets.intentFor(senderId)) });
      }
    }
    attempts.push({ who: "bridge bot", client: () => this.clientOf(this.deps.bridge.getIntent()) });

    // Deterministic txnId per (user, message): a retried redaction is deduplicated server-side
    const path = (txn: string) =>
      `/_matrix/client/v3/rooms/${encodeURIComponent(target.roomId)}/redact/${encodeURIComponent(target.eventId)}/${encodeURIComponent(txn)}`;
    for (const attempt of attempts) {
      try {
        const res = (await attempt.client().doRequest("PUT", path(`zalo-recall-${target.zaloMsgId}`), null, {
          reason: REDACT_REASON,
          // Travels in the redaction's content, so the owner-redaction echo is recognisable
          // even when it beats this response back to the appservice.
          [SELF_BRIDGE_MARKER]: true,
        })) as { event_id?: unknown } | null;
        if (typeof res?.event_id === "string") this.rememberBridged(res.event_id);
        this.deps.debugLog?.(`[recall] redacted ${target.eventId} (zalo ${target.zaloMsgId}) as ${attempt.who}`);
        return true;
      } catch (err) {
        console.warn(`[recall] redacting ${target.eventId} as ${attempt.who} failed:`, (err as Error).message ?? err);
      }
    }
    return false;
  }

  private clientOf(intent: { matrixClient: unknown }): RedactingClient {
    return intent.matrixClient as RedactingClient;
  }

  private rememberBridged(eventId: string): void {
    const ids = this.deps.bridgedEventIds;
    ids.add(eventId);
    if (ids.size > BRIDGED_IDS_SOFT_CAP) {
      for (const id of ids) {
        ids.delete(id);
        if (ids.size <= BRIDGED_IDS_SOFT_CAP * 0.8) break;
      }
    }
  }
}
