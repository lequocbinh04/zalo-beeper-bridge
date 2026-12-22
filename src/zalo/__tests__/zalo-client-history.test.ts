// ZaloClient history paths: connect replay (old_messages) → "history" + historical
// recalls, requestOldMessages page routing, and getGroupHistory (getCloudMessage)
// paging + undo filtering. Shapes mirror zca-js 2.4.0: 510/511 replies and
// getCloudMessage pages are UserMessage/GroupMessage objects, and undos inside them
// are NOT split out by zca-js (content.deleteMsg).
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { API } from "zca-js";
import { ZaloClient, type ZaloRecallEvent } from "../zalo-client.ts";
import type { RateLimiter } from "../rate-limiter.ts";
import type { ZaloMessage } from "../types.ts";

function setup(opts: { debugLog?: (m: string, ...a: unknown[]) => void } = {}) {
  const listener = new EventEmitter() as EventEmitter & Record<string, ReturnType<typeof vi.fn>>;
  listener.start = vi.fn();
  listener.stop = vi.fn();
  listener.requestOldMessages = vi.fn();
  const api = {
    listener,
    getOwnId: vi.fn(() => "selfuid"),
    getCloudMessage: vi.fn(async (_groupId: string, _lastMsgId?: string, _options?: { isOld?: number }): Promise<Record<string, unknown>> => ({ groupMsgs: [], hasMore: 0 })),
  };
  const limiter = { acquire: vi.fn(async () => {}) };
  const client = new ZaloClient({
    credsPath: "/tmp/unused-creds.json",
    messagesPerMinute: 6000,
    rateLimiter: limiter as unknown as RateLimiter,
    debugLog: opts.debugLog,
  });
  (client as unknown as { api: API }).api = api as unknown as API;
  client.startListening();
  listener.emit("connected"); // ListenerManager → listenerState "connected"
  const history: ZaloMessage[][] = [];
  const recalls: ZaloRecallEvent[] = [];
  client.on("history", (m) => history.push(m));
  client.on("recall", (r) => recalls.push(r));
  const messages: ZaloMessage[] = [];
  client.on("message", (m) => messages.push(m));
  return { client, listener, api, limiter, history, recalls, messages };
}

const userMsg = (msgId: string, ts: number, content: unknown = `text ${msgId}`) => ({
  type: 0,
  threadId: "peer1",
  isSelf: false,
  data: { msgId, cliMsgId: `c${msgId}`, msgType: "webchat", uidFrom: "peer1", idTo: "selfuid", ts: String(ts), content },
});

describe("old_messages (connect replay / requestOldMessages reply)", () => {
  it("emits one oldest-first 'history' batch marked historical — never live 'message' events", () => {
    const { listener, history, messages } = setup();
    listener.emit("old_messages", [userMsg("3", 3000), userMsg("1", 1000), userMsg("2", 2000)], 0);

    expect(messages).toHaveLength(0);
    expect(history).toHaveLength(1);
    expect(history[0]!.map((m) => m.msgId)).toEqual(["1", "2", "3"]);
    expect(history[0]!.every((m) => m.historical === true)).toBe(true);
    expect(history[0]![0]!.timestamp).toBe(1000); // the real Zalo time, not "now"
  });

  it("turns undo records inside the replay into historical recall events", () => {
    const { listener, history, recalls } = setup();
    listener.emit("old_messages", [userMsg("1", 1000), userMsg("9", 1500, { deleteMsg: 1, cliMsgId: "c1", globalMsgId: 1 })], 0);

    expect(recalls).toEqual([
      { threadId: "peer1", threadType: "user", msgId: "1", cliMsgId: "c1", isSelf: false, actorId: "peer1", historical: true },
    ]);
    expect(history[0]!.map((m) => m.msgId)).toEqual(["1"]); // the undo is not a message
  });

  it("logs unsupported payloads at debug level for live capture", () => {
    const debugLog = vi.fn();
    const { listener } = setup({ debugLog });
    listener.emit("old_messages", [{ ...userMsg("5", 1), data: { ...userMsg("5", 1).data, msgType: "chat.mystery", content: { x: 1 } } }], 0);
    expect(debugLog.mock.calls.some((c) => String(c[0]).includes("unsupported history payload"))).toBe(true);
  });
});

