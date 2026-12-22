// HistoricalSender: /versions feature detection, batch_send vs ts-massaged sends,
// backward/forward placement, deterministic ids, and the intent wrapper's passthrough.
import { describe, expect, it, vi } from "vitest";
import type { Intent } from "matrix-appservice-bridge";
import { BATCH_SENDING_FEATURE, HistoricalSender, deterministicEventId, orderForBackfill, type RawMatrixClient } from "../historical-send.ts";

const ROOM = "!room:beeper.local";

function botClient(opts: { batch?: boolean; versionsFail?: boolean; batchError?: unknown; eventIds?: string[] } = {}) {
  const doRequest = vi.fn(async (method: string, endpoint: string, _qs?: unknown, _body?: unknown): Promise<unknown> => {
    if (method === "GET" && endpoint === "/_matrix/client/versions") {
      if (opts.versionsFail) throw new Error("network down");
      return { versions: ["v1.11"], unstable_features: { [BATCH_SENDING_FEATURE]: opts.batch ?? true } };
    }
    if (method === "POST" && endpoint.endsWith("/batch_send")) {
      if (opts.batchError) throw opts.batchError;
      return opts.eventIds ? { event_ids: opts.eventIds } : {};
    }
    throw new Error(`unexpected ${method} ${endpoint}`);
  });
  return { doRequest } satisfies RawMatrixClient;
}

function fakeIntent(userId = "@sh-zalo_42:beeper.local") {
  const matrixClient = { doRequest: vi.fn(async () => ({ event_id: "$ts-sent" })) };
  const intent = {
    userId,
    matrixClient,
    ensureRegistered: vi.fn(async () => undefined),
    join: vi.fn(async () => ROOM),
    uploadContent: vi.fn(async function (this: unknown) {
      // proves passthrough calls are bound to the real intent, not the Proxy
      return this === intent ? "mxc://x/bound" : "mxc://x/unbound";
    }),
    sendMessage: vi.fn(async () => ({ event_id: "$live" })),
    sendEvent: vi.fn(async () => ({ event_id: "$live" })),
  };
  return intent;
}

function makeSender(client: RawMatrixClient, oldest: number | null = null) {
  const recordZaloTs = vi.fn();
  const sender = new HistoricalSender({ botClient: () => client, getOldestBridgedTs: () => oldest, recordZaloTs });
  return { sender, recordZaloTs };
}

describe("orderForBackfill", () => {
  const m = (msgId: string, timestamp: number) => ({ msgId, timestamp });

  it("sends oldest-first when everything appends (ts mode or empty room)", () => {
    const input = [m("c", 30), m("a", 10), m("b", 20)];
    expect(orderForBackfill(input, 15, false).map((x) => x.msgId)).toEqual(["a", "b", "c"]);
    expect(orderForBackfill(input, null, true).map((x) => x.msgId)).toEqual(["a", "b", "c"]);
  });

  it("sends older-than-bridged history newest-first for backward batches, the rest oldest-first", () => {
    const input = [m("a", 10), m("d", 40), m("b", 20), m("c", 30)];
    // oldest bridged = 25: a,b go before the room's start (inserted one by one → reversed), c,d append
    expect(orderForBackfill(input, 25, true).map((x) => x.msgId)).toEqual(["b", "a", "c", "d"]);
  });
});

describe("deterministicEventId", () => {
  it("matches the mautrix layout and is stable per (room, msg, part)", () => {
    const id = deterministicEventId(ROOM, "123", 0, "zalo.me");
    expect(id).toMatch(/^\$[A-Za-z0-9_-]{43}:zalo\.me$/);
    expect(deterministicEventId(ROOM, "123", 0, "zalo.me")).toBe(id);
    expect(deterministicEventId(ROOM, "123", 1, "zalo.me")).not.toBe(id);
  });
});

