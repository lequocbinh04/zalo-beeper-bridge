// The single choke point for outgoing encryption.
// Every intent (bot, ghosts, double-puppeted owner) is a matrix-appservice-bridge
// Intent wrapping a matrix-bot-sdk MatrixClient, and every message path —
// intent.sendMessage / sendText / sendEvent, client.sendMessage / sendNotice / reply* —
// ends in MatrixClient.prototype.sendEvent (state events, redactions and receipts use
// other endpoints and stay cleartext, as the spec requires). Wrapping that one method
// encrypts for all intents without touching any existing call site.
// Raw-HTTP sends bypass it and must encrypt themselves via encryptForSend: today that
// is matrix/historical-send.ts (batch_send and ?ts= sends).
//
// The bot's single crypto device does the encrypting and the *calling* intent sends
// the resulting m.room.encrypted event — exactly what mautrix-go bridges do
// (bridgev2/matrix/intent.go: Crypto.Encrypt, then send as the ghost).

/** What the encryptor needs from the sending client (a matrix-bot-sdk MatrixClient). */
export interface RoomClient {
  doRequest(method: string, endpoint: string, qs?: Record<string, unknown> | null, body?: unknown): Promise<unknown>;
}

export interface OutgoingEncryptor {
  /** Encrypted `m.room.encrypted` content, or null to send the event as-is. */
  encryptForSend(client: RoomClient, roomId: string, eventType: string, content: Record<string, unknown>): Promise<Record<string, unknown> | null>;
}

type SendFn = (this: SendableClient, roomId: string, eventType: string, content: unknown) => Promise<string>;

interface SendableClient extends RoomClient {
  sendRawEvent(roomId: string, eventType: string, content: unknown): Promise<string>;
}

const ORIGINAL = Symbol.for("zalo-bridge.e2ee.originalSendEvent");

/**
 * Wrap `proto.sendEvent` (pass MatrixClient.prototype). Returns an uninstaller.
 * Installing twice replaces the encryptor instead of stacking wrappers.
 */
export function installSendEncryption(proto: object, encryptor: OutgoingEncryptor): () => void {
  const target = proto as { sendEvent: SendFn & { [ORIGINAL]?: SendFn } };
  const original = target.sendEvent[ORIGINAL] ?? target.sendEvent;
  const wrapped: SendFn & { [ORIGINAL]?: SendFn } = async function encryptingSendEvent(this: SendableClient, roomId, eventType, content) {
    const plain = (content ?? {}) as Record<string, unknown>;
    // Throws (send fails) when the room's encryption state can't be determined:
    // falling back to plaintext could leak a message into an encrypted room.
    const encrypted = await encryptor.encryptForSend(this, roomId, eventType, plain);
    if (!encrypted) return original.call(this, roomId, eventType, content);
    return this.sendRawEvent(roomId, "m.room.encrypted", encrypted);
  };
  wrapped[ORIGINAL] = original;
  target.sendEvent = wrapped;
  return () => {
    if (target.sendEvent === wrapped) target.sendEvent = original;
  };
}
