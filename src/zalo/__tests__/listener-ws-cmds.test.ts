// End-to-end over the REAL zca-js Listener (the installed 2.4.0 build): a local
// websocket server plays Zalo and pushes binary frames, ZaloClient consumes them.
// Covers the cmd 551 DM path (dropped by zca-js 2.2.0) through the shared
// normalizer, and that a message/undo seen on both 501 and 551 is delivered once.
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { API } from "zca-js";
import { ZaloClient, type ZaloRecallEvent } from "../zalo-client.ts";
import type { RateLimiter } from "../rate-limiter.ts";
import type { ZaloMessage } from "../types.ts";

// Minimal view of the `ws` server API (ws ships no types here; it is zca-js's own dependency)
interface WsSocket {
  send(data: Buffer): void;
}
interface WsServer {
  address(): AddressInfo;
  on(event: "connection", cb: (socket: WsSocket) => void): void;
  once(event: "listening", cb: () => void): void;
  close(cb?: () => void): void;
  clients: Set<{ terminate(): void }>;
}
type ListenerCtor = new (ctx: unknown, urls: string[]) => API["listener"];

const requireCjs = createRequire(import.meta.url);
const { WebSocketServer } = requireCjs("ws") as { WebSocketServer: new (opts: { host: string; port: number }) => WsServer };

/** The ESM Listener the bridge runs (package "exports" hides it, so resolve via the package root). */
async function loadListener(): Promise<ListenerCtor> {
  const cjsEntry = requireCjs.resolve("zca-js"); // <pkg>/dist/cjs/index.cjs
  const listenJs = path.join(path.dirname(cjsEntry), "..", "apis", "listen.js");
  return ((await import(pathToFileURL(listenJs).href)) as { Listener: ListenerCtor }).Listener;
}

/** Zalo ws frame: [version u8][cmd u16le][subCmd u8] + JSON body. encrypt 0 = the decoded
 * payload is plain JSON; zca-js reads the event from its `data` envelope. */
function frame(cmd: number, subCmd: number, event: unknown): Buffer {
  const header = Buffer.alloc(4);
  header[0] = 1;
  header.writeUInt16LE(cmd, 1);
  header[3] = subCmd;
  return Buffer.concat([header, Buffer.from(JSON.stringify({ data: JSON.stringify({ data: event }), encrypt: 0 }))]);
}

/** A DM as it sits in a 501/551 `msgs` array (before zca-js wraps it in UserMessage). */
const dm = (msgId: string, content: unknown = `text ${msgId}`) => ({
  msgId,
  cliMsgId: `c${msgId}`,
  msgType: "webchat",
  uidFrom: "peer1",
  idTo: "0",
  dName: "Peer One",
  ts: "1766400000000",
  content,
});

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

async function setup() {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  cleanup.push(() => new Promise<void>((resolve) => {
    for (const c of server.clients) c.terminate();
    server.close(() => resolve());
  }));
  const connection = new Promise<WsSocket>((resolve) => server.on("connection", resolve));

  const Listener = await loadListener();
  const ctx = {
    uid: "selfuid",
    imei: "imei",
    cookie: { getCookieStringSync: () => "zpw_sek=test" },
    userAgent: "vitest",
    API_TYPE: 30,
    API_VERSION: 695,
    options: { selfListen: true, logging: false },
    settings: { features: { socket: { retries: {}, close_and_retry_codes: [], rotate_error_codes: [], ping_interval: 60_000 } } },
  };
  const listener = new Listener(ctx, [`ws://127.0.0.1:${server.address().port}/`]);
  const api = { listener, getOwnId: () => "selfuid" } as unknown as API;

  const client = new ZaloClient({
    credsPath: "/tmp/unused-creds.json",
    messagesPerMinute: 6000,
    rateLimiter: { acquire: vi.fn(async () => {}) } as unknown as RateLimiter,
  });
  (client as unknown as { api: API }).api = api;
  const messages: ZaloMessage[] = [];
  const recalls: ZaloRecallEvent[] = [];
  client.on("message", (m) => messages.push(m));
  client.on("recall", (r) => recalls.push(r));
  const connected = once(client, "connected");
  client.startListening();
  cleanup.push(() => client.stopListening());
  const socket = await connection;
  await connected;
  return { socket, messages, recalls };
}

describe("zca-js 2.4.0 Listener → ZaloClient", () => {
  it("delivers a cmd 551 DM through the same normalizer as cmd 501", async () => {
    const { socket, messages } = await setup();
    socket.send(frame(551, 0, { msgs: [dm("9001", "hello via 551")] }));
    socket.send(frame(501, 0, { msgs: [dm("9002", "hello via 501")] }));

    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(messages[0]).toMatchObject({
      msgId: "9001",
      threadId: "peer1",
      threadType: "user",
      senderId: "peer1",
      senderName: "Peer One",
      isSelf: false,
      cliMsgId: "c9001",
      timestamp: 1766400000000,
      content: { kind: "text", text: "hello via 551" },
    });
    expect(messages[0]!.historical).toBeUndefined(); // live, not backfill
    expect(messages[1]).toMatchObject({ msgId: "9002", threadId: "peer1", content: { kind: "text", text: "hello via 501" } });
  });

  it("delivers a message seen on both 501 and 551 once", async () => {
    const { socket, messages } = await setup();
    socket.send(frame(501, 0, { msgs: [dm("7001")] }));
    socket.send(frame(551, 0, { msgs: [dm("7001")] }));
    socket.send(frame(551, 0, { msgs: [dm("7002")] })); // sentinel: arrives after the duplicate

    await vi.waitFor(() => expect(messages.map((m) => m.msgId)).toContain("7002"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(messages.map((m) => m.msgId)).toEqual(["7001", "7002"]);
  });

  it("turns a cmd 551 undo into one recall, even when 501 repeats it", async () => {
    const { socket, messages, recalls } = await setup();
    const undo = { ...dm("8100", { deleteMsg: 8001, cliMsgId: "c8001", globalMsgId: 8001 }), msgType: "chat.undo" };
    socket.send(frame(551, 0, { msgs: [undo] }));
    socket.send(frame(501, 0, { msgs: [undo] }));
    socket.send(frame(501, 0, { msgs: [dm("8200")] })); // sentinel

    await vi.waitFor(() => expect(messages.map((m) => m.msgId)).toEqual(["8200"]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(recalls).toEqual([{ threadId: "peer1", threadType: "user", msgId: "8001", cliMsgId: "c8001", isSelf: false, actorId: "peer1" }]);
  });
});