describe("HistoricalSender feature detection", () => {
  it("reads com.beeper.batch_sending from /versions once and caches it", async () => {
    const client = botClient({ batch: true });
    const { sender } = makeSender(client);
    expect(await sender.supportsBatchSend()).toBe(true);
    expect(await sender.supportsBatchSend()).toBe(true);
    expect(client.doRequest).toHaveBeenCalledTimes(1);
  });

  it("retries a transient probe failure with backoff instead of downgrading on one blip", async () => {
    const client = botClient({ batch: true });
    const real = client.doRequest.getMockImplementation()!;
    client.doRequest.mockImplementationOnce(async () => {
      throw Object.assign(new Error("ECONNRESET"), { statusCode: undefined });
    });
    client.doRequest.mockImplementationOnce(async () => {
      throw { statusCode: 502 };
    });
    client.doRequest.mockImplementation(real);
    const sender = new HistoricalSender({ botClient: () => client, getOldestBridgedTs: () => null, recordZaloTs: vi.fn(), probeBackoffMs: [0, 0, 0] });
    expect(await sender.supportsBatchSend()).toBe(true);
    expect(client.doRequest.mock.calls.filter((c) => c[0] === "GET")).toHaveLength(3);
  });

  it("only falls back to ts sends once the backoff is exhausted, and re-probes soon after", async () => {
    const client = botClient({ versionsFail: true });
    const sender = new HistoricalSender({ botClient: () => client, getOldestBridgedTs: () => null, recordZaloTs: vi.fn(), probeBackoffMs: [0, 0] });
    expect(await sender.supportsBatchSend()).toBe(false);
    expect(client.doRequest).toHaveBeenCalledTimes(3);
  });

  it("takes a real 4xx answer as definitive without retrying", async () => {
    const client = { doRequest: vi.fn(async () => Promise.reject({ statusCode: 404 })) };
    const sender = new HistoricalSender({ botClient: () => client, getOldestBridgedTs: () => null, recordZaloTs: vi.fn(), probeBackoffMs: [0, 0] });
    expect(await sender.supportsBatchSend()).toBe(false);
    expect(await sender.supportsBatchSend()).toBe(false);
    expect(client.doRequest).toHaveBeenCalledTimes(1);
  });
});

describe("HistoricalSender.wrap — batch_send", () => {
  it("appends silently with the original timestamp into an empty room, as the real sender", async () => {
    const client = botClient({ batch: true });
    const { sender, recordZaloTs } = makeSender(client, null);
    const intent = fakeIntent();
    const wrapped = sender.wrap(intent as unknown as Intent, { msgId: "m1", timestamp: 1_700_000_000_000 });

    const res = await wrapped.sendMessage(ROOM, { msgtype: "m.text", body: "old" });

    const call = client.doRequest.mock.calls.find((c) => c[0] === "POST")!;
    expect(call[1]).toBe(`/_matrix/client/unstable/com.beeper.backfill/rooms/${encodeURIComponent(ROOM)}/batch_send`);
    const body = call[3] as { forward: boolean; send_notification: boolean; events: Array<Record<string, unknown>> };
    expect(body.forward).toBe(true);
    expect(body.send_notification).toBe(false);
    expect(body.events).toEqual([
      {
        type: "m.room.message",
        sender: intent.userId,
        origin_server_ts: 1_700_000_000_000,
        event_id: deterministicEventId(ROOM, "m1", 0, "zalo.me"),
        room_id: ROOM,
        content: { msgtype: "m.text", body: "old" },
      },
    ]);
    // without event_ids in the response, the deterministic id we chose is the event id
    expect(res.event_id).toBe(deterministicEventId(ROOM, "m1", 0, "zalo.me"));
    expect(intent.sendMessage).not.toHaveBeenCalled(); // never the live path
    expect(recordZaloTs).toHaveBeenCalledWith("m1", 1_700_000_000_000);
  });

  it("inserts history older than the room's oldest bridged message BEFORE it (forward=false)", async () => {
    const client = botClient({ batch: true, eventIds: ["$server-id"] });
    const { sender } = makeSender(client, 5_000);
    const wrapped = sender.wrap(fakeIntent() as unknown as Intent, { msgId: "m0", timestamp: 1_000 });

    const res = await wrapped.sendEvent(ROOM, "m.sticker", { body: "sticker" });

    const body = client.doRequest.mock.calls.find((c) => c[0] === "POST")![3] as Record<string, unknown>;
    expect(body).toMatchObject({ forward: false, forward_if_no_messages: true, send_notification: false });
    expect(res.event_id).toBe("$server-id"); // response ids win when present
  });

  it("gives each event of one Zalo message its own part id", async () => {
    const client = botClient({ batch: true });
    const { sender } = makeSender(client);
    const wrapped = sender.wrap(fakeIntent() as unknown as Intent, { msgId: "m2", timestamp: 1 });
    const a = await wrapped.sendMessage(ROOM, { body: "a" });
    const b = await wrapped.sendText(ROOM, "b");
    expect(a.event_id).toBe(deterministicEventId(ROOM, "m2", 0, "zalo.me"));
    expect(b.event_id).toBe(deterministicEventId(ROOM, "m2", 1, "zalo.me"));
  });

  it("falls back to ts sends (and stays there) when batch_send is not routed", async () => {
    const client = botClient({ batch: true, batchError: { statusCode: 404, body: { errcode: "M_UNRECOGNIZED" } } });
    const { sender } = makeSender(client);
    const intent = fakeIntent();
    const res = await sender.wrap(intent as unknown as Intent, { msgId: "m3", timestamp: 42 }).sendMessage(ROOM, { body: "x" });
    expect(res.event_id).toBe("$ts-sent");
    expect(await sender.supportsBatchSend()).toBe(false);
  });

  it("surfaces other batch_send failures instead of silently double-sending", async () => {
    const client = botClient({ batch: true, batchError: { statusCode: 500 } });
    const { sender, recordZaloTs } = makeSender(client);
    const intent = fakeIntent();
    await expect(sender.wrap(intent as unknown as Intent, { msgId: "m4", timestamp: 1 }).sendMessage(ROOM, { body: "x" })).rejects.toMatchObject({ statusCode: 500 });
    expect(intent.matrixClient.doRequest).not.toHaveBeenCalled();
    expect(recordZaloTs).not.toHaveBeenCalled();
  });
});

