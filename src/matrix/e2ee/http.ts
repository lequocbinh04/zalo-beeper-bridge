// Minimal client-server HTTP for the bridge bot's crypto DEVICE.
// Key upload/query/claim and to-device sends must be authenticated as a specific
// device, so they cannot reuse the as_token clients the intents use (those have no
// device). The device + its access token come from an appservice login
// (`m.login.application_service`), the same way mautrix-go creates its bridge bot
// device when `encryption.msc4190` is false, which is what bbctl's templates set.
import type { MatrixHttp } from "./olm-engine.ts";

const REQUEST_TIMEOUT_MS = 30_000;

export class MatrixHttpError extends Error {
  readonly status: number;
  readonly errcode: string | undefined;

  constructor(status: number, errcode: string | undefined, message: string) {
    super(message);
    this.name = "MatrixHttpError";
    this.status = status;
    this.errcode = errcode;
  }
}

type FetchLike = typeof fetch;

async function call(fetchImpl: FetchLike, homeserverUrl: string, token: string, method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetchImpl(`${homeserverUrl.replace(/\/+$/, "")}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  let json: unknown = {};
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = { error: text.slice(0, 200) };
    }
  }
  if (!res.ok) {
    const err = json as { errcode?: string; error?: string };
    throw new MatrixHttpError(res.status, err.errcode, `${method} ${path} → ${res.status} ${err.errcode ?? ""} ${err.error ?? ""}`.trim());
  }
  return json;
}

export function createDeviceHttp(homeserverUrl: string, accessToken: string, fetchImpl: FetchLike = fetch): MatrixHttp {
  return (method, path, body) => call(fetchImpl, homeserverUrl, accessToken, method, path, body);
}

export interface DeviceLogin {
  accessToken: string;
  deviceId: string;
}

/**
 * Log the bot in with its as_token. Passing the previous `deviceId` re-uses that
 * device (and its uploaded keys) and just mints a fresh access token, exactly as
 * mautrix-go does on every start.
 */
export async function appserviceLogin(
  homeserverUrl: string,
  asToken: string,
  userId: string,
  deviceId: string | undefined,
  displayName: string,
  fetchImpl: FetchLike = fetch,
): Promise<DeviceLogin> {
  const resp = (await call(fetchImpl, homeserverUrl, asToken, "POST", "/_matrix/client/v3/login", {
    type: "m.login.application_service",
    identifier: { type: "m.id.user", user: userId },
    ...(deviceId ? { device_id: deviceId } : {}),
    initial_device_display_name: displayName,
  })) as { access_token?: unknown; device_id?: unknown };
  if (typeof resp.access_token !== "string" || typeof resp.device_id !== "string") {
    throw new Error("appservice login response has no access_token/device_id");
  }
  return { accessToken: resp.access_token, deviceId: resp.device_id };
}

/** Best-effort logout: per spec this also deletes the device and its keys. */
export async function logoutDevice(homeserverUrl: string, accessToken: string, fetchImpl: FetchLike = fetch): Promise<void> {
  await call(fetchImpl, homeserverUrl, accessToken, "POST", "/_matrix/client/v3/logout", {});
}
