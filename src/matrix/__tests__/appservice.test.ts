// Inbound transaction behavior: ack AFTER message handlers finish (crash-safe retry)
// but never past the per-transaction deadline (bbctl proxy times out at 10s), txnId
// redelivery dedup, per-sender serialization with a timeout that can't wedge the
// queue, and proxy reconnection detection from a quiet-gap in appservice traffic.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppService } from "matrix-appservice";
import type { WeakEvent } from "matrix-appservice-bridge";
import {
  HANDLER_TIMEOUT_MS,
  PROXY_RECONNECT_GAP_MS,
  TXN_ACK_DEADLINE_MS,
  type TxnProcessing,
  createInboundEventDispatcher,
  createTransactionHook,
  type InboundCrypto,
  setProxyReconnectListener,
  setTransactionAckHook,
} from "../appservice.ts";

function messageEvent(overrides: Partial<WeakEvent> = {}): WeakEvent {
  return {
    type: "m.room.message",
    room_id: "!room:x",
    sender: "@owner:beeper.com",
    event_id: "$e",
    origin_server_ts: 0,
    content: {},
    ...overrides,
  } as WeakEvent;
}

// Fake `this` for the patched AppService.prototype.onTransaction (structural — the real
// class declares these members private, so the patch reaches them via casts).
function fakeAppService() {
  return {
    isInvalidToken: vi.fn(() => false),
    lastProcessedTxnId: "",
    emit: vi.fn(),
  };
}

function fakeRes() {
  return {
    status: vi.fn(function (this: unknown, _code: number) {
      return this as never;
    }),
    send: vi.fn(),
  };
}

describe("createInboundEventDispatcher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("processes events for the same sender in order", async () => {
    const order: string[] = [];
    const dispatch = createInboundEventDispatcher(async (event) => {
      await Promise.resolve();
      order.push((event.content as { body?: string }).body ?? "");
    });
    const a = dispatch(messageEvent({ event_id: "$a", content: { body: "a" } }));
    const b = dispatch(messageEvent({ event_id: "$b", content: { body: "b" } }));
    await Promise.all([a, b]);
    expect(order).toEqual(["a", "b"]);
  });

  it("does not block different senders behind a hung handler", async () => {
    let releaseFirst: (() => void) | undefined;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const handled: string[] = [];
    const dispatch = createInboundEventDispatcher(async (event) => {
      if (event.event_id === "$slow") {
        await first;
        return;
      }
      handled.push(event.sender ?? "");
    });
    void dispatch(messageEvent({ event_id: "$slow", sender: "@slow:x" }));
    await dispatch(messageEvent({ event_id: "$fast", sender: "@fast:x" }));
    expect(handled).toEqual(["@fast:x"]);
    releaseFirst?.();
  });

  it("releases the queue slot after the handler timeout (handler keeps running)", async () => {
    const handled: string[] = [];
    let secondStarted = false;
    const dispatch = createInboundEventDispatcher(
      async (event) => {
        if (event.event_id === "$hang") {
          await new Promise(() => undefined); // hung Matrix call
        }
        handled.push(event.event_id ?? "");
        if (event.event_id === "$second") secondStarted = true;
      },
      25, // small timeout for the test
    );
    void dispatch(messageEvent({ event_id: "$hang" }));
    const second = dispatch(messageEvent({ event_id: "$second" }));
    await vi.advanceTimersByTimeAsync(HANDLER_TIMEOUT_MS + 100);
    await second;
    expect(secondStarted).toBe(true);
    expect(handled).toContain("$second");
  });
});

