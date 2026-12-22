// Room-aware media uploads for end-to-bridge encryption.
// In an encrypted room the event body is megolm-encrypted, but the bytes in the
// content repo are not: every upload into such a room must be an encrypted
// attachment (attachments.ts), and the event must reference it with `file` /
// `info.thumbnail_file` instead of `url` / `info.thumbnail_url`. This is what
// mautrix-go bridges do (bridgev2/matrix/intent.go ASIntent.UploadMedia).
//
// Pure node:crypto like attachments.ts: media code can use it without loading the
// native Rust binding. The room check itself is injected (BridgeCrypto.isRoomEncrypted).
import { encryptAttachment, ENCRYPTED_UPLOAD_MIMETYPE, toEncryptedFile, type EncryptedFile } from "./attachments.ts";
import type { RoomClient } from "./outgoing.ts";

/**
 * True when uploads to `roomId` must be encrypted attachments. Pass the SENDING
 * intent's client: it is certainly a member. Throws when the room's encryption
 * state can't be read, so callers fail closed instead of guessing "plaintext".
 */
export type RoomEncryptionCheck = (client: RoomClient, roomId: string) => Promise<boolean>;

/** An uploaded file: a plain mxc URI, or an EncryptedFile (mxc + key) for encrypted rooms. */
export type UploadedMedia = { url: string; file?: undefined } | { file: EncryptedFile; url?: undefined };

/** The upload surface of a matrix-appservice-bridge Intent. */
export interface MediaUploader {
  uploadContent(content: Buffer, opts?: { type?: string; name?: string }): Promise<string>;
}

/** No check configured (E2EE disabled) means plaintext uploads, as before. */
export async function mustEncryptMedia(check: RoomEncryptionCheck | undefined, client: unknown, roomId: string): Promise<boolean> {
  if (!check) return false;
  return check(client as RoomClient, roomId);
}

/**
 * Upload `data` for a room. When `encrypted`, only AES-256-CTR ciphertext reaches
 * the media repo, as application/octet-stream and WITHOUT a file name: the real
 * mimetype and name travel inside the encrypted event, like mautrix and Element do.
 */
export async function uploadRoomMedia(uploader: MediaUploader, data: Buffer, opts: { type: string; name?: string }, encrypted: boolean): Promise<UploadedMedia> {
  if (!encrypted) return { url: await uploader.uploadContent(data, opts) };
  const { ciphertext, info } = encryptAttachment(data);
  const mxc = await uploader.uploadContent(ciphertext, { type: ENCRYPTED_UPLOAD_MIMETYPE });
  return { file: toEncryptedFile(info, mxc) };
}

/** Top-level media reference for the event: `url` or `file`. */
export function mediaRef(media: UploadedMedia): { url: string } | { file: EncryptedFile } {
  return media.file ? { file: media.file } : { url: media.url };
}

/** Thumbnail reference for the event's `info`: `thumbnail_url` or `thumbnail_file`. */
export function thumbnailRef(media: UploadedMedia): { thumbnail_url: string } | { thumbnail_file: EncryptedFile } {
  return media.file ? { thumbnail_file: media.file } : { thumbnail_url: media.url };
}

function isMxc(value: unknown): boolean {
  return typeof value === "string" && value.startsWith("mxc://");
}

function plaintextRefIn(content: Record<string, unknown>, prefix: string): string | null {
  if (isMxc(content.url)) return `${prefix}url`;
  const info = content.info;
  if (info && typeof info === "object" && isMxc((info as Record<string, unknown>).thumbnail_url)) return `${prefix}info.thumbnail_url`;
  return null;
}

/**
 * Field that references media in PLAINTEXT (`url`, `info.thumbnail_url`, also inside
 * `m.new_content`), or null. In an encrypted room such a reference means the bytes
 * were uploaded unencrypted, so the encryptor refuses the send (fail closed).
 */
export function plaintextMediaField(content: Record<string, unknown>): string | null {
  const top = plaintextRefIn(content, "");
  if (top) return top;
  const replacement = content["m.new_content"];
  return replacement && typeof replacement === "object" ? plaintextRefIn(replacement as Record<string, unknown>, "m.new_content.") : null;
}