describe("raw payload capture (debug only)", () => {
  const voiceMsg = {
    ...userMsg("7", 7000),
    data: { ...userMsg("7", 7000).data, msgType: "chat.voice", content: { href: "https://voice.zdn.vn/secret.m4a", params: "{}" } },
  };

  it("hands unverified media payloads to the debugLog sink", () => {
    const debugLog = vi.fn();
    const { listener } = setup({ debugLog });
    listener.emit("message", voiceMsg);
    expect(debugLog.mock.calls.some((c) => String(c[0]).includes("voice message payload"))).toBe(true);
  });

  it("never writes them to the console when debug logging is off (CDN links, phones, GPS)", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { listener, messages } = setup(); // no debugLog sink
    listener.emit("message", voiceMsg);
    expect(messages[0]?.content.kind).toBe("voice");
    const printed = [...debug.mock.calls, ...log.mock.calls].map((c) => c.join(" "));
    expect(printed.some((line) => line.includes("secret.m4a"))).toBe(false);
    debug.mockRestore();
    log.mockRestore();
  });
});

describe("requestOldMessagesPage", () => {
  it("sends a rate-limited request and receives the reply instead of the 'history' event", async () => {
    const { client, listener, limiter, history } = setup();
    const pending = client.requestOldMessagesPage("user", "500", 1000);
    await vi.waitFor(() => expect(listener.requestOldMessages).toHaveBeenCalledWith(0, "500"));
    expect(limiter.acquire).toHaveBeenCalled();

    listener.emit("old_messages", [userMsg("2", 2000), userMsg("1", 1000)], 0);
    const page = await pending;
    expect(page?.map((m) => m.msgId)).toEqual(["1", "2"]);
    expect(history).toHaveLength(0);
  });

  it("does not take a reply of the other thread type", async () => {
    const { client, listener, history } = setup();
    const pending = client.requestOldMessagesPage("user", null, 50);
    await vi.waitFor(() => expect(listener.requestOldMessages).toHaveBeenCalled());
    listener.emit("old_messages", [{ ...userMsg("7", 7), type: 1, threadId: "g1" }], 1);
    expect(history).toHaveLength(1);
    expect(await pending).toBeNull(); // timed out
  });

  it("returns null without a connected listener", async () => {
    const { client, listener } = setup();
    client.stopListening();
    expect(await client.requestOldMessagesPage("user", null, 50)).toBeNull();
    expect(listener.requestOldMessages).not.toHaveBeenCalled();
  });
});

const groupMsg = (msgId: string, ts: number, extra: { uidFrom?: string; isSelf?: boolean; content?: unknown; msgType?: string } = {}) => ({
  type: 1,
  threadId: "g1",
  isSelf: extra.isSelf ?? false,
  data: { msgId, msgType: extra.msgType ?? "webchat", uidFrom: extra.uidFrom ?? "u2", idTo: "g1", ts: String(ts), content: extra.content ?? `text ${msgId}` },
});

