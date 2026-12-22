// Matrix appservice wiring: Bridge instance + event routing.
// bbctl proxy holds the websocket to Beeper and forwards to our local HTTP port.
import { AppService } from "matrix-appservice";
import type { Bridge, EphemeralEvent, Request, WeakEvent } from "matrix-appservice-bridge";
import type { BridgeConfig } from "../config.ts";

// matrix-appservice only parses ephemeral EDUs from the UNSTABLE MSC2409 key
// (`de.sorunome.msc2409.ephemeral`), but Beeper/hungryserv sends them under the
// STABLE `ephemeral` key — so read receipts and typing were silently dropped.
// Patch the transaction handler (before any AppService is constructed) to mirror
// the stable key onto the unstable one the library reads.
type TxnBody = Record<string, unknown> & {
  events?: WeakEvent[];
  ephemeral?: unknown;
  "de.sorunome.msc2409.ephemeral"?: EphemeralEvent[];
};
const appServiceProto = AppService.prototype as unknown as {
  onTransaction: (this: PatchedAppService, req: TxnRequest, res: TxnResponse) => void;
};
const originalOnTransaction = appServiceProto.onTransaction;

// Minimal structural types for the express req/res shapes onTransaction touches.
interface TxnRequest {
  body?: TxnBody;
  params?: { txnId?: string };
}
interface TxnResponse {
  status(code: number): TxnResponse;
  send(body?: unknown): TxnResponse;
}
/** The slice of matrix-appservice's AppService the patch touches (declared `private`
 * upstream, so it can only be reached through a structural cast — hence not an
 * intersection with AppService, which TS would collapse to `never`). */
interface PatchedAppService {
  isInvalidToken(req: TxnRequest, res: TxnResponse): boolean;
  lastProcessedTxnId: string;
  emit(event: string, ...args: unknown[]): boolean;
}

// ---------------------------------------------------------------------------
// Deferred transaction acking, bounded per transaction.
// Stock matrix-appservice sends `res.send({})` the moment it has emitted the events,
// BEFORE consumer handlers run: a crash mid-send loses the message with no retry
// (the homeserver saw a 200 and will never redeliver). The patched onTransaction
// below holds the ack while the transaction's handlers run — but only up to a
// per-transaction deadline: bbctl proxy (v0.15) gives each forwarded transaction a
// 10s HTTP client timeout, and a timed-out transaction is redelivered by hungryserv
// and stalls the Matrix→bridge pipeline behind it. Past the deadline the transaction
// is acked and its handlers keep running in the background (errors are logged).
// Ephemeral traffic (receipts/typing) never holds the ack.
// ---------------------------------------------------------------------------

/** Default ack deadline (matrix.transactionAckTimeoutMs): safely under bbctl proxy's 10s. */
export const TXN_ACK_DEADLINE_MS = 8_000;

/** How the transaction hook reports progress on one transaction. */
export interface TxnProcessing {
  /** Settles once the transaction's E2EE crypto intake has run (at once without E2EE).
   * The ack never goes out before this, deadline or not. */
  cryptoIntake: Promise<void>;
  /** Settles once every event in the transaction has been through its handler. */
  done: Promise<void>;
}

/** Registered by createBridge; starts the handlers for one transaction. */
export type InboundTxnHook = (body: TxnBody) => TxnProcessing;
let txnAckHook: InboundTxnHook | null = null;
let txnAckDeadlineMs = TXN_ACK_DEADLINE_MS;

export function setTransactionAckHook(hook: InboundTxnHook | null, ackDeadlineMs = TXN_ACK_DEADLINE_MS): void {
  txnAckHook = hook;
  txnAckDeadlineMs = ackDeadlineMs;
}

// Redelivery dedup. Upstream remembers only the LAST txnId, and only after processing;
// with handlers outliving the ack, another transaction can arrive in between, so a
// redelivery could run the same events twice. Track recent txnIds per AppService: a
// copy whose original is still in flight waits for the original's ack, one already
// acked is acked at once — neither runs the handlers again.
const RECENT_TXN_CAP = 500;
interface TxnRecord {
  acked: boolean;
  ack: Promise<void>;
}
const recentTxnsByAppService = new WeakMap<object, Map<string, TxnRecord>>();

function recentTxnsOf(appService: object): Map<string, TxnRecord> {
  let recent = recentTxnsByAppService.get(appService);
  if (!recent) {
    recent = new Map();
    recentTxnsByAppService.set(appService, recent);
  }
  return recent;
}

