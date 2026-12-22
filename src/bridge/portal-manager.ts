// Zalo thread → Matrix portal room, created on first message.
// Creation is serialized per-thread with an in-flight promise map so concurrent
// messages from a new thread cannot provision duplicate rooms.
import type { Bridge, Intent } from "matrix-appservice-bridge";
import { tagPortalNetwork, type NetworkBranding } from "../matrix/network-branding.ts";
import { ROOM_FEATURES_EVENT_TYPE, roomFeaturesInitialState, roomFeaturesStateKeys, type RoomFeatures } from "../matrix/room-features.ts";
import type { MappingStore, PortalRow } from "./mapping-store.ts";
import type { PuppetRegistry } from "./puppet-registry.ts";
import type { ZaloThreadType } from "../zalo/types.ts";

export interface PortalContext {
  threadId: string;
  threadType: ZaloThreadType;
  /** ghost that triggers creation (DM peer / first group speaker) */
  senderId: string;
  senderName?: string;
  /** resolver for group display names (zca-js getGroupInfo behind the facade) */
  resolveGroupName?: (threadId: string) => Promise<string | null>;
}

/** Retry window for a failed owner auto-join — backoff, not never. */
export const OWNER_JOIN_RETRY_MS = 60_000;

export interface PortalManagerOptions {
  /** `e2ee.enabled`: create new portals encrypted, with the bridge bot as a member. */
  encryption?: boolean;
  /**
   * `com.beeper.room_features` content for a portal of this thread type
   * (matrix/room-features.ts). Omitted: no room features are published.
   */
  roomFeatures?: (threadType: ZaloThreadType) => RoomFeatures;
  /** Called once a new portal exists (the sticker space adds it as a child). Must not throw. */
  onPortalCreated?: (portal: PortalRow) => void;
}

/**
 * Initial state for an encrypted portal (what mautrix-go bridges send):
 *  - m.room.encryption: megolm; rotation left at the spec defaults (1 week / 100 msgs).
 *  - io.element.functional_members: marks the bridge bot as a service member, so
 *    clients keep naming/rendering a DM after the peer even though the bot is in it.
 * The bot MUST be in every encrypted portal: clients only share room keys with
 * members' devices, and the bot's device is the one that decrypts for the bridge.
 */
export function encryptedPortalInitialState(botMxid: string): Array<{ type: string; state_key: string; content: Record<string, unknown> }> {
  return [
    { type: "m.room.encryption", state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } },
    { type: "io.element.functional_members", state_key: "", content: { service_members: [botMxid] } },
  ];
}

export class PortalManager {
  private readonly bridge: Bridge;
  private readonly store: MappingStore;
  private readonly puppets: PuppetRegistry;
  private readonly ownerUserId: string;
  private readonly branding: NetworkBranding;
  private readonly options: PortalManagerOptions;
  private readonly inFlight = new Map<string, Promise<PortalRow>>();
  /** roomIds where the owner's auto-join succeeded this run */
  private readonly ownerJoined = new Set<string>();
  /** roomId → when the last owner auto-join attempt failed (retry with backoff) */
  private readonly ownerJoinFailedAt = new Map<string, number>();
  /** "roomId|ghostMxid" pairs whose join + room profile were ensured this run */
  private readonly ghostJoined = new Set<string>();
  /** roomId → features id that failed to publish there this run (retried next start, not every pass) */
  private readonly featuresFailed = new Map<string, string>();
  /** Tail of the room-features refresh passes, which run one at a time */
  private featuresRefresh: Promise<void> = Promise.resolve();

  constructor(bridge: Bridge, store: MappingStore, puppets: PuppetRegistry, ownerUserId: string, branding: NetworkBranding, options: PortalManagerOptions = {}) {
    this.bridge = bridge;
    this.store = store;
    this.puppets = puppets;
    this.ownerUserId = ownerUserId;
    this.branding = branding;
    this.options = options;
  }

  /** Re-emit the network state event on every existing portal (branding backfill). */
  async rebrandExistingPortals(): Promise<void> {
    const botMxid = this.bridge.getBot().getUserId();
    for (const portal of this.store.getAllPortals()) {
      // State must be sent by a member with power: the ghost created DMs, the bot created groups
      const intent = portal.thread_type === "user" ? this.puppets.intentFor(portal.thread_id) : this.bridge.getIntent();
      await tagPortalNetwork(intent, portal.room_id, portal.thread_id, portal.name ?? this.branding.name, portal.thread_type, this.branding, botMxid);
    }
  }

