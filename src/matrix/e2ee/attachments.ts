// Matrix encrypted attachments (spec: client-server API, "Sending encrypted attachments").
// In an encrypted room the event body is megolm-encrypted, but media uploaded to
// the content repo is NOT — the homeserver would still see every photo/file. Clients
// therefore encrypt the bytes themselves with AES-256-CTR, upload the ciphertext as
// application/octet-stream, and put the key/IV/hash into the (encrypted) event as an
// `EncryptedFile` object under `file` (or `info.thumbnail_file`) instead of `url`.
//
// Pure node:crypto on purpose: media code can use it without loading the native
// Rust crypto binding, and tests can cross-check it against that binding.
import crypto from "node:crypto";

/** JSON Web Key for the AES key, exactly as the spec constrains it. */
export interface AttachmentJwk {
  kty: "oct";
  key_ops: string[];
  alg: "A256CTR";
  /** 256-bit key, unpadded base64url */
  k: string;
  ext: true;
}

/** `EncryptedFile` minus `url` (the mxc URI only exists after the upload). */
export interface EncryptedFileInfo {
  key: AttachmentJwk;
  /** 128-bit counter block, unpadded base64 */
  iv: string;
  /** algorithm → unpadded base64 hash of the CIPHERTEXT */
  hashes: { sha256: string } & Record<string, string>;
  v: string;
}

export interface EncryptedFile extends EncryptedFileInfo {
  url: string;
}

export interface EncryptedAttachment {
  /** Upload THIS (as application/octet-stream), never the plaintext. */
  ciphertext: Buffer;
  info: EncryptedFileInfo;
}

const KEY_BYTES = 32;
const IV_BYTES = 16;
/** Upload mimetype for ciphertext: the real type travels inside the encrypted event. */
export const ENCRYPTED_UPLOAD_MIMETYPE = "application/octet-stream";

function unpaddedBase64(buf: Buffer): string {
  return buf.toString("base64").replace(/=+$/, "");
}

/**
 * Encrypt attachment bytes (v2 format). Only the top 64 bits of the IV are random:
 * the low 64 bits are the block counter and start at zero, so implementations that
 * use a 64-bit counter (some mobile clients) can never wrap into the random half.
 * `key`/`iv` are injectable for deterministic tests only.
 */
export function encryptAttachment(plaintext: Uint8Array, opts: { key?: Buffer; iv?: Buffer } = {}): EncryptedAttachment {
  const key = opts.key ?? crypto.randomBytes(KEY_BYTES);
  let iv = opts.iv;
  if (!iv) {
    iv = Buffer.alloc(IV_BYTES);
    crypto.randomFillSync(iv, 0, 8);
  }
  if (key.length !== KEY_BYTES) throw new Error(`attachment key must be ${KEY_BYTES} bytes`);
  if (iv.length !== IV_BYTES) throw new Error(`attachment IV must be ${IV_BYTES} bytes`);
  const cipher = crypto.createCipheriv("aes-256-ctr", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    ciphertext,
    info: {
      key: { kty: "oct", key_ops: ["encrypt", "decrypt"], alg: "A256CTR", k: key.toString("base64url"), ext: true },
      iv: unpaddedBase64(iv),
      hashes: { sha256: unpaddedBase64(crypto.createHash("sha256").update(ciphertext).digest()) },
      v: "v2",
    },
  };
}

/**
 * Decrypt downloaded ciphertext. The SHA-256 is checked BEFORE decrypting: AES-CTR
 * is malleable, so the hash (which travelled inside the megolm-encrypted event) is
 * the only integrity protection the bytes from the media repo have.
 */
export function decryptAttachment(ciphertext: Uint8Array, file: Pick<EncryptedFileInfo, "key" | "iv" | "hashes" | "v">): Buffer {
  // v1 (legacy) used the full 128-bit block as counter; node's CTR mode does the
  // same and v2 IVs have a zero low half, so one code path decrypts both.
  if (file.v !== undefined && file.v !== "v1" && file.v !== "v2") throw new Error(`unsupported encrypted attachment version ${String(file.v)}`);
  if (file.key?.alg !== "A256CTR" || file.key?.kty !== "oct") throw new Error("unsupported attachment key (need oct/A256CTR)");
  if (Array.isArray(file.key.key_ops) && !file.key.key_ops.includes("decrypt")) throw new Error("attachment key does not allow decrypt");
  const expectedHash = file.hashes?.sha256;
  if (typeof expectedHash !== "string") throw new Error("encrypted attachment has no sha256 hash");
  const key = Buffer.from(file.key.k, "base64url");
  const iv = Buffer.from(file.iv, "base64");
  if (key.length !== KEY_BYTES) throw new Error("attachment key is not 256 bits");
  if (iv.length !== IV_BYTES) throw new Error("attachment IV is not 128 bits");
  const actual = crypto.createHash("sha256").update(ciphertext).digest();
  const expected = Buffer.from(expectedHash, "base64");
  if (expected.length !== actual.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new Error("encrypted attachment hash mismatch (corrupted or tampered download)");
  }
  const decipher = crypto.createDecipheriv("aes-256-ctr", key, iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** Pair the encryption info with the mxc URI the ciphertext was uploaded to. */
export function toEncryptedFile(info: EncryptedFileInfo, mxcUrl: string): EncryptedFile {
  return { url: mxcUrl, ...info };
}

/**
 * Turn plaintext media content into its encrypted-room form: `url` is replaced by
 * `file` (and `info.thumbnail_url` by `info.thumbnail_file`). Everything else
 * (msgtype, body, info.mimetype/size/w/h…) is kept: it is protected by megolm.
 */
export function withEncryptedFile<T extends Record<string, unknown>>(
  content: T,
  file: EncryptedFile,
  thumbnail?: EncryptedFile,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...content, file };
  delete out.url;
  if (thumbnail) {
    const info: Record<string, unknown> = { ...((content.info as Record<string, unknown> | undefined) ?? {}), thumbnail_file: thumbnail };
    delete info.thumbnail_url;
    out.info = info;
  }
  return out;
}

/**
 * Where to download an incoming media event from: plain `url`, or `file.url` plus
 * the EncryptedFile needed to decrypt it. Null when the content carries neither.
 */
export function mediaSource(content: Record<string, unknown>): { mxc: string; file?: EncryptedFile } | null {
  const file = content.file as Partial<EncryptedFile> | undefined;
  if (file && typeof file === "object" && typeof file.url === "string") return { mxc: file.url, file: file as EncryptedFile };
  if (typeof content.url === "string") return { mxc: content.url };
  return null;
}
