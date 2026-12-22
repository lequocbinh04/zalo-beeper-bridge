// `com.beeper.room_features`: the per-portal state event Beeper reads to decide what its
// composer offers (sticker and GIF pickers, voice recorder, reactions, edit, delete…).
// mautrix bridgev2 bridges publish it in every portal; without it Beeper falls back to
// defaults with stickers and polls greyed out.
//
// Schema: mautrix-go event/capabilities.go (RoomFeatures, FileFeatures,
// CapabilitySupportLevel, CapMsg*). Sending: bridgev2/portal.go puts it in the
// createRoom initial_state and re-sends it (UpdateCapabilities) only when the features
// id changes, under the bridge-info state key (`<domain>/<appservice-id>`).
//
// Everything declared here mirrors what the outbound pipeline really does
// (bridge/outbound-handler.ts); change one and you must change the other.
import { createHash } from "node:crypto";
import { NATIVE_REACTION_EMOJI } from "../zalo/reaction-map.ts";
import type { ZaloThreadType } from "../zalo/types.ts";

export const ROOM_FEATURES_EVENT_TYPE = "com.beeper.room_features";

/** mautrix-go event.CapabilitySupportLevel. */
export const CapLevel = {
  /** Unsupported; messages using it are rejected. */
  Rejected: -2,
  /** Unsupported with no fallback; the message goes through but data may be lost. */
  Dropped: -1,
  /** Unsupported, but may have a fallback (the default for an absent field). */
  Unsupported: 0,
  /** Partially supported, e.g. converted to a different format. */
  Partial: 1,
  /** Fully supported. */
  Full: 2,
} as const;
export type CapabilitySupportLevel = (typeof CapLevel)[keyof typeof CapLevel];

/** mautrix-go CapabilityMsgType keys of the `file` map. */
export const CapMsg = {
  Image: "m.image",
  Video: "m.video",
  Audio: "m.audio",
  File: "m.file",
  Voice: "org.matrix.msc3245.voice",
  Gif: "fi.mau.gif",
  Sticker: "m.sticker",
} as const;

export interface FileFeatures {
  mime_types: Record<string, CapabilitySupportLevel>;
  caption?: CapabilitySupportLevel;
  max_caption_length?: number;
  max_size?: number;
  max_width?: number;
  max_height?: number;
  /** seconds */
  max_duration?: number;
}

/**
 * The subset of mautrix-go event.RoomFeatures this bridge declares (zero values omitted,
 * like Go's omitzero). A type alias, so it is directly usable as state event content.
 */
export type RoomFeatures = {
  id: string;
  formatting?: Record<string, CapabilitySupportLevel>;
  file?: Record<string, FileFeatures>;
  max_text_length?: number;
  location_message?: CapabilitySupportLevel;
  poll?: CapabilitySupportLevel;
  thread?: CapabilitySupportLevel;
  reply?: CapabilitySupportLevel;
  edit?: CapabilitySupportLevel;
  delete?: CapabilitySupportLevel;
  delete_for_me?: boolean;
  reaction?: CapabilitySupportLevel;
  reaction_count?: number;
  allowed_reactions?: string[];
  custom_emoji_reactions?: boolean;
  read_receipts?: boolean;
  typing_notifications?: boolean;
};

export interface RoomFeaturesOptions {
  /** bridge.mediaMaxBytes: the outbound download cap (and the transcode output cap). */
  mediaMaxBytes: number;
  /** Zalo's per-file upload limit for the account (zca-js sharefile.max_size_share_file_v3); null before login. */
  zaloMaxFileBytes?: number | null;
}

/**
 * Like mautrix bridges' capID(): a dated base, bumped by hand when the declared
 * semantics change. The thread type and a content hash are appended, so config-driven
 * changes (max_size) also produce a new id. Beeper caches features by id.
 */
export const ROOM_FEATURES_ID_BASE = "com.github.b1nhm1nh.zalo-beeper-bridge.capabilities.2026_12_22";

const { Rejected, Dropped, Partial, Full } = CapLevel;

