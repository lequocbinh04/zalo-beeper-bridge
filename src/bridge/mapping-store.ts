// SQLite persistence: portal rooms, ghost puppets, message dedup/echo keys.
// better-sqlite3 sync API — single-user bridge volume makes async pooling YAGNI.
import fs from "node:fs";
import Database from "better-sqlite3";
import type { ZaloThreadType } from "../zalo/types.ts";

export interface PortalRow {
  thread_id: string;
  thread_type: ZaloThreadType;
  room_id: string;
  name: string | null;
}

export type MessageDirection = "inbound" | "outbound";

export interface RecallTarget {
  zaloMsgId: string;
  /** null when the message was never posted to Matrix (tombstone / no-event outbound) */
  eventId: string | null;
  roomId: string;
  senderId: string | null;
  direction: MessageDirection;
  recalled: boolean;
}

interface RecallRow {
  zalo_msg_id: string;
  event_id: string | null;
  room_id: string;
  sender_id: string | null;
  direction: MessageDirection;
  recalled: number;
}

function toRecallTarget(row: RecallRow): RecallTarget {
  return {
    zaloMsgId: row.zalo_msg_id,
    eventId: row.event_id,
    roomId: row.room_id,
    senderId: row.sender_id,
    direction: row.direction,
    recalled: row.recalled === 1,
  };
}

const SCHEMA_VERSION = 5;

