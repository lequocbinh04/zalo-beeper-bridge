import { describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import type { Bridge, Intent, WeakEvent } from "matrix-appservice-bridge";
import { botCommandsIdle, handleBotEvent, type BotCommandContext } from "../bot-commands.ts";
import { decryptAttachment, type EncryptedFile } from "../e2ee/attachments.ts";

const OWNER = "@owner:beeper.local";
const BOT = "@sh-zalobot:beeper.local";
const DM = "!dm:beeper.local";
const GROUP = "!group:beeper.local";

interface Ctx {
  ctx: BotCommandContext;
  intent: {
    sendText: Mock;
    sendMessage: Mock;
    uploadContent: Mock;
  };
  zalo: {
    isLoggedIn: boolean;
    ownId: string;
    loginWithQR: Mock;
    logout: Mock;
    startListening: Mock;
  };
  underlyingClient: { getJoinedRoomMembers: Mock; redactEvent: Mock };
}

/** Builds a faked bridge/zalo context whose room has the given joined members. */
function makeCtx(joinedMembers: string[] | Error): Ctx {
  const underlyingClient = {
    getJoinedRoomMembers: vi.fn(async () => {
      if (joinedMembers instanceof Error) throw joinedMembers;
      return joinedMembers;
    }),
    redactEvent: vi.fn(async () => "$redaction"),
  };
  const intent = {
    sendText: vi.fn(async () => ({})),
    sendMessage: vi.fn(async () => ({ event_id: "$qr1" })),
    sendEvent: vi.fn(async () => ({ event_id: "$e" })),
    uploadContent: vi.fn(async () => "mxc://beeper.local/qr.png"),
    join: vi.fn(async () => {}),
    botSdkIntent: { underlyingClient },
  };
  const bridge = {
    getIntent: () => intent as unknown as Intent,
    getBot: () => ({ getUserId: () => BOT }),
  } as unknown as Bridge;
  const zalo = {
    isLoggedIn: false,
    ownId: "zalo-uid",
    loginWithQR: vi.fn(async (deliver: (png: Buffer) => Promise<void>) => {
      await deliver(Buffer.from("qr-png"));
    }),
    logout: vi.fn(),
    startListening: vi.fn(),
  };
  return { ctx: { bridge, zalo, ownerUserId: OWNER } as unknown as BotCommandContext, intent, zalo, underlyingClient };
}

/** handleBotEvent only STARTS a command; wait for it to finish before asserting. */
async function handle(ctx: BotCommandContext, event: WeakEvent): Promise<boolean> {
  const consumed = await handleBotEvent(ctx, event);
  await botCommandsIdle();
  return consumed;
}

function command(roomId: string, body: string, sender = OWNER): WeakEvent {
  return {
    type: "m.room.message",
    sender,
    room_id: roomId,
    event_id: "$cmd",
    content: { body },
    origin_server_ts: Date.now(),
  } as unknown as WeakEvent;
}

describe("login command gating", () => {
  it("accepts 'login' in the owner's DM, posts the QR, and redacts it when login completes", async () => {
    const { ctx, intent, zalo, underlyingClient } = makeCtx([OWNER, BOT]);
    expect(await handle(ctx, command(DM, "login"))).toBe(true);
    expect(zalo.loginWithQR).toHaveBeenCalledTimes(1);
    expect(intent.uploadContent).toHaveBeenCalledTimes(1);
    expect(intent.sendMessage).toHaveBeenCalledTimes(1);
    expect(underlyingClient.getJoinedRoomMembers).toHaveBeenCalledWith(DM);
    expect(underlyingClient.redactEvent).toHaveBeenCalledWith(DM, "$qr1", "login completed");
    expect(zalo.startListening).toHaveBeenCalled();
  });

  it("rejects 'login' in a group room and posts no QR there", async () => {
    const { ctx, intent, zalo, underlyingClient } = makeCtx([OWNER, BOT, "@friend:beeper.local"]);
    expect(await handle(ctx, command(GROUP, "login"))).toBe(true); // consumed with a notice
    expect(zalo.loginWithQR).not.toHaveBeenCalled();
    expect(intent.sendMessage).not.toHaveBeenCalled();
    expect(intent.uploadContent).not.toHaveBeenCalled();
    expect(underlyingClient.redactEvent).not.toHaveBeenCalled();
    expect(intent.sendText).toHaveBeenCalledWith(GROUP, expect.stringMatching(/direct message/i));
  });

  it("fails closed when room membership cannot be determined", async () => {
    const { ctx, zalo } = makeCtx(new Error("membership unavailable"));
    await handle(ctx, command(GROUP, "login"));
    expect(zalo.loginWithQR).not.toHaveBeenCalled();
  });

  it("redacts each QR as a fresh one supersedes it, then the last one on success", async () => {
    const { ctx, intent, zalo, underlyingClient } = makeCtx([OWNER, BOT]);
    (intent.sendMessage as Mock)
      .mockImplementationOnce(async () => ({ event_id: "$qr0" }))
      .mockImplementation(async () => ({ event_id: "$qr1" }));
    zalo.loginWithQR = vi.fn(async (deliver: (png: Buffer) => Promise<void>) => {
      await deliver(Buffer.from("first"));
      await deliver(Buffer.from("second"));
    });
    await handle(ctx, command(DM, "login"));
    expect(underlyingClient.redactEvent).toHaveBeenCalledWith(DM, "$qr0", "superseded by a newer login QR");
    expect(underlyingClient.redactEvent).toHaveBeenCalledWith(DM, "$qr1", "login completed");
  });

  it("leaves the QR for logout to redact when the login fails", async () => {
    const { ctx, zalo, intent, underlyingClient } = makeCtx([OWNER, BOT]);
    zalo.loginWithQR = vi.fn(async (deliver: (png: Buffer) => Promise<void>) => {
      await deliver(Buffer.from("qr"));
      throw new Error("timed out waiting for scan");
    });
    await handle(ctx, command(DM, "login"));
    expect(underlyingClient.redactEvent).not.toHaveBeenCalled();
    expect(intent.sendText).toHaveBeenCalledWith(DM, expect.stringContaining("login failed"));

    await handle(ctx, command(DM, "logout"));
    expect(underlyingClient.redactEvent).toHaveBeenCalledWith(DM, "$qr1", "logged out");
  });
});

describe("login QR in an encrypted management room (E2EE)", () => {
  it("uploads the QR as an encrypted attachment and sends `file`, asking with the bot's client", async () => {
    const { ctx, intent, zalo } = makeCtx([OWNER, BOT]);
    const isRoomEncrypted = vi.fn(async (_client: unknown, _roomId: string) => true);
    ctx.isRoomEncrypted = isRoomEncrypted;
    const botClient = { doRequest: vi.fn() };
    (intent as unknown as { matrixClient: unknown }).matrixClient = botClient;
    const png = Buffer.from("qr-png");
    zalo.loginWithQR = vi.fn(async (deliver: (png: Buffer) => Promise<void>) => deliver(png));

    await handle(ctx, command(DM, "login"));

    expect(isRoomEncrypted).toHaveBeenCalledWith(botClient, DM);
    const [uploaded, opts] = intent.uploadContent.mock.calls[0] as [Buffer, unknown];
    expect(opts).toEqual({ type: "application/octet-stream" });
    expect(uploaded.equals(png)).toBe(false);
    const content = intent.sendMessage.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(content).not.toHaveProperty("url");
    expect(content).toMatchObject({ msgtype: "m.image", body: "zalo-login-qr.png", info: { mimetype: "image/png", size: png.byteLength } });
    const file = content.file as EncryptedFile;
    expect(file.url).toBe("mxc://beeper.local/qr.png");
    expect(decryptAttachment(uploaded, file).equals(png)).toBe(true);
  });

  it("posts no QR at all when the room's encryption state can't be read", async () => {
    const { ctx, intent } = makeCtx([OWNER, BOT]);
    ctx.isRoomEncrypted = vi.fn(async () => {
      throw new Error("state unavailable");
    });
    await handle(ctx, command(DM, "login"));
    expect(intent.uploadContent).not.toHaveBeenCalled();
    expect(intent.sendMessage).not.toHaveBeenCalled();
    expect(intent.sendText).toHaveBeenCalledWith(DM, expect.stringContaining("login failed"));
  });

  it("keeps the plain upload in an unencrypted management room", async () => {
    const { ctx, intent } = makeCtx([OWNER, BOT]);
    ctx.isRoomEncrypted = vi.fn(async () => false);
    await handle(ctx, command(DM, "login"));
    expect(intent.uploadContent).toHaveBeenCalledWith(Buffer.from("qr-png"), { type: "image/png", name: "zalo-login-qr.png" });
    expect(intent.sendMessage.mock.calls[0]?.[1]).toMatchObject({ url: "mxc://beeper.local/qr.png" });
  });
});

describe("other commands", () => {
  it("still answers 'ping' outside a DM — the gate is login-only", async () => {
    const { ctx, intent } = makeCtx([OWNER, BOT, "@friend:beeper.local"]);
    expect(await handle(ctx, command(GROUP, "ping"))).toBe(true);
    expect(intent.sendText).toHaveBeenCalledWith(GROUP, expect.stringContaining("pong"));
  });

  it("ignores commands from non-owners (auth unchanged)", async () => {
    const { ctx, zalo } = makeCtx([OWNER, BOT]);
    expect(await handle(ctx, command(DM, "login", "@stranger:beeper.local"))).toBe(false);
    expect(zalo.loginWithQR).not.toHaveBeenCalled();
  });
});

describe("commands run detached from the transaction", () => {
  it("returns before a long 'sync' finishes, then replies in the management room", async () => {
    const { ctx, intent, zalo } = makeCtx([OWNER, BOT]);
    zalo.isLoggedIn = true;
    let finishSync: (summary: string) => void = () => undefined;
    ctx.runSync = () => new Promise<string>((resolve) => (finishSync = resolve));

    expect(await handleBotEvent(ctx, command(DM, "sync"))).toBe(true); // resolves while sync runs
    await vi.waitFor(() => expect(intent.sendText).toHaveBeenCalledWith(DM, expect.stringContaining("Syncing")));
    expect(intent.sendText).not.toHaveBeenCalledWith(DM, "Sync done");

    finishSync("Sync done");
    await botCommandsIdle();
    expect(intent.sendText).toHaveBeenLastCalledWith(DM, "Sync done");
  });

  it("returns before the QR is scanned, and refuses a second 'login' meanwhile", async () => {
    const { ctx, intent, zalo } = makeCtx([OWNER, BOT]);
    let scan: () => void = () => undefined;
    zalo.loginWithQR = vi.fn(async (deliver: (png: Buffer) => Promise<void>) => {
      await deliver(Buffer.from("qr"));
      await new Promise<void>((resolve) => (scan = resolve));
    });

    expect(await handleBotEvent(ctx, command(DM, "login"))).toBe(true);
    await vi.waitFor(() => expect(intent.sendMessage).toHaveBeenCalledTimes(1)); // QR posted
    await handleBotEvent(ctx, command(DM, "login")); // not handle(): the first login is still waiting
    await vi.waitFor(() => expect(intent.sendText).toHaveBeenCalledWith(DM, expect.stringContaining("already in progress")));
    expect(zalo.loginWithQR).toHaveBeenCalledTimes(1);

    scan();
    await botCommandsIdle();
    expect(intent.sendText).toHaveBeenCalledWith(DM, expect.stringContaining("Logged in"));
    zalo.isLoggedIn = false; // e.g. logged out again — the guard must be released
    await handleBotEvent(ctx, command(DM, "login"));
    await vi.waitFor(() => expect(zalo.loginWithQR).toHaveBeenCalledTimes(2));
    scan();
    await botCommandsIdle();
  });

  it("reports a crashing command in the room instead of losing it", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { ctx, intent, zalo } = makeCtx([OWNER, BOT]);
    zalo.isLoggedIn = true;
    ctx.runSync = async () => {
      throw new Error("zalo exploded");
    };
    await handle(ctx, command(DM, "sync"));
    expect(intent.sendText).toHaveBeenLastCalledWith(DM, "Command 'sync' failed: zalo exploded");
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
  });

  it("does not consume unknown text", async () => {
    const { ctx, intent } = makeCtx([OWNER, BOT]);
    expect(await handle(ctx, command(DM, "hello there"))).toBe(false);
    expect(intent.sendText).not.toHaveBeenCalled();
  });
});
