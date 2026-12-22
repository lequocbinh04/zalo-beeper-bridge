// End-to-bridge encryption orchestrator (opt-in via `e2ee.enabled`).
//
// Model (identical to mautrix-go bridges on Beeper, see docs/e2ee-design.md):
//  - ONE Olm device, owned by the bridge bot, created by appservice login.
//  - Outgoing: in an encrypted room the bot device megolm-encrypts the content and
//    the calling intent (ghost / bot / double-puppeted owner) sends the resulting
//    m.room.encrypted event (outgoing.ts wraps MatrixClient.sendEvent for that).
//  - Incoming: room keys reach the bot device as to-device messages inside appservice
//    transactions (MSC2409/MSC3202 via bbctl proxy); m.room.encrypted timeline events
//    are decrypted before the existing handlers see them.
import type { WeakEvent } from "matrix-appservice-bridge";
import { cryptoStorePaths, ensureStoreDir, loadOrCreatePassphrase, olmStoreExists, readDeviceState, wipeDevice, writeDeviceState } from "./crypto-store.ts";
import { appserviceLogin, createDeviceHttp, logoutDevice } from "./http.ts";
import { OlmEngine, type MatrixHttp } from "./olm-engine.ts";
import type { OutgoingEncryptor, RoomClient } from "./outgoing.ts";
import { plaintextMediaField } from "./room-media.ts";
import { RoomEncryptionCache, RoomMemberCache, type EncryptionStateContent } from "./room-state.ts";
import { extractCryptoData, hasCryptoData } from "./transaction-data.ts";

/**
 * Event types sent in cleartext even in encrypted rooms. Reactions stay plaintext
 * like mautrix-go's default (it only encrypts them with its MSC4392 option), which
 * Beeper's clients are known to handle; m.room.encrypted is already encrypted.
 */
export const CLEARTEXT_EVENT_TYPES: ReadonlySet<string> = new Set(["m.reaction", "m.room.encrypted"]);

/** How long an undecryptable event waits for its room key (to-device messages can
 * trail the timeline event by a transaction or two) before the sender is told. */
export const PENDING_DECRYPTION_TIMEOUT_MS = 60_000;
const MAX_PENDING_DECRYPTIONS = 200;
/** Back-off before re-trying to bring the bot into an encrypted room after a failure. */
export const BOT_MEMBERSHIP_RETRY_MS = 5 * 60_000;

export interface BridgeCryptoConfig {
  homeserverUrl: string;
  storePath: string;
  deviceDisplayName: string;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  pendingTimeoutMs?: number;
}

/** Values that only exist once registration.yaml is parsed. */
export interface BridgeCryptoStartOptions {
  asToken: string;
  botUserId: string;
  /** ghosts + bot: they have no devices, so never receive room keys */
  isAppserviceUser: (userId: string) => boolean;
  /** test seam: replaces login + on-disk store */
  openEngine?: () => Promise<OlmEngine>;
}

interface PendingDecryption {
  event: WeakEvent;
  timer: NodeJS.Timeout;
}

export class BridgeCrypto implements OutgoingEncryptor {
  private readonly config: BridgeCryptoConfig;
  private engine: OlmEngine | null = null;
  private botUserId = "";
  private isAppserviceUser: (userId: string) => boolean = () => false;
  readonly rooms = new RoomEncryptionCache();
  private readonly members = new RoomMemberCache();
  private readonly pending = new Map<string, PendingDecryption>();
  private readonly botJoinAttempted = new Set<string>();
  private lateHandler: ((event: WeakEvent) => Promise<void>) | null = null;
  private undecryptableHandler: ((event: WeakEvent) => Promise<void>) | null = null;
  private botJoiner: ((roomId: string) => Promise<void>) | null = null;
  private encryptedRoomHandler: ((roomId: string) => Promise<void>) | null = null;
  /** rooms whose bot membership the encrypted-room handler already ensured this run */
  private readonly botMembershipEnsured = new Set<string>();
  /** roomId → last failed attempt (retried after BOT_MEMBERSHIP_RETRY_MS) */
  private readonly botMembershipFailedAt = new Map<string, number>();
  /** Last unused-fallback-key list the server reported. The Rust machine reads an
   * EMPTY list as "no unused fallback key" and mints a new one, so transactions
   * that carry no fallback info must repeat the last known value. */
  private lastFallbackKeys: string[] | null = null;
  /** Transactions can be in flight concurrently; the machine expects sync data in
   * order from a single loop (like one /sync loop), so feed it one at a time. */
  private syncTail: Promise<unknown> = Promise.resolve();
  private readonly readyPromise: Promise<void>;
  private resolveReady!: () => void;
  private rejectReady!: (err: unknown) => void;

