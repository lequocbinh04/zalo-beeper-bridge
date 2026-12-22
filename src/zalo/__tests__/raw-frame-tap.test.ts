// Raw ws frame tap (debug edit capture): decoding mirrors zca-js decodeEventData,
// handled cmds stay silent, unhandled ones are logged decoded.
import { webcrypto } from "node:crypto";
import { deflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { decodeWsData, inspectRawFrame } from "../raw-frame-tap.ts";

function frame(cmd: number, subCmd: number, body: unknown): Buffer {
  const header = Buffer.alloc(4);
  header[0] = 1;
  header.writeUInt16LE(cmd, 1);
  header[3] = subCmd;
  return Buffer.concat([header, Buffer.from(JSON.stringify(body))]);
}

describe("decodeWsData", () => {
  it("decodes plain (0) and base64+zlib (1) payloads", async () => {
    expect(await decodeWsData({ data: JSON.stringify({ a: 1 }), encrypt: 0 }, undefined)).toEqual({ a: 1 });
    const b64 = deflateSync(Buffer.from(JSON.stringify({ b: 2 }))).toString("base64");
    expect(await decodeWsData({ data: b64, encrypt: 1 }, undefined)).toEqual({ b: 2 });
  });

  it("decrypts AES-GCM (2) with the session cipher key", async () => {
    const rawKey = webcrypto.getRandomValues(new Uint8Array(32));
    const key = await webcrypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt"]);
    const iv = webcrypto.getRandomValues(new Uint8Array(16));
    const aad = webcrypto.getRandomValues(new Uint8Array(16));
    const plain = new Uint8Array(deflateSync(Buffer.from(JSON.stringify({ edit: "?" }))));
    const sealed = new Uint8Array(await webcrypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 }, key, plain));
    const data = encodeURIComponent(Buffer.concat([iv, aad, sealed]).toString("base64"));

    expect(await decodeWsData({ data, encrypt: 2 }, Buffer.from(rawKey).toString("base64"))).toEqual({ edit: "?" });
    expect(await decodeWsData({ data, encrypt: 2 }, undefined)).toMatchObject({ undecodable: expect.any(String) });
  });
});

describe("inspectRawFrame", () => {
  it("stays silent for cmds zca-js handles and logs the rest decoded", async () => {
    const log = vi.fn();
    await inspectRawFrame(frame(501, 0, { data: "{}", encrypt: 0 }), undefined, log);
    // cmd 551 DMs are handled since zca-js 2.4.0 (2.2.0 dropped them)
    await inspectRawFrame(frame(551, 0, { data: JSON.stringify({ msgs: [{ msgId: "1" }] }), encrypt: 0 }), undefined, log);
    expect(log).not.toHaveBeenCalled();

    await inspectRawFrame(frame(569, 0, { data: JSON.stringify({ edit: { msgId: "1" } }), encrypt: 0 }), undefined, log);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("cmd=569"), JSON.stringify({ edit: { msgId: "1" } }));
  });

  it("never throws on garbage", async () => {
    const log = vi.fn();
    await inspectRawFrame(Buffer.from([1, 0x39, 0x02, 0, 0x7b]), undefined, log); // cmd 569, body "{"
    await inspectRawFrame("not a buffer", undefined, log);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain("could not be parsed");
  });
});
