// Facade over zca-js: the ONLY module allowed to import zca-js runtime classes.
// Contains login lifecycle, listener resilience, normalization, and rate-limited sends.
import { EventEmitter } from "node:events";
import { Zalo, LoginQRCallbackEventType, ThreadType, type API } from "zca-js";
import { emojiToZalo } from "./reaction-map.ts";
import { loadCredentials, saveCredentials, clearCredentials } from "./credential-store.ts";
import { normalizeZaloMessage } from "./event-normalizer.ts";
import { ListenerManager } from "./listener-manager.ts";
import { inspectRawFrame } from "./raw-frame-tap.ts";
import { RateLimiter } from "./rate-limiter.ts";
import type { RawZaloMessage, ZaloMention, ZaloMessage, ZaloQuotePayload, ZaloReactionEvent, ZaloSeenEvent, ZaloThreadType, ZaloTypingEvent } from "./types.ts";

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
 * (old_messages, getGroupChatHistory) does not, so they would otherwise look like messages. */
function isUndoContent(content: unknown): boolean {
  return typeof content === "object" && content !== null && Object.hasOwn(content, "deleteMsg");
}

export interface ZaloClientOptions {
  credsPath: string;
  messagesPerMinute: number;
  burst?: number;
  /** Called when a Zalo message is recalled/unsent (mirrors the "recall" event). */
  onRecall?: (event: ZaloRecallEvent) => void;
  /** Inject a pre-built limiter (tests); defaults to a per-minute token bucket. */
  rateLimiter?: RateLimiter;
  /** Debug sink (logging.level=debug): unsupported payloads + unhandled ws frames, for live capture. */
  debugLog?: (message: string, ...args: unknown[]) => void;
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
    this.api.listener.on("message", (raw) => {
      const normalized = normalizeZaloMessage(raw as unknown as RawZaloMessage);
      if (normalized?.content.kind === "unsupported") this.opts.debugLog?.("[zalo] unsupported message payload:", JSON.stringify(raw));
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
      if (event) this.emitRecall(event);
    });
    this.listenerManager.start(this.api);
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
      if (normalized.content.kind === "unsupported") this.opts.debugLog?.("[zalo] unsupported history payload:", JSON.stringify(raw));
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

  /** Thread ids the user pinned in Zalo (conversation sync targets). */
  async getPinnedThreadIds(): Promise<string[]> {
    if (!this.api) return [];
    try {
      return (await this.api.getPinConversations()).conversations ?? [];
    } catch (err) {
      console.warn("getPinConversations failed:", (err as Error).message);
      return [];
    }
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
   * Recent group history, normalized, marked historical and sorted oldest-first
   * (best-effort backfill). Undos inside the history are emitted as "recall" events
   * rather than returned — they would otherwise surface as "unsupported" messages.
   */
  async getGroupHistory(threadId: string, count = 30): Promise<ZaloMessage[]> {
    if (!this.api) return [];
    await this.rateLimiter.acquire();
    const api = this.api; // re-read AFTER the wait — logout mid-wait must not use a dead api
    if (!api) return [];
    try {
      const res = await api.getGroupChatHistory(threadId, count);
      const { messages, recalls } = this.splitHistory((res.groupMsgs ?? []) as unknown as RawZaloMessage[]);
      for (const recall of recalls) this.emitRecall(recall);
      return messages;
    } catch (err) {
      console.warn(`getGroupChatHistory(${threadId}) failed:`, (err as Error).message);
      return [];
    }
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
    onBeforeSend?.(); // AFTER the rate-limit wait — echo-suppression TTLs start at real send time
    const res = await api.sendMessage(
      { msg: caption, attachments: [{ data, filename, metadata: { totalSize: data.byteLength, width, height } }] },
      threadId,
      threadType === "group" ? ThreadType.Group : ThreadType.User,
    );
    const ids: string[] = [];
    if (res.message?.msgId != null) ids.push(String(res.message.msgId));
    for (const a of res.attachment ?? []) if (a?.msgId != null) ids.push(String(a.msgId));
    return ids;
  }

  /**
   * Send a non-image attachment (video/file/audio) Beeper→Zalo via sendMessage.
   * zca-js routes by the filename extension: .mp4 → video, others → file.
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
    onBeforeSend?.(); // AFTER the rate-limit wait — echo-suppression TTLs start at real send time
    const res = await api.sendMessage(
      { msg: caption, attachments: [{ data, filename, metadata: { totalSize: data.byteLength } }] },
      threadId,
      threadType === "group" ? ThreadType.Group : ThreadType.User,
    );
    const ids: string[] = [];
    if (res.message?.msgId != null) ids.push(String(res.message.msgId));
    for (const a of res.attachment ?? []) if (a?.msgId != null) ids.push(String(a.msgId));
    return ids;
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