  constructor(config: BridgeCryptoConfig) {
    this.config = config;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // Awaiters still see a failure; this only stops a startup error from also
    // surfacing as an unhandledRejection.
    this.readyPromise.catch(() => undefined);
  }

  /** Resolves once the bot device is usable; rejects if setup failed. */
  get ready(): Promise<void> {
    return this.readyPromise;
  }

  get deviceId(): string | null {
    return this.engine?.deviceId ?? null;
  }

  setLateDecryptionHandler(handler: ((event: WeakEvent) => Promise<void>) | null): void {
    this.lateHandler = handler;
  }

  /** Called when an event from Beeper stays undecryptable (e.g. to tell the owner). */
  setUndecryptableHandler(handler: ((event: WeakEvent) => Promise<void>) | null): void {
    this.undecryptableHandler = handler;
  }

  /** Joins the bot to a room: it must be a member for clients to share keys with it. */
  setBotJoiner(joiner: ((roomId: string) => Promise<void>) | null): void {
    this.botJoiner = joiner;
  }

  /**
   * Called (in the background) when a room turns out to be encrypted — its
   * m.room.encryption event arrived, or an event in it could not be decrypted — so
   * the owner can make sure the bridge bot is a member. The owner's client only
   * shares room keys with members' devices: a portal encrypted after creation (the
   * bot was never invited) would otherwise drop every message from Beeper. Must be
   * idempotent; resolving marks the room done for this run, throwing retries later.
   */
  setEncryptedRoomHandler(handler: ((roomId: string) => Promise<void>) | null): void {
    this.encryptedRoomHandler = handler;
  }

  async start(opts: BridgeCryptoStartOptions): Promise<void> {
    this.botUserId = opts.botUserId;
    this.isAppserviceUser = opts.isAppserviceUser;
    try {
      this.engine = opts.openEngine ? await opts.openEngine() : await this.setUpDevice(opts);
      // Mint the first fallback key and upload device keys + one-time keys (both
      // no-ops when this device was set up on a previous run).
      await this.engine.receiveSyncChanges({ toDevice: [], changed: [], left: [], otkCounts: {}, unusedFallbackKeys: this.lastFallbackKeys ?? [] });
      await this.engine.flushOutgoing();
      const keys = this.engine.identityKeys;
      console.log(`[e2ee] bridge device ${this.engine.deviceId} ready (curve25519 ${keys.curve25519}, ed25519 ${keys.ed25519})`);
      this.resolveReady();
    } catch (err) {
      this.rejectReady(err);
      throw err;
    }
  }

