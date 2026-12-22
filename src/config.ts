// Zod-validated loader for config.yaml — fail fast with a clear message.
import fs from "node:fs";
import { load as loadYaml } from "js-yaml";
import { z } from "zod";

const configSchema = z.object({
  matrix: z.object({
    // Values printed by `bbctl register sh-zalo`
    homeserverUrl: z.url(),
    domain: z.string().min(1),
    registrationPath: z.string().min(1),
    // Must match the port in registration.yaml `url:` (bbctl proxy forwards here)
    port: z.number().int().positive(),
    // Only this MXID may issue bot commands (single-user bridge)
    owner: z.string().regex(/^@.+:.+$/, "must be a full Matrix ID like @user:beeper.com"),
    // Longest the bridge holds a transaction's ack while its handlers run; past it the
    // transaction is acked and handlers continue in the background. Must stay under
    // bbctl proxy's 10s request timeout, or hungryserv redelivers the transaction.
    transactionAckTimeoutMs: z.number().int().min(1_000).max(9_500).default(8_000),
  }),
  zalo: z.object({
    credsPath: z.string().min(1).default("zalo-creds.session.json"),
    // Token-bucket pacing: `burst` sends go through instantly (normal chatting),
    // then refills at messagesPerMinute. Protects the main account from sustained spam
    // without adding latency to real conversations.
    messagesPerMinute: z.number().positive().max(240).default(60),
    burst: z.number().int().positive().max(120).default(30),
  }).default({ credsPath: "zalo-creds.session.json", messagesPerMinute: 60, burst: 30 }),
  bridge: z.object({
    dbPath: z.string().min(1).default("bridge.db"),
    mediaMaxBytes: z.number().int().positive().default(10 * 1024 * 1024),
  }).default({ dbPath: "bridge.db", mediaMaxBytes: 10 * 1024 * 1024 }),
  // ffmpeg/ffprobe for voice-note and video conversion (Zalo AAC/M4A ↔ Beeper
  // OGG/Opus, non-H.264 video → MP4). Missing binaries degrade to sending the
  // original file, so these are optional.
  media: z.object({
    ffmpegPath: z.string().min(1).default("ffmpeg"),
    ffprobePath: z.string().min(1).default("ffprobe"),
    transcodeTimeoutMs: z.number().int().positive().default(120_000),
    // Longer videos are sent as-is (or as a file) instead of being re-encoded
    maxVideoDurationSec: z.number().int().positive().default(600),
  }).default({ ffmpegPath: "ffmpeg", ffprobePath: "ffprobe", transcodeTimeoutMs: 120_000, maxVideoDurationSec: 600 }),
  // How the bridge presents itself as a network in Beeper (bot name + logo + chat network chip)
  network: z.object({
    name: z.string().min(1).default("Zalo"),
    logoPath: z.string().min(1).default("assets/zalo-logo.png"),
    networkId: z.string().min(1).default("zalo"),
  }).default({ name: "Zalo", logoPath: "assets/zalo-logo.png", networkId: "zalo" }),
  logging: z.object({
    level: z.enum(["debug", "info", "warn", "error"]).default("info"),
  }).default({ level: "info" }),
  // History backfill run by the `sync` command. Zalo has no per-DM history API: DMs
  // page through recent messages across ALL DMs, so both a count and an age bound apply.
  backfill: z.object({
    groupMessages: z.number().int().min(0).max(200).default(30),
    dmMaxMessages: z.number().int().min(0).max(2000).default(100),
    dmMaxAgeHours: z.number().positive().max(24 * 365).default(168),
    dmMaxPages: z.number().int().positive().max(50).default(5),
    pageTimeoutMs: z.number().int().positive().max(120_000).default(10_000),
    // Appended history older than this lands read and silent (mautrix unread_hours_threshold;
    // shorter default because Zalo gives no per-chat read state). 0 = only own/sync history.
    unreadHoursThreshold: z.number().min(0).max(24 * 365).default(24),
    // `history [days]`: real history synced from the phone (Zalo Web "Sync messages").
    historyDefaultDays: z.number().int().positive().max(365).default(14),
    historyMaxDays: z.number().int().positive().max(365).default(90),
    historyMaxConversations: z.number().int().positive().max(500).default(50),
  }).default({ groupMessages: 30, dmMaxMessages: 100, dmMaxAgeHours: 168, dmMaxPages: 5, pageTimeoutMs: 10_000, unreadHoursThreshold: 24, historyDefaultDays: 14, historyMaxDays: 90, historyMaxConversations: 50 }),
  // End-to-bridge encryption (docs/e2ee-design.md). Off by default: the bridge then
  // behaves exactly as before. On: the bot gets a crypto device, encrypted rooms work
  // both ways, and NEW portals are created encrypted.
  e2ee: z.object({
    enabled: z.boolean().default(false),
    // Directory for the crypto store; relative paths resolve against the working
    // directory (like bridge.dbPath). Holds secrets — keep it with bridge.db.
    storePath: z.string().min(1).default("bridge-crypto"),
  }).default({ enabled: false, storePath: "bridge-crypto" }),
  // Zalo sticker packs imported with the `stickers` bot command (docs/sticker-packs.md).
  // They live in a "Zalo stickers" space; portals become its children so the packs show
  // in every Zalo chat's sticker picker. Off: packs show only in Settings → Stickers (and
  // in chats once "Use in all chats" is ticked there).
  stickers: z.object({
    addPortalsToSpace: z.boolean().default(true),
    // Safety cap on stickers taken from one Zalo pack
    maxStickersPerPack: z.number().int().positive().max(500).default(200),
  }).default({ addPortalsToSpace: true, maxStickersPerPack: 200 }),
});

export type BridgeConfig = z.infer<typeof configSchema>;

export function loadConfig(path = "config.yaml"): BridgeConfig {
  if (!fs.existsSync(path)) {
    throw new Error(`Missing ${path} — copy config.yaml.example and fill in values from 'bbctl register sh-zalo'`);
  }
  const parsed = configSchema.safeParse(loadYaml(fs.readFileSync(path, "utf8")));
  if (!parsed.success) {
    throw new Error(`Invalid ${path}:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`);
  }
  return parsed.data;
}
