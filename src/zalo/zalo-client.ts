// Facade over zca-js: the ONLY module allowed to import zca-js runtime classes.
// Contains login lifecycle, listener resilience, normalization, and rate-limited sends.
import { EventEmitter } from "node:events";
import { Zalo, LoginQRCallbackEventType, SyncDeviceStatus, ThreadType, type API, type SyncProgress } from "zca-js";
import { emojiToZalo } from "./reaction-map.ts";
import { loadCredentials, saveCredentials, clearCredentials } from "./credential-store.ts";
import { ZaloUploadTimeoutError } from "./errors.ts";
import { hasUnverifiedShape, normalizeZaloMessage } from "./event-normalizer.ts";
import { ListenerManager } from "./listener-manager.ts";
import { inspectRawFrame } from "./raw-frame-tap.ts";
import { RateLimiter } from "./rate-limiter.ts";
import {
  parseCategoryStickers,
  parseOwnStickerCategoryIds,
  parseSearchStickerCategoryIds,
  parseStickerCategoryInfo,
  type ZaloPackSticker,
  type ZaloStickerCategory,
} from "./sticker-catalog.ts";
import { convertSyncedConversation, emptyStats, type ConvertedConversation, type SyncConversionStats } from "./sync-history.ts";
import type {
  RawZaloMessage,
  ZaloMention,
  ZaloMessage,
  ZaloQuotePayload,
  ZaloReactionEvent,
  ZaloSeenEvent,
  ZaloStickerRef,
  ZaloThreadType,
  ZaloTypingEvent,
} from "./types.ts";

/** A message was recalled (unsent) in Zalo — from any participant, any device. */
export interface ZaloRecallEvent {
  threadId: string;
  threadType: ZaloThreadType;
  /** msgId of the RECALLED message (zca-js Undo content.deleteMsg, falling back to data.msgId) */
  msgId: string;
  /** client msgId of the recalled message, when Zalo provides it */
  cliMsgId: string;
  /** true when the bridged account itself performed the recall (selfListen echo) */
  isSelf: boolean;
  /** uid that performed the recall (own id when isSelf) */
  actorId: string;
  /** set when the undo came from history (connect replay / history fetch), not live */
  historical?: boolean;
}

/** Undo (recall) payload as zca-js builds it — also how undos look inside history. */
interface RawUndo {
  threadId?: string;
  isGroup?: boolean;
  isSelf?: boolean;
  data?: {
    msgId?: string | number;
    cliMsgId?: string | number;
    uidFrom?: string | number;
    content?: { deleteMsg?: string | number; cliMsgId?: string | number };
  };
}

function recallFromUndo(u: RawUndo | null | undefined): ZaloRecallEvent | null {
  const msgId = String(u?.data?.content?.deleteMsg ?? u?.data?.msgId ?? "");
  if (!u?.threadId || !msgId) return null;
  return {
    threadId: String(u.threadId),
    threadType: u.isGroup ? "group" : "user",
    msgId,
    cliMsgId: String(u.data?.content?.cliMsgId ?? u.data?.cliMsgId ?? ""),
    isSelf: u.isSelf === true,
    actorId: String(u.data?.uidFrom ?? ""),
  };
}

/** zca-js routes live undos by this marker (listen.js hasOwn(content, "deleteMsg")); history
 * (old_messages, getCloudMessage) does not, so they would otherwise look like messages. */
function isUndoContent(content: unknown): boolean {
  return typeof content === "object" && content !== null && Object.hasOwn(content, "deleteMsg");
}

// zca-js 2.4.0 decodes live DMs from BOTH ws cmd 501 and cmd 551 (2.2.0 dropped 551).
// Nothing says Zalo never sends one message on both, so live messages/undos are
// deduped by key here; the bridge's store-level msgId dedup stays as the backstop.
const RECENT_LIVE_KEYS_CAP = 2_000;

// Group history comes from Zalo's cloud message service (zca-js getCloudMessage):
// Zalo removed /api/group/history, so getGroupChatHistory now always 404s.
/** getCloudMessage page size (zca-js hard-codes count: 50). */
const CLOUD_PAGE_SIZE = 50;
/** getCloudMessage error code -69 "Stop retry": nothing more to load for this group. */
const CLOUD_STOP_RETRY = -69;

/** zca-js GroupMessage sets isSelf only for uidFrom "0" (the websocket convention). If the
 * cloud history service reports the account's real uid instead, that is still our own. */
function markOwnHistory(raw: RawZaloMessage, ownId: string): RawZaloMessage {
  if (raw.isSelf || !raw.data || String(raw.data.uidFrom) !== ownId) return raw;
  return { ...raw, isSelf: true };
}

/** A pinned conversation with its type prefix decoded. */
export interface PinnedThread {
  threadId: string;
  threadType: ZaloThreadType;
}

/**
 * Decodes one entry of getPinConversations().conversations. Zalo keys pins by a
 * type-prefixed conversation id — `u<uid>` for a DM, `g<groupId>` for a group — the
 * same form zca-js setPinnedConversations writes to /api/pinconvers/updatev2. The
 * raw entry is NOT a uid: getUserInfo("u…") fails with "invalid parameter".
 * Returns null for anything else (callers skip it).
 */
export function parsePinnedConversationId(raw: unknown): PinnedThread | null {
  if (typeof raw !== "string") return null;
  const m = /^([ug])(\d+)$/.exec(raw.trim());
  if (!m?.[1] || !m[2]) return null;
  return { threadId: m[2], threadType: m[1] === "g" ? "group" : "user" };
}

export interface ZaloClientOptions {
  credsPath: string;
  messagesPerMinute: number;
  burst?: number;
  /** Called when a Zalo message is recalled/unsent (mirrors the "recall" event). */
  onRecall?: (event: ZaloRecallEvent) => void;
  /** Inject a pre-built limiter (tests); defaults to a per-minute token bucket. */
  rateLimiter?: RateLimiter;
  /** Cap on a media upload (incl. Zalo's websocket confirmation); default 180s. */
  uploadTimeoutMs?: number;
  /** Debug sink (logging.level=debug): unsupported/unverified-shape payloads + unhandled ws frames, for live capture. */
  debugLog?: (message: string, ...args: unknown[]) => void;
}