  /** Appservice login + Rust store, re-using the previous device when it is intact. */
  private async setUpDevice(opts: BridgeCryptoStartOptions): Promise<OlmEngine> {
    const { homeserverUrl, fetchImpl, deviceDisplayName } = this.config;
    const paths = cryptoStorePaths(this.config.storePath);
    ensureStoreDir(paths);
    const passphrase = loadOrCreatePassphrase(paths, this.config.env);
    for (let attempt = 0; attempt < 2; attempt++) {
      const previous = readDeviceState(paths);
      const reuse = previous?.userId === opts.botUserId ? previous.deviceId : undefined;
      if (previous && !reuse) {
        console.warn(`[e2ee] crypto store belongs to ${previous.userId}, not ${opts.botUserId} — resetting the bridge's crypto identity (new device)`);
        wipeDevice(paths);
      } else if (!previous && olmStoreExists(paths)) {
        // Without device.json we can't know which device the Olm account belongs to;
        // login would mint a NEW device id and OlmMachine.initialize would then refuse
        // the store ("account in the store doesn't match") on every restart — a crash
        // loop under Restart=always. Start over instead.
        console.warn(`[e2ee] ${paths.devicePath} is missing or unreadable but an Olm store exists — resetting the bridge's crypto identity (new device; previously received room keys are lost)`);
        wipeDevice(paths);
      }
      const login = await appserviceLogin(homeserverUrl, opts.asToken, opts.botUserId, reuse, deviceDisplayName, fetchImpl);
      if (reuse && login.deviceId !== reuse) {
        console.warn(`[e2ee] homeserver issued device ${login.deviceId} instead of ${reuse} — starting a fresh crypto store`);
        wipeDevice(paths);
      }
      writeDeviceState(paths, { userId: opts.botUserId, deviceId: login.deviceId });
      const http = createDeviceHttp(homeserverUrl, login.accessToken, fetchImpl);
      let engine: OlmEngine;
      try {
        engine = await OlmEngine.open({ userId: opts.botUserId, deviceId: login.deviceId, storePath: paths.olmDir, passphrase, http });
      } catch (err) {
        throw new Error(
          `could not open the crypto store in ${paths.olmDir} (wrong ZALO_BRIDGE_E2EE_PASSPHRASE / store.key? delete ${paths.dir} to start over with a new device): ${(err as Error).message}`,
          { cause: err },
        );
      }
      await engine.flushOutgoing(); // upload keys for a brand-new account
      if (await keysOnServerMatch(http, engine)) return engine;
      // The server lost our device keys, or holds different ones (store deleted but
      // device.json kept). The machine would never re-upload, so start over with a
      // NEW device — the same recovery mautrix-go performs.
      console.warn(`[e2ee] keys for device ${login.deviceId} on the server do not match the local store — creating a new bridge device`);
      engine.close();
      await logoutDevice(homeserverUrl, login.accessToken, fetchImpl).catch(() => undefined);
      wipeDevice(paths);
    }
    throw new Error("could not register bridge device keys with the homeserver");
  }

  close(): void {
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
    this.engine?.close();
    this.engine = null;
  }

  // ---------------------------------------------------------------------------
  // Inbound (called by the appservice transaction hook, before event dispatch)
  // ---------------------------------------------------------------------------

  async processTransaction(body: Record<string, unknown>): Promise<void> {
    await this.readyPromise;
    const engine = this.engine;
    if (!engine) return;
    for (const event of Array.isArray(body.events) ? (body.events as WeakEvent[]) : []) this.trackState(event);
    const data = extractCryptoData(body, engine.userId, engine.deviceId);
    if (!hasCryptoData(data)) return;
    const receive = async () => {
      if (data.unusedFallbackKeys) this.lastFallbackKeys = data.unusedFallbackKeys;
      return engine.receiveSyncChanges({
        toDevice: data.toDevice,
        changed: data.changed,
        left: data.left,
        otkCounts: data.otkCounts ?? {},
        unusedFallbackKeys: this.lastFallbackKeys ?? [],
      });
    };
    const run = this.syncTail.then(receive, receive);
    this.syncTail = run.catch(() => undefined);
    const { roomKeys } = await run;
    if (roomKeys.length > 0 && this.pending.size > 0) {
      const rooms = new Set(roomKeys.map((k) => k.room_id).filter((r): r is string => typeof r === "string"));
      void this.retryPending(rooms);
    }
    // OTK top-ups and key queries for changed devices: off the transaction's path.
    void engine.flushOutgoing().catch((err: Error) => console.warn("[e2ee] flushing outgoing requests failed:", err.message));
  }

