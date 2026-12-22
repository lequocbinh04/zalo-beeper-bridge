// Room facts the encryptor needs on every send, cached so a busy portal does not
// cost two extra homeserver round-trips per message:
//  - is the room encrypted (and with which rotation settings)?
//  - who is joined/invited (= whose devices must receive the room key)?
// The appservice sees every state change in portal rooms through transactions, so
// those events update/invalidate the caches; TTLs are only a safety net.
import type { RoomClient } from "./outgoing.ts";

export interface EncryptionStateContent {
  algorithm?: string;
  rotation_period_ms?: number;
  rotation_period_msgs?: number;
  [key: string]: unknown;
}

export const MEGOLM_ALGORITHM = "m.megolm.v1.aes-sha2";
/** Re-check rooms we believe are unencrypted (a missed state event must not
 * leave a room on plaintext forever). Encryption can never be turned off, so
 * positive entries never expire. */
export const UNENCRYPTED_RECHECK_MS = 5 * 60_000;
export const MEMBERS_TTL_MS = 10 * 60_000;

const enc = encodeURIComponent;

function isNotFound(err: unknown): boolean {
  const e = err as { statusCode?: unknown; status?: unknown; errcode?: unknown; body?: { errcode?: unknown } } | null;
  return e?.statusCode === 404 || e?.status === 404 || e?.errcode === "M_NOT_FOUND" || e?.body?.errcode === "M_NOT_FOUND";
}

export class RoomEncryptionCache {
  private readonly known = new Map<string, { content: EncryptionStateContent | null; at: number }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** From an `m.room.encryption` state event seen in a transaction (or room creation). */
  set(roomId: string, content: EncryptionStateContent | null): void {
    this.known.set(roomId, { content, at: this.now() });
  }

  /** Cached answer without a network call (undefined = unknown). */
  peek(roomId: string): EncryptionStateContent | null | undefined {
    return this.known.get(roomId)?.content;
  }

  async get(client: RoomClient, roomId: string): Promise<EncryptionStateContent | null> {
    const cached = this.known.get(roomId);
    if (cached && (cached.content || this.now() - cached.at < UNENCRYPTED_RECHECK_MS)) return cached.content;
    let content: EncryptionStateContent | null;
    try {
      content = (await client.doRequest("GET", `/_matrix/client/v3/rooms/${enc(roomId)}/state/m.room.encryption/`)) as EncryptionStateContent;
      if (!content || typeof content !== "object" || typeof content.algorithm !== "string") content = null;
    } catch (err) {
      if (!isNotFound(err)) throw err; // unknown state → caller must not guess "plaintext"
      content = null;
    }
    this.set(roomId, content);
    return content;
  }
}

export class RoomMemberCache {
  private readonly cache = new Map<string, { members: Map<string, string>; at: number }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  invalidate(roomId: string): void {
    this.cache.delete(roomId);
  }

  /** userId → membership, for every member event in the room. */
  async get(client: RoomClient, roomId: string): Promise<Map<string, string>> {
    const cached = this.cache.get(roomId);
    if (cached && this.now() - cached.at < MEMBERS_TTL_MS) return cached.members;
    const resp = (await client.doRequest("GET", `/_matrix/client/v3/rooms/${enc(roomId)}/members`)) as {
      chunk?: Array<{ state_key?: unknown; content?: { membership?: unknown } }>;
    };
    const members = new Map<string, string>();
    for (const ev of resp?.chunk ?? []) {
      if (typeof ev.state_key === "string" && typeof ev.content?.membership === "string") members.set(ev.state_key, ev.content.membership);
    }
    this.cache.set(roomId, { members, at: this.now() });
    return members;
  }
}