function sendAck(res: TxnResponse): void {
  try {
    res.send({});
  } catch {
    // connection already gone — the proxy timed out and will retry the txnId
  }
}

/** Resolves when the transaction may be acked: crypto intake done, and either every
 * handler finished or the deadline (counted from receipt) passed. Never rejects. */
async function readyToAck(hook: InboundTxnHook, body: TxnBody, txnId: string, deadlineMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<"deadline">((resolve) => {
    timer = setTimeout(() => resolve("deadline"), deadlineMs);
    timer.unref();
  });
  try {
    let processing: TxnProcessing;
    try {
      processing = hook(body);
    } catch (err) {
      console.error("[matrix] inbound transaction hook failed (acking anyway to avoid a poison-message loop):", err);
      return;
    }
    // Room keys must be in the Olm machine before hungryserv considers the transaction
    // delivered — the deadline never cuts the crypto intake short.
    await processing.cryptoIntake.catch((err: unknown) => console.error("[e2ee] transaction crypto intake failed:", err));
    // A handler error must still ack (the proxy would otherwise redeliver the same
    // transaction forever — a poison-message loop); it is logged and the event dropped.
    const finished = processing.done.then(
      () => "done" as const,
      (err: unknown) => {
        console.error("[matrix] inbound handler failed (transaction acked anyway to avoid a poison-message loop):", err);
        return "done" as const;
      },
    );
    if ((await Promise.race([finished, deadline])) === "deadline") {
      console.warn(`[matrix] transaction ${txnId}: handlers still running after ${deadlineMs}ms — acking now (bbctl proxy times out at 10s); they continue in the background`);
    }
  } finally {
    clearTimeout(timer);
  }
}

appServiceProto.onTransaction = function patchedOnTransaction(this: PatchedAppService, req: TxnRequest, res: TxnResponse) {
  const body = req.body;
  if (body && body["de.sorunome.msc2409.ephemeral"] === undefined && body.ephemeral !== undefined) {
    body["de.sorunome.msc2409.ephemeral"] = body.ephemeral as EphemeralEvent[];
  }
  const hook = txnAckHook;
  if (!hook) return originalOnTransaction.call(this, req, res);

  noteInboundTraffic();
  if (this.isInvalidToken(req, res)) return;
  const txnId = req.params?.txnId;
  if (!txnId) {
    res.send("Missing transaction ID.");
    return;
  }
  if (!body) {
    res.send("Missing body.");
    return;
  }
  // Dedupe BEFORE processing: a proxy timeout retried while the first attempt is
  // still running must not run the handlers twice.
  const recent = recentTxnsOf(this);
  const prior = recent.get(txnId);
  if (prior) {
    if (prior.acked) sendAck(res); // duplicate of a finished transaction
    else void prior.ack.then(() => sendAck(res));
    return;
  }
  this.lastProcessedTxnId = txnId;

  // Ephemeral (receipts/typing): emitted synchronously, never held behind handlers.
  for (const event of body["de.sorunome.msc2409.ephemeral"] ?? []) {
    this.emit("ephemeral", event);
    if (event.type) this.emit(`ephemeral_type:${event.type}`, event);
  }

  const record: TxnRecord = { acked: false, ack: Promise.resolve() };
  record.ack = readyToAck(hook, body, txnId, txnAckDeadlineMs).then(() => {
    record.acked = true;
    sendAck(res);
  });
  recent.set(txnId, record);
  while (recent.size > RECENT_TXN_CAP) {
    const oldest = recent.keys().next();
    if (oldest.done) break;
    recent.delete(oldest.value);
  }
};

// ---------------------------------------------------------------------------
// Proxy reconnection detection.
// bbctl proxy only talks to us over HTTP transactions; when it restarts, Beeper's
// bridge-level state resets to UNCONFIGURED and nothing restores it. The first
// transaction after a quiet gap is the signal that the proxy is back.
// ---------------------------------------------------------------------------

export const PROXY_RECONNECT_GAP_MS = 60_000;
let lastInboundTxnAt = Date.now();
let onTrafficResume: (() => void) | null = null;

export function setProxyReconnectListener(listener: (() => void) | null): void {
  onTrafficResume = listener;
}

