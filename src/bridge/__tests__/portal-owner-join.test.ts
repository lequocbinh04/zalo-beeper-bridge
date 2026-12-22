// Owner auto-join failure handling: a failed join must be retried on a later portal
// use after the backoff window (a process-lifetime failure cache silently dropped the
// owner's own phone messages in that room forever).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge } from "matrix-appservice-bridge";
import { OWNER_JOIN_RETRY_MS, PortalManager } from "../portal-manager.ts";
import { MappingStore } from "../mapping-store.ts";
import { PuppetRegistry } from "../puppet-registry.ts";
import { buildRoomFeatures, ROOM_FEATURES_EVENT_TYPE } from "../../matrix/room-features.ts";
import type { ZaloThreadType } from "../../zalo/types.ts";

const OWNER = "@owner:beeper.com";
const BRANDING = { name: "Zalo", logoPath: "assets/zalo-logo.png", networkId: "zalo", stateKey: "beeper.local/sh-zalo" };

function mockBridge(ownerJoinError?: Error) {
  const intent = {
    createRoom: vi.fn(async (_opts: unknown) => ({ room_id: "!new:x" })),
    ensureRegistered: vi.fn(async () => undefined),
    setDisplayName: vi.fn(async () => undefined),
    setAvatarUrl: vi.fn(async () => undefined),
    join: ownerJoinError
      ? vi.fn(async () => {
          throw ownerJoinError;
        })
      : vi.fn(async () => undefined),
    invite: vi.fn(async () => undefined),
    uploadContent: vi.fn(async () => "mxc://x"),
    sendStateEvent: vi.fn(async () => ({ event_id: "$s" })),
    userId: "@sh-zalobot:beeper.local",
  };
  const bridge = {
    getIntent: vi.fn(() => intent),
    getBot: vi.fn(() => ({ getUserId: () => "@sh-zalobot:beeper.local" })),
  } as unknown as Bridge;
  return { bridge, intent };
}

let dir: string;
let store: MappingStore;

beforeEach(() => {
  vi.useFakeTimers();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "owner-join-test-"));
  store = new MappingStore(path.join(dir, "test.db"));
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

describe("PortalManager owner auto-join retry", () => {
  it("retries a failed owner join on the NEXT portal use after the backoff window", async () => {
    store.insertPortal({ thread_id: "t1", thread_type: "user", room_id: "!room:x", name: "Alice" });
    const { bridge, intent } = mockBridge(new Error("not invited yet"));
    const portals = new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, BRANDING);

    await portals.getOrCreatePortal({ threadId: "t1", threadType: "user", senderId: "u1" });
    expect(intent.join).toHaveBeenCalledTimes(1); // failed attempt recorded

    // a message arriving while still backing off must NOT retry
    await portals.getOrCreatePortal({ threadId: "t1", threadType: "user", senderId: "u1" });
    expect(intent.join).toHaveBeenCalledTimes(1);

    // after the backoff window the next portal use retries
    vi.advanceTimersByTime(OWNER_JOIN_RETRY_MS + 1);
    await portals.getOrCreatePortal({ threadId: "t1", threadType: "user", senderId: "u1" });
    expect(intent.join).toHaveBeenCalledTimes(2);
  });

  it("stops retrying once the join succeeds", async () => {
    store.insertPortal({ thread_id: "t1", thread_type: "user", room_id: "!room:x", name: "Alice" });
    const { bridge, intent } = mockBridge();
    const portals = new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, BRANDING);

    await portals.getOrCreatePortal({ threadId: "t1", threadType: "user", senderId: "u1" });
    await portals.getOrCreatePortal({ threadId: "t1", threadType: "user", senderId: "u1" });
    expect(intent.join).toHaveBeenCalledTimes(1);
  });

  it("joins as the owner without registering it (M_EXCLUSIVE on beeper.com)", async () => {
    store.insertPortal({ thread_id: "t1", thread_type: "user", room_id: "!room:x", name: "Alice" });
    const { bridge, intent } = mockBridge();
    const ownerIntent = { ...intent, opts: { registered: false }, join: vi.fn(async function (this: unknown) {
      // registration must already be skipped by the time join runs
      expect(ownerIntent.opts.registered).toBe(true);
    }) };
    (bridge.getIntent as ReturnType<typeof vi.fn>).mockImplementation((uid?: string) => (uid === OWNER ? ownerIntent : intent));
    const portals = new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, BRANDING);

    await portals.getOrCreatePortal({ threadId: "t1", threadType: "user", senderId: "u1" });
    expect(ownerIntent.join).toHaveBeenCalledWith("!room:x");
  });

  it("startup sweep joins the owner to every existing portal once", async () => {
    store.insertPortal({ thread_id: "t1", thread_type: "user", room_id: "!a:x", name: "Alice" });
    store.insertPortal({ thread_id: "g1", thread_type: "group", room_id: "!b:x", name: "Group" });
    const { bridge, intent } = mockBridge();
    const portals = new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, BRANDING);

    await portals.joinOwnerToExistingPortals();
    expect(intent.join).toHaveBeenCalledWith("!a:x");
    expect(intent.join).toHaveBeenCalledWith("!b:x");
    await portals.joinOwnerToExistingPortals(); // already joined: no repeat calls
    expect(intent.join).toHaveBeenCalledTimes(2);
  });
});

