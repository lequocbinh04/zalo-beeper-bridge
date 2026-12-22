// Entrypoint: load config → start Zalo client + appservice → route events.
import fs from "node:fs";
import path from "node:path";
import { load as loadYaml } from "js-yaml";
import { loadConfig } from "./config.ts";
import { EchoSuppressor } from "./bridge/echo-suppressor.ts";
import { InboundHandler } from "./bridge/inbound-handler.ts";
import { MappingStore } from "./bridge/mapping-store.ts";
import { OutboundHandler } from "./bridge/outbound-handler.ts";
import { PortalManager } from "./bridge/portal-manager.ts";
import { PresenceHandler } from "./bridge/presence-handler.ts";
import { assertGhostNamespace, PuppetRegistry } from "./bridge/puppet-registry.ts";
import { RecallHandler } from "./bridge/recall-handler.ts";
import { importedStickerLookup, runStickerCommand, StickerPackManager } from "./bridge/sticker-packs.ts";
import { SyncManager } from "./bridge/sync-manager.ts";
import { Transcoder } from "./bridge/transcode.ts";
import { createBridge, startBridge } from "./matrix/appservice.ts";
import { AVATAR_MAX_BYTES, createZaloStateMachine } from "./matrix/beeper-bridge-state.ts";
import { fetchMediaCapped } from "./bridge/media-handler.ts";
import { handleBotEvent, type BotCommandContext } from "./matrix/bot-commands.ts";
import { HistoricalSender, type RawMatrixClient } from "./matrix/historical-send.ts";
import { BridgeCrypto } from "./matrix/e2ee/bridge-crypto.ts";
import { installSendEncryption } from "./matrix/e2ee/outgoing.ts";
import type { RoomEncryptionCheck } from "./matrix/e2ee/room-media.ts";
import { ensureNetworkIdentity } from "./matrix/network-branding.ts";
import { buildRoomFeatures } from "./matrix/room-features.ts";
import { ZaloClient } from "./zalo/zalo-client.ts";

const config = loadConfig();

// launchd StandardOut/ErrPath point at logs/ — a fresh clone has none and launchd will
// not create it (the job then fails before we ever run). Derive it from the module
// location (<repo>/src → <repo>/logs) so it works regardless of the working directory.
const logsDir = path.resolve(import.meta.dirname ?? process.cwd(), "..", "logs");
try {
  fs.mkdirSync(logsDir, { recursive: true });
} catch (err) {
  console.warn(`could not create logs dir ${logsDir}:`, (err as Error).message);
}

// Debug sink for live protocol capture (unsupported payloads, unhandled ws frames —
// e.g. a Zalo message edit, which no library documents). Contains message content.
const debugLog = config.logging.level === "debug" ? (message: string, ...args: unknown[]) => console.debug(message, ...args) : undefined;

const zalo = new ZaloClient({
  credsPath: config.zalo.credsPath,
  messagesPerMinute: config.zalo.messagesPerMinute,
  burst: config.zalo.burst,
  debugLog,
});

const store = new MappingStore(config.bridge.dbPath);

const ctx: BotCommandContext = {
  // bridge is assigned right below; handleBotEvent only runs after startBridge
  bridge: undefined as unknown as BotCommandContext["bridge"],
  zalo,
  ownerUserId: config.matrix.owner,
};

const echo = new EchoSuppressor();
const transcoder = new Transcoder({
  ffmpegPath: config.media.ffmpegPath,
  ffprobePath: config.media.ffprobePath,
  timeoutMs: config.media.transcodeTimeoutMs,
  maxVideoSeconds: config.media.maxVideoDurationSec,
  // converted output must respect the same cap as any other bridged media
  maxOutputBytes: config.bridge.mediaMaxBytes,
});

// End-to-bridge encryption (opt-in, docs/e2ee-design.md). Created before the bridge so
// the transaction hook can decrypt; started once the appservice is listening.
const e2ee = config.e2ee.enabled
  ? new BridgeCrypto({ homeserverUrl: config.matrix.homeserverUrl, storePath: config.e2ee.storePath, deviceDisplayName: `${config.network.name} bridge` })
  : null;
