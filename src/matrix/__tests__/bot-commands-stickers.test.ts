// `stickers …` bot command routing: owner-only, needs a Zalo login, passes the arguments
// through and relays progress then the reply (the work is bridge/sticker-packs.ts).
import { describe, expect, it, vi } from "vitest";
import type { Bridge, Intent, WeakEvent } from "matrix-appservice-bridge";
import { botCommandsIdle, handleBotEvent, type BotCommandContext } from "../bot-commands.ts";

const OWNER = "@owner:beeper.local";
const BOT = "@sh-zalobot:beeper.local";
const ROOM = "!mgmt:beeper.local";

function makeCtx(opts: { loggedIn?: boolean; runStickers?: BotCommandContext["runStickers"] | null } = {}) {
  const intent = { sendText: vi.fn(async (_room: string, _text: string) => ({})), join: vi.fn(async () => {}) };
  const bridge = { getIntent: () => intent as unknown as Intent, getBot: () => ({ getUserId: () => BOT }) } as unknown as Bridge;
  const runStickers =
    opts.runStickers === null
      ? undefined
      : (opts.runStickers ??
        vi.fn(async (_args: string[], report: (text: string) => Promise<void>) => {
          await report("Importing Zalo sticker pack 10…");
          return "✓ done";
        }));
  const ctx = { bridge, zalo: { isLoggedIn: opts.loggedIn ?? true }, ownerUserId: OWNER, runStickers } as unknown as BotCommandContext;
  return { ctx, intent, runStickers: runStickers as ReturnType<typeof vi.fn> | undefined };
}

async function send(ctx: BotCommandContext, body: string, sender = OWNER): Promise<boolean> {
  const consumed = await handleBotEvent(ctx, { type: "m.room.message", sender, room_id: ROOM, event_id: "$c", content: { body } } as unknown as WeakEvent);
  await botCommandsIdle();
  return consumed;
}

const texts = (intent: { sendText: ReturnType<typeof vi.fn> }) => intent.sendText.mock.calls.map((c) => c[1] as string);

describe("stickers command", () => {
  it("passes the (lower-cased) arguments and relays progress, then the reply", async () => {
    const { ctx, intent, runStickers } = makeCtx();
    expect(await send(ctx, "Stickers IMPORT 10 20")).toBe(true);
    expect(runStickers).toHaveBeenCalledWith(["import", "10", "20"], expect.any(Function));
    expect(texts(intent)).toEqual(["Importing Zalo sticker pack 10…", "✓ done"]);
  });

  it("runs bare, for the list", async () => {
    const { ctx, runStickers } = makeCtx();
    await send(ctx, "stickers");
    expect(runStickers).toHaveBeenCalledWith([], expect.any(Function));
  });

  it("rejects everyone but the owner", async () => {
    const { ctx, intent, runStickers } = makeCtx();
    expect(await send(ctx, "stickers import 10", "@stranger:beeper.local")).toBe(false);
    expect(runStickers).not.toHaveBeenCalled();
    expect(intent.sendText).not.toHaveBeenCalled();
  });

  it("needs a Zalo login (and the feature wired)", async () => {
    for (const opts of [{ loggedIn: false }, { runStickers: null }]) {
      const { ctx, intent, runStickers } = makeCtx(opts);
      await send(ctx, "stickers");
      expect(runStickers ?? vi.fn()).not.toHaveBeenCalled();
      expect(texts(intent)[0]).toMatch(/log in to Zalo first/);
    }
  });

  it("reports a failure in the room", async () => {
    const { ctx, intent } = makeCtx({
      runStickers: vi.fn(async () => {
        throw new Error("Zalo said no");
      }),
    });
    await send(ctx, "stickers");
    expect(texts(intent)).toContain("Command 'stickers' failed: Zalo said no");
  });
});