describe("getGroupHistory (zca-js getCloudMessage)", () => {
  it("returns historical messages and emits recalls for undo records", async () => {
    const { client, api, recalls, limiter } = setup();
    api.getCloudMessage.mockResolvedValueOnce({
      groupMsgs: [
        groupMsg("11", 1100, { content: "hi" }),
        groupMsg("12", 1200, { isSelf: true, uidFrom: "selfuid", msgType: "chat.undo", content: { deleteMsg: 10, cliMsgId: 5 } }),
      ],
      hasMore: 0,
      lastMsgId: "11",
      isOld: 0,
      isFiltered: 0,
    });
    const msgs = await client.getGroupHistory("g1", 30);
    expect(api.getCloudMessage).toHaveBeenCalledWith("g1", undefined, undefined); // newest page first
    expect(limiter.acquire).toHaveBeenCalledTimes(1);
    expect(msgs.map((m) => [m.msgId, m.historical])).toEqual([["11", true]]);
    expect(recalls).toEqual([expect.objectContaining({ threadId: "g1", threadType: "group", msgId: "10", isSelf: true, historical: true })]);
  });

  it("follows the lastMsgId/isOld cursor until it has `count` messages, newest kept, oldest-first", async () => {
    const { client, api, limiter } = setup();
    const page1 = Array.from({ length: 50 }, (_, i) => groupMsg(String(200 - i), 2000 - i)); // 200..151
    const page2 = Array.from({ length: 50 }, (_, i) => groupMsg(String(150 - i), 1950 - i)); // 150..101
    api.getCloudMessage
      .mockResolvedValueOnce({ groupMsgs: page1, hasMore: 1, lastMsgId: "151", isOld: 1, isFiltered: 0 })
      .mockResolvedValueOnce({ groupMsgs: page2, hasMore: 1, lastMsgId: "101", isOld: 1, isFiltered: 0 });

    const msgs = await client.getGroupHistory("g1", 60);
    expect(api.getCloudMessage.mock.calls).toEqual([
      ["g1", undefined, undefined],
      ["g1", "151", { isOld: 1 }],
    ]);
    expect(limiter.acquire).toHaveBeenCalledTimes(2); // one token per page
    expect(msgs).toHaveLength(60);
    expect(msgs[0]!.msgId).toBe("141");
    expect(msgs.at(-1)!.msgId).toBe("200");
    expect(msgs.every((m, i) => i === 0 || m.timestamp > msgs[i - 1]!.timestamp)).toBe(true);
  });

  it("stops on hasMore=0, a repeated cursor, or a filtered empty page", async () => {
    const { client, api } = setup();
    api.getCloudMessage
      .mockResolvedValueOnce({ groupMsgs: [groupMsg("5", 500)], hasMore: 1, lastMsgId: "5", isOld: 0, isFiltered: 0 })
      .mockResolvedValueOnce({ groupMsgs: [], hasMore: 1, lastMsgId: "4", isOld: 1, isFiltered: 1 });
    expect((await client.getGroupHistory("g1", 200)).map((m) => m.msgId)).toEqual(["5"]);
    expect(api.getCloudMessage).toHaveBeenCalledTimes(2);

    api.getCloudMessage.mockClear();
    api.getCloudMessage
      .mockResolvedValueOnce({ groupMsgs: [groupMsg("5", 500)], hasMore: 1, lastMsgId: "5", isOld: 0, isFiltered: 0 })
      .mockResolvedValueOnce({ groupMsgs: [groupMsg("5", 500)], hasMore: 1, lastMsgId: "5", isOld: 0, isFiltered: 0 });
    expect((await client.getGroupHistory("g1", 200)).map((m) => m.msgId)).toEqual(["5"]); // overlap deduped
    expect(api.getCloudMessage).toHaveBeenCalledTimes(2);
  });

  it("treats -69 'Stop retry' as the end of history without a warning; other errors warn and return what it has", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { client, api } = setup();
      api.getCloudMessage
        .mockResolvedValueOnce({ groupMsgs: [groupMsg("7", 700)], hasMore: 1, lastMsgId: "7", isOld: 1, isFiltered: 0 })
        .mockRejectedValueOnce(Object.assign(new Error("Stop retry"), { code: -69 }));
      expect((await client.getGroupHistory("g1", 200)).map((m) => m.msgId)).toEqual(["7"]);
      expect(warn).not.toHaveBeenCalled();

      api.getCloudMessage.mockRejectedValueOnce(Object.assign(new Error("Request failed with status code 404"), { code: null }));
      expect(await client.getGroupHistory("g1", 30)).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("getCloudMessage(g1) failed"), expect.any(String));
    } finally {
      warn.mockRestore();
    }
  });

  it("marks messages from the account's own uid as isSelf even when zca-js did not", async () => {
    const { client, api } = setup();
    api.getCloudMessage.mockResolvedValueOnce({
      groupMsgs: [groupMsg("21", 2100, { uidFrom: "selfuid", isSelf: false }), groupMsg("22", 2200)],
      hasMore: 0,
      lastMsgId: "21",
      isOld: 0,
      isFiltered: 0,
    });
    const msgs = await client.getGroupHistory("g1", 30);
    expect(msgs.map((m) => [m.msgId, m.isSelf])).toEqual([
      ["21", true],
      ["22", false],
    ]);
  });
});