// Uploads (Zalo media, the login QR) into encrypted rooms become encrypted attachments
// (matrix/e2ee/room-media.ts). Profile media — avatars, the network logo — stays plain.
const isRoomEncrypted: RoomEncryptionCheck | undefined = e2ee ? (client, roomId) => e2ee.isRoomEncrypted(client, roomId) : undefined;
ctx.isRoomEncrypted = isRoomEncrypted;

const bridge = await createBridge(
  config,
  async (event) => {
    // Portal rooms carry conversation traffic (outbound); everything else is bot commands
    if (event.room_id && store.isPortalRoom(event.room_id)) {
      // Owner redactions: drop the echo of a redaction the bridge made mirroring a Zalo
      // recall (else it would be recalled on Zalo again); hold Beeper-made ones in flight
      // while OutboundHandler recalls on Zalo, so the recall's isSelf echo is ignored.
      if (recalls.filterOwnerRedaction(event)) return;
      try {
        await outbound.handle(event);
      } finally {
        recalls.releaseOwnerRedaction(event);
      }
      return;
    }
    // The owner's "Uninstall" of an imported sticker pack (state in the sticker space)
    if (stickerPacks.handleSpaceEvent(event)) return;
    await handleBotEvent(ctx, event);
  },
  async (event) => {
    // Ephemeral: owner's read receipts + typing in a portal → mirror onto Zalo.
    // Presence events carry no room_id and are ignored.
    if (event.type === "m.receipt") {
      if (store.isPortalRoom(event.room_id)) await presence.handleOwnerReceipt(event.room_id, event.content as Record<string, unknown>);
    }
    // Typing mirroring disabled on request — re-enable by uncommenting:
    // else if (event.type === "m.typing") {
    //   if (store.isPortalRoom(event.room_id)) await presence.handleOwnerTyping(event.room_id, event.content.user_ids ?? []);
    // }
  },
  {
    // When bbctl proxy restarts, Beeper resets the bridge-level state to UNCONFIGURED;
    // the first transaction after the gap is our signal to republish the true state.
    onProxyReconnected: () => {
      void zaloState.onProxyReconnected();
    },
    // Set for real once the registration is parsed below (events only flow after that).
    isAppserviceUser: (sender) => appserviceUserFilter(sender),
    crypto: e2ee ?? undefined,
  },
);
ctx.bridge = bridge;

// Registration holds the as_token, ghost namespace, and the appservice id used
// to build the bridge-info state_key (<domain>/<appservice-id>, e.g. beeper.local/sh-zalo)
const registration = loadYaml(fs.readFileSync(config.matrix.registrationPath, "utf8")) as {
  as_token?: string;
  sender_localpart?: string;
  namespaces?: { users?: Array<{ regex: string }> };
};
const asToken = registration.as_token;
if (!asToken) throw new Error(`No as_token in ${config.matrix.registrationPath}`);
// appservice id = sender_localpart minus the trailing "bot" (sh-zalobot → sh-zalo)
const bridgeAppId = (registration.sender_localpart ?? "sh-zalobot").replace(/bot$/, "");

// Ghosts + the bot speak "as the appservice": their echoes must not be re-dispatched
// (same filter Bridge.suppressEcho applied before the deferred-ack hook took over).
let appserviceUserFilter: (sender: string) => boolean = () => false;
{
  const usersRegex = registration.namespaces?.users?.[0]?.regex;
  if (usersRegex) {
    const compiled = new RegExp(usersRegex);
    const botMxid = `@${registration.sender_localpart}:${config.matrix.domain}`;
    appserviceUserFilter = (sender) => compiled.test(sender) || sender === botMxid;
  }
}
const branding = {
  ...config.network,
  stateKey: `${config.matrix.domain}/${bridgeAppId}`,
};

// Imported Zalo sticker packs (`stickers` command, docs/sticker-packs.md)
const stickerPacks = new StickerPackManager({
  bridge,
  store,
  zalo,
  ownerUserId: config.matrix.owner,
  branding,
  serverName: config.matrix.domain,
  mediaMaxBytes: config.bridge.mediaMaxBytes,
  addPortalsToSpace: config.stickers.addPortalsToSpace,
  maxStickersPerPack: config.stickers.maxStickersPerPack,
});
ctx.runStickers = (args, report) => runStickerCommand(stickerPacks, args, report);

