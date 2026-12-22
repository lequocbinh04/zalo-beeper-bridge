// Stand-in for the user's Beeper client in E2EE tests: a raw Rust OlmMachine that
// talks to the FakeKeyServer, can bootstrap cross-signing, and encrypts/decrypts.
import type { MatrixHttp } from "../olm-engine.ts";
import type { FakeKeyServer } from "./fake-key-server.ts";

type Lib = typeof import("@matrix-org/matrix-sdk-crypto-nodejs");
type Machine = InstanceType<Lib["OlmMachine"]>;
type AnyRequest = { id?: string; type: number; body: string; eventType?: string; txnId?: string };

export class TestClient {
  readonly userId: string;
  readonly deviceId: string;
  private readonly lib: Lib;
  private readonly machine: Machine;
  private readonly server: FakeKeyServer;
  private readonly http: MatrixHttp;

  private constructor(lib: Lib, machine: Machine, server: FakeKeyServer, userId: string, deviceId: string) {
    this.lib = lib;
    this.machine = machine;
    this.server = server;
    this.userId = userId;
    this.deviceId = deviceId;
    this.http = server.httpFor(userId, deviceId);
  }

  static async create(lib: Lib, server: FakeKeyServer, userId: string, deviceId: string): Promise<TestClient> {
    const machine = await lib.OlmMachine.initialize(new lib.UserId(userId), new lib.DeviceId(deviceId));
    const client = new TestClient(lib, machine, server, userId, deviceId);
    await client.flush();
    return client;
  }

  private async send(req: AnyRequest): Promise<void> {
    const body = JSON.parse(req.body) as unknown;
    const paths: Record<number, string> = {
      0: "/_matrix/client/v3/keys/upload",
      1: "/_matrix/client/v3/keys/query",
      2: "/_matrix/client/v3/keys/claim",
      4: "/_matrix/client/v3/keys/signatures/upload",
    };
    let resp: unknown;
    if (req.type === 3) {
      resp = await this.http("PUT", `/_matrix/client/v3/sendToDevice/${encodeURIComponent(req.eventType ?? "")}/${encodeURIComponent(req.txnId ?? "")}`, body);
    } else if (paths[req.type]) {
      resp = await this.http("POST", paths[req.type] ?? "", body);
    } else {
      return;
    }
    if (req.id) await this.machine.markRequestAsSent(req.id, req.type as never, JSON.stringify(resp));
  }

  async flush(): Promise<void> {
    for (const req of (await this.machine.outgoingRequests()) as unknown as AnyRequest[]) await this.send(req);
  }

  /** Receive queued to-device messages (room keys) like a /sync would. */
  async sync(): Promise<void> {
    const toDevice = this.server.takeToDevice(this.userId, this.deviceId);
    await this.machine.receiveSyncChanges(JSON.stringify(toDevice), new this.lib.DeviceLists(), {}, []);
    await this.flush();
  }

  /** Publish a cross-signing identity and sign this device with it. */
  async bootstrapCrossSigning(): Promise<void> {
    const reqs = await this.machine.bootstrapCrossSigning(true);
    if (reqs.uploadKeysReq) await this.send(reqs.uploadKeysReq as unknown as AnyRequest);
    await this.http("POST", "/_matrix/client/v3/keys/device_signing/upload", JSON.parse(reqs.uploadSigningKeysReq));
    await this.send(reqs.uploadSignaturesReq as unknown as AnyRequest);
    await this.flush();
  }

  /** Encrypt like a client would, sharing the key with every device of `users`. */
  async encrypt(roomId: string, type: string, content: Record<string, unknown>, users: string[]): Promise<Record<string, unknown>> {
    const ids = users.map((u) => new this.lib.UserId(u));
    await this.machine.updateTrackedUsers(ids);
    await this.flush();
    const claim = await this.machine.getMissingSessions(ids);
    if (claim) await this.send(claim as unknown as AnyRequest);
    const settings = new this.lib.EncryptionSettings(); // AllDevices: the bridge device is not cross-signed
    for (const req of await this.machine.shareRoomKey(new this.lib.RoomId(roomId), ids, settings)) await this.send(req as unknown as AnyRequest);
    return JSON.parse(await this.machine.encryptRoomEvent(new this.lib.RoomId(roomId), type, JSON.stringify(content))) as Record<string, unknown>;
  }

  async decrypt(event: Record<string, unknown>, roomId: string): Promise<{ type: string; content: Record<string, unknown> }> {
    const res = await this.machine.decryptRoomEvent(JSON.stringify(event), new this.lib.RoomId(roomId));
    return JSON.parse(res.event) as { type: string; content: Record<string, unknown> };
  }

  close(): void {
    this.machine.close();
  }
}
