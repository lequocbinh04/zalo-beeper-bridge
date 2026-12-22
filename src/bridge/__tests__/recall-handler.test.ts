// RecallHandler against a REAL SQLite store + mocked Matrix clients: who redacts,
// never-bridged tombstones, and loop-freedom/idempotency in both recall directions.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge, WeakEvent } from "matrix-appservice-bridge";
import { MappingStore } from "../mapping-store.ts";
import { SELF_BRIDGE_MARKER } from "../outbound-handler.ts";
import { RecallHandler, type RecallHandlerDeps } from "../recall-handler.ts";
import type { ZaloRecallEvent } from "../../zalo/zalo-client.ts";

const OWNER = "@owner:beeper.local";
const BOT = "@sh-zalobot:beeper.local";
const OWN_UID = "999";
const ROOM = "!room:x";

type FakeClient = { doRequest: ReturnType<typeof vi.fn> };

function client(eventId: string, fail = false): FakeClient {
  return {
    doRequest: vi.fn(async () => {
      if (fail) throw Object.assign(new Error("forbidden"), { errcode: "M_FORBIDDEN" });
      return { event_id: eventId };
    }),
  };
}

let dir: string;
let store: MappingStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "recall-test-"));
  store = new MappingStore(path.join(dir, "test.db"));
  store.insertPortal({ thread_id: "t1", thread_type: "group", room_id: ROOM, name: null });
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function setup(opts: { ghostFails?: boolean; ownerFails?: boolean; botFails?: boolean } = {}) {
  const clients = {
    owner: client("$redaction-owner", opts.ownerFails),
    bot: client("$redaction-bot", opts.botFails),
    ghost: client("$redaction-ghost", opts.ghostFails),
  };
  const bridge = {
    getIntent: vi.fn((userId?: string) => ({ matrixClient: userId === OWNER ? clients.owner : clients.bot, userId: userId ?? BOT })),
  } as unknown as Bridge;
  const puppets = { intentFor: vi.fn(() => ({ matrixClient: clients.ghost })) };
  const deps: RecallHandlerDeps = {
    bridge,
    store,
    puppets: puppets as unknown as RecallHandlerDeps["puppets"],
    ownerUserId: OWNER,
    getOwnZaloId: () => OWN_UID,
    bridgedEventIds: new Set<string>(),
  };
  return { handler: new RecallHandler(deps), clients, puppets, deps };
}

function recall(msgId: string, over: Partial<ZaloRecallEvent> = {}): ZaloRecallEvent {
  return { threadId: "t1", threadType: "group", msgId, cliMsgId: "", isSelf: false, actorId: "u-peer", ...over };
}

function redaction(redacts: string, over: Partial<WeakEvent> = {}): WeakEvent {
  return { type: "m.room.redaction", sender: OWNER, room_id: ROOM, event_id: "$red-1", content: {}, redacts, ...over } as unknown as WeakEvent;
}

describe("RecallHandler — Zalo recall → Matrix redaction", () => {
  it("redacts another person's message as their ghost, marking the redaction", async () => {
    const { handler, clients, puppets } = setup();
    store.recordMessage("m1", ROOM, "$ev1", "inbound", null, null, "u-peer");

    expect(await handler.handleZaloRecall(recall("m1"))).toBe("redacted");

    expect(puppets.intentFor).toHaveBeenCalledWith("u-peer");
    const [method, endpoint, , body] = clients.ghost.doRequest.mock.calls[0]!;
    expect(method).toBe("PUT");
    expect(endpoint).toBe(`/_matrix/client/v3/rooms/${encodeURIComponent(ROOM)}/redact/${encodeURIComponent("$ev1")}/zalo-recall-m1`);
    expect(body).toMatchObject({ [SELF_BRIDGE_MARKER]: true });
    expect(store.getRecallTarget("m1")?.recalled).toBe(true);
  });

  it("redacts the account's own message as the owner (double puppet) and remembers the redaction id", async () => {
    const { handler, clients, deps } = setup();
    store.recordMessage("m2", ROOM, "$ev2", "outbound", null, null, OWN_UID);

    expect(await handler.handleZaloRecall(recall("m2", { isSelf: true, actorId: OWN_UID }))).toBe("redacted");

    expect(clients.owner.doRequest).toHaveBeenCalledTimes(1);
    expect(clients.ghost.doRequest).not.toHaveBeenCalled();
    expect(deps.bridgedEventIds.has("$redaction-owner")).toBe(true);
  });

  it("falls back to the bridge bot when the ghost cannot redact", async () => {
    const { handler, clients } = setup({ ghostFails: true });
    store.recordMessage("m3", ROOM, "$ev3", "inbound", null, null, "u-peer");

    expect(await handler.handleZaloRecall(recall("m3"))).toBe("redacted");
    expect(clients.bot.doRequest).toHaveBeenCalledTimes(1);
  });

  it("releases the claim when nobody can redact, so a later replay retries", async () => {
    const { handler } = setup({ ghostFails: true, botFails: true });
    store.recordMessage("m4", ROOM, "$ev4", "inbound", null, null, "u-peer");

    expect(await handler.handleZaloRecall(recall("m4"))).toBe("failed");
    expect(store.getRecallTarget("m4")?.recalled).toBe(false);
  });

  it("is idempotent: a duplicate undo (e.g. connect replay) redacts nothing", async () => {
    const { handler, clients } = setup();
    store.recordMessage("m5", ROOM, "$ev5", "inbound", null, null, "u-peer");

    await handler.handleZaloRecall(recall("m5"));
    expect(await handler.handleZaloRecall(recall("m5", { historical: true }))).toBe("already-recalled");
    expect(clients.ghost.doRequest).toHaveBeenCalledTimes(1);
  });

  it("finds the target by cliMsgId when the msgId is unknown", async () => {
    const { handler, clients } = setup();
    store.recordMessage("m6", ROOM, "$ev6", "inbound", null, "cli-6", "u-peer");

    expect(await handler.handleZaloRecall(recall("unknown-id", { cliMsgId: "cli-6" }))).toBe("redacted");
    expect(clients.ghost.doRequest).toHaveBeenCalledTimes(1);
  });

  it("tombstones a recall for a never-bridged message so the original is never posted later", async () => {
    const { handler, clients } = setup();

    expect(await handler.handleZaloRecall(recall("m7"))).toBe("tombstoned");
    expect(clients.ghost.doRequest).not.toHaveBeenCalled();
    // inbound dedup (hasMessage) now drops the original if a replay/backfill brings it
    expect(store.hasMessage("m7")).toBe(true);
    expect(store.getEventByZaloMsgId("m7")?.eventId).toBeNull();
    // and a second undo for it is a no-op
    expect(await handler.handleZaloRecall(recall("m7"))).toBe("already-recalled");
  });
});