describe("HistoricalSender.wrap — ts-massaged sends", () => {
  it("PUTs /send with ?ts= through the intent's own (impersonating) client and a deterministic txnId", async () => {
    const { sender } = makeSender(botClient({ batch: false }));
    const intent = fakeIntent();
    const res = await sender.wrap(intent as unknown as Intent, { msgId: "m5", timestamp: 1_234 }).sendMessage(ROOM, { body: "hi" });

    expect(res.event_id).toBe("$ts-sent");
    expect(intent.ensureRegistered).toHaveBeenCalled();
    expect(intent.join).toHaveBeenCalledWith(ROOM);
    expect(intent.matrixClient.doRequest).toHaveBeenCalledWith(
      "PUT",
      `/_matrix/client/v3/rooms/${encodeURIComponent(ROOM)}/send/m.room.message/zalo-hist-m5-0`,
      { ts: "1234" },
      { body: "hi" },
    );
  });

  it("passes every other intent member through, bound to the real intent", async () => {
    const { sender } = makeSender(botClient({ batch: false }));
    const intent = fakeIntent();
    const wrapped = sender.wrap(intent as unknown as Intent, { msgId: "m6", timestamp: 1 });
    expect(await wrapped.uploadContent(Buffer.from("x"))).toBe("mxc://x/bound");
    expect(wrapped.userId).toBe(intent.userId);
  });
});

