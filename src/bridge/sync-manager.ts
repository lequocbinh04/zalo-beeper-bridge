// On-demand conversation sync (bot command `sync`): pre-creates portals for
// pinned conversations + a bounded set of groups, backfills recent group history,
// and a bounded slice of recent DM history. Paced deliberately — burst API traffic
// on the user's MAIN Zalo account is a ban-risk surface.
//
// Real history (bot command `history [days]`): Zalo Web's "Sync messages from phone".
// The web APIs above only expose a handful of recent messages; the phone has it all.
//
// Also the single entry point for ALL history (connect replay included):
// dispatchHistory() drops already-bridged msgIds and feeds the rest to the inbound
// queue marked historical, in the order that comes out chronological once sent
// (see orderForBackfill in matrix/historical-send.ts).
import type { InboundHandler } from "./inbound-handler.ts";
import type { MappingStore } from "./mapping-store.ts";
import type { PortalManager } from "./portal-manager.ts";
import { orderForBackfill } from "../matrix/historical-send.ts";
import type { ZaloMessage, ZaloThreadType } from "../zalo/types.ts";
import { describeSyncFailure } from "../zalo/sync-history.ts";
import type { HistorySyncProgress, HistorySyncResult, ZaloClient } from "../zalo/zalo-client.ts";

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
  /** `history` without an argument syncs this many days from the phone */
  historyDefaultDays: number;
  /** `history <days>` is clamped to this */
  historyMaxDays: number;
  /** most recent conversations a `history` run bridges (portals created as needed) */
  historyMaxConversations: number;
}

export const DEFAULT_BACKFILL_LIMITS: BackfillLimits = {
  groupMessages: 30,
  dmMaxMessages: 100,
  dmMaxAgeMs: 7 * 24 * 3600_000,
  dmMaxPages: 5,
  pageTimeoutMs: 10_000,
  historyDefaultDays: 14,
  historyMaxDays: 90,
  historyMaxConversations: 50,
};

const DAY_MS = 24 * 3600_000;
/** Message-count progress from the phone is posted at most this often. */
const HISTORY_PROGRESS_EVERY_MS = 15_000;
/** zca-js syncMessages default confirmation window. */
const HISTORY_CONFIRM_TIMEOUT_MS = 120_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Older of two Zalo msgIds (numeric strings that grow over time; tolerate anything else). */
function olderMsgId(a: string | null, b: string): string {
  if (a === null) return b;
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) return BigInt(b) < BigInt(a) ? b : a;
  return b < a ? b : a;
}

export interface SyncManagerDeps {
  zalo: Pick<ZaloClient, "getPinnedThreadIds" | "getAllGroupIds" | "getUserProfile" | "getGroupName" | "getGroupHistory" | "requestOldMessagesPage" | "syncHistory">;
  portals: Pick<PortalManager, "getOrCreatePortal">;
  inbound: Pick<InboundHandler, "handle" | "enqueue">;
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
    const { zalo } = this.deps;
    // Pinned entries arrive already typed (Zalo's u<uid>/g<groupId> prefix, decoded by
    // the client), so they need no help from the group list to be classified.
    const pinned = await zalo.getPinnedThreadIds();
    const groupIds = await zalo.getAllGroupIds();
    const failures: string[] = [];

    // Pinned first (user-curated), then top groups up to the limit
    const targets: Array<{ threadId: string; type: ZaloThreadType }> = pinned.map((p) => ({ threadId: p.threadId, type: p.threadType }));
    if (groupIds === null) {
      failures.push("could not fetch the group list from Zalo — only pinned conversations were synced");
    } else {
      for (const id of groupIds.slice(0, GROUP_LIMIT)) {
        if (!targets.some((t) => t.type === "group" && t.threadId === id)) targets.push({ threadId: id, type: "group" });
      }
    }

    let portalsEnsured = 0;
    let backfilled = 0;

