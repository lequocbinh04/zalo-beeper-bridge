// Synced-from-phone history → normalized messages. Fixtures follow zca-js 2.4.0's
// SyncedConversation/SyncedMessage types (apis/syncMessages.d.ts, sync/proto.d.ts):
// ids as strings, numeric mobile msgType, attachments in meta.attachs.
import { describe, expect, it, vi } from "vitest";
import { SyncMessageStatus, ThreadType, type SyncedConversation, type SyncedMessage } from "zca-js";
import { SYNC_STATUS_FAIL, SYNC_TYPE_UNDO, convertSyncedConversation, describeSyncFailure, emptyStats, syncedMessageKey } from "../sync-history.ts";

const OWN = "1000";
const PEER = "2000";

function msg(over: Partial<SyncedMessage>): SyncedMessage {
  return { msgId: "7001", cliMsgId: "1700000000001", uidFrom: PEER, ts: 1_700_000_000_000, msgType: 0, status: SyncMessageStatus.Received, content: "hi", ...over };
}

function conv(messages: SyncedMessage[], over: Partial<SyncedConversation> = {}): SyncedConversation {
  return { threadId: PEER, type: ThreadType.User, lastTs: 1_700_000_999_000, lastMsgId: "7999", lastCliMsgId: "1", respondedByMe: true, partition: "oneone/NOISED", messages, ...over };
}

const attachMeta = (attach: Record<string, unknown>) => ({ attachs: [attach], mentions: [] });

function convert(messages: SyncedMessage[], over: Partial<SyncedConversation> = {}) {
  const stats = emptyStats();
  const debugLog = vi.fn();
  const out = convertSyncedConversation(conv(messages, over), OWN, stats, debugLog);
  return { out, stats, debugLog };
}

