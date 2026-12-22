// Zalo send errors callers must tell apart. Kept free of zca-js imports so the
// bridge layer can `instanceof` them without loading the Zalo client.

/**
 * zca-js keeps a timed-out upload's file_done callback for this long
 * (context.js CallbacksMap: 5 minutes) — a send we gave up on can still be
 * posted by zca-js until then.
 */
export const ZCA_UPLOAD_CALLBACK_TTL_MS = 5 * 60_000;

/**
 * An upload outlived ZaloClient's timeout. The timeout only stops US waiting:
 * zca-js cannot be cancelled, and sendMessage still posts the attachment if
 * Zalo's file_done event arrives late. So the message MAY STILL ARRIVE — callers
 * must neither report a definite failure nor disarm its echo suppression.
 */
export class ZaloUploadTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZaloUploadTimeoutError";
  }
}
