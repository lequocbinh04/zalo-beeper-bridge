// `history [days]` bot command: argument parsing, progress relay into the management
// room, and gating — the sync itself is SyncManager.runHistory (tested separately).
import { describe, expect, it, vi } from "vitest";
import type { Bridge, Intent, WeakEvent } from "matrix-appservice-bridge";
import { botCommandsIdle, handleBotEvent, type BotCommandContext } from "../bot-commands.ts";

const OWNER = "@owner:beeper.local";
const BOT = "@sh-zalobot:beeper.local";
const ROOM = "!mgmt:beeper.local";

function makeCtx(opts: { loggedIn?: boolean; runHistory?: BotCommandContext["runHistory"] } = {}) {
  const intent = { sendText: vi.fn(async (_room: string, _text: string) => ({})), join: vi.fn(async () => {}) };
  const bridge = { getIntent: () => intent as unknown as Intent, getBot: () => ({ getUserId: () => BOT }) } as unknown as Bridge;
  const runHistory =
    opts.runHistory ??
    vi.fn(async (_days: number | undefined, report: (text: string) => Promise<void>) => {
      await report("Confirm the sync on your phone…");
      return "History sync done.";
    });
  const ctx = { bridge, zalo: { isLoggedIn: opts.loggedIn ?? true }, ownerUserId: OWNER, runHistory } as unknown as BotCommandContext;
  return { ctx, intent, runHistory: runHistory as ReturnType<typeof vi.fn> };
}

async function send(ctx: BotCommandContext, body: string, sender = OWNER): Promise<boolean> {
  const consumed = await handleBotEvent(ctx, { type: "m.room.message", sender, room_id: ROOM, event_id: "$c", content: { body } } as unknown as WeakEvent);
  await botCommandsIdle();
  return consumed;
}

const texts = (intent: { sendText: ReturnType<typeof vi.fn> }) => intent.sendText.mock.calls.map((c) => c[1] as string);

describe("history command", () => {
  it("runs with the default range and relays progress, then the summary", async () => {
    const { ctx, intent, runHistory } = makeCtx();
    expect(await send(ctx, "history")).toBe(true);
    expect(runHistory).toHaveBeenCalledWith(undefined, expect.any(Function));
    expect(texts(intent)).toEqual(["Confirm the sync on your phone…", "History sync done."]);
  });

  it("passes a day count, case- and space-insensitively", async () => {
    const { ctx, runHistory } = makeCtx();
    await send(ctx, "  History   30 ");
    expect(runHistory).toHaveBeenCalledWith(30, expect.any(Function));
  });

  it("answers bad arguments with usage instead of syncing", async () => {
    for (const body of ["history abc", "history 0", "history 3 4", "history -5"]) {
      const { ctx, intent, runHistory } = makeCtx();
      await send(ctx, body);
      expect(runHistory).not.toHaveBeenCalled();
      expect(texts(intent)[0]).toMatch(/^Usage: history \[days\]/);
    }
  });

  it("needs a Zalo login", async () => {
    const { ctx, intent, runHistory } = makeCtx({ loggedIn: false });
    await send(ctx, "history");
    expect(runHistory).not.toHaveBeenCalled();
    expect(texts(intent)[0]).toMatch(/log in to Zalo first/);
  });

  it("is owner-only, and other commands still refuse arguments", async () => {
    const { ctx, runHistory } = makeCtx();
    expect(await send(ctx, "history", "@stranger:beeper.local")).toBe(false);
    expect(await send(ctx, "sync now")).toBe(false);
    expect(runHistory).not.toHaveBeenCalled();
  });

  it("reports a crash of the run in the room", async () => {
    const { ctx, intent } = makeCtx({
      runHistory: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    await send(ctx, "history 7");
    expect(texts(intent)).toContain("Command 'history' failed: boom");
  });
});
