// On-disk layout of the bridge's crypto state (all under `e2ee.storePath`, which
// is resolved against the working directory like `bridge.dbPath`):
//   <storePath>/olm/          Rust OlmMachine SQLite store (identity keys, Olm/Megolm sessions)
//   <storePath>/device.json   { userId, deviceId } of the bot's crypto device
//   <storePath>/store.key     random store passphrase (0600), unless the env var is set
// Losing this directory means a new bridge device: old messages stay readable for the
// user (their devices hold the keys), but the bridge cannot decrypt anything it had
// received before.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const PASSPHRASE_ENV = "ZALO_BRIDGE_E2EE_PASSPHRASE";
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

export interface CryptoStorePaths {
  dir: string;
  olmDir: string;
  devicePath: string;
  keyPath: string;
}

export interface DeviceState {
  userId: string;
  deviceId: string;
}

export function cryptoStorePaths(storePath: string): CryptoStorePaths {
  const dir = path.resolve(storePath);
  return {
    dir,
    olmDir: path.join(dir, "olm"),
    devicePath: path.join(dir, "device.json"),
    keyPath: path.join(dir, "store.key"),
  };
}

export function ensureStoreDir(paths: CryptoStorePaths): void {
  fs.mkdirSync(paths.olmDir, { recursive: true, mode: DIR_MODE });
}

export function readDeviceState(paths: CryptoStorePaths): DeviceState | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(paths.devicePath, "utf8")) as Partial<DeviceState>;
    if (typeof parsed.userId === "string" && typeof parsed.deviceId === "string") return { userId: parsed.userId, deviceId: parsed.deviceId };
  } catch {
    // missing or unreadable → treat as a fresh device
  }
  return null;
}

export function writeDeviceState(paths: CryptoStorePaths, state: DeviceState): void {
  const tmp = `${paths.devicePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: FILE_MODE });
  fs.renameSync(tmp, paths.devicePath);
}

/**
 * Store passphrase: the env var wins (fits systemd EnvironmentFile secrets);
 * otherwise a random one is generated once into a 0600 file, the same trade-off as
 * the legacy Zalo credential key file. Changing it later makes the store unreadable.
 */
export function loadOrCreatePassphrase(paths: CryptoStorePaths, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env[PASSPHRASE_ENV];
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  try {
    const existing = fs.readFileSync(paths.keyPath, "utf8").trim();
    if (existing) return existing;
  } catch {
    // not created yet
  }
  const generated = crypto.randomBytes(32).toString("base64url");
  fs.writeFileSync(paths.keyPath, generated, { mode: FILE_MODE });
  return generated;
}

/** True when the Olm store directory holds anything (an account for SOME device). */
export function olmStoreExists(paths: CryptoStorePaths): boolean {
  try {
    return fs.readdirSync(paths.olmDir).length > 0;
  } catch {
    return false;
  }
}

/** Forget the device: Olm store + device.json (the passphrase file is kept). */
export function wipeDevice(paths: CryptoStorePaths): void {
  fs.rmSync(paths.olmDir, { recursive: true, force: true });
  fs.rmSync(paths.devicePath, { force: true });
  ensureStoreDir(paths);
}
