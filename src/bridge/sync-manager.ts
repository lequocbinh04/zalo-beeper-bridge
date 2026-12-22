// On-demand conversation sync (bot command `sync`): pre-creates portals for
// pinned conversations + a bounded set of groups, backfills recent group history,
// and a bounded slice of recent DM history. Paced deliberately — burst API traffic
// on the user's MAIN Zalo account is a ban-risk surface.
//
// Also the single entry point for ALL history (connect replay included):
// dispatchHistory() drops already-bridged msgIds and feeds the rest to the inbound
// queue marked historical, in the order that comes out chronological once sent
// (see orderForBackfill in matrix/historical-send.ts).
import type { InboundHandler } from "./inbound-handler.ts";
import type { MappingStore } from "./mapping-store.ts";
import type { PortalManager } from "./portal-manager.ts";
import { orderForBackfill } from "../matrix/historical-send.ts";
import type { ZaloMessage } from "../zalo/types.ts";
import type { ZaloClient } from "../zalo/zalo-client.ts";

const PACE_MS = 1_500;
const GROUP_LIMIT = 10;

export interface BackfillLimits {
  /** messages fetched per group during a sync (0 = portals only) */
  groupMessages: number;
  /** DM backfill keeps at most this many of the newest messages (0 = off) */
  dmMaxMessages: number;
  /** ...and none older than this */
  dmMaxAgeMs: number;
  /** hard cap on requestOldMessages pages per sync */
  dmMaxPages: number;
  /** how long to wait for each page's reply */
  pageTimeoutMs: number;
}

export const DEFAULT_BACKFILL_LIMITS: BackfillLimits = {
  groupMessages: 30,
  dmMaxMessages: 100,
  dmMaxAgeMs: 7 * 24 * 3600_000,
  dmMaxPages: 5,
  pageTimeoutMs: 10_000,
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Older of two Zalo msgIds (numeric strings that grow over time; tolerate anything else). */
function olderMsgId(a: string | null, b: string): string {
  if (a === null) return b;
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) return BigInt(b) < BigInt(a) ? b : a;
  return b < a ? b : a;
}

export interface SyncManagerDeps {
  zalo: Pick<ZaloClient, "getPinnedThreadIds" | "getAllGroupIds" | "getUserProfile" | "getGroupName" | "getGroupHistory" | "requestOldMessagesPage">;
  portals: Pick<PortalManager, "getOrCreatePortal">;
  inbound: Pick<InboundHandler, "handle">;
  store: Pick<MappingStore, "hasMessage" | "getPortalByThread" | "getOldestBridgedTs">;
  /** batch_send support decides the dispatch order (HistoricalSender.supportsBatchSend) */
  supportsBatchSend: () => Promise<boolean>;
  /** Registers queued history with the sender (HistoricalSender.notePending): quiet flag + reply links. */
  notePending?: (messages: ZaloMessage[], opts: { quiet: boolean }) => void;
  limits?: Partial<BackfillLimits>;
  /** pause between Zalo calls (tests shorten it) */
  paceMs?: number;
}

export class SyncManager {
  private readonly deps: SyncManagerDeps;
  private readonly limits: BackfillLimits;
  private readonly paceMs: number;
  private running = false;

  constructor(deps: SyncManagerDeps) {
    this.deps = deps;
    this.limits = { ...DEFAULT_BACKFILL_LIMITS, ...deps.limits };
    this.paceMs = deps.paceMs ?? PACE_MS;
  }

  /** Returns a human-readable summary for the management room. */
  async run(): Promise<string> {
    if (this.running) return "Sync already running.";
    this.running = true;
    try {
      return await this.doRun();
    } finally {
      this.running = false;
    }
  }

  /**
   * Queue historical messages for bridging: skips msgIds already bridged (or
   * tombstoned by a recall), groups by thread and orders each thread for the send
   * mechanism in use. Returns how many messages were queued.
   */
  async dispatchHistory(messages: ZaloMessage[], opts: { quiet?: boolean } = {}): Promise<number> {
    const { store, inbound } = this.deps;
    const byThread = new Map<string, ZaloMessage[]>();
    const seen = new Set<string>();
    for (const msg of messages) {
      if (seen.has(msg.msgId) || store.hasMessage(msg.msgId)) continue;
      seen.add(msg.msgId);
      const list = byThread.get(msg.threadId) ?? [];
      list.push(msg);
      byThread.set(msg.threadId, list);
    }
    if (byThread.size === 0) return 0;
    const batchSend = await this.deps.supportsBatchSend();
    // quiet: a user-requested bulk backfill lands read, without pushes. The connect
    // replay is not quiet — it carries messages missed while the bridge was down.
    this.deps.notePending?.([...byThread.values()].flat(), { quiet: opts.quiet === true });
    let queued = 0;
    for (const [threadId, list] of byThread) {
      const roomId = store.getPortalByThread(threadId)?.room_id;
      const oldest = roomId ? store.getOldestBridgedTs(roomId) : null;
      // The per-thread inbound queue preserves exactly this order
      for (const msg of orderForBackfill(list, oldest, batchSend)) {
        inbound.handle(msg.historical ? msg : { ...msg, historical: true });
        queued++;
      }
    }
    return queued;
  }

