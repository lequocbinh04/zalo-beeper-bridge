// Portal provisioning against a REAL SQLite store and a mocked Bridge/Intent —
// exercises the race protection and restart idempotency the plan calls out.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge } from "matrix-appservice-bridge";
import { MappingStore } from "../mapping-store.ts";
import { PortalManager } from "../portal-manager.ts";
import { PuppetRegistry } from "../puppet-registry.ts";

const OWNER = "@owner:beeper.com";

function mockBridge() {
  let roomCounter = 0;
  const createRoom = vi.fn(async (_opts: unknown) => ({ room_id: `!room${++roomCounter}:beeper.local` }));
  const intent = {
    createRoom,
    ensureRegistered: vi.fn(async () => undefined),
    setDisplayName: vi.fn(async () => undefined),
    setAvatarUrl: vi.fn(async () => undefined),
    join: vi.fn(async () => undefined),
    invite: vi.fn(async () => undefined),
    uploadContent: vi.fn(async () => "mxc://logo"),
    sendStateEvent: vi.fn(async () => ({ event_id: "$s" })),
    userId: "@sh-zalobot:beeper.local",
  };
  const bridge = {
    getIntent: vi.fn(() => intent),
    getBot: vi.fn(() => ({ getUserId: () => "@sh-zalobot:beeper.local" })),
  } as unknown as Bridge;
  return { bridge, intent, createRoom };
}

let dir: string;
let store: MappingStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "portal-test-"));
  store = new MappingStore(path.join(dir, "test.db"));
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("PortalManager", () => {
  it("creates a DM portal once and reuses it afterwards", async () => {
    const { bridge, createRoom } = mockBridge();
    const portals = new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, { name: "Zalo", logoPath: "assets/zalo-logo.png", networkId: "zalo", stateKey: "beeper.local/sh-zalo" });

    const first = await portals.getOrCreatePortal({ threadId: "t1", threadType: "user", senderId: "u1", senderName: "Alice" });
    const second = await portals.getOrCreatePortal({ threadId: "t1", threadType: "user", senderId: "u1" });
    expect(first.room_id).toBe(second.room_id);
    expect(createRoom).toHaveBeenCalledTimes(1);
    expect(createRoom.mock.calls[0]?.[0]).toMatchObject({
      createAsClient: true,
      options: { is_direct: true, invite: [OWNER], name: "Alice" },
    });
  });

  it("serializes CONCURRENT creation for the same thread (no duplicate rooms)", async () => {
    const { bridge, createRoom } = mockBridge();
    const portals = new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, { name: "Zalo", logoPath: "assets/zalo-logo.png", networkId: "zalo", stateKey: "beeper.local/sh-zalo" });

    const [a, b, c] = await Promise.all([
      portals.getOrCreatePortal({ threadId: "t1", threadType: "user", senderId: "u1" }),
      portals.getOrCreatePortal({ threadId: "t1", threadType: "user", senderId: "u1" }),
      portals.getOrCreatePortal({ threadId: "t1", threadType: "user", senderId: "u1" }),
    ]);
    expect(createRoom).toHaveBeenCalledTimes(1);
    expect(new Set([a.room_id, b.room_id, c.room_id]).size).toBe(1);
  });

  it("uses resolved group name, falling back to a placeholder", async () => {
    const { bridge, createRoom } = mockBridge();
    const portals = new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, { name: "Zalo", logoPath: "assets/zalo-logo.png", networkId: "zalo", stateKey: "beeper.local/sh-zalo" });

    const named = await portals.getOrCreatePortal({
      threadId: "g1",
      threadType: "group",
      senderId: "u1",
      resolveGroupName: async () => "Gia đình",
    });
    expect(named.name).toBe("Gia đình");

    const fallback = await portals.getOrCreatePortal({
      threadId: "g2222222",
      threadType: "group",
      senderId: "u1",
      resolveGroupName: async () => null,
    });
    expect(fallback.name).toBe("Zalo group 222222");
    expect(createRoom).toHaveBeenCalledTimes(2);
  });

  it("skips creation entirely when the portal is already persisted (restart)", async () => {
    store.insertPortal({ thread_id: "t9", thread_type: "user", room_id: "!existing:x", name: "Bob" });
    const { bridge, createRoom } = mockBridge();
    const portals = new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, { name: "Zalo", logoPath: "assets/zalo-logo.png", networkId: "zalo", stateKey: "beeper.local/sh-zalo" });

    const portal = await portals.getOrCreatePortal({ threadId: "t9", threadType: "user", senderId: "u9" });
    expect(portal.room_id).toBe("!existing:x");
    expect(createRoom).not.toHaveBeenCalled();
  });

  it("reports each NEW portal once through onPortalCreated (sticker space hook)", async () => {
    store.insertPortal({ thread_id: "t9", thread_type: "user", room_id: "!existing:x", name: "Bob" });
    const { bridge } = mockBridge();
    const onPortalCreated = vi.fn();
    const portals = new PortalManager(
      bridge,
      store,
      new PuppetRegistry(bridge, store, "beeper.local"),
      OWNER,
      { name: "Zalo", logoPath: "assets/zalo-logo.png", networkId: "zalo", stateKey: "beeper.local/sh-zalo" },
      { onPortalCreated },
    );
    await portals.getOrCreatePortal({ threadId: "t9", threadType: "user", senderId: "u9" });
    expect(onPortalCreated).not.toHaveBeenCalled();
    const created = await portals.getOrCreatePortal({ threadId: "g1", threadType: "group", senderId: "u1" });
    await portals.getOrCreatePortal({ threadId: "g1", threadType: "group", senderId: "u1" });
    expect(onPortalCreated).toHaveBeenCalledTimes(1);
    expect(onPortalCreated).toHaveBeenCalledWith(created);
  });

  it("invites the ghost via bot when direct join fails (group first-speak)", async () => {
    const { bridge, intent } = mockBridge();
    intent.join.mockRejectedValueOnce(new Error("not invited"));
    const portals = new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, { name: "Zalo", logoPath: "assets/zalo-logo.png", networkId: "zalo", stateKey: "beeper.local/sh-zalo" });

    await portals.ensureGhostInRoom("u5", "!g:x");
    expect(intent.invite).toHaveBeenCalledWith("!g:x", "@sh-zalo_u5:beeper.local");
    expect(intent.join).toHaveBeenCalledTimes(2);
  });
});

