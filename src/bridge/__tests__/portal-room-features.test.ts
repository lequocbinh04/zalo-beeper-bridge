// com.beeper.room_features wiring: set at portal creation (initial_state, by the room
// creator) and refreshed on existing portals at startup, skipping unchanged ones.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge } from "matrix-appservice-bridge";
import { MappingStore } from "../mapping-store.ts";
import { PortalManager, type PortalManagerOptions } from "../portal-manager.ts";
import { PuppetRegistry } from "../puppet-registry.ts";
import { buildRoomFeatures, ROOM_FEATURES_EVENT_TYPE, type RoomFeatures } from "../../matrix/room-features.ts";
import type { ZaloThreadType } from "../../zalo/types.ts";

const OWNER = "@owner:beeper.com";
const BOT = "@sh-zalobot:beeper.local";
const STATE_KEY = "beeper.local/sh-zalo";
const BRANDING = { name: "Zalo", logoPath: "assets/zalo-logo.png", networkId: "zalo", stateKey: STATE_KEY };
const ghostMxid = (uid: string) => `@sh-zalo_${uid}:beeper.local`;

type MockIntent = ReturnType<typeof mkIntent>;

function mkIntent(userId: string) {
  return {
    userId,
    createRoom: vi.fn(async (_opts: unknown) => ({ room_id: `!created-by-${userId}` })),
    ensureRegistered: vi.fn(async () => undefined),
    setDisplayName: vi.fn(async () => undefined),
    setAvatarUrl: vi.fn(async () => undefined),
    join: vi.fn(async () => undefined),
    invite: vi.fn(async () => undefined),
    uploadContent: vi.fn(async () => "mxc://logo"),
    sendStateEvent: vi.fn(async (_roomId: string, _type: string, _key: string, _content: unknown) => ({ event_id: "$s" })),
  };
}

/** Distinct intents per user id: the bot, and one per ghost. */
function mockBridge() {
  const intents = new Map<string, MockIntent>();
  const intentFor = (userId: string): MockIntent => {
    let intent = intents.get(userId);
    if (!intent) {
      intent = mkIntent(userId);
      intents.set(userId, intent);
    }
    return intent;
  };
  const bridge = {
    getIntent: vi.fn((userId?: string) => intentFor(userId && userId !== OWNER ? userId : BOT)),
    getBot: vi.fn(() => ({ getUserId: () => BOT })),
  } as unknown as Bridge;
  return { bridge, intentFor };
}

/** The room-features state sends an intent made, as [roomId, stateKey, content]. */
function featureSends(intent: MockIntent): Array<[string, string, unknown]> {
  return intent.sendStateEvent.mock.calls.filter((c) => c[1] === ROOM_FEATURES_EVENT_TYPE).map((c) => [c[0], c[2], c[3]]);
}

const build = (threadType: ZaloThreadType): RoomFeatures => buildRoomFeatures(threadType, { mediaMaxBytes: 10 * 1024 * 1024 });

let dir: string;
let store: MappingStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "room-features-test-"));
  store = new MappingStore(path.join(dir, "test.db"));
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function manager(bridge: Bridge, options: PortalManagerOptions = { roomFeatures: build }): PortalManager {
  return new PortalManager(bridge, store, new PuppetRegistry(bridge, store, "beeper.local"), OWNER, BRANDING, options);
}

describe("room features at portal creation", () => {
  it("puts the DM features in the ghost's createRoom initial_state, under both state keys", async () => {
    const { bridge, intentFor } = mockBridge();
    const portal = await manager(bridge).getOrCreatePortal({ threadId: "u1", threadType: "user", senderId: "u1", senderName: "Alice" });

    const ghost = intentFor(ghostMxid("u1"));
    const features = build("user");
    expect(ghost.createRoom).toHaveBeenCalledTimes(1);
    expect(ghost.createRoom.mock.calls[0]?.[0]).toMatchObject({
      createAsClient: true,
      options: {
        initial_state: [
          { type: ROOM_FEATURES_EVENT_TYPE, state_key: STATE_KEY, content: features },
          { type: ROOM_FEATURES_EVENT_TYPE, state_key: "", content: features },
        ],
      },
    });
    expect(store.getRoomFeaturesId(portal.room_id)).toBe(features.id);
  });

  it("puts the group features in the bot's createRoom initial_state", async () => {
    const { bridge, intentFor } = mockBridge();
    const portal = await manager(bridge).getOrCreatePortal({ threadId: "g1", threadType: "group", senderId: "u1", resolveGroupName: async () => "Nhóm" });

    const features = build("group");
    const opts = (intentFor(BOT).createRoom.mock.calls[0]?.[0] as { options: { initial_state: unknown[] } }).options;
    expect(opts.initial_state).toEqual([
      { type: ROOM_FEATURES_EVENT_TYPE, state_key: STATE_KEY, content: features },
      { type: ROOM_FEATURES_EVENT_TYPE, state_key: "", content: features },
    ]);
    expect(store.getRoomFeaturesId(portal.room_id)).toBe(features.id);
  });

  it("keeps the E2EE initial state alongside the features", async () => {
    const { bridge, intentFor } = mockBridge();
    await manager(bridge, { encryption: true, roomFeatures: build }).getOrCreatePortal({ threadId: "u1", threadType: "user", senderId: "u1" });

    const opts = (intentFor(ghostMxid("u1")).createRoom.mock.calls[0]?.[0] as { options: { invite: string[]; initial_state: Array<{ type: string }> } }).options;
    expect(opts.invite).toEqual([OWNER, BOT]);
    expect(opts.initial_state.map((e) => e.type)).toEqual([
      "m.room.encryption",
      "io.element.functional_members",
      ROOM_FEATURES_EVENT_TYPE,
      ROOM_FEATURES_EVENT_TYPE,
    ]);
  });

  it("does not resend the features of a new portal on the next refresh", async () => {
    const { bridge, intentFor } = mockBridge();
    const portals = manager(bridge);
    await portals.getOrCreatePortal({ threadId: "u1", threadType: "user", senderId: "u1" });
    await portals.refreshRoomFeatures();
    expect(featureSends(intentFor(ghostMxid("u1")))).toEqual([]);
    expect(featureSends(intentFor(BOT))).toEqual([]);
  });

  it("publishes nothing without a roomFeatures builder", async () => {
    store.insertPortal({ thread_id: "u1", thread_type: "user", room_id: "!dm:x", name: "Alice" });
    const { bridge, intentFor } = mockBridge();
    const portals = manager(bridge, {});
    await portals.getOrCreatePortal({ threadId: "u2", threadType: "user", senderId: "u2" });
    await portals.refreshRoomFeatures();
    expect(intentFor(ghostMxid("u2")).createRoom.mock.calls[0]?.[0]).not.toHaveProperty("options.initial_state");
    expect(featureSends(intentFor(ghostMxid("u1")))).toEqual([]);
  });
});