describe("RecallHandler — loop prevention with Beeper redactions", () => {
  it("drops the echo of its own owner redaction (content marker)", async () => {
    const { handler } = setup();
    store.recordMessage("m8", ROOM, "$ev8", "outbound", null, null, OWN_UID);
    await handler.handleZaloRecall(recall("m8", { isSelf: true, actorId: OWN_UID }));

    expect(handler.filterOwnerRedaction(redaction("$ev8", { content: { [SELF_BRIDGE_MARKER]: true } }))).toBe(true);
  });

  it("drops the echo even when it arrives without the marker (claim already taken)", async () => {
    const { handler } = setup();
    store.recordMessage("m9", ROOM, "$ev9", "outbound", null, null, OWN_UID);
    await handler.handleZaloRecall(recall("m9", { isSelf: true, actorId: OWN_UID }));

    // room v11 shape: redacts inside content
    expect(handler.filterOwnerRedaction(redaction("", { redacts: undefined, content: { redacts: "$ev9" } }))).toBe(true);
  });

  it("lets a Beeper-made redaction through once, then ignores Zalo's isSelf undo echo and redeliveries", async () => {
    const { handler, clients } = setup();
    store.recordMessage("m10", ROOM, "$ev10", "outbound", null, null, OWN_UID);

    expect(handler.filterOwnerRedaction(redaction("$ev10"))).toBe(false); // → OutboundHandler recalls on Zalo
    expect(handler.filterOwnerRedaction(redaction("$ev10"))).toBe(true); // redelivery while in flight
    // the echo beats zalo.recall's response: ignored, and recorded as recalled
    expect(await handler.handleZaloRecall(recall("m10", { isSelf: true, actorId: OWN_UID }))).toBe("already-recalled");
    expect(clients.owner.doRequest).not.toHaveBeenCalled();
    handler.releaseOwnerRedaction(redaction("$ev10"));
    expect(handler.filterOwnerRedaction(redaction("$ev10"))).toBe(true); // later redelivery
  });

  it("does not claim before the Zalo recall succeeds: a crash in between lets the redelivery retry", () => {
    store.recordMessage("m11", ROOM, "$ev11", "outbound", null, null, OWN_UID);
    const before = setup().handler;
    expect(before.filterOwnerRedaction(redaction("$ev11"))).toBe(false);
    expect(store.getRecallTarget("m11")?.recalled).toBe(false); // nothing persisted yet

    // process restarts before zalo.recall ran: the redelivered redaction goes through again
    const afterRestart = setup().handler;
    expect(afterRestart.filterOwnerRedaction(redaction("$ev11"))).toBe(false);
  });

  it("a failed Zalo recall (released, never marked) is retried on redelivery; a succeeded one is not", () => {
    const { handler } = setup();
    store.recordMessage("m12", ROOM, "$ev12", "outbound", null, null, OWN_UID);

    expect(handler.filterOwnerRedaction(redaction("$ev12"))).toBe(false);
    handler.releaseOwnerRedaction(redaction("$ev12")); // OutboundHandler done, recall failed → no markRecalled
    expect(handler.filterOwnerRedaction(redaction("$ev12"))).toBe(false); // retried

    store.markRecalled("m12"); // OutboundHandler after a successful zalo.recall
    handler.releaseOwnerRedaction(redaction("$ev12"));
    expect(handler.filterOwnerRedaction(redaction("$ev12"))).toBe(true);
  });

  it("ignores non-redactions, non-owner senders and redactions of unbridged events", () => {
    const { handler } = setup();
    expect(handler.filterOwnerRedaction({ ...redaction("$x"), type: "m.room.message" } as WeakEvent)).toBe(false);
    expect(handler.filterOwnerRedaction(redaction("$x", { sender: "@sh-zalo_1:beeper.local" }))).toBe(false);
    expect(handler.filterOwnerRedaction(redaction("$not-bridged"))).toBe(false);
  });
});
