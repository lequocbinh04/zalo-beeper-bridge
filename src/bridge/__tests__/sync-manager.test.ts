// SyncManager: pinned/group target selection, history dispatch (dedup, historical
// flag, per-mode ordering) and the bounded DM backfill over requestOldMessages pages.
import { describe, expect, it, vi } from "vitest";
import { SyncManager, type SyncManagerDeps } from "../sync-manager.ts";
import type { ZaloMessage } from "../../zalo/types.ts";
import type { HistorySyncResult, PinnedThread } from "../../zalo/zalo-client.ts";
import type { ConvertedConversation } from "../../zalo/sync-history.ts";

const NOW = Date.now();
const HOUR = 3600_000;

function msg(msgId: string, timestamp: number, threadId = "peer1"): ZaloMessage {
  return { msgId, threadId, threadType: "user", senderId: threadId, timestamp, isSelf: false, content: { kind: "text", text: msgId } };
}

function setup(opts: {
  known?: string[];
  oldest?: number | null;
  batch?: boolean;
  pages?: Array<ZaloMessage[] | null>;
  limits?: SyncManagerDeps["limits"];
  pinned?: PinnedThread[];
  groups?: string[] | null;
  synced?: HistorySyncResult | Error;
  existingPortals?: string[];
} = {}) {
  const handled: ZaloMessage[] = [];
  const pages = [...(opts.pages ?? [])];
  const zalo = {
    getPinnedThreadIds: vi.fn(async (): Promise<PinnedThread[]> => opts.pinned ?? []),
    getAllGroupIds: vi.fn(async () => (opts.groups === undefined ? ["g1"] : opts.groups)),
    getUserProfile: vi.fn(async () => null),
    getGroupName: vi.fn(async () => "G"),
    getGroupHistory: vi.fn(async () => [msg("g-1", NOW - 2 * HOUR, "g1"), msg("g-2", NOW - HOUR, "g1")]),
    requestOldMessagesPage: vi.fn(async (_type: string, _lastId: string | null, _timeoutMs?: number) => (pages.length ? pages.shift()! : [])),
    syncHistory: vi.fn(async (o: { fromMs: number; onProgress?: (p: unknown) => void }): Promise<HistorySyncResult> => {
      o.onProgress?.({ type: "device", status: "waiting-confirm" });
      o.onProgress?.({ type: "device", status: "waiting-confirm" }); // repeated status is announced once
      o.onProgress?.({ type: "device", status: "confirmed" });
      o.onProgress?.({ type: "conversations", total: 2 });
      o.onProgress?.({ type: "messages", conversations: 2, totalConversations: 2, messages: 3 });
      if (opts.synced instanceof Error) throw opts.synced;
      return opts.synced ?? { conversations: [], stats: { conversations: 0, messages: 0, recalls: 0, unsupported: 0, unresolved: 0, dropped: 0 }, phoneErrors: 0 };
    }),
  };
  const drained: string[] = [];
  const deps: SyncManagerDeps = {
    zalo: zalo as unknown as SyncManagerDeps["zalo"],
    portals: { getOrCreatePortal: vi.fn(async () => ({ room_id: "!r:x", thread_id: "t", thread_type: "group", name: null })) } as unknown as SyncManagerDeps["portals"],
    inbound: {
      handle: vi.fn((m: ZaloMessage) => handled.push(m)),
      enqueue: vi.fn(async (threadId: string) => {
        drained.push(threadId);
      }),
    },
    store: {
      hasMessage: (id: string) => (opts.known ?? []).includes(id),
      getPortalByThread: (threadId: string) =>
        opts.existingPortals === undefined || opts.existingPortals.includes(threadId) ? { room_id: "!r:x", thread_id: threadId, thread_type: "user", name: null } : undefined,
      getOldestBridgedTs: () => opts.oldest ?? null,
    },
    supportsBatchSend: async () => opts.batch ?? true,
    notePending: vi.fn(),
    limits: opts.limits,
    paceMs: 0,
  };
  return { sync: new SyncManager(deps), handled, drained, zalo, portals: deps.portals as unknown as { getOrCreatePortal: ReturnType<typeof vi.fn> }, notePending: deps.notePending as ReturnType<typeof vi.fn> };
}

describe("SyncManager.dispatchHistory", () => {
  it("skips already-bridged/tombstoned msgIds and duplicates, and marks the rest historical", async () => {
    const { sync, handled } = setup({ known: ["b"] });
    const queued = await sync.dispatchHistory([msg("a", 1), msg("b", 2), msg("a", 1), msg("c", 3)]);
    expect(queued).toBe(2);
    expect(handled.map((m) => [m.msgId, m.historical])).toEqual([["a", true], ["c", true]]);
  });

  it("orders older-than-bridged history newest-first under batch_send, oldest-first in ts mode", async () => {
    const input = [msg("a", 10), msg("b", 20), msg("c", 30), msg("d", 40)];
    const batch = setup({ oldest: 25, batch: true });
    await batch.sync.dispatchHistory(input);
    expect(batch.handled.map((m) => m.msgId)).toEqual(["b", "a", "c", "d"]);

    const ts = setup({ oldest: 25, batch: false });
    await ts.sync.dispatchHistory(input);
    expect(ts.handled.map((m) => m.msgId)).toEqual(["a", "b", "c", "d"]);
  });
});

