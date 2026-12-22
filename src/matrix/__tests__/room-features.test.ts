// com.beeper.room_features content: the declared levels must match what the outbound
// pipeline really does, and the id must change whenever the content does.
import { describe, expect, it } from "vitest";
import { Reactions } from "zca-js";
import {
  buildRoomFeatures,
  CapLevel,
  CapMsg,
  ROOM_FEATURES_EVENT_TYPE,
  ROOM_FEATURES_ID_BASE,
  roomFeaturesInitialState,
  roomFeaturesStateKeys,
  type CapabilitySupportLevel,
  type FileFeatures,
} from "../room-features.ts";
import { buildFilename, zaloPhotoFilename } from "../../bridge/outbound-handler.ts";
import { emojiToZalo, NATIVE_REACTION_EMOJI } from "../../zalo/reaction-map.ts";

const MAX = 10 * 1024 * 1024;
const { Rejected, Dropped, Partial, Full } = CapLevel;

/** Port of mautrix-go FileFeatures.GetMimeSupport: exact, then without params, then type/*, then *\/*. */
function mimeSupport(feat: FileFeatures | undefined, mime: string): CapabilitySupportLevel {
  if (!feat) return Rejected;
  const types = feat.mime_types;
  if (mime in types) return types[mime]!;
  const plain = mime.split(";")[0]!.trim();
  if (plain in types) return types[plain]!;
  const general = `${plain.slice(0, plain.indexOf("/"))}/*`;
  if (general in types) return types[general]!;
  return types["*/*"] ?? Rejected;
}

