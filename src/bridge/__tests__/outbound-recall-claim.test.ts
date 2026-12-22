// OutboundHandler.handleRedaction persists "recalled" only after zalo.recall succeeds,
// so a failed (or crashed) recall leaves the redelivered redaction free to retry.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WeakEvent } from "matrix-appservice-bridge";
import { MappingStore } from "../mapping-store.ts";
import { OutboundHandler, type OutboundHandlerDeps } from "../outbound-handler.ts";

const OWNER = "@owner:beeper.local";
const ROOM = "!room:x";

let dir: string;
let store: MappingStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "outbound-recall-test-"));
  store = new MappingStore(path.join(dir, "test.db"));
  store.insertPortal({ thread_id: "t1", thread_type: "user", room_id: ROOM, name: null });
  store.recordMessage("m1", ROOM, "$ev1", "outbound", null, "c1", "selfuid");
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function handlerWith(recall: () => Promise<void>) {
  const deps = {
    bridge: { getIntent: () => ({ sendMessage: vi.fn(async () => ({ event_id: "$notice" })) }) },
    store,
    zalo: { ownId: "selfuid", recall: vi.fn(recall) },
    echo: {},
    ownerUserId: OWNER,
    mediaMaxBytes: 1024,
    homeserverUrl: "https://hs",
    matrixToken: "tok",
    bridgedEventIds: new Set<string>(),
    ghostPrefix: "sh-zalo_",
  } as unknown as OutboundHandlerDeps;
  return { handler: new OutboundHandler(deps), zalo: deps.zalo as unknown as { recall: ReturnType<typeof vi.fn> } };
}

const redaction = { type: "m.room.redaction", sender: OWNER, room_id: ROOM, event_id: "$red", redacts: "$ev1", content: {} } as unknown as WeakEvent;

describe("OutboundHandler.handleRedaction recall state", () => {
  it("marks the message recalled after a successful Zalo recall", async () => {
    const { handler, zalo } = handlerWith(async () => {});
    await handler.handle(redaction);
    // handle() only enqueues on the per-portal outbound queue; wait for the recall to finish
    await handler.whenIdle();
    expect(zalo.recall).toHaveBeenCalledWith("t1", "user", "m1", "c1");
    expect(store.getRecallTarget("m1")?.recalled).toBe(true);
  });

  it("leaves it unmarked when the Zalo recall fails, so a redelivery can retry", async () => {
    const { handler } = handlerWith(async () => {
      throw new Error("zalo down");
    });
    await handler.handle(redaction);
    // handle() only enqueues on the per-portal outbound queue; wait for the recall to finish
    await handler.whenIdle();
    expect(store.getRecallTarget("m1")?.recalled).toBe(false);
  });
});