describe("PortalManager with e2ee.enabled", () => {
  const BRANDING = { name: "Zalo", logoPath: "assets/zalo-logo.png", networkId: "zalo", stateKey: "beeper.local/sh-zalo" };
  const BOT = "@sh-zalobot:beeper.local";
  const ENCRYPTED_STATE = [
    { type: "m.room.encryption", state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } },
    { type: "io.element.functional_members", state_key: "", content: { service_members: [BOT] } },
  ];

  it("creates DM portals encrypted, inviting and joining the bridge bot before first use", async () => {
    const { bridge, createRoom, intent } = mockBridge();
    const portals = new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, BRANDING, { encryption: true });
    const portal = await portals.getOrCreatePortal({ threadId: "t1", threadType: "user", senderId: "u1", senderName: "Alice" });
    expect(createRoom.mock.calls[0]?.[0]).toMatchObject({
      createAsClient: true,
      options: { is_direct: true, invite: [OWNER, BOT], initial_state: ENCRYPTED_STATE },
    });
    expect(intent.join).toHaveBeenCalledWith(portal.room_id);
  });

  it("creates group portals encrypted (the bot is the creator)", async () => {
    const { bridge, createRoom } = mockBridge();
    const portals = new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, BRANDING, { encryption: true });
    await portals.getOrCreatePortal({ threadId: "g1", threadType: "group", senderId: "u1", resolveGroupName: async () => "Nhóm" });
    expect(createRoom.mock.calls[0]?.[0]).toMatchObject({ options: { invite: [OWNER], initial_state: ENCRYPTED_STATE } });
  });

  it("still creates the portal when the bot cannot join (logs, does not throw)", async () => {
    const { bridge, intent } = mockBridge();
    intent.join.mockRejectedValue(new Error("forbidden"));
    const portals = new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, BRANDING, { encryption: true });
    await expect(portals.getOrCreatePortal({ threadId: "t2", threadType: "user", senderId: "u2" })).resolves.toMatchObject({ thread_id: "t2" });
  });

  it("leaves room creation untouched when encryption is off", async () => {
    const { bridge, createRoom } = mockBridge();
    const portals = new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, BRANDING);
    await portals.getOrCreatePortal({ threadId: "t3", threadType: "user", senderId: "u3" });
    const opts = (createRoom.mock.calls[0]?.[0] as { options: Record<string, unknown> }).options;
    expect(opts.invite).toEqual([OWNER]);
    expect(opts).not.toHaveProperty("initial_state");
  });
});