// Shared between in/out handlers: event_ids the bridge posted as the owner (own
// phone messages) + events already sent outbound — prevents re-sending / loops.
const bridgedEventIds = new Set<string>();

const puppets = new PuppetRegistry(bridge, store, config.matrix.domain, (uid) => zalo.getUserProfile(uid), bridgeAppId);
// History keeps its real Zalo timestamp/order: batch_send when hungryserv advertises it, ?ts= otherwise
const historical = new HistoricalSender({
  botClient: () => bridge.getIntent().matrixClient as unknown as RawMatrixClient,
  getOldestBridgedTs: (roomId) => store.getOldestBridgedTs(roomId),
  recordZaloTs: (msgId, ts) => store.setZaloTimestamp(msgId, ts),
  debugLog,
  // Raw batch_send / ?ts= requests bypass the sendEvent choke point: encrypt them here
  encryptor: e2ee ?? undefined,
  // Read history: mark_read_by (batch) / owner read receipt (?ts=); unread history notifies
  ownerUserId: config.matrix.owner,
  ownerClient: () => bridge.getIntent(config.matrix.owner).matrixClient as unknown as RawMatrixClient,
  unreadThresholdMs: config.backfill.unreadHoursThreshold * 3600_000,
});
const portals = new PortalManager(bridge, store, puppets, config.matrix.owner, branding, {
  encryption: config.e2ee.enabled,
  // com.beeper.room_features: what Beeper's composer offers (stickers, GIFs, voice, reactions…)
  roomFeatures: (threadType) =>
    buildRoomFeatures(threadType, { mediaMaxBytes: config.bridge.mediaMaxBytes, zaloMaxFileBytes: zalo.maxShareFileBytes }),
  // New portals join the sticker space (once one exists) so imported packs show there too
  onPortalCreated: (portal) => {
    void stickerPacks.addPortalToSpace(portal.room_id).catch((err) => console.warn("adding portal to the sticker space failed:", err));
  },
});
const inbound = new InboundHandler({
  bridge,
  store,
  puppets,
  portals,
  echo,
  ownerUserId: config.matrix.owner,
  mediaMaxBytes: config.bridge.mediaMaxBytes,
  resolveGroupName: (threadId) => zalo.getGroupName(threadId),
  resolveStickerUrl: (stickerId) => zalo.getStickerImageUrl(stickerId),
  getOwnZaloId: () => zalo.ownId,
  bridgedEventIds,
  transcoder,
  wrapHistoricalIntent: (intent, msg) => historical.wrap(intent, msg),
  isRoomEncrypted,
});

const outbound = new OutboundHandler({
  bridge,
  store,
  zalo,
  echo,
  ownerUserId: config.matrix.owner,
  mediaMaxBytes: config.bridge.mediaMaxBytes,
  homeserverUrl: config.matrix.homeserverUrl,
  matrixToken: asToken,
  bridgedEventIds,
  ghostPrefix: puppets.ghostPrefix,
  transcoder,
  importedStickers: importedStickerLookup(store),
});
const recalls = new RecallHandler({
  bridge,
  store,
  puppets,
  ownerUserId: config.matrix.owner,
  getOwnZaloId: () => zalo.ownId,
  bridgedEventIds,
  debugLog,
});
const sync = new SyncManager({
  zalo,
  portals,
  inbound,
  store,
  supportsBatchSend: () => historical.supportsBatchSend(),
  notePending: (msgs, opts) => historical.notePending(msgs, opts),
  limits: {
    groupMessages: config.backfill.groupMessages,
    dmMaxMessages: config.backfill.dmMaxMessages,
    dmMaxAgeMs: config.backfill.dmMaxAgeHours * 3600_000,
    dmMaxPages: config.backfill.dmMaxPages,
    pageTimeoutMs: config.backfill.pageTimeoutMs,
    historyDefaultDays: config.backfill.historyDefaultDays,
    historyMaxDays: config.backfill.historyMaxDays,
    historyMaxConversations: config.backfill.historyMaxConversations,
  },
});
ctx.runSync = () => sync.run();
ctx.runHistory = (days, report) => sync.runHistory({ days, report });

