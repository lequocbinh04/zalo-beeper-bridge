// Debug-only tap on the raw Zalo Web websocket: logs (decoded) frames whose cmd
// zca-js has no handler for. No Zalo library documents a message-EDIT event
// (zca-js 2.4.0, zlapi, Za-go, Zalo.Net all lack one); if Zalo Web delivers edits at
// all they would arrive here as an unhandled cmd, so a live session with
// logging.level=debug is how to capture the payload. (It also surfaced cmd 551 DMs,
// which zca-js 2.2.0 dropped; 2.4.0 handles them.) Never enabled outside debug:
// decoded frames contain message text.
import { webcrypto } from "node:crypto";
import { unzipSync } from "node:zlib";

/** cmds zca-js 2.4.0 listen.js consumes (1 = cipher key, 2 = ping, 501/551 = DMs) — everything else is logged. */
export const HANDLED_WS_CMDS: ReadonlySet<number> = new Set([1, 2, 501, 502, 510, 511, 521, 522, 551, 601, 602, 610, 611, 612, 3000]);

const MAX_LOGGED_CHARS = 4000;

/**
 * Mirror of zca-js utils.decodeEventData (not exported by the package): encrypt
 * 0 = plain JSON, 1 = base64+zlib, 2 = urlencoded base64 + AES-GCM + zlib, 3 = AES-GCM only.
 */
export async function decodeWsData(parsed: unknown, cipherKey: string | undefined): Promise<unknown> {
  const p = parsed as { data?: unknown; encrypt?: unknown } | null;
  if (typeof p?.data !== "string" || typeof p.encrypt !== "number") return parsed;
  if (p.encrypt === 0) return JSON.parse(p.data);
  let buf: Buffer = Buffer.from(p.encrypt === 1 ? p.data : decodeURIComponent(p.data), "base64");
  if (p.encrypt !== 1) {
    if (!cipherKey || buf.length < 48) return { undecodable: "missing cipher key or short payload", encrypt: p.encrypt };
    const key = await webcrypto.subtle.importKey("raw", Buffer.from(cipherKey, "base64"), "AES-GCM", false, ["decrypt"]);
    const plain = await webcrypto.subtle.decrypt(
      // Copies: WebCrypto wants ArrayBuffer-backed views, Buffer slices may share a pool
      { name: "AES-GCM", iv: new Uint8Array(buf.subarray(0, 16)), additionalData: new Uint8Array(buf.subarray(16, 32)), tagLength: 128 },
      key,
      new Uint8Array(buf.subarray(32)),
    );
    buf = Buffer.from(plain);
  }
  return JSON.parse((p.encrypt === 3 ? buf : unzipSync(buf)).toString("utf8"));
}

/** Log one raw frame if zca-js would drop it. Never throws. */
export async function inspectRawFrame(
  data: unknown,
  cipherKey: string | undefined,
  log: (message: string, ...args: unknown[]) => void,
): Promise<void> {
  try {
    if (!Buffer.isBuffer(data) || data.byteLength < 4) return;
    const version = data[0];
    const cmd = data.readUInt16LE(1);
    const subCmd = data[3];
    if (HANDLED_WS_CMDS.has(cmd)) return;
    const text = data.subarray(4).toString("utf8");
    if (!text) {
      log(`[zalo] unhandled ws frame v=${version} cmd=${cmd} sub=${subCmd} (empty body)`);
      return;
    }
    const decoded = await decodeWsData(JSON.parse(text), cipherKey).catch((err: Error) => ({ undecodable: err.message }));
    log(`[zalo] unhandled ws frame v=${version} cmd=${cmd} sub=${subCmd}:`, JSON.stringify(decoded).slice(0, MAX_LOGGED_CHARS));
  } catch (err) {
    log(`[zalo] unhandled ws frame could not be parsed: ${(err as Error).message}`);
  }
}
