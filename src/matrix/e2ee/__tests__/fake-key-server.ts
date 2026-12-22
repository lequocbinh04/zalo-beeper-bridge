// Test double for the homeserver's E2EE endpoints (keys upload/query/claim,
// cross-signing upload, signatures, sendToDevice), so two REAL Rust OlmMachines —
// the bridge's and a stand-in for the user's Beeper client — can exchange keys and
// messages in-process. Spec shapes only; no Beeper specifics.
import type { MatrixHttp } from "../olm-engine.ts";
import type { ToDeviceEvent } from "../transaction-data.ts";

type Json = Record<string, unknown>;
interface SignedObject extends Json {
  signatures?: Record<string, Record<string, string>>;
}

function mergeSignatures(target: SignedObject, source: SignedObject): void {
  for (const [user, sigs] of Object.entries(source.signatures ?? {})) {
    target.signatures ??= {};
    target.signatures[user] = { ...(target.signatures[user] ?? {}), ...sigs };
  }
}

export class FakeKeyServer {
  readonly deviceKeys = new Map<string, Map<string, SignedObject>>();
  private readonly otks = new Map<string, Map<string, Map<string, unknown>>>();
  private readonly fallbacks = new Map<string, Map<string, Map<string, unknown>>>();
  private readonly crossSigning = new Map<string, { master?: SignedObject; self?: SignedObject; user?: SignedObject }>();
  private readonly inbox = new Map<string, ToDeviceEvent[]>();
  /** every request, for assertions */
  readonly log: Array<{ user: string; method: string; path: string }> = [];

  /** HTTP as `userId`'s device `deviceId`. */
  httpFor(userId: string, deviceId: string): MatrixHttp {
    return async (method, path, body) => {
      this.log.push({ user: userId, method, path });
      return this.handle(userId, deviceId, method, path, (body ?? {}) as Json);
    };
  }

  /** Pop the to-device messages queued for one device. */
  takeToDevice(userId: string, deviceId: string): ToDeviceEvent[] {
    const key = `${userId}|${deviceId}`;
    const events = this.inbox.get(key) ?? [];
    this.inbox.delete(key);
    return events;
  }

  pendingToDevice(userId: string, deviceId: string): number {
    return this.inbox.get(`${userId}|${deviceId}`)?.length ?? 0;
  }

  private sub<T>(map: Map<string, Map<string, T>>, user: string): Map<string, T> {
    let m = map.get(user);
    if (!m) {
      m = new Map();
      map.set(user, m);
    }
    return m;
  }

  private keyPool(map: Map<string, Map<string, Map<string, unknown>>>, user: string, device: string): Map<string, unknown> {
    const byDevice = this.sub(map, user);
    let pool = byDevice.get(device);
    if (!pool) {
      pool = new Map();
      byDevice.set(device, pool);
    }
    return pool;
  }

  private handle(userId: string, deviceId: string, method: string, path: string, body: Json): unknown {
    if (method === "POST" && path === "/_matrix/client/v3/keys/upload") {
      if (body.device_keys) this.sub(this.deviceKeys, userId).set(deviceId, body.device_keys as SignedObject);
      const pool = this.keyPool(this.otks, userId, deviceId);
      for (const [id, key] of Object.entries((body.one_time_keys ?? {}) as Json)) pool.set(id, key);
      const fb = (body.fallback_keys ?? {}) as Json;
      if (Object.keys(fb).length) {
        const fpool = this.keyPool(this.fallbacks, userId, deviceId);
        fpool.clear();
        for (const [id, key] of Object.entries(fb)) fpool.set(id, key);
      }
      return { one_time_key_counts: { signed_curve25519: pool.size } };
    }
    if (method === "POST" && path === "/_matrix/client/v3/keys/query") {
      const wanted = (body.device_keys ?? {}) as Record<string, string[]>;
      const device_keys: Record<string, Record<string, unknown>> = {};
      const master_keys: Json = {};
      const self_signing_keys: Json = {};
      const user_signing_keys: Json = {};
      for (const [user, devices] of Object.entries(wanted)) {
        const all = this.deviceKeys.get(user) ?? new Map<string, SignedObject>();
        device_keys[user] = {};
        for (const [dev, keys] of all) {
          if (devices.length === 0 || devices.includes(dev)) device_keys[user][dev] = keys;
        }
        const cs = this.crossSigning.get(user);
        if (cs?.master) master_keys[user] = cs.master;
        if (cs?.self) self_signing_keys[user] = cs.self;
        if (cs?.user && user === userId) user_signing_keys[user] = cs.user;
      }
      return { device_keys, failures: {}, master_keys, self_signing_keys, user_signing_keys };
    }
    if (method === "POST" && path === "/_matrix/client/v3/keys/claim") {
      const wanted = (body.one_time_keys ?? {}) as Record<string, Record<string, string>>;
      const one_time_keys: Record<string, Record<string, Json>> = {};
      for (const [user, devices] of Object.entries(wanted)) {
        one_time_keys[user] = {};
        for (const dev of Object.keys(devices)) {
          const pool = this.keyPool(this.otks, user, dev);
          const first = pool.keys().next().value;
          if (first !== undefined) {
            one_time_keys[user][dev] = { [first]: pool.get(first) };
            pool.delete(first);
            continue;
          }
          const fpool = this.keyPool(this.fallbacks, user, dev);
          const fb = fpool.keys().next().value;
          if (fb !== undefined) one_time_keys[user][dev] = { [fb]: fpool.get(fb) };
        }
      }
      return { one_time_keys, failures: {} };
    }
    if (method === "POST" && path === "/_matrix/client/v3/keys/device_signing/upload") {
      this.crossSigning.set(userId, {
        master: body.master_key as SignedObject,
        self: body.self_signing_key as SignedObject,
        user: body.user_signing_key as SignedObject,
      });
      return {};
    }
    if (method === "POST" && path === "/_matrix/client/v3/keys/signatures/upload") {
      for (const [user, byKey] of Object.entries(body as Record<string, Record<string, SignedObject>>)) {
        for (const [keyId, signed] of Object.entries(byKey)) {
          const device = this.deviceKeys.get(user)?.get(keyId);
          if (device) {
            mergeSignatures(device, signed);
            continue;
          }
          const master = this.crossSigning.get(user)?.master;
          if (master && Object.values((master.keys ?? {}) as Record<string, string>).includes(keyId)) mergeSignatures(master, signed);
        }
      }
      return { failures: {} };
    }
    const toDevice = /^\/_matrix\/client\/v3\/sendToDevice\/([^/]+)\/([^/]+)$/.exec(path);
    if (method === "PUT" && toDevice) {
      const type = decodeURIComponent(toDevice[1] ?? "");
      const messages = (body.messages ?? {}) as Record<string, Record<string, Json>>;
      for (const [user, byDevice] of Object.entries(messages)) {
        for (const [dev, content] of Object.entries(byDevice)) {
          const targets = dev === "*" ? [...(this.deviceKeys.get(user)?.keys() ?? [])] : [dev];
          for (const target of targets) {
            const key = `${user}|${target}`;
            const queue = this.inbox.get(key) ?? [];
            queue.push({ type, sender: userId, content, to_user_id: user, to_device_id: target });
            this.inbox.set(key, queue);
          }
        }
      }
      return {};
    }
    throw new Error(`fake key server: unhandled ${method} ${path}`);
  }
}