    for (const target of targets) {
      await sleep(this.paceMs);
      try {
        await this.ensurePortal(target.threadId, target.type);
        if (target.type === "group") {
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
    let dmQueued = 0;
    try {
      const dm = await this.backfillDms();
      dmQueued = dm.queued;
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
    if (backfilled === 0 && dmQueued === 0) {
      lines.push(
        `Zalo Web only exposes a few recent messages this way. For real history send 'history' (last ${this.limits.historyDefaultDays} days) or 'history <days>' (up to ${this.limits.historyMaxDays}) — it syncs from your phone after you confirm there.`,
      );
    }
    if (failures.length) lines.push(`Failures: ${failures.join("; ")}`);
    return lines.join("\n");
  }

  /** Portal for a thread, with a proper name: DM peer profile / group name (Zalo lookups). */
  private async ensurePortal(threadId: string, threadType: ZaloThreadType): Promise<void> {
    const { zalo, portals } = this.deps;
    if (threadType === "user") {
      const profile = await zalo.getUserProfile(threadId);
      await portals.getOrCreatePortal({
        threadId,
        threadType: "user",
        senderId: threadId, // DM peer uid == thread id
        senderName: profile?.displayName,
      });
    } else {
      await portals.getOrCreatePortal({
        threadId,
        threadType: "group",
        senderId: "",
        resolveGroupName: (id) => zalo.getGroupName(id),
      });
    }
  }

  /**
   * `history [days]`: sync from the phone, create portals for the most recent
   * conversations, and bridge their messages through dispatchHistory — original
   * timestamps, older history inserted before existing messages, silent and read,
   * deduped against what is already bridged. Progress goes to `report`; the returned
   * string is the final summary (or the explanation of a failure).
   */
  async runHistory(opts: { days?: number; report: (text: string) => Promise<void> }): Promise<string> {
    if (this.running) return "A sync is already running — wait for it to finish, then try again.";
    this.running = true;
    try {
      return await this.doHistory(opts);
    } finally {
      this.running = false;
    }
  }

  private async doHistory(opts: { days?: number; report: (text: string) => Promise<void> }): Promise<string> {
    const { historyDefaultDays, historyMaxDays, historyMaxConversations } = this.limits;
    const requested = opts.days ?? historyDefaultDays;
    const days = Math.min(Math.max(1, Math.floor(requested)), historyMaxDays);
    // Progress posts are fire-and-forget from zca-js callbacks: chain them so they land
    // in order, and never let a failed post abort the sync.
    let posts = Promise.resolve();
    const post = (text: string): void => {
      posts = posts.then(() => opts.report(text)).catch((err) => console.warn("[history] progress post failed:", (err as Error).message));
    };
    post(
      `${days !== requested ? `Capped at ${historyMaxDays} days. ` : ""}Requesting the last ${days} days of history from your phone. ` +
        `Open Zalo on your phone and confirm the sync request from "Beeper bridge" (you have ${HISTORY_CONFIRM_TIMEOUT_MS / 60_000} minutes)…`,
    );

    let result: HistorySyncResult;
    try {
      result = await this.deps.zalo.syncHistory({
        fromMs: Date.now() - days * DAY_MS,
        confirmTimeoutMs: HISTORY_CONFIRM_TIMEOUT_MS,
        onProgress: this.historyProgressReporter(post),
      });
    } catch (err) {
      await posts;
      console.warn("[history] sync from phone failed:", err);
      return describeSyncFailure(err, HISTORY_CONFIRM_TIMEOUT_MS / 60_000).message;
    }
    await posts;

    const withMessages = result.conversations.filter((c) => c.messages.length > 0);
    const selected = withMessages.slice(0, historyMaxConversations); // newest conversations first
    const received = selected.reduce((n, c) => n + c.messages.length, 0);
    if (selected.length > 0) {
      await opts.report(`Received ${result.stats.messages} messages in ${withMessages.length} conversations. Bridging ${received} of them into ${selected.length} conversations…`);
    }

    let portalsReady = 0;
    let queued = 0;
    const failures: string[] = [];
    const threads: string[] = [];
    for (const conversation of selected) {
      try {
        if (!this.deps.store.getPortalByThread(conversation.threadId)) {
          await sleep(this.paceMs); // profile / group-name lookups hit Zalo
          await this.ensurePortal(conversation.threadId, conversation.threadType);
        }
        portalsReady++;
        queued += await this.dispatchHistory(conversation.messages, { quiet: true });
        threads.push(conversation.threadId);
      } catch (err) {
        failures.push(`${conversation.threadId}: ${(err as Error).message}`);
      }
    }
    // Wait for the per-thread queues to drain, so "done" means sent
    await Promise.all(threads.map((threadId) => this.deps.inbound.enqueue(threadId, async () => {}, "history drain")));

    const { stats } = result;
    const lines = [
      `History sync done (last ${days} days): ${result.conversations.length} conversations from your phone, ${withMessages.length} with messages.`,
      `Bridged ${queued} new messages into ${portalsReady} conversations (${received - queued} were already bridged), with their original timestamps, silently and marked read.`,
    ];
    if (withMessages.length > selected.length) {
      lines.push(`Only the ${historyMaxConversations} most recent conversations were bridged (backfill.historyMaxConversations).`);
    }
    const skipped = [
      stats.recalls ? `${stats.recalls} recalled` : "",
      stats.unsupported ? `${stats.unsupported} unsupported (shown as notices)` : "",
      stats.unresolved ? `${stats.unresolved} with an unknown sender or conversation` : "",
      stats.dropped ? `${stats.dropped} failed/system rows` : "",
    ].filter(Boolean);
    if (skipped.length) lines.push(`Not bridged as messages: ${skipped.join(", ")}.`);
    if (result.phoneErrors) lines.push(`Your phone failed to send ${result.phoneErrors} piece(s) of data; the rest was used.`);
    if (result.conversations.length === 0) lines.push("Your phone returned no conversations for that period.");
    if (failures.length) lines.push(`Failures: ${failures.join("; ")}`);
    return lines.join("\n");
  }

  private historyProgressReporter(post: (text: string) => void): (progress: HistorySyncProgress) => void {
    const announced = new Set<string>();
    let lastMessagesPost = 0;
    return (progress) => {
      if (progress.type === "device") {
        if (announced.has(progress.status)) return;
        announced.add(progress.status);
        if (progress.status === "waiting-confirm") post('Confirm the sync on your phone: Zalo is showing a request from "Beeper bridge".');
        else if (progress.status === "waking-phone") post("Zalo on your phone is in the background — asking it to wake up. Open the app if nothing happens.");
        else if (progress.status === "confirmed") post("Confirmed on the phone — receiving data…");
      } else if (progress.type === "conversations") {
        post(`Your phone has ${progress.total} conversations in that period; fetching their messages…`);
      } else {
        const now = Date.now();
        const finished = progress.conversations >= progress.totalConversations;
        if (!finished && now - lastMessagesPost < HISTORY_PROGRESS_EVERY_MS) return;
        lastMessagesPost = now;
        post(`Received ${progress.messages} messages (${progress.conversations}/${progress.totalConversations} conversations)…`);
      }
    };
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