  /**
   * Publish `com.beeper.room_features` in every existing portal whose last published
   * features id differs from the current one: portals from before room features existed,
   * or after the declared capabilities changed. Unchanged portals cost no request (the
   * id is stored per portal, like bridgev2's CapState). Same intent rules as
   * rebrandExistingPortals. Passes run one at a time, so the startup pass and the one
   * after the Zalo login (which can lower max_size) never send to a room twice.
   */
  async refreshRoomFeatures(): Promise<void> {
    const build = this.options.roomFeatures;
    if (!build) return;
    const pass = this.featuresRefresh.then(() => this.refreshRoomFeaturesPass(build));
    this.featuresRefresh = pass.catch(() => undefined);
    return pass;
  }

  private async refreshRoomFeaturesPass(build: (threadType: ZaloThreadType) => RoomFeatures): Promise<void> {
    const byType = new Map<ZaloThreadType, RoomFeatures>();
    let published = 0;
    for (const portal of this.store.getAllPortals()) {
      let features = byType.get(portal.thread_type);
      if (!features) {
        features = build(portal.thread_type);
        byType.set(portal.thread_type, features);
      }
      if (this.store.getRoomFeaturesId(portal.room_id) === features.id) continue;
      if (this.featuresFailed.get(portal.room_id) === features.id) continue;
      const intent = portal.thread_type === "user" ? this.puppets.intentFor(portal.thread_id) : this.bridge.getIntent();
      if (await this.sendRoomFeatures(intent, portal.room_id, features)) {
        this.store.setRoomFeaturesId(portal.room_id, features.id);
        this.featuresFailed.delete(portal.room_id);
        published++;
      } else {
        this.featuresFailed.set(portal.room_id, features.id);
      }
    }
    if (published) console.log(`[bridge] published ${ROOM_FEATURES_EVENT_TYPE} in ${published} portal(s)`);
  }

  /** True when the event went out under every state key. */
  private async sendRoomFeatures(intent: Intent, roomId: string, features: RoomFeatures): Promise<boolean> {
    for (const key of roomFeaturesStateKeys(this.branding.stateKey)) {
      try {
        await intent.sendStateEvent(roomId, ROOM_FEATURES_EVENT_TYPE, key, features);
      } catch (err) {
        console.warn(`${ROOM_FEATURES_EVENT_TYPE} state (${key}) failed for ${roomId}:`, (err as Error).message);
        return false;
      }
    }
    return true;
  }

  /**
   * Startup sweep: join the owner to every existing portal. Portals created while the
   * owner auto-join was broken (or by an older version) sit in Beeper's Requests with
   * their history hidden until accepted; quiet groups would otherwise wait for the next
   * inbound message to trigger ensureOwnerJoined. Sequential to stay gentle on hungryserv.
   */
  async joinOwnerToExistingPortals(): Promise<void> {
    for (const portal of this.store.getAllPortals()) {
      await this.ensureOwnerJoined(portal.room_id);
    }
  }

  isPortalRoom(roomId: string): boolean {
    return this.store.isPortalRoom(roomId);
  }

  async getOrCreatePortal(ctx: PortalContext): Promise<PortalRow> {
    const existing = this.store.getPortalByThread(ctx.threadId);
    if (existing) {
      await this.ensureOwnerJoined(existing.room_id);
      return existing;
    }

    const pending = this.inFlight.get(ctx.threadId);
    if (pending) return pending;

    const creation = this.createPortal(ctx).finally(() => this.inFlight.delete(ctx.threadId));
    this.inFlight.set(ctx.threadId, creation);
    return creation;
  }

