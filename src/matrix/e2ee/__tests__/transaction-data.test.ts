// Transaction field extraction: stable + unstable MSC2409/MSC3202 keys as bbctl
// proxy re-encodes them (mautrix-go appservice.Transaction), filtered to our device.
import { describe, expect, it } from "vitest";
import { extractCryptoData, hasCryptoData } from "../transaction-data.ts";

const BOT = "@sh-zalobot:beeper.local";
const DEV = "BRIDGEDEV";

describe("extractCryptoData", () => {
  it("reads the stable keys", () => {
    const data = extractCryptoData(
      {
        events: [],
        to_device: [{ type: "m.room.encrypted", sender: "@o:beeper.com", content: {}, to_user_id: BOT, to_device_id: DEV }],
        device_lists: { changed: ["@o:beeper.com"], left: ["@gone:beeper.com"] },
        device_one_time_keys_count: { [BOT]: { [DEV]: { signed_curve25519: 12 } } },
        device_unused_fallback_key_types: { [BOT]: { [DEV]: ["signed_curve25519"] } },
      },
      BOT,
      DEV,
    );
    expect(data.toDevice).toHaveLength(1);
    expect(data.changed).toEqual(["@o:beeper.com"]);
    expect(data.left).toEqual(["@gone:beeper.com"]);
    expect(data.otkCounts).toEqual({ signed_curve25519: 12 });
    expect(data.unusedFallbackKeys).toEqual(["signed_curve25519"]);
    expect(hasCryptoData(data)).toBe(true);
  });

  it("falls back to the unstable keys", () => {
    const data = extractCryptoData(
      {
        events: [],
        "de.sorunome.msc2409.to_device": [{ type: "m.room_key_request", sender: "@o:beeper.com", content: {} }],
        "org.matrix.msc3202.device_lists": { changed: ["@o:beeper.com"] },
        "org.matrix.msc3202.device_one_time_keys_count": { [BOT]: { [DEV]: { signed_curve25519: 3 } } },
        "org.matrix.msc3202.device_unused_fallback_key_types": { [BOT]: { [DEV]: [] } },
      },
      BOT,
      DEV,
    );
    expect(data.toDevice).toHaveLength(1);
    expect(data.changed).toEqual(["@o:beeper.com"]);
    expect(data.left).toEqual([]);
    expect(data.otkCounts).toEqual({ signed_curve25519: 3 });
    expect(data.unusedFallbackKeys).toEqual([]); // present-but-empty ≠ absent
  });

  it("drops to-device messages and counts addressed to other appservice users/devices", () => {
    const data = extractCryptoData(
      {
        to_device: [
          { type: "m.room.encrypted", sender: "@o:x", content: {}, to_user_id: "@sh-zalo_1:beeper.local", to_device_id: "GHOSTDEV" },
          { type: "m.room.encrypted", sender: "@o:x", content: {}, to_user_id: BOT, to_device_id: "OLDDEVICE" },
        ],
        device_one_time_keys_count: { [BOT]: { OLDDEVICE: { signed_curve25519: 1 } } },
      },
      BOT,
      DEV,
    );
    expect(data.toDevice).toEqual([]);
    expect(data.otkCounts).toBeNull();
    expect(hasCryptoData(data)).toBe(false);
  });

  it("reads an empty entry for our device as zero one-time keys left (mautrix omits zero counts)", () => {
    const data = extractCryptoData({ device_one_time_keys_count: { [BOT]: { [DEV]: {} } } }, BOT, DEV);
    expect(data.otkCounts).toEqual({ signed_curve25519: 0 });
    expect(hasCryptoData(data)).toBe(true);
  });

  it("is empty for an ordinary transaction", () => {
    const data = extractCryptoData({ events: [{ type: "m.room.message" }] }, BOT, DEV);
    expect(hasCryptoData(data)).toBe(false);
    expect(data.unusedFallbackKeys).toBeNull();
  });
});
