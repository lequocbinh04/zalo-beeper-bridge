// "Sync messages from phone" (zca-js syncMessages) → the bridge's normalized model.
//
// The phone sends rows of its own message database. Their numeric msgType is the
// MOBILE type, not the web/live string type and not the quote `cliMsgType` scheme
// (zca-js utils.getClientMessageType: 1 text, 31 voice, 32 photo, 36 sticker...).
// zca-js 2.4.0 ships no mobile→web table, so the one below is Zalo PC's own (`je`)
// as reproduced by two independent sync importers that agree on every entry:
//   babyvibe/deplao-builder src/services/zalo/mobileSync/mobileMessageConverter.ts
//   ChatbotXIO/ChatbotX integrations/zalo-personal/src/runtime/phone-sync/convert.ts
// Unknown types keep a `sync.<n>` msgType (→ "unsupported") and are logged at debug.
//
// Each row is rebuilt as the live-socket payload (content from meta.attachs[0], the
// shape the live socket sends in `content`) and run through normalizeZaloMessage, so
// every kind the live path understands — and every future fix to it — applies here.
import type { SyncedConversation, SyncedMessage, SyncProtoAttach } from "zca-js";
import { normalizeZaloMessage } from "./event-normalizer.ts";
import type { RawZaloMessage, ZaloMessage, ZaloThreadType } from "./types.ts";

/** Mobile MsgType → web msgType (Zalo PC table, see header). */
export const SYNC_MSG_TYPES: Readonly<Record<number, string>> = {
  0: "webchat",
  2: "chat.doodle",
  3: "chat.photo",
  4: "chat.photo",
  6: "chat.voice",
  10: "chat.sticker",
  12: "chat.recommended",
  15: "chat.list.action",
  18: "chat.location.new",
  19: "chat.video.msg",
  22: "share.file",
  23: "chat.gif",
  24: "chat.webcontent",
  31: "chat.photo",
  53: "chat.webcontent.v2",
};
/** A recalled message: the phone keeps the row (same ids) with this type. */
export const SYNC_TYPE_UNDO = 36;
/** Types Zalo PC's own import drops (system rows, deletes, polls, live video...). */
export const SYNC_TYPES_DROPPED: ReadonlySet<number> = new Set([20, 21, 25, 26, 29, 32, 33, 34, 35, 45, 51, 52]);
/** zca-js SyncMessageStatus.Fail — a send that never left the phone. */
export const SYNC_STATUS_FAIL = 1;
/** zca-js sync: `uid` of an @All mention. */
const MENTION_ALL_UID = "-1";

/** Recall found in synced history (kept structurally identical to ZaloRecallEvent). */
export interface SyncedRecall {
  threadId: string;
  threadType: ZaloThreadType;
  msgId: string;
  cliMsgId: string;
  isSelf: boolean;
  actorId: string;
  historical: true;
}

export interface ConvertedConversation {
  threadId: string;
  threadType: ZaloThreadType;
  lastTs: number;
  /** oldest-first, marked historical */
  messages: ZaloMessage[];
  recalls: SyncedRecall[];
}

export interface SyncConversionStats {
  conversations: number;
  messages: number;
  recalls: number;
  unsupported: number;
  /** sender or conversation id Zalo could not resolve */
  unresolved: number;
  /** failed sends, types Zalo PC drops, rows without any id */
  dropped: number;
}

export function emptyStats(): SyncConversionStats {
  return { conversations: 0, messages: 0, recalls: 0, unsupported: 0, unresolved: 0, dropped: 0 };
}

/**
 * Dedup key: the global msgId when the phone has one; otherwise ("0") a key derived
 * from cliMsgId + thread, stable across re-syncs (cliMsgIds are only unique per sender
 * device, so the thread scopes it).
 */
export function syncedMessageKey(threadId: string, msg: Pick<SyncedMessage, "msgId" | "cliMsgId">): string | null {
  if (msg.msgId && msg.msgId !== "0") return msg.msgId;
  if (msg.cliMsgId && msg.cliMsgId !== "0") return `sync-c${msg.cliMsgId}@${threadId}`;
  return null;
}

