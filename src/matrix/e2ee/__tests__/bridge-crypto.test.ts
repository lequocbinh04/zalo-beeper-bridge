// End-to-end E2EE between the bridge's crypto (BridgeCrypto + OlmEngine, the real
// Rust OlmMachine) and a stand-in Beeper client (another real OlmMachine), over an
// in-process fake of the homeserver's key endpoints. Proves the wiring actually
// interoperates; only hungryserv/bbctl delivery itself needs a live account.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WeakEvent } from "matrix-appservice-bridge";
import { BridgeCrypto } from "../bridge-crypto.ts";
import { OlmEngine } from "../olm-engine.ts";
import type { RoomClient } from "../outgoing.ts";
import { FakeKeyServer } from "./fake-key-server.ts";
import { TestClient } from "./test-client.ts";

type Lib = typeof import("@matrix-org/matrix-sdk-crypto-nodejs");
let lib: Lib | null = null;
try {
  lib = await import("@matrix-org/matrix-sdk-crypto-nodejs");
} catch {
  lib = null; // native binding unavailable on this platform → skip
}

const BOT = "@sh-zalobot:beeper.local";
const BOT_DEVICE = "BRIDGEDEV";
const GHOST = "@sh-zalo_123:beeper.local";
const OWNER = "@owner:beeper.com";
const ROOM = "!portal:beeper.local";
const isAppserviceUser = (u: string) => u.startsWith("@sh-zalo");

function roomClient(members: Record<string, string>, encrypted = true): RoomClient & { doRequest: ReturnType<typeof vi.fn> } {
  return {
    doRequest: vi.fn(async (method: string, endpoint: string) => {
      if (endpoint.endsWith("/state/m.room.encryption/")) {
        if (!encrypted) throw Object.assign(new Error("not found"), { statusCode: 404, errcode: "M_NOT_FOUND" });
        return { algorithm: "m.megolm.v1.aes-sha2" };
      }
      if (endpoint.endsWith("/members")) {
        return { chunk: Object.entries(members).map(([user, membership]) => ({ type: "m.room.member", state_key: user, content: { membership } })) };
      }
      if (method === "POST" && endpoint.endsWith("/invite")) return {};
      throw new Error(`unexpected ${method} ${endpoint}`);
    }),
  };
}

function encryptedEvent(sender: string, content: Record<string, unknown>, eventId: string): WeakEvent {
  return { type: "m.room.encrypted", sender, room_id: ROOM, event_id: eventId, origin_server_ts: Date.now(), content };
}

