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

  it("treats a failed probe as unsupported for now (ts sends)", async () => {
    const { sender } = makeSender(botClient({ versionsFail: true }));
    expect(await sender.supportsBatchSend()).toBe(false);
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