describe("patched onTransaction (deferred ack)", () => {
  // The patch replaced AppService.prototype.onTransaction (declared private upstream);
  // exercise it directly with a structural fake `this`.
  type TxnFn = (
    this: { isInvalidToken(req: unknown, res: unknown): boolean; lastProcessedTxnId: string; emit(event: string, ...args: unknown[]): boolean },
    req: unknown,
    res: unknown,
  ) => void;
  const onTransaction = (AppService.prototype as unknown as { onTransaction: TxnFn }).onTransaction;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    setTransactionAckHook(null);
    setProxyReconnectListener(null);
    vi.useRealTimers();
  });

  /** Hook result whose handlers finish with `done` (crypto intake already complete). */
  const processing = (done: Promise<void>, cryptoIntake: Promise<void> = Promise.resolve()): TxnProcessing => ({ cryptoIntake, done });
  const deferred = () => {
    let resolve: () => void = () => undefined;
    let reject: (err: Error) => void = () => undefined;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const txn = (txnId: string) => ({ body: { events: [messageEvent()] }, params: { txnId } });

  it("acks message transactions only AFTER the hook completes", async () => {
    const order: string[] = [];
    const handlers = deferred();
    setTransactionAckHook(() => {
      order.push("hook:start");
      return processing(handlers.promise.then(() => void order.push("hook:done")));
    });
    const as = fakeAppService();
    const res = fakeRes();
    onTransaction.call(as, txn("t1"), res);
    await vi.advanceTimersByTimeAsync(1);
    expect(as.lastProcessedTxnId).toBe("t1");
    expect(res.send).not.toHaveBeenCalled(); // still unacked while the handler runs
    handlers.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(["hook:start", "hook:done"]);
    expect(res.send).toHaveBeenCalledWith({});
  });

  it("acks even when the handler fails (no poison-message loop)", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    setTransactionAckHook(() => processing(Promise.reject(new Error("boom"))));
    const as = fakeAppService();
    const res = fakeRes();
    onTransaction.call(as, txn("t1"), res);
    await vi.advanceTimersByTimeAsync(1);
    expect(res.send).toHaveBeenCalledWith({});
    errors.mockRestore();
  });

  it("acks at the deadline while handlers keep running, and still logs their later failure", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warns = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const handlers = deferred();
    setTransactionAckHook(() => processing(handlers.promise));
    const res = fakeRes();
    onTransaction.call(fakeAppService(), txn("t1"), res);
    await vi.advanceTimersByTimeAsync(TXN_ACK_DEADLINE_MS - 1);
    expect(res.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(res.send).toHaveBeenCalledTimes(1); // under bbctl proxy's 10s, handler still busy
    expect(TXN_ACK_DEADLINE_MS).toBeLessThan(10_000);
    handlers.reject(new Error("late failure"));
    await vi.advanceTimersByTimeAsync(1);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("inbound handler failed"), expect.objectContaining({ message: "late failure" }));
    expect(res.send).toHaveBeenCalledTimes(1);
    errors.mockRestore();
    warns.mockRestore();
  });

  it("honours a configured deadline", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    setTransactionAckHook(() => processing(new Promise(() => undefined)), 2_000);
    const res = fakeRes();
    onTransaction.call(fakeAppService(), txn("t1"), res);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(res.send).toHaveBeenCalledWith({});
    vi.mocked(console.warn).mockRestore();
  });

  it("never acks before the crypto intake finished, even past the deadline", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const crypto = deferred();
    setTransactionAckHook(() => processing(new Promise(() => undefined), crypto.promise));
    const res = fakeRes();
    onTransaction.call(fakeAppService(), txn("t1"), res);
    await vi.advanceTimersByTimeAsync(TXN_ACK_DEADLINE_MS * 2);
    expect(res.send).not.toHaveBeenCalled();
    crypto.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(res.send).toHaveBeenCalledWith({}); // deadline long gone: ack right after intake
    vi.mocked(console.warn).mockRestore();
  });

  it("treats a duplicate of an acked txnId as already-processed and acks immediately", async () => {
    const hook = vi.fn(() => processing(Promise.resolve()));
    setTransactionAckHook(hook);
    const as = fakeAppService();
    onTransaction.call(as, txn("t1"), fakeRes());
    await vi.advanceTimersByTimeAsync(1);
    const res = fakeRes();
    onTransaction.call(as, txn("t1"), res); // proxy retry of the same transaction
    expect(res.send).toHaveBeenCalledWith({}); // synchronous ack
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it("does not rerun a redelivered txnId whose first copy is still in flight, even after other transactions", async () => {
    const first = deferred();
    const hook = vi.fn((_body: unknown) => processing(hook.mock.calls.length === 1 ? first.promise : Promise.resolve()));
    setTransactionAckHook(hook);
    const as = fakeAppService();
    const res1 = fakeRes();
    onTransaction.call(as, txn("t1"), res1);
    onTransaction.call(as, txn("t2"), fakeRes()); // t2 moves upstream's lastProcessedTxnId on
    await vi.advanceTimersByTimeAsync(1);
    const retry = fakeRes();
    onTransaction.call(as, txn("t1"), retry);
    await vi.advanceTimersByTimeAsync(1);
    expect(hook).toHaveBeenCalledTimes(2); // t1 + t2 only
    expect(retry.send).not.toHaveBeenCalled(); // waits for the original's ack
    first.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(res1.send).toHaveBeenCalledWith({});
    expect(retry.send).toHaveBeenCalledWith({});
    expect(hook).toHaveBeenCalledTimes(2);
  });

  it("emits ephemeral events and acks ephemeral-only transactions immediately", async () => {
    setTransactionAckHook(() => processing(Promise.resolve()));
    const as = fakeAppService();
    const res = fakeRes();
    onTransaction.call(
      as,
      { body: { ephemeral: [{ type: "m.receipt", content: {} }] }, params: { txnId: "t1" } },
      res,
    );
    // synchronous: mirrored onto the unstable key + emitted before any await
    expect(as.emit).toHaveBeenCalledWith("ephemeral", { type: "m.receipt", content: {} });
    expect(as.emit).toHaveBeenCalledWith("ephemeral_type:m.receipt", { type: "m.receipt", content: {} });
    await vi.advanceTimersByTimeAsync(1);
    expect(res.send).toHaveBeenCalledWith({});
  });

  it("falls back to the stock behaviour when no hook is registered", async () => {
    const as = fakeAppService();
    const res = fakeRes();
    onTransaction.call(as, { body: { events: [messageEvent()] }, params: { txnId: "t1" } }, res);
    expect(as.emit).toHaveBeenCalledWith("event", expect.objectContaining({ type: "m.room.message" }));
    expect(res.send).toHaveBeenCalledWith({});
  });

  it("notifies the proxy-reconnect listener when traffic resumes after a quiet gap", async () => {
    setTransactionAckHook(() => processing(Promise.resolve()));
    const onReconnect = vi.fn();
    setProxyReconnectListener(onReconnect);
    const as = fakeAppService();
    onTransaction.call(as, { body: { events: [] }, params: { txnId: "t1" } }, fakeRes());
    await vi.advanceTimersByTimeAsync(1);
    expect(onReconnect).not.toHaveBeenCalled(); // first transaction: no gap yet

    await vi.advanceTimersByTimeAsync(PROXY_RECONNECT_GAP_MS + 1);
    onTransaction.call(as, { body: { events: [] }, params: { txnId: "t2" } }, fakeRes());
    await vi.advanceTimersByTimeAsync(1);
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });
});