  private trackState(event: WeakEvent): void {
    if (!event?.room_id) return;
    if (event.type === "m.room.encryption" && event.state_key === "") {
      this.rooms.set(event.room_id, (event.content ?? {}) as EncryptionStateContent);
      // Off the transaction's path: inviting/joining are client-server calls.
      void this.ensureBotMembership(event.room_id);
    } else if (event.type === "m.room.member") {
      this.members.invalidate(event.room_id);
    }
  }

  /** Decrypted copy of the event, or null when the key is not here (yet). */
  async decryptEvent(event: WeakEvent): Promise<WeakEvent | null> {
    await this.readyPromise;
    try {
      return await this.decryptNow(event);
    } catch (err) {
      this.queuePending(event, err as Error);
      return null;
    }
  }

  private async decryptNow(event: WeakEvent): Promise<WeakEvent> {
    if (!this.engine) throw new Error("E2EE engine is closed");
    const decrypted = await this.engine.decrypt(event, event.room_id);
    const content = { ...decrypted.content };
    // Spec: m.relates_to lives in the cleartext part of m.room.encrypted (servers
    // aggregate on it); use it when the encrypted payload does not repeat it.
    const relatesTo = event.content?.["m.relates_to"];
    if (relatesTo !== undefined && content["m.relates_to"] === undefined) content["m.relates_to"] = relatesTo;
    return { ...event, type: decrypted.type, content };
  }

  private queuePending(event: WeakEvent, err: Error): void {
    const id = event.event_id;
    if (!id || this.pending.has(id)) return;
    if (this.pending.size >= MAX_PENDING_DECRYPTIONS) {
      const oldest = this.pending.keys().next().value;
      if (oldest !== undefined) void this.expirePending(oldest);
    }
    const timeout = this.config.pendingTimeoutMs ?? PENDING_DECRYPTION_TIMEOUT_MS;
    const timer = setTimeout(() => void this.expirePending(id), timeout);
    timer.unref();
    this.pending.set(id, { event, timer });
    // No key usually means our device was not a recipient — is the bot even in the room?
    void this.ensureBotMembership(event.room_id);
    console.warn(`[e2ee] cannot decrypt ${id} in ${event.room_id} yet (${err.message}) — waiting up to ${Math.round(timeout / 1000)}s for the room key`);
  }

  private async retryPending(rooms: Set<string>): Promise<void> {
    for (const [id, p] of [...this.pending]) {
      if (rooms.size > 0 && !rooms.has(p.event.room_id)) continue;
      let decrypted: WeakEvent;
      try {
        decrypted = await this.decryptNow(p.event);
      } catch {
        continue; // still missing — a later key or the timeout will handle it
      }
      if (!this.pending.delete(id)) continue; // expired concurrently
      clearTimeout(p.timer);
      console.log(`[e2ee] decrypted ${id} after its room key arrived`);
      try {
        await this.lateHandler?.(decrypted);
      } catch (err) {
        console.error(`[e2ee] handler for late-decrypted ${id} failed:`, err);
      }
    }
  }

  private async expirePending(id: string): Promise<void> {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    try {
      const decrypted = await this.decryptNow(p.event); // one last try
      await this.lateHandler?.(decrypted);
      return;
    } catch {
      // give up below
    }
    console.error(`[e2ee] giving up on ${id} in ${p.event.room_id}: room key never arrived — not bridged`);
    await this.undecryptableHandler?.(p.event).catch((err: Error) => console.warn("[e2ee] undecryptable notice failed:", err.message));
  }

  // ---------------------------------------------------------------------------
  // Outgoing (called from the MatrixClient.sendEvent wrapper for every intent)
  // ---------------------------------------------------------------------------

  /**
   * For media code: true when uploads to this room must be encrypted attachments
   * (attachments.ts). Pass the SENDING intent's client (intent.matrixClient): it is
   * certainly a member, the bot may not be. Throws when the state can't be read.
   */
  async isRoomEncrypted(client: RoomClient, roomId: string): Promise<boolean> {
    return (await this.rooms.get(client, roomId)) !== null;
  }