// Fail fast if computed ghost MXIDs cannot be registered under this appservice
const usersRegex = registration.namespaces?.users?.[0]?.regex;
if (!usersRegex) throw new Error(`No user namespace in ${config.matrix.registrationPath}`);
assertGhostNamespace(usersRegex, puppets.mxidFor("1234567890"));

// Beeper needs a remote-account state to show the network and its chats
// (see beeper-bridge-state.ts — an explicit observe→publish state machine).
const zaloState = createZaloStateMachine({
  homeserverUrl: config.matrix.homeserverUrl,
  bridgeId: bridgeAppId,
  asToken,
  fallbackName: config.network.name,
  // Read fresh on every publish + heartbeat tick — never a cached state.
  getSnapshot: () => ({ loggedIn: zalo.isLoggedIn, ownId: zalo.ownId, listener: zalo.status.listener }),
  getOwnProfile: (uid) => zalo.getUserProfile(uid),
  uploadAvatar: async (url) => {
    const { buffer, mimetype } = await fetchMediaCapped(url, AVATAR_MAX_BYTES);
    return bridge.getIntent().uploadContent(buffer, { type: mimetype, name: "zalo-avatar" });
  },
});

// The bot's `logout` command drops the session; report it to Beeper right away
// (wrapping here keeps the bot-command layer decoupled from Beeper reporting).
const { logout: baseLogout } = zalo;
zalo.logout = () => {
  baseLogout.call(zalo);
  void zaloState.loggedOut("logout command");
};

zalo.on("connected", () => {
  console.log("[zalo] listener connected");
  void zaloState.publishIfChanged();
  // Logged in: Zalo's upload limit is known now and can lower the room features' max_size
  // (a no-op pass, without requests, when nothing changed)
  void portals.refreshRoomFeatures().catch((err) => console.warn("room features refresh failed:", err));
});
zalo.on("reconnecting", (attempt, delayMs) => {
  console.warn(`[zalo] listener reconnecting (attempt ${attempt}, in ${delayMs}ms)`);
  void zaloState.publishIfChanged();
});
zalo.on("dead", (reason) => {
  console.error(`[zalo] listener DEAD: ${reason} — send 'login' in the management room`);
  // Generic DISCONNECTED, NOT BAD_CREDENTIALS: a dead listener usually means the socket
  // was stolen or kept closing — saved cookies are often still valid, and claiming
  // credentials failure would push the user into a needless QR relogin.
  void zaloState.publishIfChanged();
});
zalo.on("message", (msg) => inbound.handle(msg));
// Connect replay (old_messages): historical, deduped, ordered — never posted as new
zalo.on("history", (msgs) => void sync.dispatchHistory(msgs).catch((err) => console.warn("history dispatch failed:", err)));
// Recalls run in the thread's inbound queue so they never overtake the message they target
zalo.on("recall", (ev) => {
  void inbound.enqueue(ev.threadId, async () => {
    const outcome = await recalls.handleZaloRecall(ev);
    debugLog?.(`[recall] ${ev.msgId} (${ev.isSelf ? "self" : ev.actorId}${ev.historical ? ", historical" : ""}) → ${outcome}`);
  }, `recall ${ev.msgId}`);
});
const presence = new PresenceHandler(store, puppets, zalo, config.matrix.owner, () => zalo.ownId);
zalo.on("seen", (ev) => void presence.handleSeen(ev).catch((err) => console.warn("seen handling failed:", err)));
// Typing mirroring disabled on request — re-enable by uncommenting:
// zalo.on("typing", (ev) => void presence.handleTyping(ev).catch((err) => console.warn("typing handling failed:", err)));
zalo.on("reaction", (ev) => void presence.handleReaction(ev).catch((err) => console.warn("reaction handling failed:", err)));

