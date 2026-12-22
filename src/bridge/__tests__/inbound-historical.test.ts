// InboundHandler historical path: historical messages post through the wrapped
// (timestamped) intent, live ones never do; enqueue() serializes recalls behind messages.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge, Intent } from "matrix-appservice-bridge";
import { EchoSuppressor } from "../echo-suppressor.ts";
import { InboundHandler, type InboundHandlerDeps } from "../inbound-handler.ts";
import { MappingStore } from "../mapping-store.ts";
import type { PuppetRegistry } from "../puppet-registry.ts";
import type { ZaloMessage } from "../../zalo/types.ts";

const ROOM = "!room:x";
let dir: string;
let store: MappingStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "inbound-hist-test-"));
  store = new MappingStore(path.join(dir, "test.db"));
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const live = { opts: { registered: false }, sendMessage: vi.fn(async () => ({ event_id: "$live" })) };
  const wrapped = { sendMessage: vi.fn(async () => ({ event_id: "$historical" })) };
  const wrap = vi.fn((_intent: Intent, _msg: ZaloMessage) => wrapped as unknown as Intent);
  const deps: InboundHandlerDeps = {
    bridge: { getIntent: vi.fn(() => live) } as unknown as Bridge,
    store,
    puppets: { ensurePuppet: vi.fn(async () => live), mxidFor: (u: string) => `@sh-zalo_${u}:x` } as unknown as PuppetRegistry,
    portals: {
      getOrCreatePortal: vi.fn(async () => ({ room_id: ROOM, thread_id: "t1", thread_type: "user", name: null })),
      ensureGhostInRoom: vi.fn(async () => undefined),
    } as unknown as InboundHandlerDeps["portals"],
    echo: new EchoSuppressor(),
    ownerUserId: "@owner:x",
    mediaMaxBytes: 1_000_000,
    resolveGroupName: async () => null,
    resolveStickerUrl: async () => null,
    getOwnZaloId: () => "999",
    bridgedEventIds: new Set<string>(),
    wrapHistoricalIntent: wrap,
  };
  return { handler: new InboundHandler(deps), live, wrapped, wrap };
}

const text = (msgId: string, historical?: boolean): ZaloMessage => ({
  msgId,
  threadId: "t1",
  threadType: "user",
  senderId: "u-peer",
  timestamp: 1_600_000_000_000,
  isSelf: false,
  content: { kind: "text", text: "old news" },
  ...(historical ? { historical } : {}),
});

describe("InboundHandler historical messages", () => {
  it("posts historical messages through the timestamped intent and records its event id", async () => {
    const { handler, live, wrapped, wrap } = setup();
    handler.handle(text("h1", true));
    await vi.waitFor(() => expect(store.hasMessage("h1")).toBe(true));

    expect(wrap).toHaveBeenCalledWith(live, expect.objectContaining({ msgId: "h1", timestamp: 1_600_000_000_000 }));
    expect(wrapped.sendMessage).toHaveBeenCalledTimes(1);
    expect(live.sendMessage).not.toHaveBeenCalled();
    expect(store.getEventByZaloMsgId("h1")?.eventId).toBe("$historical");
  });

  it("never wraps live messages", async () => {
    const { handler, live, wrap } = setup();
    handler.handle(text("l1"));
    await vi.waitFor(() => expect(store.hasMessage("l1")).toBe(true));
    expect(wrap).not.toHaveBeenCalled();
    expect(live.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("enqueue() runs after messages already queued for the thread", async () => {
    const { handler } = setup();
    const order: string[] = [];
    handler.handle(text("q1"));
    await handler.enqueue("t1", async () => {
      order.push(store.hasMessage("q1") ? "after-message" : "overtook");
    });
    expect(order).toEqual(["after-message"]);
  });
});
