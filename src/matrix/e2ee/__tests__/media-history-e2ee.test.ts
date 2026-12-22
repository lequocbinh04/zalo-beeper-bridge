// Media and history in encrypted portals, end to end with REAL Rust OlmMachines: the
// bridge (BridgeCrypto) and a stand-in Beeper client (TestClient) over the fake key
// server. Proves that what the bridge puts on the wire — the timeline event AND the
// bytes in the media repo — is only readable by the owner's device, and that media
// coming from Beeper is decrypted before it reaches Zalo.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Intent, WeakEvent } from "matrix-appservice-bridge";
import { bridgeInboundPhoto, bridgeInboundVideo } from "../../../bridge/media-handler.ts";
import { OutboundHandler, type OutboundHandlerDeps } from "../../../bridge/outbound-handler.ts";
import type { Transcoder } from "../../../bridge/transcode.ts";
import { HistoricalSender, type RawMatrixClient } from "../../historical-send.ts";
import { decryptAttachment, encryptAttachment, toEncryptedFile, type EncryptedFile } from "../attachments.ts";
import { BridgeCrypto } from "../bridge-crypto.ts";
import { OlmEngine } from "../olm-engine.ts";
import { installSendEncryption } from "../outgoing.ts";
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
const PLAIN_ROOM = "!plain:beeper.local";
const isAppserviceUser = (u: string) => u.startsWith("@sh-zalo");

interface Sent {
  roomId: string;
  type: string;
  content: Record<string, unknown>;
  ts?: string;
}

/**
 * A ghost's matrix-bot-sdk MatrixClient as far as these paths use it: room state and
 * members for the encryptor, PUT /send (live and ?ts=), and the sendEvent →
 * sendRawEvent chain that installSendEncryption wraps.
 */
class FakeGhostClient {
  readonly sent: Sent[] = [];

  async doRequest(method: string, endpoint: string, qs?: Record<string, unknown> | null, body?: unknown): Promise<unknown> {
    if (endpoint.endsWith("/state/m.room.encryption/")) {
      if (endpoint.includes(encodeURIComponent(PLAIN_ROOM))) throw Object.assign(new Error("not found"), { statusCode: 404, errcode: "M_NOT_FOUND" });
      return { algorithm: "m.megolm.v1.aes-sha2" };
    }
    if (endpoint.endsWith("/members")) {
      return { chunk: [OWNER, BOT, GHOST].map((user) => ({ type: "m.room.member", state_key: user, content: { membership: "join" } })) };
    }
    const send = /\/rooms\/([^/]+)\/send\/([^/]+)\//.exec(endpoint);
    if (method === "PUT" && send) {
      this.sent.push({ roomId: decodeURIComponent(send[1] ?? ""), type: decodeURIComponent(send[2] ?? ""), content: body as Record<string, unknown>, ts: qs?.ts as string | undefined });
      return { event_id: `$sent${this.sent.length}` };
    }
    throw new Error(`unexpected ${method} ${endpoint}`);
  }

  async sendEvent(roomId: string, eventType: string, content: unknown): Promise<string> {
    return this.sendRawEvent(roomId, eventType, content);
  }

  async sendRawEvent(roomId: string, eventType: string, content: unknown): Promise<string> {
    this.sent.push({ roomId, type: eventType, content: content as Record<string, unknown> });
    return `$sent${this.sent.length}`;
  }
}

/** matrix-appservice-bridge Intent surface used by the media + history code. */
function ghostIntent(client: FakeGhostClient) {
  const uploads = new Map<string, Buffer>();
  const intent = {
    userId: GHOST,
    matrixClient: client,
    ensureRegistered: async () => undefined,
    join: async () => ROOM,
    uploadContent: vi.fn(async (data: Buffer, _opts?: { type?: string; name?: string }) => {
      const mxc = `mxc://beeper.local/m${uploads.size + 1}`;
      uploads.set(mxc, Buffer.from(data));
      return mxc;
    }),
    sendMessage: async (roomId: string, content: Record<string, unknown>) => ({ event_id: await client.sendEvent(roomId, "m.room.message", content) }),
    sendEvent: async (roomId: string, type: string, content: Record<string, unknown>) => ({ event_id: await client.sendEvent(roomId, type, content) }),
  };
  return { intent, uploads };
}