describe("PortalManager encrypted-portal helpers", () => {
  const BRANDING = { name: "Zalo", logoPath: "assets/zalo-logo.png", networkId: "zalo", stateKey: "beeper.local/sh-zalo" };
  const BOT = "@sh-zalobot:beeper.local";
  const GHOST = "@sh-zalo_u1:beeper.local";

  // Distinct bot and ghost intents (mockBridge returns one shared intent).
  function splitBridge(joinedMembers: string[] = [GHOST, OWNER]) {
    const mk = (userId: string) => ({
      userId,
      join: vi.fn(async () => undefined),
      invite: vi.fn(async () => undefined),
      sendMessage: vi.fn(async () => ({ event_id: "$n" })),
      matrixClient: { getJoinedRoomMembers: vi.fn(async () => joinedMembers) },
    });
    const bot = mk(BOT);
    const ghost = mk(GHOST);
    const bridge = {
      getIntent: vi.fn((userId?: string) => (userId === GHOST ? ghost : bot)),
      getBot: vi.fn(() => ({ getUserId: () => BOT })),
    } as unknown as Bridge;
    return { bridge, bot, ghost };
  }

  it("has the DM ghost invite the bot, then joins the bot (portal encrypted after creation)", async () => {
    store.insertPortal({ thread_id: "u1", thread_type: "user", room_id: "!dm:x", name: "Alice" });
    const { bridge, bot, ghost } = splitBridge();
    const portals = new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, BRANDING, { encryption: true });
    await portals.ensureBotInPortal("!dm:x");
    expect(ghost.invite).toHaveBeenCalledWith("!dm:x", BOT);
    expect(bot.join).toHaveBeenCalledWith("!dm:x");
  });

  it("does nothing when the bot is already in the DM", async () => {
    store.insertPortal({ thread_id: "u1", thread_type: "user", room_id: "!dm:x", name: "Alice" });
    const { bridge, bot, ghost } = splitBridge([GHOST, OWNER, BOT]);
    const portals = new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, BRANDING);
    await portals.ensureBotInPortal("!dm:x");
    expect(ghost.invite).not.toHaveBeenCalled();
    expect(bot.join).not.toHaveBeenCalled();
  });

  it("throws when the bot cannot join (so the caller retries later) and ignores non-portal rooms", async () => {
    store.insertPortal({ thread_id: "u1", thread_type: "user", room_id: "!dm:x", name: "Alice" });
    const { bridge, bot } = splitBridge();
    bot.join.mockRejectedValue(new Error("M_FORBIDDEN"));
    const portals = new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, BRANDING);
    await expect(portals.ensureBotInPortal("!dm:x")).rejects.toThrow("M_FORBIDDEN");
    await expect(portals.ensureBotInPortal("!not-a-portal:x")).resolves.toBeUndefined();
    expect(bot.join).toHaveBeenCalledTimes(1);
  });

  it("posts bridge notices as the bot, falling back to the DM ghost when the bot is not in the room", async () => {
    store.insertPortal({ thread_id: "u1", thread_type: "user", room_id: "!dm:x", name: "Alice" });
    const { bridge, bot, ghost } = splitBridge();
    bot.sendMessage.mockRejectedValueOnce(new Error("M_FORBIDDEN: not in room"));
    const portals = new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, BRANDING);
    await portals.sendBridgeNotice("!dm:x", "could not decrypt");
    expect(ghost.sendMessage).toHaveBeenCalledWith("!dm:x", { msgtype: "m.notice", body: "could not decrypt" });

    await portals.sendBridgeNotice("!dm:x", "second");
    expect(bot.sendMessage).toHaveBeenLastCalledWith("!dm:x", { msgtype: "m.notice", body: "second" });
    expect(ghost.sendMessage).toHaveBeenCalledTimes(1);
  });
});