describe("buildRoomFeatures", () => {
  const group = buildRoomFeatures("group", { mediaMaxBytes: MAX });
  const dm = buildRoomFeatures("user", { mediaMaxBytes: MAX });

  it("uses the mautrix-go CapabilitySupportLevel values", () => {
    expect(CapLevel).toEqual({ Rejected: -2, Dropped: -1, Unsupported: 0, Partial: 1, Full: 2 });
    expect(ROOM_FEATURES_EVENT_TYPE).toBe("com.beeper.room_features");
  });

  it("declares every mautrix capability msgtype, stickers included", () => {
    expect(Object.keys(group.file ?? {}).sort()).toEqual(
      ["fi.mau.gif", "m.audio", "m.file", "m.image", "m.sticker", "m.video", "org.matrix.msc3245.voice"].sort(),
    );
    expect(Object.values(CapMsg).sort()).toEqual(Object.keys(group.file ?? {}).sort());
  });

  it("declares message actions as the outbound handler implements them", () => {
    for (const f of [group, dm]) {
      expect(f.reply).toBe(Full);
      expect(f.edit).toBe(Partial); // re-sent as a new message
      expect(f.delete).toBe(Full); // recall of own messages
      expect(f.reaction).toBe(Full);
      expect(f.location_message).toBe(Rejected);
      expect(f.poll).toBe(Rejected);
      expect(f.read_receipts).toBe(true);
      expect(f).not.toHaveProperty("typing_notifications"); // typing mirroring is disabled
      expect(f).not.toHaveProperty("thread");
      expect(f).not.toHaveProperty("max_text_length");
    }
  });

  it("offers mentions only in groups (zca-js drops them in DMs), and no other formatting", () => {
    expect(group.formatting).toEqual({ user_link: Full });
    expect(dm).not.toHaveProperty("formatting");
  });

  it("allows exactly the emoji with a native Zalo reaction", () => {
    expect(group.allowed_reactions).toEqual([...NATIVE_REACTION_EMOJI]);
    expect(group.allowed_reactions).toContain("❤️");
    expect(group.allowed_reactions).not.toContain("❤"); // unqualified alias, listed once
    for (const emoji of group.allowed_reactions ?? []) {
      // Anything unmapped degrades to HEART; only ❤️ may legitimately map there
      if (emoji !== "❤️") expect(emojiToZalo(emoji), emoji).not.toBe(Reactions.HEART);
    }
    expect(group.allowed_reactions).toHaveLength(12);
  });

  it("marks as fully supported only the images zca-js posts as Zalo photos", () => {
    const image = group.file?.[CapMsg.Image];
    for (const [mime, level] of Object.entries(image?.mime_types ?? {})) {
      if (mime.includes("*")) continue;
      expect(zaloPhotoFilename(buildFilename("m.image", undefined, mime)), mime).not.toBeNull();
      expect(level).toBe(Full);
    }
    // HEIC goes out as a file: partial, not rejected
    expect(zaloPhotoFilename(buildFilename("m.image", undefined, "image/heic"))).toBeNull();
    expect(mimeSupport(image, "image/heic")).toBe(Partial);
    expect(image?.caption).toBe(Full);
  });

  it("declares stickers: png/jpeg/gif full, WebP partial (animated WebP loses its animation)", () => {
    const sticker = group.file?.[CapMsg.Sticker];
    expect(sticker?.mime_types).toEqual({ "image/png": Full, "image/jpeg": Full, "image/gif": Full, "image/webp": Partial });
    expect(sticker?.caption).toBe(Dropped);
    for (const mime of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
      expect(zaloPhotoFilename(buildFilename("m.sticker", undefined, mime)), mime).not.toBeNull();
    }
  });

  it("resolves the other media types like mautrix-go would", () => {
    const f = group.file ?? {};
    expect(mimeSupport(f[CapMsg.Video], "video/mp4")).toBe(Full);
    expect(mimeSupport(f[CapMsg.Video], "video/quicktime")).toBe(Partial); // transcoded
    expect(f[CapMsg.Video]?.caption).toBe(Full);

    expect(mimeSupport(f[CapMsg.Voice], "audio/ogg; codecs=opus")).toBe(Partial); // → AAC/M4A
    expect(mimeSupport(f[CapMsg.Voice], "audio/mp4")).toBe(Full);
    expect(mimeSupport(f[CapMsg.Voice], "audio/flac")).toBe(Partial);
    expect(f[CapMsg.Voice]?.caption).toBe(Dropped);

    expect(mimeSupport(f[CapMsg.Audio], "audio/mpeg")).toBe(Partial); // sent as a file
    expect(f[CapMsg.Audio]?.caption).toBe(Partial);

    expect(mimeSupport(f[CapMsg.File], "application/x-anything")).toBe(Full);
    expect(f[CapMsg.File]?.caption).toBe(Partial); // posted as its own text message

    expect(mimeSupport(f[CapMsg.Gif], "image/gif")).toBe(Full);
    expect(mimeSupport(f[CapMsg.Gif], "video/mp4")).toBe(Partial);
    expect(mimeSupport(f[CapMsg.Gif], "video/webm")).toBe(Rejected);
  });

  it("sets max_size from bridge.mediaMaxBytes, lowered by Zalo's upload limit when known", () => {
    const sizes = (features: ReturnType<typeof buildRoomFeatures>) => Object.values(features.file ?? {}).map((f) => f.max_size);
    expect(new Set(sizes(group))).toEqual(new Set([MAX]));
    expect(new Set(sizes(buildRoomFeatures("group", { mediaMaxBytes: MAX, zaloMaxFileBytes: 1024 * 1024 * 1024 })))).toEqual(new Set([MAX]));
    expect(new Set(sizes(buildRoomFeatures("group", { mediaMaxBytes: MAX, zaloMaxFileBytes: 5 * 1024 * 1024 })))).toEqual(new Set([5 * 1024 * 1024]));
    expect(new Set(sizes(buildRoomFeatures("group", { mediaMaxBytes: MAX, zaloMaxFileBytes: null })))).toEqual(new Set([MAX]));
  });

  it("gives a stable id per thread type that changes with the content", () => {
    expect(group.id.startsWith(`${ROOM_FEATURES_ID_BASE}+group+`)).toBe(true);
    expect(dm.id.startsWith(`${ROOM_FEATURES_ID_BASE}+dm+`)).toBe(true);
    expect(buildRoomFeatures("group", { mediaMaxBytes: MAX }).id).toBe(group.id);
    expect(buildRoomFeatures("group", { mediaMaxBytes: MAX * 2 }).id).not.toBe(group.id);
  });

  it("serializes with mautrix-go's JSON field names and no empty values", () => {
    const json = JSON.parse(JSON.stringify(group)) as Record<string, unknown>;
    expect(json).toEqual(group);
    expect(Object.keys(json)).toEqual(
      expect.arrayContaining(["id", "file", "location_message", "poll", "reply", "edit", "delete", "reaction", "allowed_reactions", "read_receipts"]),
    );
    expect((json.file as Record<string, Record<string, unknown>>)["m.sticker"]).toHaveProperty("mime_types");
  });
});

describe("room features state keys", () => {
  it("publishes under the bridge-info state key and the empty key", () => {
    expect(roomFeaturesStateKeys("beeper.local/sh-zalo")).toEqual(["beeper.local/sh-zalo", ""]);
    expect(roomFeaturesStateKeys("")).toEqual([""]);
    const features = buildRoomFeatures("user", { mediaMaxBytes: MAX });
    expect(roomFeaturesInitialState(features, "beeper.local/sh-zalo")).toEqual([
      { type: "com.beeper.room_features", state_key: "beeper.local/sh-zalo", content: features },
      { type: "com.beeper.room_features", state_key: "", content: features },
    ]);
  });
});