// Appservice MUST be up before the Zalo listener: intents throw pre-initialise,
// and the old_messages replay burst arrives immediately on ws connect
await startBridge(bridge, config);
if (e2ee) {
  // Wrap MatrixClient.sendEvent (shared by every intent) BEFORE anything can send:
  // sends to encrypted rooms then wait for the device instead of leaking plaintext.
  installSendEncryption(Object.getPrototypeOf(bridge.getIntent().matrixClient) as object, e2ee);
  e2ee.setBotJoiner(async (roomId) => {
    await bridge.getIntent().join(roomId);
  });
  // A portal encrypted after creation lacks the bot (it only joins portals created
  // while E2EE was on): bring it in as soon as the room turns out to be encrypted.
  e2ee.setEncryptedRoomHandler((roomId) => portals.ensureBotInPortal(roomId));
  e2ee.setUndecryptableHandler(async (event) => {
    if (event.sender !== config.matrix.owner) return;
    // Through an intent that is in the room (the bot may not be, in a DM portal)
    await portals.sendBridgeNotice(
      event.room_id,
      "⚠️ The bridge could not decrypt one of your messages (its key never arrived), so it was not sent to Zalo. Please send it again.",
    );
  });
  try {
    await e2ee.start({ asToken, botUserId: bridge.getBot().getUserId(), isAppserviceUser: (u) => appserviceUserFilter(u) });
  } catch (err) {
    // Fail fast like loadConfig: running with encryption half-set-up would leave
    // encrypted rooms unable to send (fail-closed) and silently drop Beeper messages.
    console.error("[e2ee] setup failed — fix it or set e2ee.enabled: false in config.yaml:", err);
    process.exit(1);
  }
}
await ensureNetworkIdentity(bridge, branding);
// Backfill the network chip on portals created before branding existed, then the room
// features (composer capabilities). One after the other, to stay gentle on hungryserv.
void portals
  .rebrandExistingPortals()
  .catch((err) => console.warn("portal rebrand failed:", err))
  .then(() => portals.refreshRoomFeatures())
  .catch((err) => console.warn("room features refresh failed:", err));
void portals.joinOwnerToExistingPortals().catch((err) => console.warn("owner portal join sweep failed:", err));
// Sticker space (if one was created): owner joined, every portal a child
void stickerPacks.resume().catch((err) => console.warn("sticker space resume failed:", err));

// Silent cookie re-login at startup; QR (via 'login' command) when absent/expired
if (await zalo.loginFromSavedCredentials()) {
  zalo.startListening();
  console.log(`[zalo] re-logged in from saved credentials (uid ${zalo.ownId})`);
} else {
  console.log("[zalo] no valid saved credentials — send 'login' to the bot from Beeper");
}

// Process-level safety nets: without these, one unhandled rejection turns launchd's
// KeepAlive into a tight crash-restart loop, and SIGTERM kills in-flight sends.
process.on("unhandledRejection", (reason) => {
  console.error("[bridge] unhandled rejection:", reason);
});

process.on("uncaughtException", (err) => {
  console.error("[bridge] uncaught exception — exiting:", err);
  process.exit(1);
});

// Outbound handling acks Matrix transactions once queued (per-portal queue), so queued
// Beeper→Zalo sends must get time to finish here or a restart loses them. Kept below
// the systemd unit's TimeoutStopSec=20 so we exit before SIGKILL.
const SHUTDOWN_GRACE_MS = 15_000;
let shuttingDown = false;

function handleShutdownSignal(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[bridge] ${signal} received — stopping listeners (force exit in ${SHUTDOWN_GRACE_MS / 1000}s)`);
  // Bounded backstop: even if a promise wedges, we exit cleanly within the grace window.
  setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS).unref();
  try {
    zalo.stopListening(); // stop consuming Zalo events; in-flight sends keep their sockets
  } catch (err) {
    console.warn("stopListening during shutdown failed:", (err as Error).message);
  }
  // Close the appservice listener so no new transactions arrive; the process then exits
  // naturally once in-flight sends settle and the event loop drains.
  // (The E2EE OlmMachine is deliberately NOT closed: an in-flight encrypt touching a
  // closed machine panics in the native binding, and its SQLite store is crash-safe.)
  void bridge.close().catch((err: Error) => console.warn("bridge close failed:", err.message));
}

process.on("SIGTERM", () => handleShutdownSignal("SIGTERM"));
process.on("SIGINT", () => handleShutdownSignal("SIGINT"));