  /**
   * Auto-accept the portal invite as the owner (hungryserv lets the as_token
   * double-puppet the owner). Without this, chats stay invisible until the user
   * manually accepts, and sending fails with "no permission" while un-joined.
   * Falls back silently to manual accept when double-puppeting is unavailable.
   * A failed join is retried on the NEXT portal use after the backoff window —
   * caching the failure for the process lifetime used to silently drop the
   * owner's own phone messages in that room forever.
   */
  private async ensureOwnerJoined(roomId: string): Promise<void> {
    if (this.ownerJoined.has(roomId)) return;
    const failedAt = this.ownerJoinFailedAt.get(roomId);
    if (failedAt !== undefined && Date.now() - failedAt < OWNER_JOIN_RETRY_MS) return; // still backing off
    // On beeper.com the appservice cannot puppet the owner (M_EXCLUSIVE), and a
    // membership that already exists makes the attempt pure noise. Ask the room
    // first: already-joined counts as done.
    try {
      const joined = await this.bridge.getBot().getJoinedMembers(roomId);
      if (joined && this.ownerUserId in joined) {
        this.ownerJoined.add(roomId);
        this.ownerJoinFailedAt.delete(roomId);
        return;
      }
    } catch {
      // Membership probe failed; fall through to the join attempt.
    }
    try {
      const intent = this.bridge.getIntent(this.ownerUserId);
      // The owner is outside the appservice namespace, so ensureRegistered would fail
      // with M_EXCLUSIVE — but hungryserv lets the as_token act as the owner (verified
      // live: POST /rooms/{id}/join?user_id=<owner> → 200, the same capability the
      // double-puppeted sends rely on). Mark it pre-registered so join() skips that step
      // and new portals land in the inbox instead of Beeper's Requests.
      const opts = (intent as unknown as { opts?: { registered?: boolean } }).opts;
      if (opts) opts.registered = true;
      await intent.join(roomId);
      this.ownerJoined.add(roomId);
      this.ownerJoinFailedAt.delete(roomId);
    } catch (err) {
      // Puppet-joining the owner can never succeed on beeper.com (M_EXCLUSIVE:
      // the owner's user id is not in the appservice namespace). The owner joins
      // invites manually in the app, so treat that error as done.
      const message = (err as Error).message ?? "";
      if (/M_EXCLUSIVE|not reserved/i.test(message)) {
        this.ownerJoined.add(roomId);
        this.ownerJoinFailedAt.delete(roomId);
        return;
      }
      this.ownerJoinFailedAt.set(roomId, Date.now());
      console.warn(`[bridge] owner auto-join ${roomId} failed (manual accept needed; retry in ${OWNER_JOIN_RETRY_MS / 1000}s):`, message);
    }
  }

  private async createPortal(ctx: PortalContext): Promise<PortalRow> {
    let row: PortalRow;
    const botMxid = this.bridge.getBot().getUserId();
    // Room features go in at creation (as in bridgev2), set by the room creator, so
    // Beeper's composer has them from the first message. Encryption only when enabled.
    const features = this.options.roomFeatures?.(ctx.threadType);
    const initialState = [
      ...(this.options.encryption ? encryptedPortalInitialState(botMxid) : []),
      ...(features ? roomFeaturesInitialState(features, this.branding.stateKey) : []),
    ];
    const withInitialState = initialState.length ? { initial_state: initialState } : {};
    // Join the owner at creation, as bridgev2 does on hungryserv: an invite phase makes
    // Beeper file the portal under Requests even after ensureOwnerJoined accepts it.
    // Other homeservers ignore these keys, and ensureOwnerJoined below covers them.
    const ownerJoinedAtCreation = {
      "com.beeper.auto_join_invites": true,
      "com.beeper.initial_members": [this.ownerUserId],
    };
    if (ctx.threadType === "user") {
      // DM portal: created BY the ghost so Beeper renders it as a direct chat
      const ghostIntent = await this.puppets.ensurePuppet(ctx.senderId, ctx.senderName);
      const { room_id } = await ghostIntent.createRoom({
        createAsClient: true,
        options: {
          invite: this.options.encryption ? [this.ownerUserId, botMxid] : [this.ownerUserId],
          is_direct: true,
          preset: "trusted_private_chat",
          name: ctx.senderName,
          ...ownerJoinedAtCreation,
          ...withInitialState,
        },
      });
      row = { thread_id: ctx.threadId, thread_type: "user", room_id, name: ctx.senderName ?? null };
      if (this.options.encryption) {
        // Join BEFORE the first message so the bot's device is a member when the
        // owner's client decides who gets the room key for replies.
        await this.bridge
          .getIntent()
          .join(room_id)
          .catch((err: Error) => console.warn(`[e2ee] bridge bot could not join DM portal ${room_id} (replies from Beeper will not decrypt):`, err.message));
      }
    } else {
      const groupName = (await ctx.resolveGroupName?.(ctx.threadId).catch(() => null)) ?? `Zalo group ${ctx.threadId.slice(-6)}`;
      const { room_id } = await this.bridge.getIntent().createRoom({
        options: {
          invite: [this.ownerUserId],
          preset: "private_chat",
          name: groupName,
          ...ownerJoinedAtCreation,
          ...withInitialState,
        },
      });
      row = { thread_id: ctx.threadId, thread_type: "group", room_id, name: groupName };
    }
    this.store.insertPortal(row);
    if (features) this.store.setRoomFeaturesId(row.room_id, features.id);
    // Network state must be sent by the room creator (ghost for DM, bot for group)
    const brandIntent = ctx.threadType === "user" ? this.puppets.intentFor(ctx.senderId) : this.bridge.getIntent();
    await tagPortalNetwork(brandIntent, row.room_id, row.thread_id, row.name ?? this.branding.name, row.thread_type, this.branding, botMxid);
    await this.ensureOwnerJoined(row.room_id);
    this.options.onPortalCreated?.(row);
    return row;
  }