// zca-js uploads non-image files over HTTP, then waits — with no timeout — for the
// listener's websocket "file_done" event to learn the CDN url. If the listener is
// down or the event is lost, the send would hang forever; cap it. Kept below the
// echo suppressor's MEDIA_INFLIGHT_TTL_MS so a slow success can't outlive its marker.
const DEFAULT_UPLOAD_TIMEOUT_MS = 180_000;

/** Name the `sticker/personalized/list` call is registered under via zca-js `custom`. */
const PERSONALIZED_STICKERS_API = "zaloBridgePersonalizedStickerList";

/** Narrow view of zca-js upload results: only the URL fields the send APIs consume.
 * Videos/files get `fileUrl` (from file_done); images get normal/hd/thumb urls. */
interface UploadedAttachment {
  fileType?: string;
  fileUrl?: string;
  normalUrl?: string;
  hdUrl?: string;
  thumbUrl?: string;
}

/** A native (inline-playable) Zalo video send. */
export interface ZaloVideoSend {
  /** H.264/AAC MP4 */
  video: Buffer;
  filename: `${string}.mp4`;
  /** jpg/png/webp — zca-js routes the thumbnail upload by extension */
  thumbnail: Buffer;
  thumbnailFilename: `${string}.${string}`;
  thumbnailWidth: number;
  thumbnailHeight: number;
  durationMs: number;
  width: number;
  height: number;
  caption?: string;
}

interface ZaloClientEvents {
  message: [message: ZaloMessage];
  seen: [event: ZaloSeenEvent];
  typing: [event: ZaloTypingEvent];
  reaction: [event: ZaloReactionEvent];
  recall: [event: ZaloRecallEvent];
  /** Historical messages (connect replay), normalized, marked historical, oldest-first. */
  history: [messages: ZaloMessage[]];
  connected: [];
  reconnecting: [attempt: number, delayMs: number];
  dead: [reason: string];
}

export type ListenerState = "stopped" | "connected" | "reconnecting" | "dead";

/** Shown on the phone's confirmation prompt — the user must recognise what they approve. */
export const SYNC_DEVICE_NAME = "Beeper bridge";

export type HistorySyncProgress =
  | { type: "device"; status: "waiting-confirm" | "waking-phone" | "confirmed" | "active" }
  | { type: "conversations"; total: number }
  | { type: "messages"; conversations: number; totalConversations: number; messages: number };

export interface HistorySyncResult {
  /** newest conversation first (zca-js order); messages oldest-first, marked historical */
  conversations: ConvertedConversation[];
  stats: SyncConversionStats;
  /** pieces the phone failed to send (the rest is still usable) */
  phoneErrors: number;
}

function mapSyncProgress(progress: SyncProgress): HistorySyncProgress | null {
  if (progress.type !== "device_status") return progress;
  switch (progress.status) {
    case SyncDeviceStatus.WaitingConfirm:
      return { type: "device", status: "waiting-confirm" };
    case SyncDeviceStatus.Idle:
      return { type: "device", status: "waking-phone" };
    case SyncDeviceStatus.Confirmed:
    case SyncDeviceStatus.BypassConfirmed:
      return { type: "device", status: "confirmed" };
    case SyncDeviceStatus.Active:
      return { type: "device", status: "active" };
    default:
      return null; // refusals reject the sync itself (describeSyncFailure)
  }
}

export class ZaloClient extends EventEmitter<ZaloClientEvents> {
  private api: API | null = null;
  private readonly listenerManager = new ListenerManager();
  private readonly rateLimiter: RateLimiter;
  private readonly startedAt = Date.now();
  private readonly opts: ZaloClientOptions;
  private listenerState: ListenerState = "stopped";
  private loginInFlight = false;
  /** One pending requestOldMessagesPage per thread type; its old_messages reply is routed here. */
  private readonly oldMessageWaiters = new Map<ZaloThreadType, (messages: ZaloMessage[]) => void>();
  /** Recently delivered live message/undo keys (insertion-ordered, capped) — see RECENT_LIVE_KEYS_CAP. */
  private readonly recentLiveKeys = new Set<string>();

  constructor(opts: ZaloClientOptions) {
    super();
    this.opts = opts;
    this.rateLimiter = opts.rateLimiter ?? new RateLimiter(opts.messagesPerMinute, opts.burst);
    this.listenerManager.on("connected", () => {
      this.listenerState = "connected";
      this.emit("connected");
    });
    this.listenerManager.on("reconnecting", (attempt, delayMs) => {
      this.listenerState = "reconnecting";
      this.emit("reconnecting", attempt, delayMs);
    });
    this.listenerManager.on("dead", (reason) => {
      // Session is unusable — drop it so 'login' works as the recovery path
      this.listenerState = "dead";
      this.listenerManager.stop();
      this.api = null;
      this.emit("dead", reason);
    });
  }

  private newZalo(): Zalo {
    // selfListen: own sends (any device) arrive with isSelf=true — used for echo suppression
    return new Zalo({ selfListen: true, checkUpdate: false, logging: false });
  }

  get isLoggedIn(): boolean {
    return this.api !== null;
  }

  get ownId(): string | null {
    return this.api?.getOwnId() ?? null;
  }

  /** Zalo's per-file upload limit for this account in bytes (sharefile.max_size_share_file_v3); null until logged in. */
  get maxShareFileBytes(): number | null {
    let maxMb: unknown;
    try {
      maxMb = (this.api?.getContext?.()?.settings?.features?.sharefile as { max_size_share_file_v3?: unknown } | undefined)?.max_size_share_file_v3;
    } catch {
      return null;
    }
    return typeof maxMb === "number" && maxMb > 0 ? maxMb * 1024 * 1024 : null;
  }

