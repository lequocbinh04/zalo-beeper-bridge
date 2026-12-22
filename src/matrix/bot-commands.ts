// Management commands handled by the bridge bot (@sh-zalobot).
// Commands accepted ONLY from the configured owner (single-user bridge).
import type { Bridge, WeakEvent } from "matrix-appservice-bridge";
import { mediaRef, mustEncryptMedia, uploadRoomMedia, type RoomEncryptionCheck } from "./e2ee/room-media.ts";
import type { ZaloClient } from "../zalo/zalo-client.ts";

const startedAt = Date.now();

function formatUptime(): string {
  const s = Math.floor((Date.now() - startedAt) / 1000);
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ${s % 60}s`;
}

export interface BotCommandContext {
  bridge: Bridge;
  zalo: ZaloClient;
  ownerUserId: string;
  /** Conversation sync (pinned + top groups); returns a summary message. */
  runSync?: () => Promise<string>;
  /** History synced from the phone (`history [days]`, undefined = default); progress
   * goes to `report`, the result is the final summary. */
  runHistory?: (days: number | undefined, report: (text: string) => Promise<void>) => Promise<string>;
  /** `stickers …` (bridge/sticker-packs.ts runStickerCommand): progress to `report`,
   * the result is the final reply. */
  runStickers?: (args: string[], report: (text: string) => Promise<void>) => Promise<string>;
  /** E2EE on: the login QR goes up as an encrypted attachment when the management
   * room is encrypted (BridgeCrypto.isRoomEncrypted). Unset = E2EE off. */
  isRoomEncrypted?: RoomEncryptionCheck;
}

// The login QR is a full account-takeover capability while it is on screen — it
// must not linger in room history. Track the posted QR event ids per room so they
// can be redacted once login completes (or on logout). Bounded: every long-lived
// in-process map must be, on a months-running bridge.
const MAX_TRACKED_QR_ROOMS = 100;
const postedQrMessageIds = new Map<string, string[]>();

function rememberQrMessage(roomId: string, eventId: string): void {
  const ids = [...(postedQrMessageIds.get(roomId) ?? []), eventId].slice(-MAX_TRACKED_QR_ROOMS);
  postedQrMessageIds.delete(roomId); // re-insert at newest position
  postedQrMessageIds.set(roomId, ids);
  while (postedQrMessageIds.size > MAX_TRACKED_QR_ROOMS) {
    const oldest = postedQrMessageIds.keys().next();
    if (oldest.done) break;
    postedQrMessageIds.delete(oldest.value);
  }
}

async function redactPostedQrs(ctx: BotCommandContext, roomId: string, reason: string): Promise<void> {
  const ids = postedQrMessageIds.get(roomId);
  if (!ids?.length) return;
  postedQrMessageIds.delete(roomId);
  const client = ctx.bridge.getIntent().botSdkIntent.underlyingClient;
  for (const eventId of ids) {
    try {
      await client.redactEvent(roomId, eventId, reason);
    } catch (err) {
      console.warn(`[bot] failed to redact login QR ${eventId} in ${roomId}: ${(err as Error).message}`);
    }
  }
}

/** Redact any still-posted login QRs across all rooms (used on logout). */
async function redactAllPostedQrs(ctx: BotCommandContext, reason: string): Promise<void> {
  for (const roomId of [...postedQrMessageIds.keys()]) {
    await redactPostedQrs(ctx, roomId, reason);
  }
}

/**
 * The QR grants whoever scans it full access to the Zalo account, so only post it
 * into the owner's 1:1 DM with the bot — never into a group/portal room where any
 * member (or a lurker via history) could scan it. Fails closed: if membership
 * cannot be determined, the QR is not posted anywhere.
 */
async function isOwnerDm(ctx: BotCommandContext, botUserId: string, roomId: string): Promise<boolean> {
  try {
    const members = await ctx.bridge.getIntent().botSdkIntent.underlyingClient.getJoinedRoomMembers(roomId);
    return members.length === 2 && members.includes(botUserId) && members.includes(ctx.ownerUserId);
  } catch (err) {
    console.warn(`[bot] cannot verify DM membership of ${roomId}: ${(err as Error).message}`);
    return false;
  }
}

async function handleLogin(ctx: BotCommandContext, roomId: string): Promise<void> {
  const intent = ctx.bridge.getIntent();
  if (ctx.zalo.isLoggedIn) {
    await intent.sendText(roomId, `Already logged in to Zalo (uid ${ctx.zalo.ownId}). Use 'logout' first to switch.`);
    return;
  }
  await intent.sendText(roomId, "Generating Zalo QR — scan it with the Zalo app, then confirm on your phone.");
  try {
    await ctx.zalo.loginWithQR(async (png) => {
      // The QR is an account-takeover secret: in an encrypted room only ciphertext may
      // reach the media repo. An unreadable room state throws → login fails, no upload.
      const encrypted = await mustEncryptMedia(ctx.isRoomEncrypted, intent.matrixClient, roomId);
      const media = await uploadRoomMedia(intent, png, { type: "image/png", name: "zalo-login-qr.png" }, encrypted);
      const { event_id } = await intent.sendMessage(roomId, {
        msgtype: "m.image",
        ...mediaRef(media),
        body: "zalo-login-qr.png",
        info: { mimetype: "image/png", size: png.byteLength },
      });
      if (!event_id) return;
      // Each fresh QR supersedes the previous one — redact the stale secret at once
      await redactPostedQrs(ctx, roomId, "superseded by a newer login QR");
      rememberQrMessage(roomId, event_id);
    });
    ctx.zalo.startListening();
    await redactPostedQrs(ctx, roomId, "login completed");
    await intent.sendText(roomId, `✓ Logged in to Zalo (uid ${ctx.zalo.ownId}), listener started.`);
  } catch (err) {
    await intent.sendText(roomId, `Zalo login failed: ${(err as Error).message}`);
  }
}

async function handleStatus(ctx: BotCommandContext, roomId: string): Promise<void> {
  const s = ctx.zalo.status;
  const lines = [
    `bridge uptime: ${formatUptime()}`,
    `zalo: ${s.loggedIn ? `logged in (uid ${s.ownId})` : "NOT logged in — send 'login'"}`,
    `listener: ${s.listener}`,
  ];
  await ctx.bridge.getIntent().sendText(roomId, lines.join("\n"));
}

// Commands run DETACHED from the Matrix transaction that carried them: `login` waits
// for a QR scan and `sync` backfills for minutes. Holding the transaction (or the
// owner's inbound queue) that long would time out bbctl proxy (10s) and make
// hungryserv redeliver. Replies still land in the management room; a crash is logged
// and reported there. Commands start in arrival order (each one's synchronous prefix
// runs before handleBotEvent returns), but may finish out of order.
const inFlightCommands = new Set<Promise<void>>();
let loginInFlight = false;

function runDetached(ctx: BotCommandContext, roomId: string, command: string, run: () => Promise<void>): void {
  const task = (async () => {
    try {
      await run();
    } catch (err) {
      console.error(`[bot] command '${command}' failed:`, err);
      try {
        await ctx.bridge.getIntent().sendText(roomId, `Command '${command}' failed: ${(err as Error).message}`);
      } catch {
        // management room unreachable — already logged above
      }
    }
  })();
  inFlightCommands.add(task);
  void task.finally(() => inFlightCommands.delete(task));
}

/** Resolves once every detached command has finished (tests). */
export async function botCommandsIdle(): Promise<void> {
  while (inFlightCommands.size > 0) await Promise.allSettled([...inFlightCommands]);
}

async function runCommand(ctx: BotCommandContext, botUserId: string, roomId: string, command: string, args: string[] = []): Promise<void> {
  const intent = ctx.bridge.getIntent();
  switch (command) {
    case "ping":
      await intent.sendText(roomId, `pong! uptime ${formatUptime()}`);
      return;
    case "login": {
      // Detached, so a second 'login' no longer queues behind the first — refuse it
      if (loginInFlight) {
        await intent.sendText(roomId, "A login is already in progress — scan the QR above, or wait for it to time out.");
        return;
      }
      loginInFlight = true;
      try {
        // QR secrecy: only the owner's DM may display it (command auth stays owner-only)
        if (!(await isOwnerDm(ctx, botUserId, roomId))) {
          await intent.sendText(
            roomId,
            "Refusing to post the login QR here — it grants full access to the Zalo account. Open this bot's direct message chat and send 'login' there.",
          );
          return;
        }
        await handleLogin(ctx, roomId);
      } finally {
        loginInFlight = false;
      }
      return;
    }
    case "logout":
      ctx.zalo.logout();
      await intent.sendText(roomId, "Logged out of Zalo; saved credentials cleared.");
      // Any login QR still in history must not outlive the session it belongs to
      await redactAllPostedQrs(ctx, "logged out");
      return;
    case "status":
      await handleStatus(ctx, roomId);
      return;
    case "sync": {
      if (!ctx.runSync || !ctx.zalo.isLoggedIn) {
        await intent.sendText(roomId, "Sync unavailable — log in to Zalo first.");
        return;
      }
      await intent.sendText(roomId, "Syncing pinned conversations + top groups, then backfilling recent group and DM history (paced to protect the account)...");
      const summary = await ctx.runSync();
      await intent.sendText(roomId, summary);
      return;
    }
    case "history": {
      if (!ctx.runHistory || !ctx.zalo.isLoggedIn) {
        await intent.sendText(roomId, "History sync unavailable — log in to Zalo first.");
        return;
      }
      let days: number | undefined;
      if (args.length > 0) {
        days = /^\d+$/.test(args[0]!) && args.length === 1 ? Number(args[0]) : NaN;
        if (!Number.isInteger(days) || days < 1) {
          await intent.sendText(roomId, "Usage: history [days] — e.g. 'history' or 'history 30'. Syncs messages from your phone after you confirm there.");
          return;
        }
      }
      const summary = await ctx.runHistory(days, async (text) => {
        await intent.sendText(roomId, text);
      });
      await intent.sendText(roomId, summary);
      return;
    }
    case "stickers": {
      if (!ctx.runStickers || !ctx.zalo.isLoggedIn) {
        await intent.sendText(roomId, "Sticker packs unavailable — log in to Zalo first.");
        return;
      }
      const reply = await ctx.runStickers(args, async (text) => {
        await intent.sendText(roomId, text);
      });
      await intent.sendText(roomId, reply);
      return;
    }
  }
}

const COMMANDS = new Set(["ping", "login", "logout", "status", "sync", "history", "stickers"]);
/** Commands that take arguments (`history 30`); all others must match exactly. */
const COMMANDS_WITH_ARGS = new Set(["history", "stickers"]);
const HELP = "sh-zalo bridge bot ready. Commands: ping | login | logout | status | sync | history [days] | stickers";

/**
 * Handles bot-directed events. Returns true when the event was consumed. Commands
 * are only STARTED here (see runDetached) — the promise resolves without waiting
 * for them, so a long command never holds the transaction ack.
 */
export async function handleBotEvent(ctx: BotCommandContext, event: WeakEvent): Promise<boolean> {
  const botUserId = ctx.bridge.getBot().getUserId();
  if (event.sender === botUserId) return true; // ignore own echoes

  // Auto-accept invites addressed to the bot (owner starting the management DM)
  if (event.type === "m.room.member" && event.state_key === botUserId) {
    const content = event.content as { membership?: string };
    if (content.membership === "invite" && event.sender === ctx.ownerUserId) {
      await ctx.bridge.getIntent().join(event.room_id);
      await ctx.bridge.getIntent().sendText(event.room_id, HELP);
    }
    return true;
  }

  if (event.type !== "m.room.message") return false;
  if (event.sender !== ctx.ownerUserId) return false; // commands are owner-only
  const body = (event.content as { body?: string }).body?.trim().toLowerCase();
  if (!body) return false;
  const [command = "", ...args] = body.split(/\s+/);
  if (!COMMANDS.has(command) || (args.length > 0 && !COMMANDS_WITH_ARGS.has(command))) return false;

  const roomId = event.room_id;
  runDetached(ctx, roomId, command, () => runCommand(ctx, botUserId, roomId, command, args));
  return true;
}
