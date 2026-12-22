// ZaloClient history paths: connect replay (old_messages) → "history" + historical
// recalls, requestOldMessages page routing, and getGroupHistory undo filtering.
// Shapes mirror zca-js 2.2.0 listen.js: 510/511 replies are UserMessage/GroupMessage
// objects, and undos inside them are NOT split out by zca-js (content.deleteMsg).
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
    getGroupChatHistory: vi.fn(async () => ({ groupMsgs: [] as unknown[] })),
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

describe("getGroupHistory", () => {
  it("returns historical messages and emits recalls for undo records", async () => {
    const { client, api, recalls, limiter } = setup();
    api.getGroupChatHistory.mockResolvedValueOnce({
      groupMsgs: [
        { type: 1, threadId: "g1", isSelf: false, data: { msgId: "11", msgType: "webchat", uidFrom: "u2", ts: "1100", content: "hi" } },
        { type: 1, threadId: "g1", isSelf: true, data: { msgId: "12", msgType: "chat.undo", uidFrom: "selfuid", ts: "1200", content: { deleteMsg: 10, cliMsgId: 5 } } },
      ],
    });
    const msgs = await client.getGroupHistory("g1", 30);
    expect(limiter.acquire).toHaveBeenCalled();
    expect(msgs.map((m) => [m.msgId, m.historical])).toEqual([["11", true]]);
    expect(recalls).toEqual([expect.objectContaining({ threadId: "g1", threadType: "group", msgId: "10", isSelf: true, historical: true })]);
  });
});