function cdnResponse(bytes: Buffer, type: string): Response {
  return new Response(new Uint8Array(bytes), { status: 200, headers: { "content-type": type } });
}

describe.skipIf(!lib)("E2EE media + history (real Rust OlmMachines)", () => {
  let server: FakeKeyServer;
  let crypto: BridgeCrypto;
  let phone: TestClient;
  let uninstall: () => void = () => undefined;

  beforeEach(async () => {
    server = new FakeKeyServer();
    crypto = new BridgeCrypto({ homeserverUrl: "http://hs.invalid", storePath: "/nonexistent", deviceDisplayName: "Zalo bridge" });
    await crypto.start({
      asToken: "as",
      botUserId: BOT,
      isAppserviceUser,
      openEngine: () => OlmEngine.open({ userId: BOT, deviceId: BOT_DEVICE, storePath: null, http: server.httpFor(BOT, BOT_DEVICE) }),
    });
    phone = await TestClient.create(lib as Lib, server, OWNER, "PHONE");
    // The real choke point, on this test's client class only
    uninstall = installSendEncryption(FakeGhostClient.prototype, crypto);
  });

  afterEach(() => {
    uninstall();
    vi.unstubAllGlobals();
    crypto.close();
    phone.close();
  });

  const isRoomEncrypted = (client: unknown, roomId: string) => crypto.isRoomEncrypted(client as RawMatrixClient, roomId);

  /** What the owner's Beeper client sees for an event the bridge sent. */
  async function ownerDecrypts(sent: Sent, eventId: string): Promise<{ type: string; content: Record<string, unknown> }> {
    expect(sent.type).toBe("m.room.encrypted");
    await phone.sync();
    return phone.decrypt({ type: sent.type, sender: GHOST, room_id: sent.roomId, event_id: eventId, origin_server_ts: 1, content: sent.content }, sent.roomId);
  }

  it("Zalo photo → encrypted portal: the event AND the media-repo bytes are only readable by the owner", async () => {
    const photo = Buffer.from("\xff\xd8\xff-pretend-jpeg-of-a-receipt", "latin1");
    vi.stubGlobal("fetch", vi.fn(async () => cdnResponse(photo, "image/jpeg")));
    const client = new FakeGhostClient();
    const { intent, uploads } = ghostIntent(client);

    await bridgeInboundPhoto(intent as unknown as Intent, ROOM, { url: "https://photo.zdn.vn/p.jpg", caption: "hoá đơn" }, 10_000, {}, isRoomEncrypted);

    for (const bytes of uploads.values()) expect(bytes.includes(photo)).toBe(false); // repo never sees plaintext
    expect(JSON.stringify(client.sent)).not.toContain("hoá đơn");
    const event = await ownerDecrypts(client.sent[0]!, "$photo");
    expect(event.type).toBe("m.room.message");
    expect(event.content).toMatchObject({ msgtype: "m.image", body: "hoá đơn", info: { mimetype: "image/jpeg", size: photo.length } });
    expect(event.content).not.toHaveProperty("url");
    const file = event.content.file as EncryptedFile;
    expect(decryptAttachment(uploads.get(file.url)!, file).equals(photo)).toBe(true);
  });

  it("Zalo video → encrypted portal: thumbnail_file survives megolm and decrypts", async () => {
    const video = Buffer.from("pretend-mp4");
    const frame = Buffer.from("pretend-jpeg-frame");
    vi.stubGlobal("fetch", vi.fn(async () => cdnResponse(video, "video/mp4")));
    const client = new FakeGhostClient();
    const { intent, uploads } = ghostIntent(client);
    const tc = { probe: async () => null, extractThumbnail: async () => frame } as unknown as Transcoder;

    await bridgeInboundVideo(intent as unknown as Intent, ROOM, { url: "https://video.zdn.vn/v.mp4", width: 2, height: 2, durationMs: 1 }, 10_000, tc, {}, isRoomEncrypted);

    const event = await ownerDecrypts(client.sent[0]!, "$video");
    const info = event.content.info as Record<string, unknown>;
    expect(info).not.toHaveProperty("thumbnail_url");
    const file = event.content.file as EncryptedFile;
    const thumb = info.thumbnail_file as EncryptedFile;
    expect(decryptAttachment(uploads.get(file.url)!, file).equals(video)).toBe(true);
    expect(decryptAttachment(uploads.get(thumb.url)!, thumb).equals(frame)).toBe(true);
  });

  it("the encryptor refuses a plaintext mxc reference in an encrypted room, but not in a plain one", async () => {
    const client = new FakeGhostClient();
    await expect(crypto.encryptForSend(client, ROOM, "m.room.message", { msgtype: "m.image", body: "x", url: "mxc://beeper.local/plain" })).rejects.toThrow(
      /unencrypted media reference \(url\)/,
    );
    await expect(crypto.encryptForSend(client, ROOM, "m.sticker", { body: "s", url: "mxc://beeper.local/plain" })).rejects.toThrow(/unencrypted media/);
    await expect(
      crypto.encryptForSend(client, ROOM, "m.room.message", { msgtype: "m.video", body: "v", file: { url: "mxc://x/y" }, info: { thumbnail_url: "mxc://beeper.local/t" } }),
    ).rejects.toThrow(/info\.thumbnail_url/);
    expect(await crypto.encryptForSend(client, PLAIN_ROOM, "m.room.message", { msgtype: "m.image", body: "x", url: "mxc://beeper.local/plain" })).toBeNull();
    // and through the real sendEvent choke point: nothing goes out
    await expect(client.sendEvent(ROOM, "m.room.message", { msgtype: "m.file", body: "f", url: "mxc://beeper.local/plain" })).rejects.toThrow();
    expect(client.sent).toEqual([]);
  });

  it("history via batch_send: m.room.encrypted events with the original sender/timestamp the owner can decrypt", async () => {
    const batches: Array<{ events: Array<Record<string, unknown>> }> = [];
    const bot: RawMatrixClient = {
      doRequest: async (method, endpoint, _qs, body) => {
        if (endpoint === "/_matrix/client/versions") return { unstable_features: { "com.beeper.batch_sending": true } };
        if (method === "POST" && endpoint.endsWith("/batch_send")) {
          batches.push(body as { events: Array<Record<string, unknown>> });
          return {};
        }
        throw new Error(`unexpected ${method} ${endpoint}`);
      },
    };
    const history = new HistoricalSender({ botClient: () => bot, getOldestBridgedTs: () => null, recordZaloTs: () => undefined, encryptor: crypto });
    const client = new FakeGhostClient();
    const { intent } = ghostIntent(client);

    await history.wrap(intent as unknown as Intent, { msgId: "h1", timestamp: 1_600_000_000_000 }).sendMessage(ROOM, { msgtype: "m.text", body: "tin nhắn cũ" });

    expect(client.sent).toEqual([]); // nothing on the live path
    const ev = batches[0]?.events[0] as WeakEvent;
    expect(ev).toMatchObject({ type: "m.room.encrypted", sender: GHOST, origin_server_ts: 1_600_000_000_000, room_id: ROOM });
    expect(JSON.stringify(batches)).not.toContain("tin nhắn cũ");
    await phone.sync();
    const decrypted = await phone.decrypt(ev as unknown as Record<string, unknown>, ROOM);
    expect(decrypted).toMatchObject({ type: "m.room.message", content: { msgtype: "m.text", body: "tin nhắn cũ" } });
  });

  it("history via ?ts=: PUT m.room.encrypted with the timestamp; plaintext rooms stay plaintext", async () => {
    const bot: RawMatrixClient = { doRequest: async () => ({ unstable_features: {} }) };
    const history = new HistoricalSender({ botClient: () => bot, getOldestBridgedTs: () => null, recordZaloTs: () => undefined, encryptor: crypto });
    const client = new FakeGhostClient();
    const { intent } = ghostIntent(client);

    await history.wrap(intent as unknown as Intent, { msgId: "h2", timestamp: 1_234 }).sendText(ROOM, "old secret");
    await history.wrap(intent as unknown as Intent, { msgId: "h3", timestamp: 5_678 }).sendText(PLAIN_ROOM, "old public");

    const [enc, plain] = client.sent;
    expect(enc).toMatchObject({ roomId: ROOM, type: "m.room.encrypted", ts: "1234" });
    expect(JSON.stringify(enc)).not.toContain("old secret");
    expect((await ownerDecrypts(enc!, "$h2")).content).toEqual({ msgtype: "m.text", body: "old secret" });
    expect(plain).toEqual({ roomId: PLAIN_ROOM, type: "m.room.message", content: { msgtype: "m.text", body: "old public" }, ts: "5678" });
  });

  it("Beeper → Zalo: an encrypted image event is decrypted, then its attachment, before Zalo gets it", async () => {
    const photo = Buffer.from("owner-photo-from-beeper");
    const { ciphertext, info } = encryptAttachment(photo);
    const file = toEncryptedFile(info, "mxc://beeper.com/owner-upload");
    const content = await phone.encrypt(ROOM, "m.room.message", { msgtype: "m.image", body: "IMG_1.jpg", file, info: { mimetype: "image/jpeg" } }, [BOT, OWNER]);
    await crypto.processTransaction({ events: [], to_device: server.takeToDevice(BOT, BOT_DEVICE) });
    const decrypted = await crypto.decryptEvent({ type: "m.room.encrypted", sender: OWNER, room_id: ROOM, event_id: "$fromBeeper", origin_server_ts: 1, content });
    expect(decrypted?.content.file).toEqual(file);

    // the media repo serves ciphertext (as the authenticated download endpoint would)
    const fetchMock = vi.fn(async () => cdnResponse(ciphertext, "application/octet-stream"));
    vi.stubGlobal("fetch", fetchMock);
    const sendImage = vi.fn(async (..._args: unknown[]) => ["zalo-msg"]);
    const deps = {
      bridge: { getIntent: () => ({ sendMessage: vi.fn(async () => ({})) }) },
      store: {
        getPortalByRoom: () => ({ thread_id: "t1", thread_type: "user", room_id: ROOM, name: null }),
        hasEventId: () => false,
        recordMessage: vi.fn(),
        markOutboundHandled: vi.fn(),
      },
      zalo: { ownId: "self", sendImage },
      echo: { expectMedia: () => 1, settleMedia: vi.fn(), cancelMedia: vi.fn(), expect: vi.fn(), cancel: vi.fn() },
      ownerUserId: OWNER,
      mediaMaxBytes: 10_000,
      homeserverUrl: "https://hs.example",
      matrixToken: "as",
      bridgedEventIds: new Set<string>(),
      ghostPrefix: "sh-zalo_",
    } as unknown as OutboundHandlerDeps;

    const outbound = new OutboundHandler(deps);
    await outbound.handle(decrypted!);
    await outbound.whenIdle(); // the send runs on the portal queue

    expect(String((fetchMock.mock.calls[0] as unknown[] | undefined)?.[0])).toContain("/media/download/beeper.com/owner-upload");
    expect((sendImage.mock.calls[0]?.[2] as Buffer).equals(photo)).toBe(true);
  });
});
