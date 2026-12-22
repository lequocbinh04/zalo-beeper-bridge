// Extract the encryption-related parts of an appservice transaction.
// An appservice has no /sync, so the bridge bot's device learns about to-device
// messages (room keys!), device-list changes and one-time-key counts only through
// transactions (MSC2409 + MSC3202). bbctl proxy decodes each websocket frame into
// mautrix-go's appservice.Transaction struct and re-encodes it, so exactly the
// stable and unstable keys of that struct can reach us:
//   to_device                         / de.sorunome.msc2409.to_device
//   device_lists                      / org.matrix.msc3202.device_lists
//   device_one_time_keys_count        / org.matrix.msc3202.device_one_time_keys_count
//   device_unused_fallback_key_types  / org.matrix.msc3202.device_unused_fallback_key_types
// Like mautrix-go, prefer the stable key and fall back to the unstable one.

export interface ToDeviceEvent extends Record<string, unknown> {
  type: string;
  sender: string;
  content: Record<string, unknown>;
  /** MSC2409: which appservice user/device the message was addressed to */
  to_user_id?: string;
  to_device_id?: string;
}

export interface TransactionCryptoData {
  /** to-device events addressed to our device (or carrying no address at all) */
  toDevice: ToDeviceEvent[];
  changed: string[];
  left: string[];
  /** algorithm → count for OUR device; null when the transaction carried none */
  otkCounts: Record<string, number> | null;
  /** unused fallback key algorithms for OUR device; null when absent */
  unusedFallbackKeys: string[] | null;
}

type Body = Record<string, unknown>;

function pick(body: Body, stable: string, unstable: string): unknown {
  return body[stable] ?? body[unstable];
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function forOurDevice<T>(value: unknown, userId: string, deviceId: string): T | undefined {
  if (!value || typeof value !== "object") return undefined;
  const byDevice = (value as Record<string, unknown>)[userId];
  if (!byDevice || typeof byDevice !== "object") return undefined;
  return (byDevice as Record<string, T>)[deviceId];
}

export function hasCryptoData(data: TransactionCryptoData): boolean {
  return data.toDevice.length > 0 || data.changed.length > 0 || data.left.length > 0 || data.otkCounts !== null || data.unusedFallbackKeys !== null;
}

export function extractCryptoData(body: Body, userId: string, deviceId: string): TransactionCryptoData {
  // The appservice receives to-device traffic for EVERY namespaced user/device;
  // only the bot's crypto device has an Olm account, so drop the rest (same filter
  // as mautrix's OlmMachine.HandleToDeviceEvent).
  const rawToDevice = pick(body, "to_device", "de.sorunome.msc2409.to_device");
  const toDevice = (Array.isArray(rawToDevice) ? (rawToDevice as unknown[]) : [])
    .filter((e): e is ToDeviceEvent => !!e && typeof e === "object" && typeof (e as ToDeviceEvent).type === "string")
    .filter((e) => !e.to_user_id || (e.to_user_id === userId && e.to_device_id === deviceId));

  const lists = pick(body, "device_lists", "org.matrix.msc3202.device_lists") as { changed?: unknown; left?: unknown } | undefined;

  // Older Synapse used `device_one_time_key_counts`; the matrix-bot-sdk still reads it.
  const otkMap = body["device_one_time_keys_count"] ?? body["org.matrix.msc3202.device_one_time_keys_count"] ?? body["org.matrix.msc3202.device_one_time_key_counts"];
  const ours = forOurDevice<Record<string, unknown>>(otkMap, userId, deviceId);
  let otkCounts: Record<string, number> | null = null;
  if (ours && typeof ours === "object") {
    // mautrix-go's OTKCount marks its fields `omitempty`, so once the server has
    // handed out all our one-time keys bbctl proxy forwards our entry as `{}`.
    // The Rust machine only tops up when it SEES signed_curve25519 below target
    // (`{}` changes nothing), so a present entry means "0 unless stated".
    otkCounts = { signed_curve25519: 0 };
    for (const [alg, count] of Object.entries(ours)) {
      if (typeof count === "number" && Number.isFinite(count) && count >= 0) otkCounts[alg] = Math.floor(count);
    }
  }

  const fallback = forOurDevice<unknown>(pick(body, "device_unused_fallback_key_types", "org.matrix.msc3202.device_unused_fallback_key_types"), userId, deviceId);

  return {
    toDevice,
    changed: stringArray(lists?.changed),
    left: stringArray(lists?.left),
    otkCounts,
    unusedFallbackKeys: Array.isArray(fallback) ? stringArray(fallback) : null,
  };
}