function noteInboundTraffic(): void {
  const now = Date.now();
  const resumed = now - lastInboundTxnAt >= PROXY_RECONNECT_GAP_MS;
  lastInboundTxnAt = now;
  if (resumed && onTrafficResume) {
    console.log("[matrix] appservice traffic resumed after a gap — bbctl proxy likely reconnected");
    try {
      onTrafficResume();
    } catch (err) {
      console.warn("[matrix] reconnect callback failed:", (err as Error).message);
    }
  }
}

// ---------------------------------------------------------------------------
// Inbound dispatch: per-sender serialization + handler timeout.
// ---------------------------------------------------------------------------

/** A hung Matrix call must not wedge a conversation's inbound queue forever: past the
 * timeout the slot is released (the handler promise keeps running in the background).
 * This only frees the queue — the transaction ack is bounded separately, and far
 * sooner, by the ack deadline. */
export const HANDLER_TIMEOUT_MS = 60_000;

export function createInboundEventDispatcher(
  onEvent: (event: WeakEvent) => Promise<void> | void,
  timeoutMs = HANDLER_TIMEOUT_MS,
): (event: WeakEvent) => Promise<void> {
  // sender → tail of that sender's handler chain (at most one handler in flight each;
  // pipelined transactions wait, bounded by the per-handler timeout so it can't wedge)
  const chains = new Map<string, Promise<void>>();
  return (event: WeakEvent) => {
    const key = event.sender ?? "?";
    const prev = chains.get(key) ?? Promise.resolve();
    const slot = prev.then(
      () => withHandlerTimeout(onEvent(event), timeoutMs, `${event.type} from ${event.sender ?? "?"}`),
      () => withHandlerTimeout(onEvent(event), timeoutMs, `${event.type} from ${event.sender ?? "?"}`),
    );
    const tail = slot.then(() => undefined, () => undefined);
    chains.set(key, tail);
    void tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key);
    });
    return slot;
  };
}

function withHandlerTimeout(run: Promise<void> | void, timeoutMs: number, label: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let timer: NodeJS.Timeout | null = setTimeout(() => {
      timer = null;
      console.error(`[matrix] inbound handler exceeded ${timeoutMs}ms — releasing the queue slot (handler keeps running): ${label}`);
      resolve();
    }, timeoutMs);
    timer.unref();
    void Promise.resolve(run).then(
      () => {
        if (timer) clearTimeout(timer);
        resolve();
      },
      (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      },
    );
  });
}

// ---------------------------------------------------------------------------

export type MatrixEventHandler = (event: WeakEvent) => Promise<void> | void;
// Read receipts and typing arrive via a SEPARATE controller callback, not onEvent
export type MatrixEphemeralHandler = (event: EphemeralEvent) => Promise<void> | void;

/** End-to-bridge encryption hooks (src/matrix/e2ee/bridge-crypto.ts implements them). */
export interface InboundCrypto {
  /** Feed to-device / device-list / one-time-key data and room state to the Olm machine. */
  processTransaction(body: Record<string, unknown>): Promise<void>;
  /** Decrypted copy of an m.room.encrypted event, or null if it cannot be decrypted now. */
  decryptEvent(event: WeakEvent): Promise<WeakEvent | null>;
  /** Receives events whose room key arrived after their transaction was acked. */
  setLateDecryptionHandler?(handler: ((event: WeakEvent) => Promise<void>) | null): void;
}

export interface CreateBridgeOptions {
  /** Called when appservice traffic resumes after a quiet gap (bbctl proxy restart). */
  onProxyReconnected?: () => void;
  /** True for senders that belong to the appservice itself (ghosts + the bot).
   * Bridge's `suppressEcho` used to drop those before the controller; the
   * deferred-ack hook bypasses Bridge.onEvent, so the filter moved here. */
  isAppserviceUser?: (sender: string) => boolean;
  /** Set when `e2ee.enabled`: decrypt before the handlers ever see an event. */
  crypto?: InboundCrypto;
}

/**
 * Builds the deferred-ack hook: crypto intake first, then per-event dispatch.
 *
 * Transactions are taken in strictly one at a time, in arrival order — crypto intake,
 * decryption and the hand-off of each event to its dispatcher queue. So transaction
 * N's room keys reach the Olm machine before N+1 decrypts, and each sender's events
 * enter the dispatcher in transaction order even while an earlier transaction's
 * handlers are still running past its ack. Intake never waits for handlers, so a slow
 * one cannot hold up the next transaction.
 */