  get status(): { loggedIn: boolean; ownId: string | null; listener: ListenerState; uptimeMs: number } {
    return { loggedIn: this.isLoggedIn, ownId: this.ownId, listener: this.listenerState, uptimeMs: Date.now() - this.startedAt };
  }

  /** Cookie re-login from saved credentials. Returns false when absent/invalid. */
  async loginFromSavedCredentials(): Promise<boolean> {
    const creds = loadCredentials(this.opts.credsPath);
    if (!creds) return false;
    try {
      this.api = await this.newZalo().login(creds);
      return true;
    } catch (err) {
      console.warn("Zalo cookie re-login failed:", (err as Error).message);
      return false;
    }
  }

  /**
   * Interactive QR login. deliverQrPng is called with the QR image (PNG buffer)
   * for display in the Matrix management room. Resolves once logged in.
   */
  async loginWithQR(deliverQrPng: (png: Buffer) => Promise<void>): Promise<void> {
    if (this.loginInFlight) throw new Error("A QR login is already in progress — scan the existing QR");
    this.loginInFlight = true;
    try {
      await this.doLoginWithQR(deliverQrPng);
    } finally {
      this.loginInFlight = false;
    }
  }

  private async doLoginWithQR(deliverQrPng: (png: Buffer) => Promise<void>): Promise<void> {
    let qrRetries = 0;
    const api = await this.newZalo().loginQR({}, (event) => {
      switch (event.type) {
        case LoginQRCallbackEventType.QRCodeGenerated:
          // event.data.image is raw base64 PNG (data-URI prefix already stripped by zca-js)
          void deliverQrPng(Buffer.from(event.data.image, "base64")).catch((err) =>
            console.error("Failed to deliver QR image:", err),
          );
          break;
        case LoginQRCallbackEventType.QRCodeExpired:
          if (++qrRetries <= 2) event.actions.retry();
          else event.actions.abort();
          break;
        case LoginQRCallbackEventType.QRCodeDeclined:
          event.actions.abort();
          break;
        case LoginQRCallbackEventType.GotLoginInfo: {
          const { cookie, imei, userAgent } = event.data;
          saveCredentials(this.opts.credsPath, { cookie, imei, userAgent });
          break;
        }
      }
    });
    if (!api) throw new Error("QR login aborted (expired or declined)");
    this.api = api;
  }

  startListening(): void {
    if (!this.api) throw new Error("Not logged in");
    this.listenerState = "reconnecting"; // until first "connected"
    const api = this.api;
    // Live DMs (ws cmd 501 and 551) and group messages (521) all arrive here as
    // zca-js UserMessage/GroupMessage objects and share one normalizer.
    this.api.listener.on("message", (raw) => {
      const r = raw as unknown as RawZaloMessage;
      if (r?.data?.msgId != null && !this.firstLiveDelivery(`msg:${r.type}:${r.threadId}:${r.data.msgId}`)) return;
      const normalized = normalizeZaloMessage(r);
      if (normalized && hasUnverifiedShape(normalized.content.kind)) this.opts.debugLog?.(`[zalo] ${normalized.content.kind} message payload:`, JSON.stringify(raw));
      if (normalized) this.emit("message", normalized);
    });
    // Recent messages (cmd 510/511): pushed around connect, and the reply to
    // requestOldMessages. They are HISTORY — bridged with their real timestamps via
    // the "history" event, never as new messages. Store-level msgId dedup keeps
    // replays idempotent across restarts.
    this.api.listener.on("old_messages", (messages, type) => {
      this.handleOldMessages(messages as unknown as RawZaloMessage[], type === ThreadType.Group ? "group" : "user");
    });
    if (this.opts.debugLog) {
      // Edit capture: log frames zca-js drops (see raw-frame-tap.ts). The socket is
      // replaced on every reconnect, so re-attach on each "connected".
      const debugLog = this.opts.debugLog;
      let cipherKey: string | undefined;
      api.listener.on("cipher_key", (key) => {
        cipherKey = key;
      });
      api.listener.on("connected", () => {
        const ws = (api.listener as unknown as { ws?: { on(event: "message", cb: (data: unknown) => void): unknown } | null }).ws;
        ws?.on("message", (data) => void inspectRawFrame(data, cipherKey, debugLog));
      });
    }
    this.api.listener.on("seen_messages", (seenList) => {
      for (const seen of seenList as Array<{ type: number; threadId: string; data: { msgId: string; seenUids?: Array<string | number> } }>) {
        if (!seen?.data?.msgId) continue;
        this.emit("seen", {
          threadId: String(seen.threadId),
          threadType: seen.type === 1 ? "group" : "user",
          msgId: String(seen.data.msgId),
          // Coerce: Zalo sends numeric uids here; own-uid filtering compares strings
          seenUids: (seen.data.seenUids ?? []).map(String),
        });
      }
    });
    this.api.listener.on("typing", (typing) => {
      const t = typing as unknown as { type: number; threadId: string; data: { uid: string } };
      if (!t?.data?.uid) return;
      this.emit("typing", {
        threadId: t.threadId,
        threadType: t.type === 1 ? "group" : "user",
        uid: String(t.data.uid),
      });
    });
    this.api.listener.on("reaction", (reaction) => {
      const r = reaction as unknown as {
        threadId: string;
        isGroup: boolean;
        isSelf?: boolean;
        data: { uidFrom: string; dName?: string; content: { rMsg?: Array<{ gMsgID: string }>; rIcon: string } };
      };
      const targetMsgId = r?.data?.content?.rMsg?.[0]?.gMsgID;
      if (!targetMsgId || !r.data.uidFrom) return;
      this.emit("reaction", {
        threadId: String(r.threadId),
        threadType: r.isGroup ? "group" : "user",
        senderId: String(r.data.uidFrom),
        senderName: r.data.dName || undefined,
        isSelf: r.isSelf === true,
        targetMsgId: String(targetMsgId),
        icon: r.data.content.rIcon ?? "",
      });
    });
    // Recall/unsent (user AND group threads): zca-js emits "undo" with an Undo
    // payload whose content.deleteMsg names the recalled message. selfListen is
    // on, so own recalls (any device) arrive too — surfaced via isSelf.
    this.api.listener.on("undo", (undo) => {
      const event = recallFromUndo(undo as unknown as RawUndo);
      if (event && this.firstLiveDelivery(`undo:${event.threadType}:${event.threadId}:${event.msgId}`)) this.emitRecall(event);
    });
    this.listenerManager.start(this.api);
  }