  private async doRun(): Promise<string> {
    const { zalo, portals } = this.deps;
    const pinned = await zalo.getPinnedThreadIds();
    const groupIds = await zalo.getAllGroupIds();
    // Without the group list we cannot classify pinned ids — a pinned group
    // misfiled as a DM would persist a corrupt portal with no repair path. Abort.
    if (groupIds === null) return "Sync aborted: could not fetch the group list from Zalo (classification unsafe). Try again shortly.";
    const groupSet = new Set(groupIds);

    // Pinned first (user-curated), then top groups up to the limit
    const targets: Array<{ threadId: string; type: "user" | "group" }> = [];
    for (const id of pinned) targets.push({ threadId: id, type: groupSet.has(id) ? "group" : "user" });
    for (const id of groupIds.slice(0, GROUP_LIMIT)) {
      if (!targets.some((t) => t.threadId === id)) targets.push({ threadId: id, type: "group" });
    }

    let portalsEnsured = 0;
    let backfilled = 0;
    const failures: string[] = [];

    for (const target of targets) {
      await sleep(this.paceMs);
      try {
        if (target.type === "user") {
          const profile = await zalo.getUserProfile(target.threadId);
          await portals.getOrCreatePortal({
            threadId: target.threadId,
            threadType: "user",
            senderId: target.threadId, // DM peer uid == thread id
            senderName: profile?.displayName,
          });
        } else {
          await portals.getOrCreatePortal({
            threadId: target.threadId,
            threadType: "group",
            senderId: "",
            resolveGroupName: (id) => zalo.getGroupName(id),
          });
          if (this.limits.groupMessages > 0) {
            const history = await zalo.getGroupHistory(target.threadId, this.limits.groupMessages);
            backfilled += await this.dispatchHistory(history, { quiet: true });
          }
        }
        portalsEnsured++;
      } catch (err) {
        failures.push(`${target.threadId}: ${(err as Error).message}`);
      }
    }

    let dmLine: string;
    try {
      const dm = await this.backfillDms();
      dmLine = dm.pages === 0 && dm.queued === 0
        ? `DM backfill skipped (${dm.stopped}).`
        : `Backfilled ${dm.queued} new DM messages from ${dm.pages} page(s) of recent history (stopped: ${dm.stopped}).`;
    } catch (err) {
      dmLine = "DM backfill failed.";
      failures.push(`DM backfill: ${(err as Error).message}`);
    }

    const lines = [
      `Sync done: ${portalsEnsured}/${targets.length} conversations (${pinned.length} pinned, groups capped at ${GROUP_LIMIT}).`,
      `Backfilled ${backfilled} new group messages (up to ${this.limits.groupMessages} per group).`,
      dmLine,
      "History keeps its original Zalo timestamps.",
    ];
    if (failures.length) lines.push(`Failures: ${failures.join("; ")}`);
    return lines.join("\n");
  }

  /**
   * Bounded DM backfill. Zalo Web has no per-DM history API; requestOldMessages pages
   * through recent messages across ALL DMs. Stops at the count/age/page limits, on a
   * timeout, or as soon as a page brings nothing new (its pagination is undocumented).
   */
  private async backfillDms(): Promise<{ queued: number; pages: number; stopped: string }> {
    const { dmMaxMessages, dmMaxAgeMs, dmMaxPages, pageTimeoutMs } = this.limits;
    if (dmMaxMessages <= 0) return { queued: 0, pages: 0, stopped: "disabled in config" };
    const cutoff = Date.now() - dmMaxAgeMs;
    const seen = new Set<string>();
    const kept: ZaloMessage[] = [];
    let lastId: string | null = null;
    let pages = 0;
    let stopped = "page limit";
    while (pages < dmMaxPages) {
      await sleep(this.paceMs);
      const page = await this.deps.zalo.requestOldMessagesPage("user", lastId, pageTimeoutMs);
      if (page === null) {
        stopped = pages === 0 ? "no reply from Zalo — listener not connected?" : "no reply";
        break;
      }
      pages++;
      let fresh = 0;
      let pageOldestTs = Infinity;
      let pageOldestId: string | null = null;
      for (const msg of page) {
        if (msg.threadType !== "user") continue;
        pageOldestTs = Math.min(pageOldestTs, msg.timestamp);
        pageOldestId = olderMsgId(pageOldestId, msg.msgId);
        if (seen.has(msg.msgId)) continue;
        seen.add(msg.msgId);
        fresh++;
        if (msg.timestamp >= cutoff) kept.push(msg);
      }
      if (fresh === 0 || pageOldestId === null || pageOldestId === lastId) {
        stopped = "no older messages";
        break;
      }
      if (pageOldestTs < cutoff) {
        stopped = "age limit";
        break;
      }
      if (kept.length >= dmMaxMessages) {
        stopped = "count limit";
        break;
      }
      lastId = pageOldestId;
    }
    const newest = kept.sort((a, b) => b.timestamp - a.timestamp).slice(0, dmMaxMessages);
    return { queued: await this.dispatchHistory(newest, { quiet: true }), pages, stopped };
  }
}