// hungryserv joins initial members at creation (as for bridgev2 portals), so the owner
// never passes through an invite — which is what makes Beeper file a chat as a Request.
describe("PortalManager owner joined at room creation", () => {
  const BOT = "@sh-zalobot:beeper.local";
  const features = (t: ZaloThreadType) => buildRoomFeatures(t, { mediaMaxBytes: 10 * 1024 * 1024 });
  const OWNER_AT_CREATION = { "com.beeper.auto_join_invites": true, "com.beeper.initial_members": [OWNER] };
  const STATE_TYPES = ["m.room.encryption", "io.element.functional_members", ROOM_FEATURES_EVENT_TYPE, ROOM_FEATURES_EVENT_TYPE];

  function manager(bridge: Bridge): PortalManager {
    return new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, BRANDING, { encryption: true, roomFeatures: features });
  }
  const stateTypes = (createArgs: unknown) =>
    (createArgs as { options: { initial_state: Array<{ type: string }> } }).options.initial_state.map((e) => e.type);

  it("DM portal: the ghost's createRoom joins the owner, keeping invite, is_direct and initial_state", async () => {
    const { bridge, intent } = mockBridge();
    await manager(bridge).getOrCreatePortal({ threadId: "u1", threadType: "user", senderId: "u1", senderName: "Alice" });

    expect(intent.createRoom).toHaveBeenCalledTimes(1);
    expect(intent.createRoom.mock.calls[0]?.[0]).toMatchObject({
      createAsClient: true,
      options: { invite: [OWNER, BOT], is_direct: true, ...OWNER_AT_CREATION },
    });
    expect(stateTypes(intent.createRoom.mock.calls[0]?.[0])).toEqual(STATE_TYPES);
  });

  it("group portal: the bot's createRoom joins the owner, keeping invite and initial_state", async () => {
    const { bridge, intent } = mockBridge();
    await manager(bridge).getOrCreatePortal({ threadId: "g1", threadType: "group", senderId: "u1", resolveGroupName: async () => "Nhóm" });

    expect(intent.createRoom).toHaveBeenCalledTimes(1);
    expect(intent.createRoom.mock.calls[0]?.[0]).toMatchObject({ options: { invite: [OWNER], ...OWNER_AT_CREATION } });
    expect(stateTypes(intent.createRoom.mock.calls[0]?.[0])).toEqual(STATE_TYPES);
  });

  it("still joins the owner after creation, for homeservers that ignore the keys", async () => {
    const { bridge, intent } = mockBridge();
    const ownerIntent = { ...intent, opts: { registered: false }, join: vi.fn(async () => undefined) };
    (bridge.getIntent as ReturnType<typeof vi.fn>).mockImplementation((uid?: string) => (uid === OWNER ? ownerIntent : intent));
    await manager(bridge).getOrCreatePortal({ threadId: "g1", threadType: "group", senderId: "u1" });

    expect(ownerIntent.join).toHaveBeenCalledWith("!new:x");
  });
});