  /** True the first time a live frame key is seen, false for a repeat (e.g. the same DM on cmd 501 and 551). */
  private firstLiveDelivery(key: string): boolean {
    if (this.recentLiveKeys.has(key)) return false;
    this.recentLiveKeys.add(key);
    if (this.recentLiveKeys.size > RECENT_LIVE_KEYS_CAP) {
      const oldest = this.recentLiveKeys.values().next().value;
      if (oldest !== undefined) this.recentLiveKeys.delete(oldest);
    }
    return true;
  }

  private emitRecall(event: ZaloRecallEvent): void {
    this.opts.onRecall?.(event);
    this.emit("recall", event);
  }

  /** History batch → recalls + historical messages (oldest-first). */
  private splitHistory(raws: RawZaloMessage[]): { messages: ZaloMessage[]; recalls: ZaloRecallEvent[] } {
    const messages: ZaloMessage[] = [];
    const recalls: ZaloRecallEvent[] = [];
    for (const raw of raws) {
      if (!raw?.data) continue;
      if (isUndoContent(raw.data.content)) {
        const recall = recallFromUndo({ threadId: raw.threadId, isGroup: raw.type === 1, isSelf: raw.isSelf, data: raw.data as RawUndo["data"] });
        if (recall) recalls.push({ ...recall, historical: true });
        continue;
      }
      const normalized = normalizeZaloMessage(raw);
      if (!normalized) continue;
      if (hasUnverifiedShape(normalized.content.kind)) this.opts.debugLog?.(`[zalo] ${normalized.content.kind} history payload:`, JSON.stringify(raw));
      messages.push({ ...normalized, historical: true });
    }
    messages.sort((a, b) => a.timestamp - b.timestamp);
    return { messages, recalls };
  }

  private handleOldMessages(raws: RawZaloMessage[], threadType: ZaloThreadType): void {
    const { messages, recalls } = this.splitHistory(raws ?? []);
    this.opts.debugLog?.(`[zalo] old_messages (${threadType}): ${messages.length} messages, ${recalls.length} recalls`);
    // Recalls first: a tombstone then keeps a recalled original from being posted at all
    for (const recall of recalls) this.emitRecall(recall);
    const waiter = this.oldMessageWaiters.get(threadType);
    if (waiter) {
      this.oldMessageWaiters.delete(threadType);
      waiter(messages);
      return;
    }
    if (messages.length) this.emit("history", messages);
  }

  stopListening(): void {
    this.listenerManager.stop();
    this.listenerState = "stopped";
  }

  logout(): void {
    this.stopListening();
    this.api = null;
    clearCredentials(this.opts.credsPath);
  }

  /** Contact profile (name + avatar URL) via zca-js getUserInfo; null when unavailable. */
  async getUserProfile(uid: string): Promise<{ displayName?: string; avatarUrl?: string } | null> {
    if (!this.api) return null;
    try {
      const info = await this.api.getUserInfo(uid);
      const profile = info.changed_profiles[uid] as { displayName?: string; zaloName?: string; avatar?: string } | undefined;
      if (!profile) return null;
      return { displayName: profile.displayName || profile.zaloName, avatarUrl: profile.avatar };
    } catch (err) {
      console.warn(`getUserInfo(${uid}) failed:`, (err as Error).message);
      return null;
    }
  }

  /** Sticker image URL (prefers animated webp) via getStickersDetail. */
  async getStickerImageUrl(stickerId: number): Promise<string | null> {
    if (!this.api) return null;
    try {
      const details = await this.api.getStickersDetail(stickerId);
      const d = details[0];
      return d?.stickerWebpUrl || d?.stickerUrl || null;
    } catch (err) {
      console.warn(`getStickersDetail(${stickerId}) failed:`, (err as Error).message);
      return null;
    }
  }

  /**
   * Category ids of the account's own sticker packs ("My stickers"), from
   * `sticker/personalized/list`. zca-js 2.4.0 has no wrapper for it, so it is
   * registered once per session through zca-js's `custom` API. Throws when Zalo fails.
   */
  async getOwnStickerCategoryIds(): Promise<number[]> {
    const api = this.api;
    if (!api) throw new Error("Not logged in");
    const extended = api as unknown as Record<string, unknown>;
    if (typeof extended[PERSONALIZED_STICKERS_API] !== "function") {
      // `custom` defines a non-configurable property: register only once per api object
      // The service map lives on the API object (zca-js API.zpwServiceMap), not the context
      const serviceMap = (api as unknown as { zpwServiceMap?: { sticker?: string[] } }).zpwServiceMap;
      api.custom<unknown>(PERSONALIZED_STICKERS_API, async ({ ctx, utils }) => {
        const base = serviceMap?.sticker?.[0];
        if (!base) throw new Error("Zalo sticker service unavailable");
        const serviceURL = utils.makeURL(`${base}/api/message/sticker/personalized/list`);
        const params = utils.encodeAES(JSON.stringify({ imei: ctx.imei }));
        if (!params) throw new Error("Failed to encrypt params");
        const response = await utils.request(utils.makeURL(serviceURL, { params }), { method: "GET" });
        return utils.resolve(response);
      });
    }
    const call = extended[PERSONALIZED_STICKERS_API] as (props?: unknown) => Promise<unknown>;
    return parseOwnStickerCategoryIds(await call());
  }