export class MappingStore {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.restrictPerms(dbPath);
    this.db.pragma("journal_mode = WAL");
    // WAL/SHM siblings from a previous run may already exist at open time
    this.restrictPerms(`${dbPath}-wal`);
    this.restrictPerms(`${dbPath}-shm`);
    this.migrate();
    this.migrateRecallAndHistory();
    this.migrateRoomFeatures();
    this.migrateStickerPacks();
  }

  /** Conversation metadata (who talks to whom, rooms) is sensitive — SQLite
   * creates the file with the process umask (typically 0644), so tighten all
   * database sidecar files to owner-only after open/create. */
  private restrictPerms(p: string): void {
    try {
      if (fs.existsSync(p)) fs.chmodSync(p, 0o600);
    } catch (err) {
      console.warn(`[mapping-store] could not restrict permissions on ${p}: ${err}`);
    }
  }

  private migrate(): void {
    const current = (this.db.pragma("user_version", { simple: true }) as number) ?? 0;
    if (current >= SCHEMA_VERSION) return;
    // Transactional: a crash mid-migration must not leave ALTERs applied with a
    // stale user_version (re-running an ALTER = duplicate-column crash loop)
    this.db.transaction(() => {
      if (current < 1) this.migrateV1();
      if (current < 2) this.db.exec("ALTER TABLE puppet ADD COLUMN avatar_url TEXT");
      if (current < 3) this.db.exec("ALTER TABLE message ADD COLUMN quote_json TEXT");
      // cliMsgId is required by Zalo reaction/undo APIs; store per inbound message
      if (current < 4) this.db.exec("ALTER TABLE message ADD COLUMN cli_msg_id TEXT");
      // sender_id + msg_type let us build a Zalo seen event (Beeper read → Zalo "seen")
      if (current < 5) {
        this.db.exec("ALTER TABLE message ADD COLUMN sender_id TEXT");
        this.db.exec("ALTER TABLE message ADD COLUMN msg_type TEXT");
      }
      this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
    })();
  }

  /**
   * Recall + history-backfill schema. Idempotent and keyed on what actually exists
   * (not user_version), so it composes with other numbered migrations whichever
   * order branches merge in, and re-running it after a crash is harmless.
   *  - message.recalled: the bridged Matrix event is gone (Zalo recall mirrored, or
   *    the owner redacted it in Beeper) — makes both recall directions idempotent.
   *  - message_zalo_ts: real Zalo send time of historical messages (message.ts is
   *    record time, which for a backfilled message is "now", not when it was sent).
   */
  private migrateRecallAndHistory(): void {
    this.db.transaction(() => {
      const columns = this.db.prepare("PRAGMA table_info(message)").all() as Array<{ name: string }>;
      if (!columns.some((c) => c.name === "recalled")) {
        this.db.exec("ALTER TABLE message ADD COLUMN recalled INTEGER NOT NULL DEFAULT 0");
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS message_zalo_ts (
          zalo_msg_id TEXT PRIMARY KEY,
          zalo_ts     INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS message_room_idx ON message (room_id);
      `);
    })();
  }

  /**
   * portal_room_features: the com.beeper.room_features id last published per portal
   * (bridgev2's CapState.ID), so startup re-sends only when the declared features
   * changed. Idempotent like migrateRecallAndHistory.
   */
  private migrateRoomFeatures(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS portal_room_features (
        room_id     TEXT PRIMARY KEY,
        features_id TEXT NOT NULL
      );
    `);
  }

  /**
   * Imported Zalo sticker packs (bridge/sticker-packs.ts), idempotent like the above:
   *  - bridge_kv: single values, e.g. the sticker space room id;
   *  - sticker_pack: packs published into the space, with the state keys they use;
   *  - sticker_image: every uploaded pack sticker (mxc → Zalo identity, for outbound);
   *  - sticker_space_child: portals already added to the space.
   */
  private migrateStickerPacks(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bridge_kv (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sticker_pack (
        cat_id        INTEGER PRIMARY KEY,
        name          TEXT,
        state_keys    TEXT NOT NULL,
        sticker_count INTEGER NOT NULL,
        imported_at   INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sticker_image (
        sticker_id INTEGER PRIMARY KEY,
        cat_id     INTEGER NOT NULL,
        type       INTEGER,
        mxc_url    TEXT NOT NULL,
        mimetype   TEXT NOT NULL,
        size       INTEGER NOT NULL,
        width      INTEGER,
        height     INTEGER
      );
      CREATE INDEX IF NOT EXISTS sticker_image_mxc_idx ON sticker_image (mxc_url);
      CREATE TABLE IF NOT EXISTS sticker_space_child (
        room_id TEXT PRIMARY KEY
      );
    `);
  }

  private migrateV1(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS portal (
        thread_id   TEXT PRIMARY KEY,
        thread_type TEXT NOT NULL CHECK (thread_type IN ('user','group')),
        room_id     TEXT NOT NULL UNIQUE,
        name        TEXT,
        created_at  INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS puppet (
        zalo_uid     TEXT PRIMARY KEY,
        mxid         TEXT NOT NULL UNIQUE,
        display_name TEXT,
        updated_at   INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS message (
        zalo_msg_id TEXT PRIMARY KEY,
        room_id     TEXT NOT NULL,
        event_id    TEXT UNIQUE,
        direction   TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
        ts          INTEGER NOT NULL
      );
    `);
  }

  getPuppetDisplayName(zaloUid: string): string | null {
    const row = this.db.prepare("SELECT display_name FROM puppet WHERE zalo_uid = ?").get(zaloUid) as
      | { display_name: string | null }
      | undefined;
    return row?.display_name ?? null;
  }

  getPuppetAvatarUrl(zaloUid: string): string | null {
    const row = this.db.prepare("SELECT avatar_url FROM puppet WHERE zalo_uid = ?").get(zaloUid) as
      | { avatar_url: string | null }
      | undefined;
    return row?.avatar_url ?? null;
  }

  setPuppetAvatarUrl(zaloUid: string, avatarUrl: string): void {
    this.db.prepare("UPDATE puppet SET avatar_url = ?, updated_at = ? WHERE zalo_uid = ?").run(avatarUrl, Date.now(), zaloUid);
  }

  getPortalByThread(threadId: string): PortalRow | undefined {
    return this.db.prepare("SELECT thread_id, thread_type, room_id, name FROM portal WHERE thread_id = ?").get(threadId) as PortalRow | undefined;
  }

  isPortalRoom(roomId: string): boolean {
    return this.db.prepare("SELECT 1 FROM portal WHERE room_id = ?").get(roomId) !== undefined;
  }

  getPortalByRoom(roomId: string): PortalRow | undefined {
    return this.db.prepare("SELECT thread_id, thread_type, room_id, name FROM portal WHERE room_id = ?").get(roomId) as PortalRow | undefined;
  }

  getAllPortals(): PortalRow[] {
    return this.db.prepare("SELECT thread_id, thread_type, room_id, name FROM portal").all() as PortalRow[];
  }

  /** True when the bridge itself posted this Matrix event (echo guard for outbound). */
  hasEventId(eventId: string): boolean {
    return this.db.prepare("SELECT 1 FROM message WHERE event_id = ?").get(eventId) !== undefined;
  }

  /** Persist "this outbound Matrix event was handled" even when the Zalo send
   * returned no msgId, so a redelivery after a restart is not sent again. */
  markOutboundHandled(eventId: string, roomId: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO message (zalo_msg_id, room_id, event_id, direction, ts) VALUES (?, ?, ?, 'outbound', ?)")
      .run(`evt:${eventId}`, roomId, eventId, Date.now());
  }

  /** Matrix event for a Zalo msgId (read-receipt mapping). */
  getEventIdByMsgId(zaloMsgId: string): string | null {
    const row = this.db.prepare("SELECT event_id FROM message WHERE zalo_msg_id = ?").get(zaloMsgId) as
      | { event_id: string | null }
      | undefined;
    return row?.event_id ?? null;
  }

  insertPortal(row: PortalRow): void {
    this.db
      .prepare("INSERT INTO portal (thread_id, thread_type, room_id, name, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(row.thread_id, row.thread_type, row.room_id, row.name, Date.now());
  }

  /** Upserts puppet; returns true when the display name changed (profile sync needed). */
  upsertPuppet(zaloUid: string, mxid: string, displayName: string | null): boolean {
    const existing = this.db.prepare("SELECT display_name FROM puppet WHERE zalo_uid = ?").get(zaloUid) as
      | { display_name: string | null }
      | undefined;
    if (!existing) {
      this.db
        .prepare("INSERT INTO puppet (zalo_uid, mxid, display_name, updated_at) VALUES (?, ?, ?, ?)")
        .run(zaloUid, mxid, displayName, Date.now());
      return displayName !== null;
    }
    if (displayName !== null && displayName !== existing.display_name) {
      this.db.prepare("UPDATE puppet SET display_name = ?, updated_at = ? WHERE zalo_uid = ?").run(displayName, Date.now(), zaloUid);
      return true;
    }
    return false;
  }

  /** Atomic dedup: returns false when this Zalo msgId was already recorded. */
  recordMessage(
    zaloMsgId: string,
    roomId: string,
    eventId: string | null,
    direction: MessageDirection,
    quoteJson: string | null = null,
    cliMsgId: string | null = null,
    senderId: string | null = null,
    msgType: string | null = null,
  ): boolean {
    const result = this.db
      .prepare(
        "INSERT OR IGNORE INTO message (zalo_msg_id, room_id, event_id, direction, ts, quote_json, cli_msg_id, sender_id, msg_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(zaloMsgId, roomId, eventId, direction, Date.now(), quoteJson, cliMsgId, senderId, msgType);
    if (result.changes === 0) {
      // Outbound send and its selfListen echo race to record the same msgId; each
      // carries a different piece (send → event_id, echo → cli_msg_id). Backfill
      // whichever null field the loser supplies so recall/receipts have both.
      if (eventId) this.db.prepare("UPDATE message SET event_id = ? WHERE zalo_msg_id = ? AND event_id IS NULL").run(eventId, zaloMsgId);
      if (cliMsgId) this.db.prepare("UPDATE message SET cli_msg_id = ? WHERE zalo_msg_id = ? AND cli_msg_id IS NULL").run(cliMsgId, zaloMsgId);
      // quote payload for our own sends only arrives with the echo (after outbound recorded it)
      if (quoteJson) this.db.prepare("UPDATE message SET quote_json = ? WHERE zalo_msg_id = ? AND quote_json IS NULL").run(quoteJson, zaloMsgId);
    }
    return result.changes === 1;
  }

  /** Quote payload for the Zalo message behind a Matrix event (reply mapping). */
  getQuoteJsonByEventId(eventId: string): string | null {
    const row = this.db.prepare("SELECT quote_json FROM message WHERE event_id = ?").get(eventId) as
      | { quote_json: string | null }
      | undefined;
    return row?.quote_json ?? null;
  }

  /** Zalo target ids for a Matrix event — reaction/undo need msgId (+cliMsgId when known). */
  getZaloTargetByEventId(
    eventId: string,
  ): { zaloMsgId: string; cliMsgId: string | null; roomId: string; direction: MessageDirection } | null {
    const row = this.db
      .prepare("SELECT zalo_msg_id, cli_msg_id, room_id, direction FROM message WHERE event_id = ?")
      .get(eventId) as
      | { zalo_msg_id: string; cli_msg_id: string | null; room_id: string; direction: MessageDirection }
      | undefined;
    return row
      ? { zaloMsgId: row.zalo_msg_id, cliMsgId: row.cli_msg_id, roomId: row.room_id, direction: row.direction }
      : null;
  }

  /** Everything needed to send a Zalo "seen" event for a bridged inbound message. */
  getSeenTargetByEventId(
    eventId: string,
  ): { zaloMsgId: string; cliMsgId: string | null; senderId: string | null; msgType: string | null } | null {
    const row = this.db
      .prepare("SELECT zalo_msg_id, cli_msg_id, sender_id, msg_type, direction FROM message WHERE event_id = ?")
      .get(eventId) as
      | { zalo_msg_id: string; cli_msg_id: string | null; sender_id: string | null; msg_type: string | null; direction: MessageDirection }
      | undefined;
    if (!row || row.direction !== "inbound") return null; // only mark the peer's messages seen
    return { zaloMsgId: row.zalo_msg_id, cliMsgId: row.cli_msg_id, senderId: row.sender_id, msgType: row.msg_type };
  }

  /** Matrix event for a Zalo msgId + who bridged it (inbound reaction → annotate). */
  getEventByZaloMsgId(zaloMsgId: string): { eventId: string | null; roomId: string } | null {
    const row = this.db.prepare("SELECT event_id, room_id FROM message WHERE zalo_msg_id = ?").get(zaloMsgId) as
      | { event_id: string | null; room_id: string }
      | undefined;
    return row ? { eventId: row.event_id, roomId: row.room_id } : null;
  }

  hasMessage(zaloMsgId: string): boolean {
    return this.db.prepare("SELECT 1 FROM message WHERE zalo_msg_id = ?").get(zaloMsgId) !== undefined;
  }

  /** Everything a Zalo recall needs to redact the bridged event as the right user. */
  getRecallTarget(zaloMsgId: string): RecallTarget | null {
    const row = this.db
      .prepare("SELECT zalo_msg_id, event_id, room_id, sender_id, direction, recalled FROM message WHERE zalo_msg_id = ?")
      .get(zaloMsgId) as RecallRow | undefined;
    return row ? toRecallTarget(row) : null;
  }

  /** Fallback lookup when a recall's msgId is unknown but its cliMsgId is (scoped to one room). */
  getRecallTargetByCliMsgId(cliMsgId: string, roomId: string): RecallTarget | null {
    const row = this.db
      .prepare("SELECT zalo_msg_id, event_id, room_id, sender_id, direction, recalled FROM message WHERE cli_msg_id = ? AND room_id = ?")
      .get(cliMsgId, roomId) as RecallRow | undefined;
    return row ? toRecallTarget(row) : null;
  }

  /** Atomic claim: true only for the FIRST caller to mark this message recalled.
   * Losing the claim means the Matrix event is already gone (or going) — skip. */
  markRecalled(zaloMsgId: string): boolean {
    return this.db.prepare("UPDATE message SET recalled = 1 WHERE zalo_msg_id = ? AND recalled = 0").run(zaloMsgId).changes === 1;
  }

  /** Undo a claim whose redaction failed everywhere, so a later replay can retry. */
  clearRecalled(zaloMsgId: string): void {
    this.db.prepare("UPDATE message SET recalled = 0 WHERE zalo_msg_id = ?").run(zaloMsgId);
  }

  /** Recall state of the Zalo message behind a Matrix event (owner redaction from Beeper). Read-only. */
  getRecallTargetByEventId(eventId: string): RecallTarget | null {
    const row = this.db
      .prepare("SELECT zalo_msg_id, event_id, room_id, sender_id, direction, recalled FROM message WHERE event_id = ?")
      .get(eventId) as RecallRow | undefined;
    return row ? toRecallTarget(row) : null;
  }

  /**
   * A recall for a message the bridge never posted: remember it as a recalled
   * tombstone so the original can never be bridged later (connect replay, history
   * sync) — hasMessage() then dedups it. Returns false when a row already existed.
   */
  recordRecallTombstone(zaloMsgId: string, roomId: string, direction: MessageDirection): boolean {
    return (
      this.db
        .prepare("INSERT OR IGNORE INTO message (zalo_msg_id, room_id, event_id, direction, ts, recalled) VALUES (?, ?, NULL, ?, ?, 1)")
        .run(zaloMsgId, roomId, direction, Date.now()).changes === 1
    );
  }

  /** Real Zalo send time of a (historical) message — kept apart from the message row
   * so it can be written before or after recordMessage runs. */
  setZaloTimestamp(zaloMsgId: string, zaloTs: number): void {
    this.db.prepare("INSERT OR REPLACE INTO message_zalo_ts (zalo_msg_id, zalo_ts) VALUES (?, ?)").run(zaloMsgId, zaloTs);
  }

  /**
   * Oldest point of the room's bridged timeline: real Zalo time for backfilled
   * messages, record time otherwise (≈ send time for live traffic). null when the
   * room has no bridged events. Decides whether history goes before or after it.
   */
  getOldestBridgedTs(roomId: string): number | null {
    const row = this.db
      .prepare(
        `SELECT MIN(COALESCE(z.zalo_ts, m.ts)) AS oldest FROM message m
         LEFT JOIN message_zalo_ts z ON z.zalo_msg_id = m.zalo_msg_id
         WHERE m.room_id = ? AND m.event_id IS NOT NULL`,
      )
      .get(roomId) as { oldest: number | null } | undefined;
    return row?.oldest ?? null;
  }

  /** Id of the room features last published in this portal, null if never. */
  getRoomFeaturesId(roomId: string): string | null {
    const row = this.db.prepare("SELECT features_id FROM portal_room_features WHERE room_id = ?").get(roomId) as
      | { features_id: string }
      | undefined;
    return row?.features_id ?? null;
  }

  setRoomFeaturesId(roomId: string, featuresId: string): void {
    this.db.prepare("INSERT OR REPLACE INTO portal_room_features (room_id, features_id) VALUES (?, ?)").run(roomId, featuresId);
  }

  getBridgeValue(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM bridge_kv WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setBridgeValue(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO bridge_kv (key, value) VALUES (?, ?)").run(key, value);
  }

  getStickerPack(catId: number): StickerPackRow | null {
    const row = this.db.prepare("SELECT cat_id, name, state_keys, sticker_count FROM sticker_pack WHERE cat_id = ?").get(catId) as
      | RawStickerPackRow
      | undefined;
    return row ? toStickerPackRow(row) : null;
  }

  getStickerPacks(): StickerPackRow[] {
    const rows = this.db.prepare("SELECT cat_id, name, state_keys, sticker_count FROM sticker_pack ORDER BY imported_at").all() as RawStickerPackRow[];
    return rows.map(toStickerPackRow);
  }

  upsertStickerPack(pack: StickerPackRow): void {
    this.db
      .prepare("INSERT OR REPLACE INTO sticker_pack (cat_id, name, state_keys, sticker_count, imported_at) VALUES (?, ?, ?, ?, ?)")
      .run(pack.catId, pack.name, JSON.stringify(pack.stateKeys), pack.stickerCount, Date.now());
  }

  deleteStickerPack(catId: number): void {
    this.db.prepare("DELETE FROM sticker_pack WHERE cat_id = ?").run(catId);
  }

  getStickerImage(stickerId: number): StickerImageRow | null {
    const row = this.db.prepare(`${STICKER_IMAGE_SELECT} WHERE sticker_id = ?`).get(stickerId) as RawStickerImageRow | undefined;
    return row ? toStickerImageRow(row) : null;
  }

  getStickerImageByMxc(mxcUrl: string): StickerImageRow | null {
    const row = this.db.prepare(`${STICKER_IMAGE_SELECT} WHERE mxc_url = ? LIMIT 1`).get(mxcUrl) as RawStickerImageRow | undefined;
    return row ? toStickerImageRow(row) : null;
  }

  upsertStickerImage(image: StickerImageRow): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO sticker_image (sticker_id, cat_id, type, mxc_url, mimetype, size, width, height) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(image.stickerId, image.catId, image.type ?? null, image.mxcUrl, image.mimetype, image.size, image.width ?? null, image.height ?? null);
  }

  isStickerSpaceChild(roomId: string): boolean {
    return this.db.prepare("SELECT 1 FROM sticker_space_child WHERE room_id = ?").get(roomId) !== undefined;
  }

  markStickerSpaceChild(roomId: string): void {
    this.db.prepare("INSERT OR IGNORE INTO sticker_space_child (room_id) VALUES (?)").run(roomId);
  }

  close(): void {
    this.db.close();
  }
}

/** A Zalo sticker pack published into the sticker space. */
export interface StickerPackRow {
  catId: number;
  name: string | null;
  /** m.room.image_pack state keys the pack occupies (more than one when split) */
  stateKeys: string[];
  stickerCount: number;
}

/** An uploaded pack sticker: its mxc and the Zalo identity sendSticker needs. */
export interface StickerImageRow {
  stickerId: number;
  catId: number;
  type?: number;
  mxcUrl: string;
  mimetype: string;
  size: number;
  width?: number;
  height?: number;
}

interface RawStickerPackRow {
  cat_id: number;
  name: string | null;
  state_keys: string;
  sticker_count: number;
}

interface RawStickerImageRow {
  sticker_id: number;
  cat_id: number;
  type: number | null;
  mxc_url: string;
  mimetype: string;
  size: number;
  width: number | null;
  height: number | null;
}

const STICKER_IMAGE_SELECT = "SELECT sticker_id, cat_id, type, mxc_url, mimetype, size, width, height FROM sticker_image";

function toStickerPackRow(row: RawStickerPackRow): StickerPackRow {
  let stateKeys: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.state_keys);
    if (Array.isArray(parsed)) stateKeys = parsed.filter((k): k is string => typeof k === "string");
  } catch {
    // a corrupt row keeps an empty key list; re-importing the pack rewrites it
  }
  return { catId: row.cat_id, name: row.name, stateKeys, stickerCount: row.sticker_count };
}

function toStickerImageRow(row: RawStickerImageRow): StickerImageRow {
  return {
    stickerId: row.sticker_id,
    catId: row.cat_id,
    ...(row.type !== null ? { type: row.type } : {}),
    mxcUrl: row.mxc_url,
    mimetype: row.mimetype,
    size: row.size,
    ...(row.width !== null ? { width: row.width } : {}),
    ...(row.height !== null ? { height: row.height } : {}),
  };
}