describe("SyncManager quiet vs. catch-up history", () => {
  it("registers the connect replay as NOT quiet (missed messages may notify), only fresh messages", async () => {
    const { sync, notePending } = setup({ known: ["b"] });
    await sync.dispatchHistory([msg("a", 1), msg("b", 2)]);
    expect(notePending).toHaveBeenCalledWith([expect.objectContaining({ msgId: "a" })], { quiet: false });
  });

  it("registers sync-command backfill (groups and DMs) as quiet", async () => {
    const { sync, notePending } = setup({ pages: [[msg("401", NOW - HOUR)]] });
    await sync.run();
    expect(notePending.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(notePending.mock.calls.every((c) => (c[1] as { quiet: boolean }).quiet === true)).toBe(true);
  });
});

describe("SyncManager.run — DM backfill", () => {
  it("pages backwards from the oldest msgId and stops at the count limit", async () => {
    const { sync, handled, zalo } = setup({
      limits: { dmMaxMessages: 3, dmMaxPages: 5 },
      pages: [
        [msg("105", NOW - 1 * HOUR), msg("104", NOW - 2 * HOUR)],
        [msg("103", NOW - 3 * HOUR), msg("102", NOW - 4 * HOUR)],
      ],
    });
    const summary = await sync.run();

    expect(zalo.requestOldMessagesPage.mock.calls.map((c) => c[1])).toEqual([null, "104"]);
    const dm = handled.filter((m) => m.threadId === "peer1").map((m) => m.msgId);
    expect(dm).toEqual(["103", "104", "105"]); // newest 3, delivered oldest-first into an empty room
    expect(summary).toContain("stopped: count limit");
  });

  it("drops messages past the age limit and stops paging there", async () => {
    const { sync, handled, zalo } = setup({
      limits: { dmMaxAgeMs: 24 * HOUR },
      pages: [[msg("201", NOW - HOUR), msg("200", NOW - 48 * HOUR)]],
    });
    const summary = await sync.run();
    expect(zalo.requestOldMessagesPage).toHaveBeenCalledTimes(1);
    expect(handled.filter((m) => m.threadId === "peer1").map((m) => m.msgId)).toEqual(["201"]);
    expect(summary).toContain("stopped: age limit");
  });

  it("stops when a page brings nothing new (undocumented pagination must not loop)", async () => {
    const page = [msg("301", NOW - HOUR)];
    const { sync, zalo } = setup({ pages: [page, page, page] });
    const summary = await sync.run();
    expect(zalo.requestOldMessagesPage).toHaveBeenCalledTimes(2);
    expect(summary).toContain("stopped: no older messages");
  });

  it("reports a missing reply and can be disabled", async () => {
    const noReply = setup({ pages: [null] });
    expect(await noReply.sync.run()).toContain("listener not connected");

    const off = setup({ limits: { dmMaxMessages: 0 } });
    expect(await off.sync.run()).toContain("DM backfill skipped (disabled in config)");
    expect(off.zalo.requestOldMessagesPage).not.toHaveBeenCalled();
  });

  it("still backfills group history through the same dispatch", async () => {
    const { sync, handled } = setup({ limits: { dmMaxMessages: 0 } });
    await sync.run();
    expect(handled.filter((m) => m.threadId === "g1").map((m) => [m.msgId, m.historical])).toEqual([["g-1", true], ["g-2", true]]);
  });
});

describe("SyncManager.run — targets", () => {
  it("syncs pinned DMs and groups by their decoded type, without duplicating a pinned top group", async () => {
    const { sync, zalo, portals } = setup({
      limits: { dmMaxMessages: 0, groupMessages: 0 },
      pinned: [
        { threadId: "4399822674733002765", threadType: "user" },
        { threadId: "777", threadType: "group" }, // pinned group outside the top-N list
        { threadId: "g1", threadType: "group" },
      ],
    });
    const summary = await sync.run();

    expect(zalo.getUserProfile).toHaveBeenCalledTimes(1);
    expect(zalo.getUserProfile).toHaveBeenCalledWith("4399822674733002765"); // the raw uid, never "u…"
    const created = portals.getOrCreatePortal.mock.calls.map((c) => {
      const ctx = c[0] as { threadId: string; threadType: string; senderId: string };
      return [ctx.threadId, ctx.threadType, ctx.senderId];
    });
    expect(created).toEqual([
      ["4399822674733002765", "user", "4399822674733002765"],
      ["777", "group", ""],
      ["g1", "group", ""],
    ]);
    expect(summary).toContain("3/3 conversations (3 pinned");
  });

  it("still syncs pinned conversations when the group list cannot be fetched", async () => {
    const { sync, portals } = setup({
      limits: { dmMaxMessages: 0, groupMessages: 0 },
      groups: null,
      pinned: [{ threadId: "555", threadType: "group" }],
    });
    const summary = await sync.run();
    expect(portals.getOrCreatePortal).toHaveBeenCalledTimes(1);
    expect(portals.getOrCreatePortal).toHaveBeenCalledWith(expect.objectContaining({ threadId: "555", threadType: "group" }));
    expect(summary).toContain("could not fetch the group list");
  });
});

describe("SyncManager.runHistory (sync from phone)", () => {
  const conversation = (threadId: string, threadType: "user" | "group", ids: string[]): ConvertedConversation => ({
    threadId,
    threadType,
    lastTs: NOW,
    messages: ids.map((id, i) => ({ ...msg(id, NOW - (ids.length - i) * HOUR, threadId), threadType, historical: true })),
    recalls: [],
  });
  const result = (conversations: ConvertedConversation[], over: Partial<HistorySyncResult> = {}): HistorySyncResult => ({
    conversations,
    stats: { conversations: conversations.length, messages: conversations.reduce((n, c) => n + c.messages.length, 0), recalls: 1, unsupported: 0, unresolved: 0, dropped: 0 },
    phoneErrors: 0,
    ...over,
  });

  it("posts confirm/progress updates, creates missing portals, dispatches quietly, waits for delivery, then summarises", async () => {
    const posts: string[] = [];
    const { sync, zalo, portals, handled, drained, notePending } = setup({
      existingPortals: ["peer1"],
      known: ["d-1"],
      synced: result([conversation("peer1", "user", ["d-1", "d-2"]), conversation("g9", "group", ["g9-1"]), conversation("empty", "user", [])]),
    });
    const summary = await sync.runHistory({ days: 30, report: async (t) => void posts.push(t) });

    const fromMs = (zalo.syncHistory.mock.calls[0]![0] as { fromMs: number }).fromMs;
    expect(Math.round((NOW - fromMs) / (24 * HOUR))).toBe(30);
    expect(posts[0]).toMatch(/last 30 days.*confirm the sync request from "Beeper bridge"/i);
    expect(posts.filter((p) => p.startsWith("Confirm the sync on your phone"))).toHaveLength(1);
    expect(posts.some((p) => p.includes("Confirmed on the phone"))).toBe(true);
    expect(posts.some((p) => p.includes("2 conversations in that period"))).toBe(true);
    expect(posts.some((p) => p.includes("Received 3 messages (2/2 conversations)"))).toBe(true);

    // only the group lacked a portal; the empty conversation is ignored
    expect(portals.getOrCreatePortal).toHaveBeenCalledTimes(1);
    expect(portals.getOrCreatePortal).toHaveBeenCalledWith(expect.objectContaining({ threadId: "g9", threadType: "group" }));
    expect(handled.map((m) => m.msgId)).toEqual(["d-2", "g9-1"]); // d-1 already bridged
    expect(notePending.mock.calls.every((c) => (c[1] as { quiet: boolean }).quiet)).toBe(true);
    expect(drained).toEqual(["peer1", "g9"]);
    expect(summary).toContain("Bridged 2 new messages into 2 conversations (1 were already bridged)");
    expect(summary).toContain("1 recalled");
  });

  it("defaults to the configured days and clamps to the maximum", async () => {
    const posts: string[] = [];
    const { sync, zalo } = setup({ limits: { historyDefaultDays: 14, historyMaxDays: 90 } });
    await sync.runHistory({ report: async (t) => void posts.push(t) });
    await sync.runHistory({ days: 365, report: async (t) => void posts.push(t) });
    const days = zalo.syncHistory.mock.calls.map((c) => Math.round((NOW - (c[0] as { fromMs: number }).fromMs) / (24 * HOUR)));
    expect(days).toEqual([14, 90]);
    expect(posts.some((p) => p.startsWith("Capped at 90 days."))).toBe(true);
  });

  it("only bridges the most recent conversations up to the cap", async () => {
    const { sync, handled } = setup({
      limits: { historyMaxConversations: 1 },
      synced: result([conversation("peer1", "user", ["a"]), conversation("peer2", "user", ["b"])]),
    });
    const summary = await sync.runHistory({ report: async () => {} });
    expect(handled.map((m) => m.threadId)).toEqual(["peer1"]);
    expect(summary).toContain("Only the 1 most recent conversations were bridged");
  });

  it("explains a failed sync instead of throwing, and nothing is dispatched", async () => {
    const { sync, handled } = setup({ synced: Object.assign(new Error("The sync request was rejected on the phone"), { code: 6 }) });
    const summary = await sync.runHistory({ report: async () => {} });
    expect(summary).toMatch(/rejected on your phone/);
    expect(handled).toHaveLength(0);
  });

  it("refuses to overlap with a running sync", async () => {
    const { sync } = setup();
    const first = sync.run();
    expect(await sync.runHistory({ report: async () => {} })).toMatch(/already running/);
    await first;
  });

  it("'sync' points to 'history' when it found nothing", async () => {
    const { sync, zalo } = setup({ limits: { dmMaxMessages: 0 } });
    zalo.getGroupHistory.mockResolvedValue([]);
    expect(await sync.run()).toContain("send 'history'");
  });
});