  /** A sticker pack's name and icon (getStickerCategoryInfo); null when Zalo has no such pack. */
  async getStickerCategory(catId: number): Promise<ZaloStickerCategory | null> {
    const api = this.api;
    if (!api) throw new Error("Not logged in");
    return parseStickerCategoryInfo(await api.getStickerCategoryInfo(catId), catId);
  }

  /** The stickers of one pack (getStickerCategoryDetail). */
  async getStickerCategoryStickers(catId: number): Promise<ZaloPackSticker[]> {
    const api = this.api;
    if (!api) throw new Error("Not logged in");
    return parseCategoryStickers(await api.getStickerCategoryDetail(catId), catId);
  }

  /** Pack ids of the stickers matching a keyword (searchSticker), for finding a pack to import. */
  async searchStickerCategoryIds(keyword: string): Promise<number[]> {
    const api = this.api;
    if (!api) throw new Error("Not logged in");
    return parseSearchStickerCategoryIds(await api.searchSticker(keyword, 50));
  }

  /** Conversations the user pinned in Zalo (sync targets), prefix stripped and typed. */
  async getPinnedThreadIds(): Promise<PinnedThread[]> {
    if (!this.api) return [];
    let raw: unknown[];
    try {
      raw = (await this.api.getPinConversations()).conversations ?? [];
    } catch (err) {
      console.warn("getPinConversations failed:", (err as Error).message);
      return [];
    }
    const out: PinnedThread[] = [];
    const seen = new Set<string>();
    for (const entry of raw) {
      const pinned = parsePinnedConversationId(entry);
      if (!pinned) {
        this.opts.debugLog?.(`[zalo] skipping pinned conversation with unrecognized id format: ${JSON.stringify(entry)}`);
        continue;
      }
      const key = `${pinned.threadType}:${pinned.threadId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(pinned);
    }
    return out;
  }

  /** All group ids the account belongs to. null = fetch FAILED (callers must not treat as "no groups"). */
  async getAllGroupIds(): Promise<string[] | null> {
    if (!this.api) return null;
    try {
      return Object.keys((await this.api.getAllGroups()).gridVerMap ?? {});
    } catch (err) {
      console.warn("getAllGroups failed:", (err as Error).message);
      return null;
    }
  }

  /**
   * The newest `count` group messages, normalized, marked historical and sorted
   * oldest-first (best-effort backfill). Pages through zca-js getCloudMessage (50 per
   * page, newest first; one rate-limit token per page) following its lastMsgId/isOld
   * cursor. Undos inside the history are emitted as "recall" events rather than
   * returned — they would otherwise surface as "unsupported" messages. Zalo only
   * serves what this web session may see, so older groups can legitimately return [].
   */
  async getGroupHistory(threadId: string, count = 30): Promise<ZaloMessage[]> {
    if (!this.api || count <= 0) return [];
    const byId = new Map<string, ZaloMessage>();
    let cursor: string | undefined;
    let isOld: number | undefined;
    const maxPages = Math.ceil(count / CLOUD_PAGE_SIZE) + 1; // +1: a page may be mostly undos
    for (let page = 0; page < maxPages && byId.size < count; page++) {
      await this.rateLimiter.acquire();
      const api = this.api; // re-read AFTER the wait — logout mid-wait must not use a dead api
      if (!api) break;
      let res: Awaited<ReturnType<API["getCloudMessage"]>>;
      try {
        res = await api.getCloudMessage(threadId, cursor, cursor ? { isOld } : undefined);
      } catch (err) {
        if ((err as { code?: unknown }).code !== CLOUD_STOP_RETRY) console.warn(`getCloudMessage(${threadId}) failed:`, (err as Error).message);
        break;
      }
      const ownId = api.getOwnId();
      const raws = ((res.groupMsgs ?? []) as unknown as RawZaloMessage[]).map((raw) => markOwnHistory(raw, ownId));
      const { messages, recalls } = this.splitHistory(raws);
      for (const recall of recalls) this.emitRecall(recall);
      for (const message of messages) byId.set(message.msgId, message);
      // hasMore is the only "more exists" signal; a repeated cursor or a filtered empty page ends it too
      if (!res.hasMore || !res.lastMsgId || res.lastMsgId === cursor || (raws.length === 0 && res.isFiltered)) break;
      cursor = res.lastMsgId;
      isOld = res.isOld;
    }
    return [...byId.values()].sort((a, b) => a.timestamp - b.timestamp).slice(-count);
  }

  /**
   * One page of recent messages across ALL threads of a type (zca-js
   * listener.requestOldMessages → ws cmd 510 user / 511 group; Zalo has no per-DM
   * history API). The reply arrives as an old_messages event and is routed here
   * instead of the "history" event; recalls in it are still emitted. Resolves null
   * when not connected or on timeout. Pagination semantics of `lastMsgId` are not
   * documented anywhere — callers must stop when a page brings nothing new.
   */
  async requestOldMessagesPage(threadType: ZaloThreadType, lastMsgId: string | null, timeoutMs = 10_000): Promise<ZaloMessage[] | null> {
    if (!this.api || this.listenerState !== "connected") return null;
    if (this.oldMessageWaiters.has(threadType)) throw new Error(`an old-messages request (${threadType}) is already in flight`);
    await this.rateLimiter.acquire();
    const api = this.api; // re-read AFTER the wait — logout mid-wait must not use a dead api
    if (!api || this.listenerState !== "connected") return null;
    return new Promise((resolve) => {
      const done = (messages: ZaloMessage[] | null): void => {
        clearTimeout(timer);
        if (this.oldMessageWaiters.get(threadType) === done) this.oldMessageWaiters.delete(threadType);
        resolve(messages);
      };
      const timer = setTimeout(() => done(null), timeoutMs);
      this.oldMessageWaiters.set(threadType, done);
      try {
        api.listener.requestOldMessages(threadType === "group" ? ThreadType.Group : ThreadType.User, lastMsgId);
      } catch (err) {
        console.warn("requestOldMessages failed:", (err as Error).message);
        done(null);
      }
    });
  }

  /**
   * Real history: Zalo Web's "Sync messages from phone" (zca-js syncMessages). The
   * phone uploads conversations + messages newer than `fromMs` once the user confirms
   * the request (from SYNC_DEVICE_NAME) in the Zalo app. Needs the listener connected:
   * the whole exchange runs over its websocket. Recalled rows are emitted as historical
   * "recall" events (tombstones keep them from ever being posted); the rest comes back
   * normalized and marked historical. Throws zca-js errors as-is — see
   * describeSyncFailure for the user-facing explanation of each.
   */
  async syncHistory(opts: { fromMs: number; onProgress?: (progress: HistorySyncProgress) => void; confirmTimeoutMs?: number }): Promise<HistorySyncResult> {
    if (!this.api) throw new Error("Not logged in to Zalo");
    if (this.listenerState !== "connected") throw new Error("Listener is not connected");
    await this.rateLimiter.acquire();
    const api = this.api; // re-read AFTER the wait — logout mid-wait must not use a dead api
    if (!api || this.listenerState !== "connected") throw new Error("Listener is not connected");
    const res = await api.syncMessages({
      from: opts.fromMs,
      deviceName: SYNC_DEVICE_NAME,
      confirmTimeout: opts.confirmTimeoutMs,
      onProgress: (progress) => {
        const mapped = mapSyncProgress(progress);
        if (mapped) opts.onProgress?.(mapped);
      },
    });
    const ownId = api.getOwnId();
    const stats = emptyStats();
    const conversations: ConvertedConversation[] = [];
    for (const synced of res.conversations) {
      const converted = convertSyncedConversation(synced, ownId, stats, this.opts.debugLog);
      if (!converted) continue;
      for (const recall of converted.recalls) this.emitRecall(recall);
      conversations.push(converted);
    }
    return { conversations, stats, phoneErrors: res.errors.length };
  }

  /** Group display name via zca-js getGroupInfo; null when unavailable. */
  async getGroupName(threadId: string): Promise<string | null> {
    if (!this.api) return null;
    try {
      const info = await this.api.getGroupInfo(threadId);
      const name = (info.gridInfoMap[threadId] as { name?: string } | undefined)?.name;
      return name || null;
    } catch (err) {
      console.warn(`getGroupInfo(${threadId}) failed:`, (err as Error).message);
      return null;
    }
  }

  /** React to a Zalo message (Beeper→Zalo). Rate-limited like every outgoing Zalo call. */
  async react(threadId: string, threadType: ZaloThreadType, msgId: string, cliMsgId: string, emoji: string): Promise<void> {
    if (!this.api) throw new Error("Not logged in");
    await this.rateLimiter.acquire();
    const api = this.api; // re-read AFTER the wait — logout mid-wait must not use a dead api
    if (!api) throw new Error("Not logged in");
    await api.addReaction(emojiToZalo(emoji), {
      data: { msgId, cliMsgId },
      threadId,
      type: threadType === "group" ? ThreadType.Group : ThreadType.User,
    });
  }

  /** Recall (undo) a message we sent (Beeper→Zalo). Rate-limited like every outgoing Zalo call. */
  async recall(threadId: string, threadType: ZaloThreadType, msgId: string, cliMsgId: string): Promise<void> {
    if (!this.api) throw new Error("Not logged in");
    await this.rateLimiter.acquire();
    const api = this.api; // re-read AFTER the wait — logout mid-wait must not use a dead api
    if (!api) throw new Error("Not logged in");
    await api.undo({ msgId, cliMsgId }, threadId, threadType === "group" ? ThreadType.Group : ThreadType.User);
  }

  /**
   * Mark a message seen on Zalo (Beeper read → Zalo "seen"). Best-effort.
   * Rate-limited like every outgoing Zalo call. senderId is the original sender
   * (peer for DM); for a DM, uidFrom must be the peer and idTo the account
   * itself. st/at/cmd/ts default to 0 (accepted by Zalo).
   */
  async sendSeen(
    threadId: string,
    threadType: ZaloThreadType,
    msgId: string,
    cliMsgId: string,
    senderId: string,
    msgType: string,
  ): Promise<void> {
    if (!this.api) return;
    await this.rateLimiter.acquire();
    const api = this.api; // re-read AFTER the wait — logout mid-wait must not use a dead api
    if (!api) {
      console.warn("sendSeen skipped — logged out while waiting for the rate limiter");
      return;
    }
    const isGroup = threadType === "group";
    try {
      await api.sendSeenEvent(
        {
          msgId,
          cliMsgId,
          uidFrom: senderId,
          idTo: isGroup ? threadId : (this.ownId ?? ""),
          msgType: msgType || "webchat",
          st: 0,
          at: 0,
          cmd: 0,
          ts: 0,
        },
        isGroup ? ThreadType.Group : ThreadType.User,
      );
    } catch (err) {
      console.warn("sendSeenEvent failed:", (err as Error).message);
    }
  }

  /** Show "typing" on Zalo (Beeper owner typing → Zalo). Best-effort. Rate-limited like every outgoing Zalo call. */
  async sendTypingToZalo(threadId: string, threadType: ZaloThreadType): Promise<void> {
    if (!this.api) return;
    await this.rateLimiter.acquire();
    const api = this.api; // re-read AFTER the wait — logout mid-wait must not use a dead api
    if (!api) {
      console.warn("sendTypingEvent skipped — logged out while waiting for the rate limiter");
      return;
    }
    try {
      await api.sendTypingEvent(threadId, threadType === "group" ? ThreadType.Group : ThreadType.User);
    } catch {
      // typing is fire-and-forget
    }
  }

  /**
   * Send a Zalo sticker natively (Beeper→Zalo) via zca-js sendSticker. A sticker
   * without `type` (phone-synced history carries none) is looked up first with
   * getStickersDetail. Both calls are rate-limited; onBeforeSend fires after the
   * wait, right before the send. Returns the sent msgId (null if Zalo omits it).
   */
  async sendSticker(threadId: string, threadType: ZaloThreadType, sticker: ZaloStickerRef, onBeforeSend?: () => void): Promise<string | null> {
    if (!this.api) throw new Error("Not logged in");
    let type = sticker.type;
    if (!type) {
      await this.rateLimiter.acquire();
      const lookupApi = this.api; // re-read AFTER the wait
      if (!lookupApi) throw new Error("Not logged in");
      const details = await lookupApi.getStickersDetail(sticker.id);
      type = (details.find((d) => d?.id === sticker.id) ?? details[0])?.type;
      if (!type) throw new Error(`Zalo returned no details for sticker ${sticker.id}`);
    }
    await this.rateLimiter.acquire();
    const api = this.api; // re-read AFTER the wait — logout mid-wait must not use a dead api
    if (!api) throw new Error("Not logged in");
    onBeforeSend?.(); // AFTER the rate-limit wait — echo-suppression TTLs start at real send time
    const res = await api.sendSticker(
      { id: sticker.id, cateId: sticker.catId, type },
      threadId,
      threadType === "group" ? ThreadType.Group : ThreadType.User,
    );
    return res?.msgId != null ? String(res.msgId) : null;
  }

  /**
   * Send an image (Beeper→Zalo) as a message with an attachment. uploadAttachment
   * only uploads to the CDN without posting to the thread, so we send via
   * sendMessage's `attachments` field (which uploads + delivers). Returns the sent
   * msgId(s) for echo suppression.
   */
  async sendImage(
    threadId: string,
    threadType: ZaloThreadType,
    data: Buffer,
    filename: `${string}.${string}`,
    width: number,
    height: number,
    caption = "",
    onBeforeSend?: () => void,
  ): Promise<string[]> {
    if (!this.api) throw new Error("Not logged in");
    await this.rateLimiter.acquire();
    const api = this.api; // re-read AFTER the wait — logout mid-wait must not use a dead api
    if (!api) throw new Error("Not logged in");
    this.assertShareable(api, filename, data.byteLength);
    onBeforeSend?.(); // AFTER the rate-limit wait — echo-suppression TTLs start at real send time
    // A large photo upload (or a gif's) can stall like any other — bound it
    const res = await this.withUploadTimeout(
      api.sendMessage(
        { msg: caption, attachments: [{ data, filename, metadata: { totalSize: data.byteLength, width, height } }] },
        threadId,
        threadType === "group" ? ThreadType.Group : ThreadType.User,
      ),
      `sending ${filename}`,
    );
    const ids: string[] = [];
    if (res.message?.msgId != null) ids.push(String(res.message.msgId));
    for (const a of res.attachment ?? []) if (a?.msgId != null) ids.push(String(a.msgId));
    return ids;
  }

  /**
   * Send a file attachment Beeper→Zalo via sendMessage — Zalo shows it as a
   * downloadable file (an .mp4 here is a file too; use sendVideo for inline play).
   * zca-js routes by the filename extension (jpg/png/webp → photo, gif → gif,
   * anything else → asyncfile upload + file message). A caption on a non-image is
   * posted by zca-js as a separate text message BEFORE the file. Returns all msgIds.
   */
  async sendFile(
    threadId: string,
    threadType: ZaloThreadType,
    data: Buffer,
    filename: `${string}.${string}`,
    caption = "",
    onBeforeSend?: () => void,
  ): Promise<string[]> {
    if (!this.api) throw new Error("Not logged in");
    await this.rateLimiter.acquire();
    const api = this.api; // re-read AFTER the wait — logout mid-wait must not use a dead api
    if (!api) throw new Error("Not logged in");
    // zca-js posts a file's caption BEFORE validating the file — reject a doomed
    // attachment here, before anything reaches the thread
    this.assertShareable(api, filename, data.byteLength);
    onBeforeSend?.(); // AFTER the rate-limit wait — echo-suppression TTLs start at real send time
    // The upload inside sendMessage waits on the listener's file_done event — bound it
    const res = await this.withUploadTimeout(
      api.sendMessage(
        { msg: caption, attachments: [{ data, filename, metadata: { totalSize: data.byteLength } }] },
        threadId,
        threadType === "group" ? ThreadType.Group : ThreadType.User,
      ),
      `sending ${filename}`,
    );
    const ids: string[] = [];
    if (res.message?.msgId != null) ids.push(String(res.message.msgId));
    for (const a of res.attachment ?? []) if (a?.msgId != null) ids.push(String(a.msgId));
    return ids;
  }

  /**
   * Native Zalo voice note (Beeper→Zalo). zca-js sendVoice only posts a URL, so the
   * audio (AAC/M4A — what Zalo's player expects) is first uploaded as a plain file;
   * the upload result's `fileUrl` (from the file_done websocket event) is the voice
   * URL. One rate-limit token covers upload + send, like sendImage.
   */
  async sendVoice(
    threadId: string,
    threadType: ZaloThreadType,
    data: Buffer,
    filename: `${string}.${string}`,
    onBeforeSend?: () => void,
  ): Promise<string[]> {
    if (!this.api) throw new Error("Not logged in");
    await this.rateLimiter.acquire();
    const api = this.api; // re-read AFTER the wait — logout mid-wait must not use a dead api
    if (!api) throw new Error("Not logged in");
    const zaloType = threadType === "group" ? ThreadType.Group : ThreadType.User;
    this.assertShareable(api, filename, data.byteLength);
    const [uploaded] = await this.upload(api, [{ data, filename, metadata: { totalSize: data.byteLength } }], threadId, zaloType);
    const voiceUrl = uploaded?.fileUrl;
    if (!voiceUrl) throw new Error("Zalo upload returned no fileUrl for the voice note");
    onBeforeSend?.(); // after the upload: only the post itself produces the echo
    const res = await api.sendVoice({ voiceUrl }, threadId, zaloType);
    return res?.msgId != null ? [String(res.msgId)] : [];
  }

  /**
   * Native, inline-playable Zalo video (Beeper→Zalo). Uploads the MP4 (→ `fileUrl`)
   * and the thumbnail image (→ `normalUrl`, the full-size photo URL zca-js itself
   * posts for photos) in one uploadAttachment call, then posts them via sendVideo.
   * The caption travels inside the video message (sendVideo `msg` → title).
   */
  async sendVideo(threadId: string, threadType: ZaloThreadType, video: ZaloVideoSend, onBeforeSend?: () => void): Promise<string[]> {
    if (!this.api) throw new Error("Not logged in");
    await this.rateLimiter.acquire();
    const api = this.api; // re-read AFTER the wait — logout mid-wait must not use a dead api
    if (!api) throw new Error("Not logged in");
    const zaloType = threadType === "group" ? ThreadType.Group : ThreadType.User;
    this.assertShareable(api, video.filename, video.video.byteLength);
    const [videoUp, thumbUp] = await this.upload(
      api,
      [
        { data: video.video, filename: video.filename, metadata: { totalSize: video.video.byteLength } },
        {
          data: video.thumbnail,
          filename: video.thumbnailFilename,
          metadata: { totalSize: video.thumbnail.byteLength, width: video.thumbnailWidth, height: video.thumbnailHeight },
        },
      ],
      threadId,
      zaloType,
    );
    const videoUrl = videoUp?.fileUrl;
    const thumbnailUrl = thumbUp?.normalUrl || thumbUp?.hdUrl || thumbUp?.thumbUrl;
    if (!videoUrl) throw new Error("Zalo upload returned no fileUrl for the video");
    if (!thumbnailUrl) throw new Error("Zalo upload returned no url for the video thumbnail");
    onBeforeSend?.(); // after the uploads: only the post itself produces the echo
    const res = await api.sendVideo(
      {
        videoUrl,
        thumbnailUrl,
        msg: video.caption || undefined,
        // zca-js substitutes 1280x720 for missing dimensions; 0 means "unknown" here
        duration: video.durationMs > 0 ? Math.round(video.durationMs) : undefined,
        width: video.width > 0 ? video.width : undefined,
        height: video.height > 0 ? video.height : undefined,
      },
      threadId,
      zaloType,
    );
    return res?.msgId != null ? [String(res.msgId)] : [];
  }

  /** uploadAttachment with a hard timeout; results keep the order of `sources`. */
  private async upload(
    api: API,
    sources: Array<{ data: Buffer; filename: `${string}.${string}`; metadata: { totalSize: number; width?: number; height?: number } }>,
    threadId: string,
    zaloType: ThreadType,
  ): Promise<Array<UploadedAttachment | undefined>> {
    const results = await this.withUploadTimeout(api.uploadAttachment(sources, threadId, zaloType), `upload of ${sources.map((s) => s.filename).join(", ")}`);
    return results as unknown as Array<UploadedAttachment | undefined>;
  }

  /**
   * The same extension/size rules zca-js applies (uploadAttachment, from the
   * account's sharefile settings), checked up front so a rejected file fails
   * before onBeforeSend arms markers or a caption is posted. Skipped when the
   * settings aren't available — zca-js still enforces them itself.
   */
  private assertShareable(api: API, filename: string, size: number): void {
    let sharefile: { restricted_ext_file?: string[]; max_size_share_file_v3?: number } | undefined;
    try {
      sharefile = api.getContext?.()?.settings?.features?.sharefile;
    } catch {
      return;
    }
    if (!sharefile) return;
    const dot = filename.lastIndexOf(".");
    const ext = dot === -1 ? "" : filename.slice(dot + 1).toLowerCase();
    if (Array.isArray(sharefile.restricted_ext_file) && sharefile.restricted_ext_file.includes(ext)) {
      throw new Error(`Zalo does not allow .${ext} files`);
    }
    const maxMb = sharefile.max_size_share_file_v3;
    if (typeof maxMb === "number" && maxMb > 0 && size > maxMb * 1024 * 1024) {
      throw new Error(`${filename} exceeds Zalo's ${maxMb}MB file limit`);
    }
  }