describe("HistoricalSender in encrypted rooms (E2EE)", () => {
  const SEALED = { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "opaque", sender_key: "k", session_id: "s", device_id: "BRIDGEDEV" };

  /** OutgoingEncryptor stand-in: encrypts for ROOM, plaintext elsewhere, like BridgeCrypto.encryptForSend. */
  function encryptor(behaviour: "encrypt" | "plain" | "throw" = "encrypt") {
    return {
      encryptForSend: vi.fn(async (_client: unknown, _roomId: string, _type: string, _content: Record<string, unknown>) => {
        if (behaviour === "throw") throw new Error("cannot read room encryption state");
        return behaviour === "encrypt" ? SEALED : null;
      }),
    };
  }

  function makeEncryptingSender(client: RawMatrixClient, enc: ReturnType<typeof encryptor>, oldest: number | null = null) {
    const recordZaloTs = vi.fn();
    const sender = new HistoricalSender({ botClient: () => client, getOldestBridgedTs: () => oldest, recordZaloTs, encryptor: enc });
    return { sender, recordZaloTs };
  }

  it("batch_send: each event goes out as m.room.encrypted, keeping sender, timestamp and deterministic id (mautrix BatchSend)", async () => {
    const client = botClient({ batch: true });
    const enc = encryptor();
    const { sender } = makeEncryptingSender(client, enc, 5_000);
    const intent = fakeIntent();

    await sender.wrap(intent as unknown as Intent, { msgId: "e1", timestamp: 1_000 }).sendMessage(ROOM, { msgtype: "m.text", body: "secret history" });

    // encrypted with the SENDING intent's client (a member), after it joined
    expect(enc.encryptForSend).toHaveBeenCalledWith(intent.matrixClient, ROOM, "m.room.message", { msgtype: "m.text", body: "secret history" });
    expect(intent.join.mock.invocationCallOrder[0]).toBeLessThan(enc.encryptForSend.mock.invocationCallOrder[0]!);
    const body = client.doRequest.mock.calls.find((c) => c[0] === "POST")![3] as { forward: boolean; events: Array<Record<string, unknown>> };
    expect(body.forward).toBe(false);
    expect(body.events).toEqual([
      { type: "m.room.encrypted", sender: intent.userId, origin_server_ts: 1_000, event_id: deterministicEventId(ROOM, "e1", 0, "zalo.me"), room_id: ROOM, content: SEALED },
    ]);
    expect(JSON.stringify(client.doRequest.mock.calls)).not.toContain("secret history");
  });

  it("ts send: PUTs m.room.encrypted with ?ts= and the same deterministic txnId", async () => {
    const enc = encryptor();
    const { sender } = makeEncryptingSender(botClient({ batch: false }), enc);
    const intent = fakeIntent();

    await sender.wrap(intent as unknown as Intent, { msgId: "e2", timestamp: 1_234 }).sendEvent(ROOM, "m.sticker", { body: "sticker", file: { url: "mxc://x/enc" } });

    expect(intent.matrixClient.doRequest).toHaveBeenCalledWith(
      "PUT",
      `/_matrix/client/v3/rooms/${encodeURIComponent(ROOM)}/send/m.room.encrypted/zalo-hist-e2-0`,
      { ts: "1234" },
      SEALED,
    );
    expect(enc.encryptForSend.mock.calls[0]?.[2]).toBe("m.sticker");
  });

  it("the batch_send → ts fallback re-uses the already sealed event", async () => {
    const client = botClient({ batch: true, batchError: { statusCode: 404 } });
    const enc = encryptor();
    const { sender } = makeEncryptingSender(client, enc);
    const intent = fakeIntent();

    await sender.wrap(intent as unknown as Intent, { msgId: "e3", timestamp: 7 }).sendText(ROOM, "x");

    expect(enc.encryptForSend).toHaveBeenCalledTimes(1);
    expect(intent.matrixClient.doRequest).toHaveBeenCalledWith("PUT", expect.stringContaining("/send/m.room.encrypted/zalo-hist-e3-0"), { ts: "7" }, SEALED);
  });

  it("fails closed: when encryption fails nothing is sent by either route and the ts is not recorded", async () => {
    for (const batch of [true, false]) {
      const client = botClient({ batch });
      const { sender, recordZaloTs } = makeEncryptingSender(client, encryptor("throw"));
      const intent = fakeIntent();
      await expect(sender.wrap(intent as unknown as Intent, { msgId: "e4", timestamp: 1 }).sendMessage(ROOM, { body: "x" })).rejects.toThrow(
        "cannot read room encryption state",
      );
      expect(client.doRequest.mock.calls.filter((c) => c[0] !== "GET")).toEqual([]);
      expect(intent.matrixClient.doRequest).not.toHaveBeenCalled();
      expect(recordZaloTs).not.toHaveBeenCalled();
    }
  });

  it("plaintext rooms are unchanged when the encryptor says so", async () => {
    const { sender } = makeEncryptingSender(botClient({ batch: false }), encryptor("plain"));
    const intent = fakeIntent();
    await sender.wrap(intent as unknown as Intent, { msgId: "e5", timestamp: 1 }).sendMessage(ROOM, { body: "hi" });
    expect(intent.matrixClient.doRequest).toHaveBeenCalledWith("PUT", expect.stringContaining("/send/m.room.message/zalo-hist-e5-0"), { ts: "1" }, { body: "hi" });
  });
});