describe("createTransactionHook (E2EE)", () => {
  const encrypted = (overrides: Partial<WeakEvent> = {}) =>
    messageEvent({ type: "m.room.encrypted", event_id: "$enc", content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "x" }, ...overrides });

  function fakeCrypto(decrypt: (e: WeakEvent) => Promise<WeakEvent | null>) {
    const order: string[] = [];
    const crypto: InboundCrypto = {
      processTransaction: vi.fn(async () => {
        order.push("crypto");
      }),
      decryptEvent: vi.fn(async (e: WeakEvent) => {
        order.push(`decrypt:${e.event_id}`);
        return decrypt(e);
      }),
    };
    return { crypto, order };
  }

  it("without crypto, dispatches events unchanged (existing behaviour)", async () => {
    const dispatched: WeakEvent[] = [];
    const hook = createTransactionHook(async (e) => {
      dispatched.push(e);
    });
    await hook({ events: [messageEvent(), encrypted()] }).done;
    expect(dispatched.map((e) => e.type)).toEqual(["m.room.message", "m.room.encrypted"]);
  });

  it("feeds crypto data BEFORE dispatching, then hands handlers the decrypted event", async () => {
    const { crypto, order } = fakeCrypto(async (e) => ({ ...e, type: "m.room.message", content: { msgtype: "m.text", body: "plain" } }));
    const dispatched: WeakEvent[] = [];
    const hook = createTransactionHook(
      async (e) => {
        order.push(`dispatch:${e.event_id}`);
        dispatched.push(e);
      },
      { crypto },
    );
    const body = { events: [encrypted()], to_device: [] };
    await hook(body).done;
    expect(crypto.processTransaction).toHaveBeenCalledWith(body);
    expect(order).toEqual(["crypto", "decrypt:$enc", "dispatch:$enc"]);
    expect(dispatched[0]).toMatchObject({ type: "m.room.message", event_id: "$enc", content: { body: "plain" } });
  });

  it("skips events that cannot be decrypted yet (they come back via the late handler)", async () => {
    const { crypto } = fakeCrypto(async () => null);
    const dispatch = vi.fn(async () => undefined);
    await createTransactionHook(dispatch, { crypto })({ events: [encrypted(), messageEvent({ event_id: "$plain" })] }).done;
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ event_id: "$plain" }));
  });

  it("drops the bridge's own echoes before trying to decrypt them", async () => {
    const { crypto } = fakeCrypto(async (e) => e);
    const dispatch = vi.fn(async () => undefined);
    await createTransactionHook(dispatch, { crypto, isAppserviceUser: (s) => s.startsWith("@sh-zalo") })({
      events: [encrypted({ sender: "@sh-zalo_1:beeper.local" })],
    }).done;
    expect(crypto.decryptEvent).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps dispatching plaintext traffic when crypto processing fails", async () => {
    const crypto: InboundCrypto = {
      processTransaction: async () => Promise.reject(new Error("olm down")),
      decryptEvent: async () => Promise.reject(new Error("olm down")),
    };
    const dispatch = vi.fn(async () => undefined);
    await createTransactionHook(dispatch, { crypto })({ events: [messageEvent({ event_id: "$p" }), encrypted()] }).done;
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ event_id: "$p" }));
  });
  it("reports crypto intake separately, before any handler finishes", async () => {
    const { crypto } = fakeCrypto(async (e) => e);
    let release: () => void = () => undefined;
    const hook = createTransactionHook(() => new Promise<void>((resolve) => (release = resolve)), { crypto });
    const result = hook({ events: [messageEvent()] });
    let done = false;
    void result.done.then(() => (done = true));
    await result.cryptoIntake;
    expect(crypto.processTransaction).toHaveBeenCalledTimes(1);
    expect(done).toBe(false);
    release();
    await result.done;
  });

  it("keeps per-sender order across transactions without letting a slow handler stall the next intake", async () => {
    const { crypto } = fakeCrypto(async (e) => e);
    const handled: string[] = [];
    let releaseSlow: () => void = () => undefined;
    const dispatch = createInboundEventDispatcher(async (e) => {
      if (e.event_id === "$a1") await new Promise<void>((resolve) => (releaseSlow = resolve));
      handled.push(e.event_id ?? "");
    });
    const hook = createTransactionHook(dispatch, { crypto });
    const t1 = hook({ events: [messageEvent({ event_id: "$a1" }), messageEvent({ event_id: "$a2" })] });
    const t2 = hook({ events: [messageEvent({ event_id: "$b1" }), messageEvent({ event_id: "$x", sender: "@other:x" })] });
    await t2.cryptoIntake; // t1's handler is still blocked
    expect(crypto.processTransaction).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(handled).toEqual(["$x"])); // other senders are not blocked
    releaseSlow();
    await Promise.all([t1.done, t2.done]);
    expect(handled).toEqual(["$x", "$a1", "$a2", "$b1"]);
  });

  it("keeps handling the rest of a transaction when one event's handler fails", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const handled: string[] = [];
    const hook = createTransactionHook(async (e) => {
      if (e.event_id === "$bad") throw new Error("boom");
      handled.push(e.event_id ?? "");
    });
    await hook({ events: [messageEvent({ event_id: "$bad" }), messageEvent({ event_id: "$good" })] }).done;
    expect(handled).toEqual(["$good"]);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("$bad"), expect.any(Error));
    errors.mockRestore();
  });
});