  private withUploadTimeout<T>(work: Promise<T>, what: string): Promise<T> {
    const ms = this.opts.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new ZaloUploadTimeoutError(
              `${what} timed out after ${Math.round(ms / 1000)}s — no upload confirmation from Zalo (is the listener connected?)`,
            ),
          ),
        ms,
      );
    });
    // race() subscribes to `work`, so a late rejection after the timeout is still handled
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
  }

  /**
   * Rate-limited text send with optional quote. Returns Zalo msgId (echo-suppression key).
   * onBeforeSend fires AFTER the rate-limit wait, immediately before the network call —
   * echo-suppression TTLs must start at real send time, not enqueue time.
   */
  async sendText(
    threadId: string,
    threadType: ZaloThreadType,
    text: string,
    quote?: ZaloQuotePayload,
    onBeforeSend?: () => void,
    mentions?: ZaloMention[],
  ): Promise<{ msgId: string | null }> {
    if (!this.api) throw new Error("Not logged in");
    await this.rateLimiter.acquire();
    // Re-read AFTER the wait — a logout while queued must not send against a dead api
    const api = this.api;
    if (!api) throw new Error("Not logged in");
    onBeforeSend?.();
    const zaloType = threadType === "group" ? ThreadType.Group : ThreadType.User;
    // A quote and/or mentions require the object form of MessageContent
    const payload =
      quote || mentions?.length
        ? { msg: text, ...(quote ? { quote: quote as never } : {}), ...(mentions?.length ? { mentions } : {}) }
        : text;
    const result = await api.sendMessage(payload, threadId, zaloType);
    return { msgId: result.message?.msgId != null ? String(result.message.msgId) : null };
  }
}