describe("convertSyncedConversation", () => {
  it("keeps zca-js's own constants (failed status, undo type)", () => {
    expect(SYNC_STATUS_FAIL).toBe(SyncMessageStatus.Fail);
    expect(SYNC_TYPE_UNDO).toBe(36);
  });

  it("converts text, marking own messages isSelf from the decoded uidFrom, oldest-first and historical", () => {
    const { out } = convert([msg({ msgId: "2", ts: 2_000, uidFrom: OWN, content: "mine" }), msg({ msgId: "1", ts: 1_000, content: "theirs" })]);
    expect(out?.messages.map((m) => [m.msgId, m.isSelf, m.senderId, m.content, m.historical, m.rawMsgType])).toEqual([
      ["1", false, PEER, { kind: "text", text: "theirs" }, true, "webchat"],
      ["2", true, OWN, { kind: "text", text: "mine" }, true, "webchat"],
    ]);
    expect(out?.messages[0]?.timestamp).toBe(1_000); // the phone's time, not now
    expect(out?.threadType).toBe("user");
  });

  it("derives a stable dedup key from cliMsgId + thread when the phone has no global id", () => {
    const { out } = convert([msg({ msgId: "0", cliMsgId: "555" })]);
    expect(out?.messages[0]?.msgId).toBe(`sync-c555@${PEER}`);
    expect(syncedMessageKey(PEER, { msgId: "0", cliMsgId: "555" })).toBe(`sync-c555@${PEER}`);
    expect(syncedMessageKey(PEER, { msgId: "0", cliMsgId: "0" })).toBeNull();
  });

  it("maps mobile media types through the live normalizer", () => {
    const { out } = convert([
      msg({ msgId: "10", msgType: 3, content: "", meta: attachMeta({ href: "https://f.zdn.vn/p.jpg", thumb: "https://f.zdn.vn/t.jpg", params: JSON.stringify({ width: 800, height: 600 }), title: "caption" }) }),
      msg({ msgId: "11", msgType: 10, content: "", meta: attachMeta({ id: 46, catId: 10 }) }),
      msg({ msgId: "12", msgType: 19, content: "", meta: attachMeta({ href: "https://v.zdn.vn/v.mp4", thumb: "https://v.zdn.vn/t.jpg", params: JSON.stringify({ duration: 5000, video_width: 720, video_height: 1280 }) }) }),
      msg({ msgId: "13", msgType: 6, content: "", meta: attachMeta({ href: "https://v.zdn.vn/a.aac", params: JSON.stringify({ duration: 3000 }) }) }),
      msg({ msgId: "14", msgType: 22, content: "", meta: attachMeta({ href: "https://f.zdn.vn/doc.pdf", title: "doc.pdf", params: JSON.stringify({ fileSize: "1234", fileExt: "pdf" }) }) }),
      msg({ msgId: "15", msgType: 12, content: "", meta: attachMeta({ href: "https://example.com/a", title: "A page", action: "recommened.link" }) }),
      msg({ msgId: "16", msgType: 18, content: "", meta: attachMeta({ params: JSON.stringify({ latitude: 10.77, longitude: 106.69 }), title: "Ben Thanh" }) }),
      msg({ msgId: "17", msgType: 2, content: "", meta: attachMeta({ href: "https://f.zdn.vn/doodle.png", thumb: "https://f.zdn.vn/d-t.png" }) }),
      msg({ msgId: "18", msgType: 31, content: JSON.stringify({ href: "https://f.zdn.vn/q.jpg", thumb: "https://f.zdn.vn/qt.jpg" }) }), // no meta: JSON content
    ]);
    const kinds = Object.fromEntries(out!.messages.map((m) => [m.msgId, m.content]));
    expect(kinds["10"]).toMatchObject({ kind: "photo", url: "https://f.zdn.vn/p.jpg", width: 800, height: 600, caption: "caption" });
    expect(kinds["11"]).toEqual({ kind: "sticker", id: 46, catId: 10 });
    expect(kinds["12"]).toMatchObject({ kind: "video", url: "https://v.zdn.vn/v.mp4", durationMs: 5000, width: 720, height: 1280 });
    expect(kinds["13"]).toMatchObject({ kind: "voice", url: "https://v.zdn.vn/a.aac", durationMs: 3000 });
    expect(kinds["14"]).toMatchObject({ kind: "file", url: "https://f.zdn.vn/doc.pdf", name: "doc.pdf", size: 1234 });
    expect(kinds["15"]).toMatchObject({ kind: "link", url: "https://example.com/a", title: "A page" });
    expect(kinds["16"]).toMatchObject({ kind: "location", latitude: 10.77, longitude: 106.69, title: "Ben Thanh" });
    expect(kinds["17"]).toMatchObject({ kind: "photo", url: "https://f.zdn.vn/doodle.png" });
    expect(out!.messages.find((m) => m.msgId === "17")?.rawMsgType).toBe("chat.doodle");
    expect(kinds["18"]).toMatchObject({ kind: "photo", url: "https://f.zdn.vn/q.jpg" });
  });

  it("keeps quotes and resolved mentions; drops mentions zca-js could not resolve", () => {
    const { out } = convert(
      [
        msg({
          msgId: "20",
          content: "@Bob @All hi",
          meta: {
            attachs: [],
            mentions: [
              { uid: "3000", pos: 0, len: 4, type: 0 },
              { uid: "-1", pos: 5, len: 4, type: 1 },
              { uid: "NOISEDXYZ", pos: 0, len: 1, type: 0 },
            ],
            quote: { attach: "", ownerId: PEER, ts: 1, fromD: "Peer", cliMsgId: "9", globalMsgId: "6999", msg: "orig", cliMsgType: 1 },
          },
        }),
      ],
      { threadId: "g1", type: ThreadType.Group },
    );
    const m = out!.messages[0]!;
    expect(out!.threadType).toBe("group");
    expect(m.replyToMsgId).toBe("6999");
    expect(m.mentions).toEqual([
      { uid: "3000", pos: 0, len: 4 },
      { uid: "-1", pos: 5, len: 4 },
    ]);
  });

  it("turns recalled rows into historical recalls and skips failed, system and unattributable rows", () => {
    const { out, stats } = convert([
      msg({ msgId: "30", msgType: SYNC_TYPE_UNDO, uidFrom: OWN }),
      msg({ msgId: "31", status: SyncMessageStatus.Fail }),
      msg({ msgId: "32", msgType: 33 }),
      msg({ msgId: "33", uidFrom: null }),
      msg({ msgId: "0", cliMsgId: "0" }),
      msg({ msgId: "34", content: "" }),
      msg({ msgId: "35", content: "ok" }),
    ]);
    expect(out!.recalls).toEqual([{ threadId: PEER, threadType: "user", msgId: "30", cliMsgId: "1700000000001", isSelf: true, actorId: OWN, historical: true }]);
    expect(out!.messages.map((m) => m.msgId)).toEqual(["35"]);
    expect(stats).toMatchObject({ conversations: 1, messages: 1, recalls: 1, unresolved: 1, dropped: 4 });
  });

  it("falls back to unsupported for unknown types and logs the raw row at debug level", () => {
    const { out, stats, debugLog } = convert([msg({ msgId: "40", msgType: 99, content: "{}", meta: attachMeta({ action: "mystery" }) })]);
    expect(out!.messages[0]!.content).toEqual({ kind: "unsupported", msgType: "sync.99" });
    expect(stats.unsupported).toBe(1);
    expect(debugLog.mock.calls[0]![0]).toContain("mobile type 99");
  });

  it("skips a conversation whose id Zalo could not resolve", () => {
    const stats = emptyStats();
    expect(convertSyncedConversation(conv([msg({}), msg({ msgId: "2" })], { threadId: null }), OWN, stats)).toBeNull();
    expect(stats.unresolved).toBe(2);
  });
});

describe("describeSyncFailure", () => {
  const zaloError = (message: string, code?: number) => Object.assign(new Error(message), { code: code ?? null });

  it.each([
    [zaloError("The sync request was rejected on the phone", 6), "rejected", /rejected on your phone/],
    [zaloError("The sync was cancelled on the phone", 7), "rejected", /cancelled on your phone/],
    [zaloError("The phone is busy syncing with another device", 8), "busy", /busy/],
    [zaloError("Listener is not connected, call `api.listener.start()` first"), "not-connected", /connection isn't up/],
    [zaloError("The phone did not answer the sync request, make sure it is online"), "phone-offline", /didn't answer/],
    [zaloError("The phone did not come back online in time"), "phone-offline", /didn't answer/],
    [zaloError("The sync request was not confirmed on the phone in time"), "confirm-timeout", /within 2 minutes/],
    [zaloError("The phone did not send the keys to decrypt the sync data"), "decrypt", /couldn't be downloaded or decrypted/],
    [zaloError("libzproto crashed: boom"), "decrypt", /decrypted/],
    [zaloError("Failed to download sync data: 403"), "decrypt", /downloaded/],
    [zaloError("The phone stopped sending sync data"), "interrupted", /stopped sending/],
    [zaloError("Zalo refused the sync request: nope", 114), "refused", /refused/],
    [zaloError("something else"), "unknown", /History sync failed: something else/],
  ])("%s → %s", (err, reason, message) => {
    const described = describeSyncFailure(err);
    expect(described.reason).toBe(reason);
    expect(described.message).toMatch(message);
  });
});