describe("HistoricalSender notifications (mautrix sendBatch policy)", () => {
  const OWNER = "@owner:beeper.local";
  const recent = () => Date.now() - 60_000; // missed during a short deploy
  const old = () => Date.now() - 3 * 24 * 3600_000;

  function notifySender(client: RawMatrixClient, oldest: number | null, ownerClient?: RawMatrixClient) {
    return new HistoricalSender({
      botClient: () => client,
      getOldestBridgedTs: () => oldest,
      recordZaloTs: vi.fn(),
      ownerUserId: OWNER,
      ownerClient: ownerClient ? () => ownerClient : undefined,
      unreadThresholdMs: 24 * 3600_000,
    });
  }
  const batchBody = (client: ReturnType<typeof botClient>) => client.doRequest.mock.calls.find((c) => c[0] === "POST")![3] as Record<string, unknown>;

  it("a recent peer message appended after downtime pings (send_notification) and stays unread", async () => {
    const client = botClient({ batch: true });
    await notifySender(client, 1).wrap(fakeIntent() as unknown as Intent, { msgId: "n1", timestamp: recent() }).sendMessage(ROOM, { body: "hey" });
    expect(batchBody(client)).toMatchObject({ forward: true, send_notification: true });
    expect(batchBody(client)).not.toHaveProperty("mark_read_by");
  });

  it("the owner's own message is silent and marked read by the owner", async () => {
    const client = botClient({ batch: true });
    await notifySender(client, 1).wrap(fakeIntent(OWNER) as unknown as Intent, { msgId: "n2", timestamp: recent(), isSelf: true }).sendMessage(ROOM, { body: "me" });
    expect(batchBody(client)).toMatchObject({ forward: true, send_notification: false, mark_read_by: OWNER });
  });

  it("history past the unread threshold, or from a quiet backfill, is silent and read", async () => {
    const stale = botClient({ batch: true });
    await notifySender(stale, 1).wrap(fakeIntent() as unknown as Intent, { msgId: "n3", timestamp: old() }).sendMessage(ROOM, { body: "old" });
    expect(batchBody(stale)).toMatchObject({ send_notification: false, mark_read_by: OWNER });

    const quiet = botClient({ batch: true });
    const sender = notifySender(quiet, 1);
    sender.notePending([{ msgId: "n4", timestamp: recent() }], { quiet: true });
    await sender.wrap(fakeIntent() as unknown as Intent, { msgId: "n4", timestamp: recent() }).sendMessage(ROOM, { body: "sync" });
    expect(batchBody(quiet)).toMatchObject({ send_notification: false, mark_read_by: OWNER });
  });

  it("backward inserts never ping, even when recent", async () => {
    const client = botClient({ batch: true });
    const ts = recent();
    await notifySender(client, ts + 1).wrap(fakeIntent() as unknown as Intent, { msgId: "n5", timestamp: ts }).sendMessage(ROOM, { body: "before" });
    expect(batchBody(client)).toMatchObject({ forward: false, send_notification: false });
  });

  it("?ts= path: read history gets an owner read receipt, unread and own history do not", async () => {
    const owner = { doRequest: vi.fn(async () => ({})) };
    const sender = notifySender(botClient({ batch: false }), null, owner);
    await sender.wrap(fakeIntent() as unknown as Intent, { msgId: "n6", timestamp: old() }).sendMessage(ROOM, { body: "old" });
    expect(owner.doRequest).toHaveBeenCalledWith("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(ROOM)}/receipt/m.read/${encodeURIComponent("$ts-sent")}`, null, {});

    owner.doRequest.mockClear();
    await sender.wrap(fakeIntent() as unknown as Intent, { msgId: "n7", timestamp: recent() }).sendMessage(ROOM, { body: "new" });
    await sender.wrap(fakeIntent(OWNER) as unknown as Intent, { msgId: "n8", timestamp: old(), isSelf: true }).sendMessage(ROOM, { body: "mine" });
    expect(owner.doRequest).not.toHaveBeenCalled();
  });
});

describe("HistoricalSender batch_send refused (403)", () => {
  it("falls back to ?ts= for that room and stops trying batch_send there", async () => {
    const client = botClient({ batch: true, batchError: { statusCode: 403, body: { errcode: "M_FORBIDDEN" } } });
    const { sender } = makeSender(client);
    const intent = fakeIntent();

    expect((await sender.wrap(intent as unknown as Intent, { msgId: "f1", timestamp: 1 }).sendMessage(ROOM, { body: "a" })).event_id).toBe("$ts-sent");
    expect((await sender.wrap(intent as unknown as Intent, { msgId: "f2", timestamp: 2 }).sendMessage(ROOM, { body: "b" })).event_id).toBe("$ts-sent");

    expect(client.doRequest.mock.calls.filter((c) => c[0] === "POST")).toHaveLength(1); // second message skipped batch
    expect(intent.matrixClient.doRequest).toHaveBeenCalledTimes(2);
    expect(await sender.supportsBatchSend()).toBe(true); // other rooms keep batch_send
  });
});

describe("HistoricalSender reply links in backward history", () => {
  it("links a reply sent before its quote (newest-first) to the quote's deterministic event id", async () => {
    const client = botClient({ batch: true });
    const { sender } = makeSender(client, 10_000);
    sender.notePending([{ msgId: "q1", timestamp: 1_000 }, { msgId: "r1", timestamp: 2_000 }], { quiet: true });

    await sender.wrap(fakeIntent() as unknown as Intent, { msgId: "r1", timestamp: 2_000, replyToMsgId: "q1" }).sendMessage(ROOM, { body: "reply" });

    const event = (client.doRequest.mock.calls.find((c) => c[0] === "POST")![3] as { events: Array<{ content: Record<string, unknown> }> }).events[0]!;
    expect(event.content["m.relates_to"]).toEqual({ "m.in_reply_to": { event_id: deterministicEventId(ROOM, "q1", 0, "zalo.me") } });
  });

  it("leaves replies alone when the quote is not part of the backfill, already linked, or on the ts route", async () => {
    const batch = botClient({ batch: true });
    const { sender } = makeSender(batch, 10_000);
    sender.notePending([{ msgId: "r2", timestamp: 2_000 }], { quiet: true });
    await sender.wrap(fakeIntent() as unknown as Intent, { msgId: "r2", timestamp: 2_000, replyToMsgId: "elsewhere" }).sendMessage(ROOM, { body: "x" });
    const linked = { "m.in_reply_to": { event_id: "$known" } };
    sender.notePending([{ msgId: "q3", timestamp: 1 }], { quiet: true });
    await sender.wrap(fakeIntent() as unknown as Intent, { msgId: "r3", timestamp: 2, replyToMsgId: "q3" }).sendMessage(ROOM, { body: "y", "m.relates_to": linked });
    const contents = batch.doRequest.mock.calls.filter((c) => c[0] === "POST").map((c) => (c[3] as { events: Array<{ content: Record<string, unknown> }> }).events[0]!.content);
    expect(contents[0]).not.toHaveProperty("m.relates_to");
    expect(contents[1]!["m.relates_to"]).toEqual(linked);

    const ts = makeSender(botClient({ batch: false }), 10_000);
    ts.sender.notePending([{ msgId: "q4", timestamp: 1 }], { quiet: true });
    const intent = fakeIntent();
    await ts.sender.wrap(intent as unknown as Intent, { msgId: "r4", timestamp: 2, replyToMsgId: "q4" }).sendMessage(ROOM, { body: "z" });
    expect(intent.matrixClient.doRequest).toHaveBeenCalledWith("PUT", expect.any(String), { ts: "2" }, { body: "z" });
  });
});
