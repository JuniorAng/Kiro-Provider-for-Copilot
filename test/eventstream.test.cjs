const test = require("node:test");
const assert = require("node:assert/strict");
const {
  encodeEventStreamFrame,
  decodeFrame,
  decodeEventStream,
  crc32,
  EventStreamError,
} = require("../out/kiro/eventstream.js");

async function* chunks(...items) {
  for (const item of items) yield item;
}

test("encodes and decodes one frame", () => {
  const payload = new TextEncoder().encode(JSON.stringify({ content: "hello" }));
  const frame = encodeEventStreamFrame(
    { ":event-type": "assistantResponseEvent", ":message-type": "event" },
    payload,
  );
  const msg = decodeFrame(frame);
  assert.equal(msg.headers[":event-type"], "assistantResponseEvent");
  assert.equal(msg.headers[":message-type"], "event");
  assert.equal(new TextDecoder().decode(msg.payload), JSON.stringify({ content: "hello" }));
});

test("decodes frames split across chunk boundaries", async () => {
  const a = encodeEventStreamFrame({ ":event-type": "a" }, new TextEncoder().encode("{}"));
  const b = encodeEventStreamFrame({ ":event-type": "b" }, new TextEncoder().encode("{\"x\":1}"));
  const all = new Uint8Array(a.length + b.length);
  all.set(a);
  all.set(b, a.length);
  const pieces = [
    all.subarray(0, 7),
    all.subarray(7, a.length + 3),
    all.subarray(a.length + 3),
  ];
  const out = [];
  for await (const m of decodeEventStream(chunks(...pieces))) out.push(m);
  assert.equal(out.length, 2);
  assert.equal(out[0].headers[":event-type"], "a");
  assert.equal(out[1].headers[":event-type"], "b");
  assert.equal(new TextDecoder().decode(out[1].payload), "{\"x\":1}");
});

test("rejects bad CRC", () => {
  const frame = encodeEventStreamFrame({ ":event-type": "x" }, new Uint8Array([1, 2, 3]));
  frame[frame.length - 1] ^= 0xff;
  assert.throws(() => decodeFrame(frame), EventStreamError);
});

test("rejects truncated trailing frame", async () => {
  const frame = encodeEventStreamFrame({ ":event-type": "x" }, new Uint8Array([1]));
  await assert.rejects(async () => {
    for await (const _ of decodeEventStream(chunks(frame.subarray(0, frame.length - 2)))) {
      // consume
    }
  }, EventStreamError);
});

test("crc32 matches known value", () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
});