describe.skipIf(!lib)("BridgeCrypto ⇄ Beeper client (real Rust OlmMachines)", () => {
  let server: FakeKeyServer;
  let crypto: BridgeCrypto;
  const clients: TestClient[] = [];

  async function startBridge(pendingTimeoutMs?: number): Promise<void> {
    crypto = new BridgeCrypto({ homeserverUrl: "http://hs.invalid", storePath: "/nonexistent", deviceDisplayName: "Zalo bridge", pendingTimeoutMs });
    await crypto.start({
      asToken: "as",
      botUserId: BOT,
      isAppserviceUser,
      openEngine: () => OlmEngine.open({ userId: BOT, deviceId: BOT_DEVICE, storePath: null, http: server.httpFor(BOT, BOT_DEVICE) }),
    });
  }

  async function client(userId: string, deviceId: string): Promise<TestClient> {
    const c = await TestClient.create(lib as Lib, server, userId, deviceId);
    clients.push(c);
    return c;
  }

  beforeEach(() => {
    server = new FakeKeyServer();
  });

  afterEach(() => {
    crypto?.close();
    for (const c of clients.splice(0)) c.close();
  });

  it("uploads the bot device keys on start", async () => {
    await startBridge();
    const keys = server.deviceKeys.get(BOT)?.get(BOT_DEVICE) as { keys?: Record<string, string> } | undefined;
    expect(keys?.keys?.[`curve25519:${BOT_DEVICE}`]).toBeTruthy();
    expect(crypto.deviceId).toBe(BOT_DEVICE);
  });

  it("encrypts a ghost's message so the owner's device can read it", async () => {
    await startBridge();
    const phone = await client(OWNER, "PHONE");
    const ghost = roomClient({ [OWNER]: "join", [BOT]: "join", [GHOST]: "join" });

    const encrypted = await crypto.encryptForSend(ghost, ROOM, "m.room.message", { msgtype: "m.text", body: "xin chào" });
    expect(encrypted?.algorithm).toBe("m.megolm.v1.aes-sha2");
    expect(JSON.stringify(encrypted)).not.toContain("xin chào");

    await phone.sync();
    const decrypted = await phone.decrypt(encryptedEvent(GHOST, encrypted ?? {}, "$out1"), ROOM);
    expect(decrypted.type).toBe("m.room.message");
    expect(decrypted.content.body).toBe("xin chào");
    // ghosts have no devices → never queried/claimed for
    expect(server.log.some((r) => r.path.endsWith("/keys/claim") && r.user === BOT)).toBe(true);
  });

  it("shares keys with invited members too (owner has not accepted the portal invite yet)", async () => {
    await startBridge();
    const phone = await client(OWNER, "PHONE");
    const encrypted = await crypto.encryptForSend(roomClient({ [OWNER]: "invite", [BOT]: "join", [GHOST]: "join" }), ROOM, "m.room.message", { msgtype: "m.text", body: "first" });
    await phone.sync();
    expect((await phone.decrypt(encryptedEvent(GHOST, encrypted ?? {}, "$inv"), ROOM)).content.body).toBe("first");
  });

  it("shares with every device of the owner, signed or not (known limitation, see docs/e2ee-design.md)", async () => {
    // The Rust SDK's cross-signed-only strategy needs the bridge bot to own a
    // cross-signing identity; until it does, an unsigned (possibly server-injected)
    // device of a room member also receives the room key.
    await startBridge();
    const phone = await client(OWNER, "PHONE");
    await phone.bootstrapCrossSigning();
    const laptop = await client(OWNER, "LAPTOP");
    const encrypted = await crypto.encryptForSend(roomClient({ [OWNER]: "join", [BOT]: "join" }), ROOM, "m.room.message", { msgtype: "m.text", body: "both" });
    await phone.sync();
    await laptop.sync();
    expect((await phone.decrypt(encryptedEvent(GHOST, encrypted ?? {}, "$cs"), ROOM)).content.body).toBe("both");
    expect((await laptop.decrypt(encryptedEvent(GHOST, encrypted ?? {}, "$cs"), ROOM)).content.body).toBe("both");
  });

  it("decrypts an encrypted message from Beeper once its room key arrived in the transaction", async () => {
    await startBridge();
    const phone = await client(OWNER, "PHONE");
    const content = await phone.encrypt(ROOM, "m.room.message", { msgtype: "m.text", body: "hello from beeper" }, [BOT, OWNER]);

    await crypto.processTransaction({ events: [], to_device: server.takeToDevice(BOT, BOT_DEVICE) });
    const out = await crypto.decryptEvent(encryptedEvent(OWNER, content, "$in1"));
    expect(out?.type).toBe("m.room.message");
    expect(out?.content.body).toBe("hello from beeper");
    expect(out?.event_id).toBe("$in1");
    expect(out?.sender).toBe(OWNER);
  });

  it("accepts the unstable MSC2409 to-device key as well", async () => {
    await startBridge();
    const phone = await client(OWNER, "PHONE");
    const content = await phone.encrypt(ROOM, "m.room.message", { msgtype: "m.text", body: "unstable" }, [BOT]);
    await crypto.processTransaction({ events: [], "de.sorunome.msc2409.to_device": server.takeToDevice(BOT, BOT_DEVICE) });
    expect((await crypto.decryptEvent(encryptedEvent(OWNER, content, "$u")))?.content.body).toBe("unstable");
  });

  it("keeps m.relates_to on decrypted replies/edits", async () => {
    await startBridge();
    const phone = await client(OWNER, "PHONE");
    const relates = { "m.in_reply_to": { event_id: "$orig" } };
    const content = await phone.encrypt(ROOM, "m.room.message", { msgtype: "m.text", body: "reply", "m.relates_to": relates }, [BOT]);
    await crypto.processTransaction({ events: [], to_device: server.takeToDevice(BOT, BOT_DEVICE) });
    expect((await crypto.decryptEvent(encryptedEvent(OWNER, content, "$r")))?.content["m.relates_to"]).toEqual(relates);
  });

  it("queues an event whose key is late and dispatches it when the key arrives", async () => {
    await startBridge();
    const phone = await client(OWNER, "PHONE");
    const late = vi.fn(async (_e: WeakEvent) => undefined);
    crypto.setLateDecryptionHandler(late);
    const content = await phone.encrypt(ROOM, "m.room.message", { msgtype: "m.text", body: "late key" }, [BOT]);

    expect(await crypto.decryptEvent(encryptedEvent(OWNER, content, "$late"))).toBeNull();
    await crypto.processTransaction({ events: [], to_device: server.takeToDevice(BOT, BOT_DEVICE) });
    await vi.waitFor(() => expect(late).toHaveBeenCalledTimes(1));
    expect(late.mock.calls[0]?.[0].content.body).toBe("late key");
  });

  it("reports an event as undecryptable when its key never arrives", async () => {
    await startBridge(30);
    const phone = await client(OWNER, "PHONE");
    const undecryptable = vi.fn(async (_e: WeakEvent) => undefined);
    crypto.setUndecryptableHandler(undecryptable);
    const content = await phone.encrypt(ROOM, "m.room.message", { msgtype: "m.text", body: "lost" }, [BOT]);
    server.takeToDevice(BOT, BOT_DEVICE); // the room key is lost

    expect(await crypto.decryptEvent(encryptedEvent(OWNER, content, "$lost"))).toBeNull();
    await vi.waitFor(() => expect(undecryptable).toHaveBeenCalledTimes(1));
    expect(undecryptable.mock.calls[0]?.[0].event_id).toBe("$lost");
  });

  it("leaves unencrypted rooms and reactions alone", async () => {
    await startBridge();
    const plain = roomClient({ [OWNER]: "join" }, false);
    expect(await crypto.encryptForSend(plain, ROOM, "m.room.message", { body: "x" })).toBeNull();
    const enc = roomClient({ [OWNER]: "join" });
    expect(await crypto.encryptForSend(enc, ROOM, "m.reaction", { "m.relates_to": { rel_type: "m.annotation", event_id: "$e", key: "👍" } })).toBeNull();
    expect(enc.doRequest).not.toHaveBeenCalled(); // reactions don't even look the room up
  });

  it("refuses to send (throws) when the room's encryption state cannot be read", async () => {
    await startBridge();
    const broken: RoomClient = {
      doRequest: async () => {
        throw Object.assign(new Error("server error"), { statusCode: 500 });
      },
    };
    await expect(crypto.encryptForSend(broken, ROOM, "m.room.message", { body: "x" })).rejects.toThrow("server error");
  });

  it("learns encryption from an m.room.encryption state event in a transaction", async () => {
    await startBridge();
    await crypto.processTransaction({
      events: [{ type: "m.room.encryption", state_key: "", room_id: "!new:beeper.local", sender: GHOST, event_id: "$s", origin_server_ts: 0, content: { algorithm: "m.megolm.v1.aes-sha2" } }],
    });
    expect(crypto.rooms.peek("!new:beeper.local")).toEqual({ algorithm: "m.megolm.v1.aes-sha2" });
  });

  it("tops up one-time keys when the server reports our entry as {} (count reached 0)", async () => {
    await startBridge();
    const uploadsWithKeys = () =>
      server.log.filter((r) => r.user === BOT && r.path === "/_matrix/client/v3/keys/upload").length;
    const before = uploadsWithKeys();
    await crypto.processTransaction({ events: [], device_one_time_keys_count: { [BOT]: { [BOT_DEVICE]: {} } } });
    await vi.waitFor(() => expect(uploadsWithKeys()).toBeGreaterThan(before));
  });

  it("asks for the bot to be brought into a room once it turns out to be encrypted", async () => {
    await startBridge();
    const onEncrypted = vi.fn(async (_roomId: string) => undefined);
    crypto.setEncryptedRoomHandler(onEncrypted);
    const encryptionEvent = { type: "m.room.encryption", state_key: "", room_id: "!dm:beeper.local", sender: OWNER, event_id: "$s1", origin_server_ts: 0, content: { algorithm: "m.megolm.v1.aes-sha2" } };
    await crypto.processTransaction({ events: [encryptionEvent] });
    await vi.waitFor(() => expect(onEncrypted).toHaveBeenCalledWith("!dm:beeper.local"));
    await crypto.processTransaction({ events: [{ ...encryptionEvent, event_id: "$s2" }] });
    await new Promise((r) => setTimeout(r, 10));
    expect(onEncrypted).toHaveBeenCalledTimes(1); // done for this run
  });

  it("also checks bot membership when an event cannot be decrypted, and retries a failed attempt later", async () => {
    await startBridge();
    const phone = await client(OWNER, "PHONE");
    const onEncrypted = vi.fn(async (_roomId: string) => Promise.reject(new Error("invite forbidden")));
    crypto.setEncryptedRoomHandler(onEncrypted);
    const content = await phone.encrypt(ROOM, "m.room.message", { body: "no key for the bot" }, [OWNER]); // bot not a recipient
    expect(await crypto.decryptEvent(encryptedEvent(OWNER, content, "$nokey1"))).toBeNull();
    await vi.waitFor(() => expect(onEncrypted).toHaveBeenCalledWith(ROOM));
    expect(await crypto.decryptEvent(encryptedEvent(OWNER, content, "$nokey2"))).toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    expect(onEncrypted).toHaveBeenCalledTimes(1); // failed → backing off, not hammering
  });

  it("pulls the bridge bot into an encrypted room it is missing from", async () => {
    await startBridge();
    await client(OWNER, "PHONE");
    const joiner = vi.fn(async (_roomId: string) => undefined);
    crypto.setBotJoiner(joiner);
    const ghost = roomClient({ [OWNER]: "join", [GHOST]: "join" });
    await crypto.encryptForSend(ghost, ROOM, "m.room.message", { body: "x" });
    await vi.waitFor(() => expect(joiner).toHaveBeenCalledWith(ROOM));
    expect(ghost.doRequest).toHaveBeenCalledWith("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(ROOM)}/invite`, null, { user_id: BOT });
  });
});

describe.skipIf(!lib)("BridgeCrypto device setup (appservice login + on-disk store)", () => {
  let dir: string;
  let server: FakeKeyServer;
  let logins: Array<Record<string, unknown>>;
  let crypto: BridgeCrypto | null = null;

  // fetch → /login handled here, everything else routed to the fake key server as
  // whichever device the bearer token was minted for.
  function fakeFetch(): typeof fetch {
    let n = 0;
    const tokens = new Map<string, string>();
    return (async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(url));
      const pathname = u.pathname.replace(/^\/_hungryserv\/owner/, "");
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      if (pathname === "/_matrix/client/v3/login") {
        expect(auth).toBe("Bearer as-token");
        logins.push(body);
        const deviceId = typeof body.device_id === "string" ? body.device_id : `DEV${++n}`;
        const token = `tok-${deviceId}-${n++}`;
        tokens.set(token, deviceId);
        return new Response(JSON.stringify({ access_token: token, device_id: deviceId, user_id: BOT }));
      }
      if (pathname === "/_matrix/client/v3/logout") return new Response("{}");
      const deviceId = tokens.get(auth.replace(/^Bearer /, ""));
      if (!deviceId) return new Response(JSON.stringify({ errcode: "M_UNKNOWN_TOKEN" }), { status: 401 });
      const result = await server.httpFor(BOT, deviceId)(init?.method as "POST", pathname, body);
      return new Response(JSON.stringify(result));
    }) as typeof fetch;
  }

  async function boot(fetchImpl: typeof fetch): Promise<BridgeCrypto> {
    const c = new BridgeCrypto({
      homeserverUrl: "https://matrix.example/_hungryserv/owner",
      storePath: dir,
      deviceDisplayName: "Zalo bridge",
      fetchImpl,
      env: {},
    });
    await c.start({ asToken: "as-token", botUserId: BOT, isAppserviceUser });
    return c;
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "e2ee-store-"));
    server = new FakeKeyServer();
    logins = [];
  });

  afterEach(() => {
    crypto?.close();
    crypto = null;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("logs in via m.login.application_service, persists the device and re-uses it on restart", async () => {
    const fetchImpl = fakeFetch();
    crypto = await boot(fetchImpl);
    const first = crypto.deviceId;
    expect(logins[0]).toMatchObject({ type: "m.login.application_service", identifier: { type: "m.id.user", user: BOT }, initial_device_display_name: "Zalo bridge" });
    expect(logins[0]?.device_id).toBeUndefined();
    const keysBefore = server.deviceKeys.get(BOT)?.get(first ?? "");
    expect(keysBefore).toBeTruthy();
    expect(fs.statSync(path.join(dir, "store.key")).mode & 0o777).toBe(0o600);
    crypto.close();

    crypto = await boot(fetchImpl);
    expect(logins[1]?.device_id).toBe(first);
    expect(crypto.deviceId).toBe(first);
    expect(server.deviceKeys.get(BOT)?.get(first ?? "")).toEqual(keysBefore); // same identity, no re-upload
  });

  it("creates a new device when the server no longer has this device's keys", async () => {
    const fetchImpl = fakeFetch();
    crypto = await boot(fetchImpl);
    const first = crypto.deviceId ?? "";
    crypto.close();
    server.deviceKeys.get(BOT)?.delete(first); // e.g. device deleted from Beeper settings

    crypto = await boot(fetchImpl);
    expect(crypto.deviceId).not.toBe(first);
    expect(server.deviceKeys.get(BOT)?.get(crypto.deviceId ?? "")).toBeTruthy();
  });

  it.each([
    ["missing", (p: string) => fs.rmSync(p)],
    ["corrupt", (p: string) => fs.writeFileSync(p, "{not json")],
  ])("resets the crypto identity instead of crash-looping when device.json is %s", async (_label, damage) => {
    const fetchImpl = fakeFetch();
    crypto = await boot(fetchImpl);
    const first = crypto.deviceId ?? "";
    crypto.close();
    damage(path.join(dir, "device.json")); // olm/ store still holds the old account

    crypto = await boot(fetchImpl); // used to fail: "account in the store doesn't match"
    expect(crypto.deviceId).not.toBe(first);
    expect(logins.at(-1)?.device_id).toBeUndefined();
    expect(server.deviceKeys.get(BOT)?.get(crypto.deviceId ?? "")).toBeTruthy();
    expect(JSON.parse(fs.readFileSync(path.join(dir, "device.json"), "utf8")).deviceId).toBe(crypto.deviceId);
  });

  it("uses ZALO_BRIDGE_E2EE_PASSPHRASE instead of writing store.key", async () => {
    const c = new BridgeCrypto({
      homeserverUrl: "https://matrix.example/_hungryserv/owner",
      storePath: dir,
      deviceDisplayName: "Zalo bridge",
      fetchImpl: fakeFetch(),
      env: { ZALO_BRIDGE_E2EE_PASSPHRASE: "from-env" },
    });
    await c.start({ asToken: "as-token", botUserId: BOT, isAppserviceUser });
    crypto = c;
    expect(fs.existsSync(path.join(dir, "store.key"))).toBe(false);
  });

  it("rejects `ready` (so sends to encrypted rooms fail closed) when setup fails", async () => {
    const c = new BridgeCrypto({
      homeserverUrl: "https://matrix.example/_hungryserv/owner",
      storePath: dir,
      deviceDisplayName: "Zalo bridge",
      fetchImpl: (async () => new Response(JSON.stringify({ errcode: "M_UNKNOWN", error: "appservice login not supported" }), { status: 400 })) as typeof fetch,
      env: {},
    });
    await expect(c.start({ asToken: "as-token", botUserId: BOT, isAppserviceUser })).rejects.toThrow("appservice login not supported");
    await expect(c.ready).rejects.toThrow();
    await expect(c.encryptForSend(roomClient({ [OWNER]: "join" }), ROOM, "m.room.message", { body: "x" })).rejects.toThrow();
  });
});
