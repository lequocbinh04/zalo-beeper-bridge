// The MatrixClient.sendEvent wrapper: every intent's send path is routed through
// the encryptor; plaintext rooms and existing call sites behave exactly as before.
import { describe, expect, it, vi } from "vitest";
import { installSendEncryption, type OutgoingEncryptor } from "../outgoing.ts";

// Mirrors matrix-bot-sdk: sendMessage → sendEvent → sendRawEvent (PUT /send).
class FakeClient {
  readonly userId: string;
  readonly sent: Array<{ roomId: string; type: string; content: unknown }> = [];
  constructor(userId: string) {
    this.userId = userId;
  }
  async doRequest(): Promise<unknown> {
    return {};
  }
  async sendMessage(roomId: string, content: unknown): Promise<string> {
    return this.sendEvent(roomId, "m.room.message", content);
  }
  async sendEvent(roomId: string, eventType: string, content: unknown): Promise<string> {
    return this.sendRawEvent(roomId, eventType, content);
  }
  async sendRawEvent(roomId: string, eventType: string, content: unknown): Promise<string> {
    this.sent.push({ roomId, type: eventType, content });
    return `$${this.sent.length}`;
  }
}

function encryptor(encryptedRooms: Set<string>): OutgoingEncryptor & { encryptForSend: ReturnType<typeof vi.fn> } {
  return {
    encryptForSend: vi.fn(async (_client, roomId: string, eventType: string, content: Record<string, unknown>) =>
      encryptedRooms.has(roomId) ? { algorithm: "m.megolm.v1.aes-sha2", ciphertext: `enc(${eventType}:${JSON.stringify(content)})` } : null,
    ),
  };
}

describe("installSendEncryption", () => {
  it("sends m.room.encrypted from the calling intent in encrypted rooms", async () => {
    const enc = encryptor(new Set(["!enc:x"]));
    const uninstall = installSendEncryption(FakeClient.prototype, enc);
    try {
      const ghost = new FakeClient("@sh-zalo_1:x");
      await ghost.sendMessage("!enc:x", { msgtype: "m.text", body: "hi" });
      expect(ghost.sent).toEqual([{ roomId: "!enc:x", type: "m.room.encrypted", content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: 'enc(m.room.message:{"msgtype":"m.text","body":"hi"})' } }]);
      expect(enc.encryptForSend.mock.calls[0]?.[0]).toBe(ghost); // the sender's own client does the room lookups
    } finally {
      uninstall();
    }
  });

  it("passes plaintext rooms straight through to the original sendEvent", async () => {
    const uninstall = installSendEncryption(FakeClient.prototype, encryptor(new Set()));
    try {
      const bot = new FakeClient("@bot:x");
      expect(await bot.sendEvent("!plain:x", "m.sticker", { url: "mxc://a" })).toBe("$1");
      expect(bot.sent).toEqual([{ roomId: "!plain:x", type: "m.sticker", content: { url: "mxc://a" } }]);
    } finally {
      uninstall();
    }
  });

  it("fails the send instead of leaking plaintext when encryption fails", async () => {
    const failing: OutgoingEncryptor = { encryptForSend: async () => Promise.reject(new Error("state lookup failed")) };
    const uninstall = installSendEncryption(FakeClient.prototype, failing);
    try {
      const ghost = new FakeClient("@g:x");
      await expect(ghost.sendMessage("!enc:x", { body: "secret" })).rejects.toThrow("state lookup failed");
      expect(ghost.sent).toEqual([]);
    } finally {
      uninstall();
    }
  });

  it("does not stack wrappers when installed twice, and uninstalls cleanly", async () => {
    const original = FakeClient.prototype.sendEvent;
    const first = encryptor(new Set(["!enc:x"]));
    const second = encryptor(new Set(["!enc:x"]));
    installSendEncryption(FakeClient.prototype, first);
    const uninstall = installSendEncryption(FakeClient.prototype, second);
    await new FakeClient("@g:x").sendMessage("!enc:x", { body: "x" });
    expect(first.encryptForSend).not.toHaveBeenCalled();
    expect(second.encryptForSend).toHaveBeenCalledTimes(1);
    uninstall();
    expect(FakeClient.prototype.sendEvent).toBe(original);
  });
});
