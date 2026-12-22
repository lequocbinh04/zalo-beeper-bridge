// SyncManager: history dispatch (dedup, historical flag, per-mode ordering) and the
// bounded DM backfill over requestOldMessages pages.
import { describe, expect, it, vi } from "vitest";
import { SyncManager, type SyncManagerDeps } from "../sync-manager.ts";
import type { ZaloMessage } from "../../zalo/types.ts";

const NOW = Date.now();
const HOUR = 3600_000;

function msg(msgId: string, timestamp: number, threadId = "peer1"): ZaloMessage {
  return { msgId, threadId, threadType: "user", senderId: threadId, timestamp, isSelf: false, content: { kind: "text", text: msgId } };
}

function setup(opts: { known?: string[]; oldest?: number | null; batch?: boolean; pages?: Array<ZaloMessage[] | null>; limits?: SyncManagerDeps["limits"] } = {}) {
  const handled: ZaloMessage[] = [];
  const pages = [...(opts.pages ?? [])];
  const zalo = {
    getPinnedThreadIds: vi.fn(async () => []),
    getAllGroupIds: vi.fn(async () => ["g1"]),
    getUserProfile: vi.fn(async () => null),
    getGroupName: vi.fn(async () => "G"),
    getGroupHistory: vi.fn(async () => [msg("g-1", NOW - 2 * HOUR, "g1"), msg("g-2", NOW - HOUR, "g1")]),
    requestOldMessagesPage: vi.fn(async (_type: string, _lastId: string | null, _timeoutMs?: number) => (pages.length ? pages.shift()! : [])),
  };
  const deps: SyncManagerDeps = {
    zalo: zalo as unknown as SyncManagerDeps["zalo"],
    portals: { getOrCreatePortal: vi.fn(async () => ({ room_id: "!r:x", thread_id: "t", thread_type: "group", name: null })) } as unknown as SyncManagerDeps["portals"],
    inbound: { handle: vi.fn((m: ZaloMessage) => handled.push(m)) },
    store: {
      hasMessage: (id: string) => (opts.known ?? []).includes(id),
      getPortalByThread: () => ({ room_id: "!r:x", thread_id: "t", thread_type: "user", name: null }),
      getOldestBridgedTs: () => opts.oldest ?? null,
    },
    supportsBatchSend: async () => opts.batch ?? true,
    notePending: vi.fn(),
    limits: opts.limits,
    paceMs: 0,
  };
  return { sync: new SyncManager(deps), handled, zalo, notePending: deps.notePending as ReturnType<typeof vi.fn> };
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
