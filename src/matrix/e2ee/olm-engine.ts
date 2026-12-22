// Thin driver around the Rust OlmMachine (@matrix-org/matrix-sdk-crypto-nodejs).
// The machine is a pure state machine: it never does I/O itself. It hands out
// "outgoing requests" (key upload/query/claim, to-device sends) that we must send
// with the bridge bot DEVICE's access token and feed the responses back. This file
// owns that loop plus the encrypt/decrypt calls, and nothing Beeper-specific.
//
// We use the top-level 0.6.x binding directly instead of matrix-bot-sdk's
// CryptoClient: the bot-sdk pins a nested 0.4.0 copy (see
// scripts/ensure-crypto-native.js) and models one device PER INTENT, whereas a
// bridge needs one bot device that encrypts for every ghost (the mautrix model).
import type {
  CollectStrategy,
  DecryptedRoomEvent,
  KeysClaimRequest,
  KeysQueryRequest,
  KeysUploadRequest,
  OlmMachine,
  RoomMessageRequest,
  SignatureUploadRequest,
  ToDeviceRequest,
} from "@matrix-org/matrix-sdk-crypto-nodejs";
import type { TransactionCryptoData } from "./transaction-data.ts";

type CryptoLib = typeof import("@matrix-org/matrix-sdk-crypto-nodejs");
type OutgoingRequest = KeysUploadRequest | KeysQueryRequest | KeysClaimRequest | ToDeviceRequest | SignatureUploadRequest | RoomMessageRequest;

/** Authenticated client-server call as the bot device. Resolves to the parsed JSON body. */
export type MatrixHttp = (method: "GET" | "POST" | "PUT", path: string, body?: unknown) => Promise<unknown>;

export interface RoomEncryptionSettings {
  rotationPeriodMs?: number;
  rotationPeriodMessages?: number;
}

/** Room key metadata the machine reports for keys received via to-device. */
export interface RoomKeyInfo {
  room_id?: string;
  session_id?: string;
  [key: string]: unknown;
}

export interface DecryptedEvent {
  type: string;
  content: Record<string, unknown>;
}

// The binding declares these as *ambient const enums*, which isolated-module TS
// (verbatimModuleSyntax) may not reference at runtime — mirror the numeric values.
// Source: RequestType / CollectStrategy in the binding's index.d.ts.
const REQUEST_KEYS_UPLOAD = 0;
const REQUEST_KEYS_QUERY = 1;
const REQUEST_KEYS_CLAIM = 2;
const REQUEST_TO_DEVICE = 3;
const REQUEST_SIGNATURE_UPLOAD = 4;
const REQUEST_ROOM_MESSAGE = 5;
const REQUEST_KEYS_BACKUP = 6;
// Room keys go to ALL devices of the recipients. The stricter IdentityBasedStrategy
// (only devices cross-signed by their owner, MSC4153) makes the Rust SDK refuse to
// encrypt unless the SENDING account has its own cross-signing identity, which the
// bridge bot does not have (bbctl's templates keep mautrix's `self_sign: false`).
// Verified in __tests__/bridge-crypto.test.ts; see docs/e2ee-design.md.
const COLLECT_ALL_DEVICES = 0 as CollectStrategy;
const STORE_SQLITE = 0;

const enc = encodeURIComponent;

export interface OlmEngineOptions {
  userId: string;
  deviceId: string;
  /** directory for the Rust SQLite store; null = in-memory (tests only) */
  storePath: string | null;
  /** encrypts the store at rest (ignored for in-memory) */
  passphrase?: string;
  http: MatrixHttp;
}

export class OlmEngine {
  private readonly lib: CryptoLib;
  private readonly machine: OlmMachine;
  private readonly http: MatrixHttp;
  /** Serializes every sequence that sends requests: the machine requires e.g. at most
   * one key claim in flight, and two rooms sharing keys at once would race on it. */
  private lockTail: Promise<unknown> = Promise.resolve();

  private constructor(lib: CryptoLib, machine: OlmMachine, http: MatrixHttp) {
    this.lib = lib;
    this.machine = machine;
    this.http = http;
  }

  static async open(opts: OlmEngineOptions): Promise<OlmEngine> {
    // Lazy: plain unit tests and E2EE-disabled runs never load the native binding.
    const lib = (await import("@matrix-org/matrix-sdk-crypto-nodejs")) as CryptoLib;
    const machine = await lib.OlmMachine.initialize(
      new lib.UserId(opts.userId),
      new lib.DeviceId(opts.deviceId),
      opts.storePath,
      opts.storePath ? opts.passphrase : undefined,
      opts.storePath ? (STORE_SQLITE as Parameters<CryptoLib["OlmMachine"]["initialize"]>[4]) : undefined,
    );
    return new OlmEngine(lib, machine, opts.http);
  }

  get userId(): string {
    return this.machine.userId.toString();
  }

  get deviceId(): string {
    return this.machine.deviceId.toString();
  }