/** An attachment in the shape the live socket sends it in `content`. */
function liveAttachContent(attach: SyncProtoAttach): Record<string, unknown> {
  const out: Record<string, unknown> = {
    title: attach.title,
    description: attach.description,
    href: attach.href,
    thumb: attach.thumb,
    params: attach.params,
    action: attach.action,
    type: attach.type,
    childnumber: attach.childNumber,
    catId: attach.catId,
    id: attach.id,
  };
  for (const key of Object.keys(out)) if (out[key] === undefined || out[key] === "") delete out[key];
  return out;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  if (!text || !text.trimStart().startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Live-shaped `content` for one synced row (null = nothing to show). */
function buildContent(webType: string, msg: SyncedMessage): unknown {
  const attach = msg.meta?.attachs?.[0];
  if (webType === "webchat") {
    // rich text ("rtf") keeps the text in the attachment title when content is empty
    const text = msg.content || attach?.title || "";
    return text || null;
  }
  if (attach) return liveAttachContent(attach);
  // No attachment: `content` is documented as a JSON string for non-text types
  return parseJsonObject(msg.content) ?? (msg.content || null);
}

type RowResult =
  | { kind: "message"; message: ZaloMessage }
  | { kind: "recall"; recall: SyncedRecall }
  | { kind: "dropped" | "unresolved" };

function convertRow(
  msg: SyncedMessage,
  threadId: string,
  threadType: ZaloThreadType,
  ownId: string | null,
  debugLog?: (message: string, ...args: unknown[]) => void,
): RowResult {
  if (msg.status === SYNC_STATUS_FAIL) return { kind: "dropped" };
  const msgId = syncedMessageKey(threadId, msg);
  if (!msgId) return { kind: "dropped" };
  const isSelf = ownId !== null && msg.uidFrom === ownId;
  if (msg.msgType === SYNC_TYPE_UNDO) {
    return {
      kind: "recall",
      recall: { threadId, threadType, msgId, cliMsgId: msg.cliMsgId === "0" ? "" : msg.cliMsgId, isSelf, actorId: msg.uidFrom ?? "", historical: true },
    };
  }
  if (SYNC_TYPES_DROPPED.has(msg.msgType)) return { kind: "dropped" };
  // A ghost needs a real uid: an unresolved sender cannot be attributed (in a DM it
  // could be either side), so it is skipped rather than guessed.
  if (!msg.uidFrom) return { kind: "unresolved" };

  const webType = SYNC_MSG_TYPES[msg.msgType] ?? `sync.${msg.msgType}`;
  const content = buildContent(webType, msg);
  if (content === null) return { kind: "dropped" };
  const meta = msg.meta;
  const quoteId = meta?.quote?.globalMsgId;
  const raw: RawZaloMessage = {
    type: threadType === "group" ? 1 : 0,
    threadId,
    isSelf,
    data: {
      msgId,
      // A doodle is a drawing image: render it like a photo
      msgType: webType === "chat.doodle" ? "chat.photo" : webType,
      uidFrom: msg.uidFrom,
      ts: msg.ts,
      content,
      cliMsgId: msg.cliMsgId && msg.cliMsgId !== "0" ? msg.cliMsgId : undefined,
      propertyExt: meta?.property,
      ttl: meta?.ttl,
      quote: quoteId && quoteId !== "0" ? { globalMsgId: quoteId } : undefined,
      // ids zca-js could not resolve stay "noised" (non-numeric): never make ghosts of them
      mentions: meta?.mentions
        ?.filter((m) => m.uid === MENTION_ALL_UID || /^\d+$/.test(m.uid))
        .map((m) => ({ uid: m.uid, pos: m.pos, len: m.len })),
    },
  };
  const normalized = normalizeZaloMessage(raw);
  if (!normalized) return { kind: "dropped" };
  if (normalized.content.kind === "unsupported") debugLog?.(`[zalo] unsupported synced message (mobile type ${msg.msgType}):`, JSON.stringify(msg));
  return { kind: "message", message: { ...normalized, rawMsgType: webType, historical: true } };
}

/** One synced conversation → normalized history (null when its id could not be resolved). */
export function convertSyncedConversation(
  conversation: SyncedConversation,
  ownId: string | null,
  stats: SyncConversionStats,
  debugLog?: (message: string, ...args: unknown[]) => void,
): ConvertedConversation | null {
  if (!conversation.threadId) {
    stats.unresolved += conversation.messages.length;
    return null;
  }
  // zca-js ThreadType: 0 = User, 1 = Group
  const threadType: ZaloThreadType = (conversation.type as number) === 1 ? "group" : "user";
  const out: ConvertedConversation = { threadId: conversation.threadId, threadType, lastTs: conversation.lastTs, messages: [], recalls: [] };
  for (const msg of conversation.messages) {
    const result = convertRow(msg, conversation.threadId, threadType, ownId, debugLog);
    if (result.kind === "message") {
      out.messages.push(result.message);
      if (result.message.content.kind === "unsupported") stats.unsupported++;
    } else if (result.kind === "recall") {
      out.recalls.push(result.recall);
    } else {
      stats[result.kind]++;
    }
  }
  out.messages.sort((a, b) => a.timestamp - b.timestamp);
  stats.conversations++;
  stats.messages += out.messages.length;
  stats.recalls += out.recalls.length;
  return out;
}

export type SyncFailureReason =
  | "not-connected"
  | "phone-offline"
  | "rejected"
  | "confirm-timeout"
  | "busy"
  | "decrypt"
  | "interrupted"
  | "refused"
  | "unknown";

/**
 * One clear management-room message per failure mode. zca-js throws ZaloApiError with
 * the phone's SyncDeviceStatus as `code` for device refusals (sync/session.js
 * DEVICE_ERRORS: 6 UserReject, 7 UserCancel, 8 Busy, 9 LowStorage, 10 Logout) and
 * distinct messages for timeouts and crypto/download failures.
 */
export function describeSyncFailure(err: unknown, confirmMinutes = 2): { reason: SyncFailureReason; message: string } {
  const code = (err as { code?: unknown } | null)?.code;
  const detail = err instanceof Error ? err.message : String(err);
  const again = "Send 'history' to try again.";
  if (code === 6 || code === 7) return { reason: "rejected", message: `The sync was ${code === 6 ? "rejected" : "cancelled"} on your phone. ${again} Tap confirm on the phone when it asks.` };
  if (code === 8) return { reason: "busy", message: `Your phone is busy syncing with another device. Wait a few minutes, then ${again.toLowerCase()}` };
  if (code === 9) return { reason: "busy", message: "Your phone doesn't have enough free storage to sync. Free some space, then send 'history' again." };
  if (code === 10) return { reason: "rejected", message: "Zalo on your phone is logged out, so it can't sync. Log in on the phone, then send 'history' again." };
  if (/listener is not (connected|started)|not connected/i.test(detail)) {
    return { reason: "not-connected", message: "The Zalo connection isn't up, and syncing from the phone needs it. Check 'status' (send 'login' if needed), then send 'history' again." };
  }
  if (/did not answer|did not come back online/i.test(detail)) {
    return { reason: "phone-offline", message: `Your phone didn't answer. Open Zalo on your phone and keep it online and in the foreground. ${again}` };
  }
  if (/not confirmed on the phone in time/i.test(detail)) {
    return { reason: "confirm-timeout", message: `The sync wasn't confirmed on your phone within ${confirmMinutes} minutes. ${again} Confirm it on the phone when it asks.` };
  }
  if (/stopped sending/i.test(detail)) {
    return { reason: "interrupted", message: `Your phone stopped sending data part-way. Keep Zalo open in the foreground and ${again.toLowerCase()}` };
  }
  if (/decrypt|keys to decrypt|libzproto|malformed sync data|failed to download sync data|not compatible/i.test(detail)) {
    return { reason: "decrypt", message: `The synced data couldn't be downloaded or decrypted (${detail}). If it keeps failing, zca-js needs an update.` };
  }
  if (/refused the sync request/i.test(detail)) return { reason: "refused", message: `Zalo refused the sync request (${detail}). Try again later.` };
  return { reason: "unknown", message: `History sync failed: ${detail}` };
}
