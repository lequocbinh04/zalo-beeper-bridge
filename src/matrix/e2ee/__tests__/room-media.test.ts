// Room-aware uploads: plain in unencrypted rooms, encrypted attachments (ciphertext,
// octet-stream, no file name) in encrypted ones; plus the plaintext-reference detector
// the encryptor uses to fail closed.
import { describe, expect, it, vi } from "vitest";
import { decryptAttachment } from "../attachments.ts";
import { mediaRef, mustEncryptMedia, plaintextMediaField, thumbnailRef, uploadRoomMedia } from "../room-media.ts";

function uploader() {
  return { uploadContent: vi.fn(async (_data: Buffer, _opts?: { type?: string; name?: string }) => "mxc://hs/abc") };
}

describe("uploadRoomMedia", () => {
  it("uploads plaintext with its real type and name when the room is not encrypted", async () => {
    const up = uploader();
    const media = await uploadRoomMedia(up, Buffer.from("bytes"), { type: "image/png", name: "a.png" }, false);
    expect(up.uploadContent).toHaveBeenCalledWith(Buffer.from("bytes"), { type: "image/png", name: "a.png" });
    expect(media).toEqual({ url: "mxc://hs/abc" });
    expect(mediaRef(media)).toEqual({ url: "mxc://hs/abc" });
    expect(thumbnailRef(media)).toEqual({ thumbnail_url: "mxc://hs/abc" });
  });

  it("uploads only ciphertext, as application/octet-stream without a name, when it is", async () => {
    const up = uploader();
    const plain = Buffer.from("secret bytes");
    const media = await uploadRoomMedia(up, plain, { type: "application/pdf", name: "lương.pdf" }, true);
    const [sent, opts] = up.uploadContent.mock.calls[0]!;
    expect(opts).toEqual({ type: "application/octet-stream" });
    expect(sent.equals(plain)).toBe(false);
    expect(media.url).toBeUndefined();
    expect(media.file?.url).toBe("mxc://hs/abc");
    expect(decryptAttachment(sent, media.file!).equals(plain)).toBe(true);
    expect(mediaRef(media)).toEqual({ file: media.file });
    expect(thumbnailRef(media)).toEqual({ thumbnail_file: media.file });
  });
});

describe("mustEncryptMedia", () => {
  it("is false without a check (E2EE disabled), and asks the check otherwise", async () => {
    expect(await mustEncryptMedia(undefined, {}, "!r")).toBe(false);
    const client = { doRequest: vi.fn() };
    const check = vi.fn(async () => true);
    expect(await mustEncryptMedia(check, client, "!r")).toBe(true);
    expect(check).toHaveBeenCalledWith(client, "!r");
  });

  it("propagates a failing check (callers fail closed)", async () => {
    await expect(mustEncryptMedia(async () => Promise.reject(new Error("unknown state")), {}, "!r")).rejects.toThrow("unknown state");
  });
});

describe("plaintextMediaField", () => {
  it("finds plaintext mxc references", () => {
    expect(plaintextMediaField({ msgtype: "m.image", url: "mxc://hs/a" })).toBe("url");
    expect(plaintextMediaField({ file: { url: "mxc://hs/a" }, info: { thumbnail_url: "mxc://hs/t" } })).toBe("info.thumbnail_url");
    expect(plaintextMediaField({ "m.new_content": { url: "mxc://hs/a" } })).toBe("m.new_content.url");
  });

  it("accepts encrypted references and non-media content", () => {
    expect(plaintextMediaField({ msgtype: "m.image", file: { url: "mxc://hs/a" }, info: { thumbnail_file: { url: "mxc://hs/t" } } })).toBeNull();
    expect(plaintextMediaField({ msgtype: "m.text", body: "see mxc://hs/a" })).toBeNull();
    expect(plaintextMediaField({ msgtype: "m.text", body: "x", url: "https://zalo.me" })).toBeNull();
  });
});