export function createTransactionHook(dispatch: (event: WeakEvent) => Promise<void>, options: Pick<CreateBridgeOptions, "isAppserviceUser" | "crypto"> = {}): InboundTxnHook {
  const crypto = options.crypto;
  let intakeTail: Promise<void> = Promise.resolve();
  return (body) => {
    let markCryptoDone: () => void = () => undefined;
    const cryptoIntake = new Promise<void>((resolve) => {
      markCryptoDone = resolve;
    });
    const handlers: Array<Promise<void>> = [];
    const intake = async (): Promise<void> => {
      try {
        if (crypto) {
          // Room keys usually arrive as to-device messages in the SAME transaction as the
          // first message they unlock, so the Olm machine must see them before dispatch.
          try {
            await crypto.processTransaction(body);
          } catch (err) {
            console.error("[e2ee] processing transaction crypto data failed:", err);
          }
        }
      } finally {
        markCryptoDone();
      }
      for (const event of body.events ?? []) {
        // Echoes of the bridge's own posts (ghosts/bot) never reached the controller
        // while Bridge.suppressEcho was in the path — keep it that way.
        if (event.sender && options.isAppserviceUser?.(event.sender)) continue;
        let toDispatch: WeakEvent | null = event;
        if (crypto && event.type === "m.room.encrypted") {
          toDispatch = await crypto.decryptEvent(event).catch((err: unknown) => {
            console.error(`[e2ee] decrypting ${event.event_id} failed:`, err);
            return null;
          });
          // null: queued until its room key arrives (dispatched via the late handler)
          if (!toDispatch) continue;
        }
        const label = `${toDispatch.type} ${toDispatch.event_id ?? ""} in ${toDispatch.room_id ?? "?"}`;
        // One failing event must not drop the rest of the transaction
        handlers.push(dispatch(toDispatch).catch((err: unknown) => console.error(`[matrix] inbound handler failed for ${label}:`, err)));
      }
    };
    const run = intakeTail.then(intake);
    intakeTail = run.catch(() => undefined);
    return { cryptoIntake, done: run.then(async () => void (await Promise.all(handlers))) };
  };
}

export async function createBridge(config: BridgeConfig, onEvent: MatrixEventHandler, onEphemeral: MatrixEphemeralHandler, options: CreateBridgeOptions = {}): Promise<Bridge> {
  // Transaction events flow through the deferred-ack hook (see the patch above) so a
  // crash mid-send is retried by the proxy instead of lost (within the ack deadline).
  const dispatchInbound = createInboundEventDispatcher(onEvent);
  setTransactionAckHook(createTransactionHook(dispatchInbound, options), config.matrix.transactionAckTimeoutMs);
  options.crypto?.setLateDecryptionHandler?.(dispatchInbound);
  setProxyReconnectListener(options.onProxyReconnected ?? null);

  const runGuarded = (label: string, fn: () => Promise<void> | void, ctx: string) => {
    void (async () => {
      try {
        await fn();
      } catch (err) {
        console.error(`${label} failed for ${ctx}:`, err);
      }
    })();
  };

  // Loaded lazily: matrix-appservice-bridge pulls an optional native crypto module
  // that plain unit tests must not require.
  const { Bridge } = await import("matrix-appservice-bridge");
  const bridge = new Bridge({
    homeserverUrl: config.matrix.homeserverUrl,
    domain: config.matrix.domain,
    registration: config.matrix.registrationPath,
    // Own mapping store comes in Phase 4 (SQLite) — skip nedb stores entirely
    disableStores: true,
    // Fallback path only: with the ack hook registered, patchedOnTransaction routes
    // transactions itself and never emits plain "event"s — this controller would only
    // fire from some other emitter of AppService "event"s.
    controller: {
      onEvent: (request: Request<WeakEvent>) => {
        const event = request.getData();
        runGuarded("onEvent", () => onEvent(event), `${event.type} in ${event.room_id}`);
      },
      onEphemeralEvent: (request: Request<EphemeralEvent>) => {
        const event = request.getData();
        runGuarded("onEphemeralEvent", () => onEphemeral(event), event.type);
      },
    },
  });
  return bridge;
}

export async function startBridge(bridge: Bridge, config: BridgeConfig): Promise<void> {
  // Loopback only — bbctl proxy is the sole legitimate caller; keep 29350 off the LAN
  await bridge.run(config.matrix.port, undefined, "127.0.0.1");
  console.log(`Appservice listening on localhost:${config.matrix.port} (run 'bbctl proxy -r ${config.matrix.registrationPath}' alongside)`);
}
