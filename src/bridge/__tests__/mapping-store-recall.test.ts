// MappingStore recall + history additions: safe migration of an existing database,
// the recall claim, tombstones, and the room's oldest bridged timestamp.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MappingStore } from "../mapping-store.ts";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "store-recall-test-"));
  dbPath = path.join(dir, "test.db");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("MappingStore migration", () => {
  it("upgrades a pre-existing v5 database in place and stays idempotent on reopen", () => {
    // Exactly the schema a deployed v5 bridge has on disk, with one bridged message
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE portal (thread_id TEXT PRIMARY KEY, thread_type TEXT NOT NULL, room_id TEXT NOT NULL UNIQUE, name TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE puppet (zalo_uid TEXT PRIMARY KEY, mxid TEXT NOT NULL UNIQUE, display_name TEXT, updated_at INTEGER NOT NULL, avatar_url TEXT);
      CREATE TABLE message (zalo_msg_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, event_id TEXT UNIQUE, direction TEXT NOT NULL, ts INTEGER NOT NULL,
        quote_json TEXT, cli_msg_id TEXT, sender_id TEXT, msg_type TEXT);
      INSERT INTO message (zalo_msg_id, room_id, event_id, direction, ts) VALUES ('old1', '!r:x', '$old1', 'inbound', 1000);
    `);
    raw.pragma("user_version = 5");
    raw.close();

    let store = new MappingStore(dbPath);
    expect(store.getRecallTarget("old1")).toMatchObject({ eventId: "$old1", recalled: false });
    expect(store.markRecalled("old1")).toBe(true);
    store.close();

    store = new MappingStore(dbPath); // second open: no duplicate-column crash, data kept
    expect(store.getRecallTarget("old1")?.recalled).toBe(true);
    store.close();
  });
});

describe("MappingStore recall state", () => {
  let store: MappingStore;
  beforeEach(() => {
    store = new MappingStore(dbPath);
  });
  afterEach(() => store.close());

  it("claims a recall exactly once; the event-id lookup only reads the state", () => {
    store.recordMessage("m1", "!r:x", "$e1", "outbound");
    expect(store.getRecallTargetByEventId("$e1")).toMatchObject({ zaloMsgId: "m1", recalled: false });
    expect(store.getRecallTargetByEventId("$e1")?.recalled).toBe(false); // reading never claims
    expect(store.markRecalled("m1")).toBe(true);
    expect(store.markRecalled("m1")).toBe(false);
    expect(store.getRecallTargetByEventId("$e1")?.recalled).toBe(true);
    expect(store.getRecallTargetByEventId("$nope")).toBeNull();

    store.clearRecalled("m1");
    expect(store.markRecalled("m1")).toBe(true);
  });

  it("tombstones a never-bridged message so inbound dedup skips it", () => {
    expect(store.recordRecallTombstone("t1", "!r:x", "inbound")).toBe(true);
    expect(store.recordRecallTombstone("t1", "!r:x", "inbound")).toBe(false);
    expect(store.hasMessage("t1")).toBe(true);
    // a late recordMessage of the original cannot resurrect it as a fresh row
    expect(store.recordMessage("t1", "!r:x", null, "inbound")).toBe(false);
    expect(store.getRecallTarget("t1")).toMatchObject({ eventId: null, recalled: true });
  });

  it("finds a recall target by cliMsgId within one room only", () => {
    store.recordMessage("m2", "!r:x", "$e2", "inbound", null, "cli-2", "u1");
    expect(store.getRecallTargetByCliMsgId("cli-2", "!r:x")?.zaloMsgId).toBe("m2");
    expect(store.getRecallTargetByCliMsgId("cli-2", "!other:x")).toBeNull();
  });

  it("uses the real Zalo time of backfilled messages for the room's oldest point", () => {
    expect(store.getOldestBridgedTs("!r:x")).toBeNull();
    store.recordMessage("live", "!r:x", "$live", "inbound"); // ts = record time ≈ now
    store.recordMessage("hist", "!r:x", "$hist", "inbound"); // recorded now, but sent long ago
    store.setZaloTimestamp("hist", 5_000);
    store.recordRecallTombstone("ghost", "!r:x", "inbound"); // no event: not part of the timeline
    store.setZaloTimestamp("ghost", 1);
    expect(store.getOldestBridgedTs("!r:x")).toBe(5_000);
    expect(store.getOldestBridgedTs("!other:x")).toBeNull();
  });
});