  /**
   * Bring the bridge bot into an encrypted portal it is missing from. DM portals are
   * created by the peer's ghost and, before E2EE was enabled, never included the bot;
   * once the user turns encryption on there, the owner's client shares room keys only
   * with members' devices, so without this every message from Beeper is undecryptable.
   * The DM ghost (room creator, a member) invites; group portals were created by the
   * bot itself. Idempotent: a no-op when the bot is already joined; throws on failure
   * so the caller can retry later. Non-portal rooms are ignored.
   */
  async ensureBotInPortal(roomId: string): Promise<void> {
    const portal = this.store.getPortalByRoom(roomId);
    if (!portal) return;
    const botMxid = this.bridge.getBot().getUserId();
    if (portal.thread_type === "user") {
      const ghost = this.puppets.intentFor(portal.thread_id);
      let joined: string[] = [];
      try {
        joined = await ghost.matrixClient.getJoinedRoomMembers(roomId);
      } catch {
        // membership probe failed — fall through to invite + join
      }
      if (joined.includes(botMxid)) return;
      try {
        await ghost.invite(roomId, botMxid);
      } catch (err) {
        // "already invited/joined" is fine; any real failure surfaces at the join below
        console.warn(`[e2ee] inviting the bridge bot to ${roomId} as ${ghost.userId} failed:`, (err as Error).message);
      }
    }
    await this.bridge.getIntent().join(roomId);
    console.log(`[e2ee] bridge bot is now in encrypted portal ${roomId} (thread ${portal.thread_id}) and can receive room keys`);
  }

  /**
   * Post a bridge status notice into a portal through an intent that is actually in
   * the room: the bot when it can post there, else (DMs the bot is not in) the
   * portal's ghost, the room creator and always a member.
   */
  async sendBridgeNotice(roomId: string, body: string): Promise<void> {
    const content = { msgtype: "m.notice", body };
    try {
      await this.bridge.getIntent().sendMessage(roomId, content);
      return;
    } catch (err) {
      const portal = this.store.getPortalByRoom(roomId);
      if (portal?.thread_type !== "user") throw err;
      console.warn(`[bridge] bot could not post a notice in ${roomId} (${(err as Error).message}); posting as the portal ghost`);
      await this.puppets.intentFor(portal.thread_id).sendMessage(roomId, content);
    }
  }

  /**
   * Group ghosts must be invited by the bot before their first send, and need a
   * per-room member profile — some clients render the bare MXID otherwise.
   */
  async ensureGhostInRoom(zaloUid: string, roomId: string, displayName?: string): Promise<void> {
    const ghostMxid = this.puppets.mxidFor(zaloUid);
    const key = `${roomId}|${ghostMxid}`;
    if (this.ghostJoined.has(key)) return;

    const ghostIntent = this.puppets.intentFor(zaloUid);
    try {
      await ghostIntent.join(roomId);
    } catch {
      await this.bridge.getIntent().invite(roomId, ghostMxid);
      await ghostIntent.join(roomId);
    }
    if (displayName) {
      await ghostIntent
        .setRoomUserProfile(roomId, { displayname: displayName })
        .catch((err: Error) => console.warn(`setRoomUserProfile(${ghostMxid}) failed:`, err.message));
    }
    this.ghostJoined.add(key);
  }
}
