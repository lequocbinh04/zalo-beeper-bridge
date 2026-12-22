// Encrypted attachments: known AES-256-CTR vectors (NIST SP 800-38A), the spec's
// JWK/EncryptedFile shape, integrity checks, and two-way interop with the
// matrix-rust-sdk implementation (Attachment in @matrix-org/matrix-sdk-crypto-nodejs).
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptAttachment, encryptAttachment, mediaSource, toEncryptedFile, withEncryptedFile } from "../attachments.ts";

type Lib = typeof import("@matrix-org/matrix-sdk-crypto-nodejs");
let lib: Lib | null = null;
try {
  lib = await import("@matrix-org/matrix-sdk-crypto-nodejs");
} catch {
  lib = null;
}

const hex = (s: string) => Buffer.from(s, "hex");

describe("encryptAttachment / decryptAttachment", () => {
  it("matches NIST SP 800-38A F.5.5 (CTR-AES256.Encrypt)", () => {
    const key = hex("603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4");
    const iv = hex("f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff");
    const plaintext = hex(
      "6bc1bee22e409f96e93d7e117393172a" + "ae2d8a571e03ac9c9eb76fac45af8e51" + "30c81c46a35ce411e5fbc1191a0a52ef" + "f69f2445df4f9b17ad2b417be66c3710",
    );
    const { ciphertext, info } = encryptAttachment(plaintext, { key, iv });
    expect(ciphertext.toString("hex")).toBe(
      "601ec313775789a5b7a7f504bbf3d228" + "f443e3ca4d62b59aca84e990cacaf5c5" + "2b0930daa23de94ce87017ba2d84988d" + "dfc9c58db67aada613c2dd08457941a6",
    );
    expect(Buffer.from(info.key.k, "base64url").equals(key)).toBe(true);
    expect(Buffer.from(info.iv, "base64").equals(iv)).toBe(true);
    expect(decryptAttachment(ciphertext, info).equals(plaintext)).toBe(true);
  });

  it("produces the spec's EncryptedFile shape (v2, oct/A256CTR JWK, unpadded base64)", () => {
    const { ciphertext, info } = encryptAttachment(Buffer.alloc(0), { key: Buffer.alloc(32), iv: Buffer.alloc(16) });
    expect(ciphertext.length).toBe(0);
    expect(info).toEqual({
      key: { kty: "oct", key_ops: ["encrypt", "decrypt"], alg: "A256CTR", k: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", ext: true },
      iv: "AAAAAAAAAAAAAAAAAAAAAA",
      // SHA-256 of the empty string, unpadded base64
      hashes: { sha256: "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU" },
      v: "v2",
    });
  });

  it("hashes the ciphertext and zeroes the 64-bit counter half of a random IV", () => {
    const plaintext = crypto.randomBytes(5000);
    const { ciphertext, info } = encryptAttachment(plaintext);
    expect(ciphertext.equals(plaintext)).toBe(false);
    expect(info.hashes.sha256).toBe(crypto.createHash("sha256").update(ciphertext).digest("base64").replace(/=+$/, ""));
    const iv = Buffer.from(info.iv, "base64");
    expect(iv.subarray(8).equals(Buffer.alloc(8))).toBe(true);
    expect(info.iv).not.toContain("=");
    expect(info.key.k).not.toMatch(/[=+/]/);
    expect(decryptAttachment(ciphertext, info).equals(plaintext)).toBe(true);
  });

  it("rejects tampered ciphertext before decrypting", () => {
    const { ciphertext, info } = encryptAttachment(Buffer.from("hello"));
    ciphertext[0] = (ciphertext[0] ?? 0) ^ 1;
    expect(() => decryptAttachment(ciphertext, info)).toThrow(/hash mismatch/);
  });

  it("rejects unsupported keys and versions", () => {
    const { ciphertext, info } = encryptAttachment(Buffer.from("hello"));
    expect(() => decryptAttachment(ciphertext, { ...info, v: "v3" })).toThrow(/version/);
    expect(() => decryptAttachment(ciphertext, { ...info, key: { ...info.key, alg: "A128CTR" as "A256CTR" } })).toThrow(/A256CTR/);
    expect(() => decryptAttachment(ciphertext, { ...info, hashes: {} as { sha256: string } })).toThrow(/sha256/);
  });
});

describe.skipIf(!lib)("interop with matrix-rust-sdk attachments", () => {
  it("decrypts what the Rust SDK encrypted", () => {
    const plaintext = crypto.randomBytes(3000);
    const encrypted = (lib as Lib).Attachment.encrypt(plaintext);
    const info = JSON.parse(encrypted.mediaEncryptionInfo ?? "{}");
    expect(decryptAttachment(Buffer.from(encrypted.encryptedData), info).equals(plaintext)).toBe(true);
  });

  it("produces output the Rust SDK decrypts", () => {
    const plaintext = crypto.randomBytes(3000);
    const { ciphertext, info } = encryptAttachment(plaintext);
    const theirs = new (lib as Lib).EncryptedAttachment(ciphertext, JSON.stringify(info));
    expect(Buffer.from((lib as Lib).Attachment.decrypt(theirs)).equals(plaintext)).toBe(true);
  });
});

describe("event content helpers", () => {
  const { info } = encryptAttachment(Buffer.from("img"), { key: Buffer.alloc(32, 1), iv: Buffer.alloc(16) });
  const file = toEncryptedFile(info, "mxc://beeper.local/abc");

  it("swaps url for file (and thumbnail_url for thumbnail_file)", () => {
    const thumb = toEncryptedFile(info, "mxc://beeper.local/thumb");
    const out = withEncryptedFile(
      { msgtype: "m.image", body: "a.jpg", url: "mxc://plain", info: { mimetype: "image/jpeg", thumbnail_url: "mxc://t" } },
      file,
      thumb,
    );
    expect(out).toEqual({ msgtype: "m.image", body: "a.jpg", file, info: { mimetype: "image/jpeg", thumbnail_file: thumb } });
  });

  it("finds the download source of plain and encrypted media", () => {
    expect(mediaSource({ url: "mxc://plain" })).toEqual({ mxc: "mxc://plain" });
    expect(mediaSource({ file })).toEqual({ mxc: "mxc://beeper.local/abc", file });
    expect(mediaSource({ body: "text" })).toBeNull();
  });
});