/** The room features of a portal of this thread type. */
export function buildRoomFeatures(threadType: ZaloThreadType, opts: RoomFeaturesOptions): RoomFeatures {
  const zaloMax = opts.zaloMaxFileBytes;
  // Anything larger fails the download from Matrix (or Zalo's own upload check)
  const max_size = zaloMax && zaloMax > 0 ? Math.min(opts.mediaMaxBytes, zaloMax) : opts.mediaMaxBytes;

  const content: Omit<RoomFeatures, "id"> = {
    // Outbound sends the plain `body`: bold/italic/code/links/lists are not carried over
    // (absent = unsupported, the plain text is the fallback). Mentions become Zalo
    // mentions, but zca-js only sends them in groups; in a DM the "@Name" stays plain text.
    ...(threadType === "group" ? { formatting: { user_link: Full } } : {}),
    file: {
      // jpeg/png/webp/gif upload as Zalo photos (gif as an animated GIF); any other image
      // (HEIC, AVIF, BMP…) arrives as a downloadable file. The caption rides in the photo
      // (for a gif, zca-js posts it as its own text message just before).
      [CapMsg.Image]: {
        mime_types: { "image/jpeg": Full, "image/png": Full, "image/webp": Full, "image/gif": Full, "image/*": Partial },
        caption: Full,
        max_size,
      },
      // H.264/AAC MP4 plays inline; anything else is transcoded to it first (ffmpeg),
      // or sent as a file when that fails. The caption travels in the video message.
      [CapMsg.Video]: {
        mime_types: { "video/mp4": Full, "video/*": Partial },
        caption: Full,
        max_size,
      },
      // Zalo voice notes are AAC/M4A: those go as-is (or re-encoded), OGG/Opus and the
      // other common types are transcoded. No ffmpeg: sent as an audio file. No caption.
      [CapMsg.Voice]: {
        mime_types: {
          "audio/mp4": Full,
          "audio/x-m4a": Full,
          "audio/aac": Full,
          "audio/ogg": Partial,
          "audio/mpeg": Partial,
          "audio/webm": Partial,
          "audio/wav": Partial,
          "audio/*": Partial,
        },
        caption: Dropped,
        max_size,
      },
      // Non-voice audio has no Zalo player: it goes as a file; zca-js posts a caption as
      // a separate text message before it.
      [CapMsg.Audio]: {
        mime_types: { "audio/*": Partial },
        caption: Partial,
        max_size,
      },
      [CapMsg.File]: {
        mime_types: { "*/*": Full },
        caption: Partial,
        max_size,
      },
      // m.video + fi.mau.gif: an image/gif takes the photo path (native animated Zalo
      // GIF); an MP4 GIF goes out as a regular (non-looping) Zalo video.
      [CapMsg.Gif]: {
        mime_types: { "image/gif": Full, "video/mp4": Partial },
        caption: Partial,
        max_size,
      },
      // A sticker from Zalo goes back as the real Zalo sticker; any other is posted as its
      // image (gif stays animated). Animated WebP loses its animation: only the first
      // frame is sent, so WebP is partial. The sticker body is never sent as a caption.
      [CapMsg.Sticker]: {
        mime_types: { "image/png": Full, "image/jpeg": Full, "image/gif": Full, "image/webp": Partial },
        caption: Dropped,
        max_size,
      },
    },
    // Outbound replies with a "not supported" notice to m.location, and never
    // forwards poll events (zca-js createPoll is not wired up).
    location_message: Rejected,
    poll: Rejected,
    // Text replies carry the Zalo quote.
    reply: Full,
    // Zalo has no edit API: the corrected text is sent again as a new message.
    edit: Partial,
    // Redacting an own message recalls it on Zalo (others' messages cannot be recalled).
    delete: Full,
    // Zalo has a fixed reaction palette; emojiToZalo turns any other emoji into a heart,
    // so only the natively mapped ones are offered.
    reaction: Full,
    allowed_reactions: [...NATIVE_REACTION_EMOJI],
    read_receipts: true,
    // Typing mirroring is disabled in this bridge (index.ts): typing_notifications off.
  };
  return { id: roomFeaturesId(threadType, content), ...content };
}

function roomFeaturesId(threadType: ZaloThreadType, content: Omit<RoomFeatures, "id">): string {
  const hash = createHash("sha256").update(stableStringify(content)).digest("base64url").slice(0, 12);
  return `${ROOM_FEATURES_ID_BASE}+${threadType === "group" ? "group" : "dm"}+${hash}`;
}

/** JSON with object keys sorted, so the id depends on the content and not on key order. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * State keys the event is published under: the bridge-info key bridgev2 uses
 * (`<domain>/<appservice-id>`), plus the empty key, the same pair as our m.bridge
 * events (network-branding.ts), since Beeper Desktop reads the empty-key m.bridge.
 */
export function roomFeaturesStateKeys(bridgeStateKey: string): string[] {
  return bridgeStateKey ? [bridgeStateKey, ""] : [""];
}

/** createRoom initial_state entries for the room features. */
export function roomFeaturesInitialState(
  features: RoomFeatures,
  bridgeStateKey: string,
): Array<{ type: string; state_key: string; content: Record<string, unknown> }> {
  return roomFeaturesStateKeys(bridgeStateKey).map((state_key) => ({
    type: ROOM_FEATURES_EVENT_TYPE,
    state_key,
    content: features,
  }));
}