  get identityKeys(): { curve25519: string; ed25519: string } {
    const keys = this.machine.identityKeys;
    return { curve25519: keys.curve25519.toBase64(), ed25519: keys.ed25519.toBase64() };
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lockTail.then(fn, fn);
    this.lockTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Send everything the machine has queued (key uploads, key queries, to-device…). */
  flushOutgoing(): Promise<void> {
    return this.locked(() => this.sendOutgoing());
  }

  private async sendOutgoing(): Promise<void> {
    const requests = (await this.machine.outgoingRequests()) as OutgoingRequest[];
    for (const request of requests) {
      try {
        await this.send(request);
      } catch (err) {
        // The request stays queued in the machine and is handed out again next flush.
        console.warn(`[e2ee] outgoing ${request.constructor.name} failed (will retry):`, (err as Error).message);
      }
    }
  }

  private async send(request: OutgoingRequest | KeysClaimRequest): Promise<void> {
    let response: unknown;
    switch (request.type as number) {
      case REQUEST_KEYS_UPLOAD:
        response = await this.http("POST", "/_matrix/client/v3/keys/upload", JSON.parse(request.body));
        break;
      case REQUEST_KEYS_QUERY:
        response = await this.http("POST", "/_matrix/client/v3/keys/query", JSON.parse(request.body));
        break;
      case REQUEST_KEYS_CLAIM:
        response = await this.http("POST", "/_matrix/client/v3/keys/claim", JSON.parse(request.body));
        break;
      case REQUEST_TO_DEVICE: {
        const r = request as ToDeviceRequest;
        response = await this.http("PUT", `/_matrix/client/v3/sendToDevice/${enc(r.eventType)}/${enc(r.txnId)}`, JSON.parse(r.body));
        break;
      }
      case REQUEST_SIGNATURE_UPLOAD:
        response = await this.http("POST", "/_matrix/client/v3/keys/signatures/upload", JSON.parse(request.body));
        break;
      case REQUEST_ROOM_MESSAGE: {
        const r = request as RoomMessageRequest;
        response = await this.http("PUT", `/_matrix/client/v3/rooms/${enc(r.roomId)}/send/${enc(r.eventType)}/${enc(r.txnId)}`, JSON.parse(r.body));
        break;
      }
      case REQUEST_KEYS_BACKUP:
        // Only produced once a server-side key backup is enabled, which this bridge never does.
        return;
      default:
        console.warn(`[e2ee] unknown outgoing request type ${String(request.type)}`);
        return;
    }
    await this.machine.markRequestAsSent(request.id, request.type, JSON.stringify(response ?? {}));
  }

  /** Feed one transaction's to-device / device-list / OTK data to the machine. */
  async receiveSyncChanges(data: Pick<TransactionCryptoData, "toDevice" | "changed" | "left"> & { otkCounts: Record<string, number>; unusedFallbackKeys: string[] }): Promise<{ toDevice: unknown[]; roomKeys: RoomKeyInfo[] }> {
    const lists = new this.lib.DeviceLists(
      data.changed.map((u) => new this.lib.UserId(u)),
      data.left.map((u) => new this.lib.UserId(u)),
    );
    const raw = await this.machine.receiveSyncChanges(JSON.stringify(data.toDevice), lists, data.otkCounts, data.unusedFallbackKeys);
    // Runtime shape (binding source): JSON [decryptedToDeviceEvents[], roomKeyInfos[]].
    const parsed = JSON.parse(raw) as unknown;
    const [toDevice, roomKeys] = Array.isArray(parsed) ? (parsed as [unknown, unknown]) : [[], []];
    return {
      toDevice: Array.isArray(toDevice) ? toDevice : [],
      roomKeys: Array.isArray(roomKeys) ? (roomKeys as RoomKeyInfo[]) : [],
    };
  }

  /**
   * Megolm-encrypt `content` for `roomId`, first making sure every current device of
   * `users` holds the room key (rotating the session when the member/device set
   * changed — the machine decides). Returns the `m.room.encrypted` content.
   */
  encrypt(roomId: string, eventType: string, content: Record<string, unknown>, users: string[], settings: RoomEncryptionSettings = {}): Promise<Record<string, unknown>> {
    return this.locked(async () => {
      const room = new this.lib.RoomId(roomId);
      const userIds = users.map((u) => new this.lib.UserId(u));
      await this.machine.updateTrackedUsers(userIds);
      await this.sendOutgoing(); // key queries for newly tracked users must land first
      const claim = await this.machine.getMissingSessions(userIds);
      if (claim) await this.send(claim);
      const shareSettings = new this.lib.EncryptionSettings();
      shareSettings.sharingStrategy = COLLECT_ALL_DEVICES;
      if (settings.rotationPeriodMs && settings.rotationPeriodMs > 0) {
        shareSettings.rotationPeriod = BigInt(Math.floor(settings.rotationPeriodMs)) * 1000n; // µs
      }
      if (settings.rotationPeriodMessages && settings.rotationPeriodMessages > 0) {
        shareSettings.rotationPeriodMessages = BigInt(Math.floor(settings.rotationPeriodMessages));
      }
      const toDevice = await this.machine.shareRoomKey(room, userIds, shareSettings);
      for (const request of toDevice) await this.send(request);
      const encrypted = await this.machine.encryptRoomEvent(room, eventType, JSON.stringify(content));
      return JSON.parse(encrypted) as Record<string, unknown>;
    });
  }

  /** Decrypt a timeline `m.room.encrypted` event. Throws when the key is missing. */
  async decrypt(event: Record<string, unknown>, roomId: string): Promise<DecryptedEvent> {
    const result: DecryptedRoomEvent = await this.machine.decryptRoomEvent(JSON.stringify(event), new this.lib.RoomId(roomId));
    const decrypted = JSON.parse(result.event) as { type?: unknown; content?: unknown };
    if (typeof decrypted.type !== "string" || !decrypted.content || typeof decrypted.content !== "object") {
      throw new Error("decrypted payload has no type/content");
    }
    return { type: decrypted.type, content: decrypted.content as Record<string, unknown> };
  }

  close(): void {
    this.machine.close();
  }
}