describe("syncHistory (zca-js syncMessages — sync from phone)", () => {
  function withSync(response: unknown | Error) {
    const ctx = setup();
    const syncMessages = vi.fn(async (opts: { onProgress?: (p: unknown) => void }) => {
      opts.onProgress?.({ type: "device_status", status: 3 }); // SyncDeviceStatus.WaitingConfirm
      opts.onProgress?.({ type: "device_status", status: 4 }); // Confirmed
      opts.onProgress?.({ type: "conversations", total: 1 });
      if (response instanceof Error) throw response;
      return response;
    });
    (ctx.api as unknown as Record<string, unknown>).syncMessages = syncMessages;
    return { ...ctx, syncMessages };
  }

  it("asks the phone as a recognisable device, maps progress, converts and emits recalls", async () => {
    const { client, syncMessages, limiter, recalls } = withSync({
      conversations: [
        {
          threadId: "peer1",
          type: 0,
          lastTs: 3,
          lastMsgId: "3",
          lastCliMsgId: "3",
          respondedByMe: true,
          partition: "oneone/X",
          messages: [
            { msgId: "1", cliMsgId: "11", uidFrom: "selfuid", ts: 1, msgType: 0, status: 3, content: "mine" },
            { msgId: "2", cliMsgId: "12", uidFrom: "peer1", ts: 2, msgType: 36, status: 4, content: "" },
          ],
        },
      ],
      errors: [{ partition: "group/Y", code: -1 }],
    });
    const progress: unknown[] = [];
    const res = await client.syncHistory({ fromMs: 123, onProgress: (p) => progress.push(p) });

    expect(limiter.acquire).toHaveBeenCalled();
    expect(syncMessages).toHaveBeenCalledWith(expect.objectContaining({ from: 123, deviceName: "Beeper bridge" }));
    expect(progress).toEqual([
      { type: "device", status: "waiting-confirm" },
      { type: "device", status: "confirmed" },
      { type: "conversations", total: 1 },
    ]);
    expect(res.conversations[0]!.messages.map((m) => [m.msgId, m.isSelf, m.historical])).toEqual([["1", true, true]]);
    expect(recalls).toEqual([expect.objectContaining({ msgId: "2", threadId: "peer1", historical: true })]);
    expect(res.phoneErrors).toBe(1);
    expect(res.stats).toMatchObject({ conversations: 1, messages: 1, recalls: 1 });
  });

  it("refuses without a connected listener and passes zca-js failures through", async () => {
    const { client, syncMessages } = withSync(Object.assign(new Error("The sync request was rejected on the phone"), { code: 6 }));
    await expect(client.syncHistory({ fromMs: 1 })).rejects.toMatchObject({ code: 6 });

    client.stopListening();
    await expect(client.syncHistory({ fromMs: 1 })).rejects.toThrow("Listener is not connected");
    expect(syncMessages).toHaveBeenCalledTimes(1);
  });
});