describe("room features refresh on existing portals", () => {
  beforeEach(() => {
    store.insertPortal({ thread_id: "u1", thread_type: "user", room_id: "!dm:x", name: "Alice" });
    store.insertPortal({ thread_id: "g1", thread_type: "group", room_id: "!group:x", name: "Nhóm" });
  });

  it("sends as the ghost in DMs and as the bot in groups, then records the id", async () => {
    const { bridge, intentFor } = mockBridge();
    await manager(bridge).refreshRoomFeatures();

    const dm = build("user");
    const group = build("group");
    expect(featureSends(intentFor(ghostMxid("u1")))).toEqual([
      ["!dm:x", STATE_KEY, dm],
      ["!dm:x", "", dm],
    ]);
    expect(featureSends(intentFor(BOT))).toEqual([
      ["!group:x", STATE_KEY, group],
      ["!group:x", "", group],
    ]);
    expect(store.getRoomFeaturesId("!dm:x")).toBe(dm.id);
    expect(store.getRoomFeaturesId("!group:x")).toBe(group.id);
  });

  it("skips portals whose features are unchanged, also after a restart", async () => {
    const first = mockBridge();
    await manager(first.bridge).refreshRoomFeatures();
    await manager(first.bridge).refreshRoomFeatures();
    expect(featureSends(first.intentFor(BOT))).toHaveLength(2);

    const restarted = mockBridge();
    await manager(restarted.bridge).refreshRoomFeatures();
    expect(featureSends(restarted.intentFor(BOT))).toEqual([]);
    expect(featureSends(restarted.intentFor(ghostMxid("u1")))).toEqual([]);
  });

  it("resends when the declared features change", async () => {
    const { bridge, intentFor } = mockBridge();
    await manager(bridge).refreshRoomFeatures();
    const bigger = (t: ZaloThreadType) => buildRoomFeatures(t, { mediaMaxBytes: 50 * 1024 * 1024 });
    await manager(bridge, { roomFeatures: bigger }).refreshRoomFeatures();

    const sends = featureSends(intentFor(BOT));
    expect(sends).toHaveLength(4);
    expect(sends[2]?.[2]).toEqual(bigger("group"));
    expect(store.getRoomFeaturesId("!group:x")).toBe(bigger("group").id);
  });

  it("leaves a failed portal unrecorded: not retried in the same run, retried after a restart", async () => {
    const { bridge, intentFor } = mockBridge();
    intentFor(ghostMxid("u1")).sendStateEvent.mockRejectedValue(new Error("M_FORBIDDEN"));
    const portals = manager(bridge);
    await portals.refreshRoomFeatures();
    await portals.refreshRoomFeatures();

    expect(featureSends(intentFor(ghostMxid("u1")))).toHaveLength(1); // stopped at the first key
    expect(store.getRoomFeaturesId("!dm:x")).toBeNull();
    expect(store.getRoomFeaturesId("!group:x")).toBe(build("group").id); // one failure does not stop the pass

    intentFor(ghostMxid("u1")).sendStateEvent.mockResolvedValue({ event_id: "$s" });
    await manager(bridge).refreshRoomFeatures();
    expect(store.getRoomFeaturesId("!dm:x")).toBe(build("user").id);
  });

  it("runs concurrent refreshes one after the other, sending each room once", async () => {
    const { bridge, intentFor } = mockBridge();
    const portals = manager(bridge);
    await Promise.all([portals.refreshRoomFeatures(), portals.refreshRoomFeatures()]);
    expect(featureSends(intentFor(BOT))).toHaveLength(2);
    expect(featureSends(intentFor(ghostMxid("u1")))).toHaveLength(2);
  });
});