  async encryptForSend(client: RoomClient, roomId: string, eventType: string, content: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    if (CLEARTEXT_EVENT_TYPES.has(eventType)) return null;
    const encryption = await this.rooms.get(client, roomId);
    if (!encryption) return null;
    // Encrypted room: from here on, failing the send beats leaking plaintext.
    // A plain mxc reference means some upload path skipped the encrypted-attachment
    // step (room-media.ts): refuse, so the gap shows up as a failed send.
    const plainMedia = plaintextMediaField(content);
    if (plainMedia) throw new Error(`refusing to send ${eventType} with an unencrypted media reference (${plainMedia}) into encrypted room ${roomId}`);
    await this.readyPromise;
    const engine = this.engine;
    if (!engine) throw new Error(`cannot send to encrypted room ${roomId}: E2EE engine is closed`);
    const members = await this.members.get(client, roomId);
    const recipients = [...members]
      .filter(([userId, membership]) => (membership === "join" || membership === "invite") && userId !== this.botUserId && !this.isAppserviceUser(userId))
      .map(([userId]) => userId);
    if (members.get(this.botUserId) !== "join") void this.ensureBotJoined(client, roomId, members.get(this.botUserId));
    return engine.encrypt(roomId, eventType, content, recipients, {
      rotationPeriodMs: encryption.rotation_period_ms,
      rotationPeriodMessages: encryption.rotation_period_msgs,
    });
  }

  private async ensureBotMembership(roomId: string): Promise<void> {
    const handler = this.encryptedRoomHandler;
    if (!handler || this.botMembershipEnsured.has(roomId)) return;
    const failedAt = this.botMembershipFailedAt.get(roomId);
    if (failedAt !== undefined && Date.now() - failedAt < BOT_MEMBERSHIP_RETRY_MS) return;
    this.botMembershipEnsured.add(roomId); // claim: concurrent triggers must not race
    try {
      await handler(roomId);
      this.botMembershipFailedAt.delete(roomId);
      this.members.invalidate(roomId);
    } catch (err) {
      this.botMembershipEnsured.delete(roomId);
      this.botMembershipFailedAt.set(roomId, Date.now());
      console.warn(`[e2ee] could not make sure the bridge bot is in encrypted room ${roomId} (retry in ${BOT_MEMBERSHIP_RETRY_MS / 60_000} min):`, (err as Error).message);
    }
  }

  /**
   * Safety net for rooms that became encrypted without the bot in them (e.g. a DM
   * portal created before E2EE was enabled, then encrypted by the user): clients
   * only share room keys with members' devices, so without the bot nothing sent
   * from Beeper could be decrypted. Attempted once per room per run.
   */
  private async ensureBotJoined(client: RoomClient, roomId: string, membership: string | undefined): Promise<void> {
    if (!this.botJoiner || this.botJoinAttempted.has(roomId)) return;
    this.botJoinAttempted.add(roomId);
    try {
      if (membership !== "invite") {
        await client.doRequest("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/invite`, null, { user_id: this.botUserId });
      }
      await this.botJoiner(roomId);
      this.members.invalidate(roomId);
      console.log(`[e2ee] joined the bridge bot to encrypted room ${roomId} so it can receive room keys`);
    } catch (err) {
      console.warn(`[e2ee] could not add the bridge bot to encrypted room ${roomId}; messages from Beeper there cannot be decrypted:`, (err as Error).message);
    }
  }
}

async function keysOnServerMatch(http: MatrixHttp, engine: OlmEngine): Promise<boolean> {
  const resp = (await http("POST", "/_matrix/client/v3/keys/query", { device_keys: { [engine.userId]: [engine.deviceId] } })) as {
    device_keys?: Record<string, Record<string, { keys?: Record<string, string> }>>;
  };
  const keys = resp.device_keys?.[engine.userId]?.[engine.deviceId]?.keys;
  const own = engine.identityKeys;
  return keys?.[`curve25519:${engine.deviceId}`] === own.curve25519 && keys?.[`ed25519:${engine.deviceId}`] === own.ed25519;
}
