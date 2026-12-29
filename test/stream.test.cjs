const { test } = require("node:test");
const assert = require("node:assert/strict");
const { streamKiroChat, toUsagePayload } = require("../out/kiro/stream.js");
const { encodeEventStreamFrame } = require("../out/kiro/eventstream.js");

const enc = new TextEncoder();
const frame = (eventType, payload) =>
  encodeEventStreamFrame({ ":message-type": "event", ":event-type": eventType, ":content-type": "application/json" }, enc.encode(JSON.stringify(payload)));
const exception = (type, payload) =>
  encodeEventStreamFrame({ ":message-type": "exception", ":exception-type": type }, enc.encode(JSON.stringify(payload)));

const oauth = (access = "tok-1") => ({
  kind: "oauth",
  access,
  refresh: "r",
  expires: 0,
  region: "us-east-1",
  accountId: "a",
  kiroProfileArn: "arn:aws:codewhisperer:us-east-1:1:profile/P",
});

function responseWith(frames) {
  const bytes = Buffer.concat(frames.map((f) => Buffer.from(f)));
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(bytes));
        controller.close();
      },
    }),
    { status: 200 },
  );
}

const jsonError = (status, body) => new Response(JSON.stringify(body), { status });

const messages = [{ role: 1, content: [{ value: "hi" }] }];

async function collect(gen) {
  const events = [];
  for await (const ev of gen) events.push(ev);
  return events;
}

test("streams text, reasoning, tool fragments, metadata, context and credits", async () => {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push({ url, init });
    return responseWith([
      frame("reasoningContentEvent", { text: "think", signature: "sig" }),
      frame("assistantResponseEvent", { content: "Hello" }),
      frame("assistantResponseEvent", { content: "" }),
      frame("toolUseEvent", { toolUseId: "t1", name: "x".repeat(70), input: '{"a":' }),
      frame("toolUseEvent", { toolUseId: "t1", input: "1}", stop: true }),
      frame("metadataEvent", {
        stopReason: "END_TURN",
        tokenUsage: { uncachedInputTokens: 5, outputTokens: 7, cacheReadInputTokens: 1, cacheWriteInputTokens: 2 },
      }),
      frame("contextUsageEvent", { contextUsagePercentage: 12.5 }),
      frame("meteringEvent", { unit: "credit", usage: 0.25 }),
      frame("meteringEvent", { unit: "credit", usage: 0.5 }),
    ]);
  };
  const events = await collect(
    streamKiroChat({ getToken: async () => oauth(), modelId: "m", messages, fetch, conversationId: "c" }),
  );
  assert.equal(seen[0].url, "https://runtime.us-east-1.kiro.dev/");
  assert.equal(seen[0].init.headers.authorization, "Bearer tok-1");
  const body = JSON.parse(seen[0].init.body);
  assert.equal(body.profileArn, "arn:aws:codewhisperer:us-east-1:1:profile/P");

  const alias = events.find((e) => e.type === "toolCall");
  assert.deepEqual(events, [
    { type: "reasoning", text: "think", signature: "sig" },
    { type: "text", text: "Hello" },
    { type: "toolCall", id: "t1", name: "x".repeat(70), input: { a: 1 } },
    {
      type: "end",
      stopReason: "END_TURN",
      refusal: undefined,
      tokenUsage: { uncachedInputTokens: 5, outputTokens: 7, cacheReadInputTokens: 1, cacheWriteInputTokens: 2 },
      credits: 0.75,
      contextUsagePercentage: 12.5,
    },
  ]);
  assert.ok(alias);
});

test("maps shortened tool names back to the original name", async () => {
  const long = "x".repeat(70);
  const crypto = require("node:crypto");
  const short = `${"x".repeat(55)}_${crypto.createHash("sha256").update(long).digest("hex").slice(0, 8)}`;
  const fetch = async () =>
    responseWith([
      frame("toolUseEvent", { toolUseId: "t1", name: short, input: { q: 1 }, stop: true }),
      frame("metadataEvent", { stopReason: "TOOL_USE" }),
    ]);
  const events = await collect(
    streamKiroChat({
      getToken: async () => oauth(),
      modelId: "m",
      messages: [{ role: 1, content: [{ value: "hi" }] }, { role: 2, content: [{ callId: "t0", name: long, input: {} }] }],
      tools: [{ name: long }],
      fetch,
    }),
  );
  assert.equal(events[0].name, long);
});

test("retries once with a forced token refresh after 403", async () => {
  const tokens = [];
  let calls = 0;
  const fetch = async (url, init) => {
    calls++;
    if (calls === 1) return jsonError(403, { __type: "AccessDenied", message: "no" });
    return responseWith([frame("assistantResponseEvent", { content: "ok" })]);
  };
  const events = await collect(
    streamKiroChat({
      getToken: async (force) => {
        tokens.push(force);
        return oauth(force ? "fresh" : "stale");
      },
      modelId: "m",
      messages,
      fetch,
      backoffMs: () => 0,
    }),
  );
  assert.deepEqual(tokens, [undefined, true]);
  assert.equal(calls, 2);
  assert.equal(events[0].text, "ok");
});

test("retries a 500 then succeeds", async () => {
  let calls = 0;
  const fetch = async () => {
    calls++;
    if (calls === 1) return new Response("boom", { status: 500 });
    return responseWith([frame("assistantResponseEvent", { content: "done" })]);
  };
  const waits = [];
  const events = await collect(
    streamKiroChat({
      getToken: async () => oauth(),
      modelId: "m",
      messages,
      fetch,
      backoffMs: (attempt) => {
        waits.push(attempt);
        return 0;
      },
    }),
  );
  assert.equal(calls, 2);
  assert.deepEqual(waits, [1]);
  assert.equal(events[0].text, "done");
});

test("does not retry after visible output", async () => {
  let calls = 0;
  const fetch = async () => {
    calls++;
    return responseWith([
      frame("assistantResponseEvent", { content: "partial" }),
      exception("InternalServerException", { message: "gone" }),
    ]);
  };
  const gen = streamKiroChat({ getToken: async () => oauth(), modelId: "m", messages, fetch, backoffMs: () => 0 });
  const first = await gen.next();
  assert.equal(first.value.text, "partial");
  await assert.rejects(gen.next(), /InternalServerException|gone/);
  assert.equal(calls, 1);
});

test("throws a KiroHttpError status for an in-stream throttle exception", async () => {
  const fetch = async () => responseWith([exception("ThrottlingException", { message: "slow" })]);
  await assert.rejects(
    collect(streamKiroChat({ getToken: async () => oauth(), modelId: "m", messages, fetch, maxAttempts: 1 })),
    (err) => err.status === 429,
  );
});

test("throws when a tool call completes with malformed JSON", async () => {
  const fetch = async () =>
    responseWith([frame("toolUseEvent", { toolUseId: "t1", name: "x", input: '{"a":', stop: true })]);
  await assert.rejects(
    collect(streamKiroChat({ getToken: async () => oauth(), modelId: "m", messages, fetch })),
    /malformed JSON/,
  );
});

test("throws when the stream has no visible output", async () => {
  const fetch = async () => responseWith([frame("metadataEvent", { stopReason: "END_TURN" })]);
  await assert.rejects(
    collect(streamKiroChat({ getToken: async () => oauth(), modelId: "m", messages, fetch })),
    /empty response/,
  );
});

test("usage payload uses real token counts when Kiro reports them", () => {
  assert.deepEqual(
    toUsagePayload({ uncachedInputTokens: 100, outputTokens: 20, cacheReadInputTokens: 30, cacheWriteInputTokens: 5 }, 999),
    {
      prompt_tokens: 135,
      completion_tokens: 20,
      total_tokens: 155,
      prompt_tokens_details: { cached_tokens: 30 },
    },
  );
});

test("usage payload ignores fallback prompt tokens when tokenUsage is reported", () => {
  assert.deepEqual(
    toUsagePayload({ uncachedInputTokens: 100, outputTokens: 20, cacheReadInputTokens: 30, cacheWriteInputTokens: 5 }, 7),
    {
      prompt_tokens: 135,
      completion_tokens: 20,
      total_tokens: 155,
      prompt_tokens_details: { cached_tokens: 30 },
    },
  );
});

test("usage payload uses fallback prompt tokens when tokenUsage is missing", () => {
  assert.deepEqual(toUsagePayload(undefined, 25000), {
    prompt_tokens: 25000,
    completion_tokens: 0,
    total_tokens: 25000,
    prompt_tokens_details: { cached_tokens: 0 },
  });
});

test("usage payload uses fallback prompt tokens when tokenUsage is zero", () => {
  assert.deepEqual(
    toUsagePayload({ uncachedInputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 }, 10000),
    { prompt_tokens: 10000, completion_tokens: 0, total_tokens: 10000, prompt_tokens_details: { cached_tokens: 0 } },
  );
});

test("usage payload is omitted when tokenUsage is missing and fallback is zero", () => {
  assert.equal(toUsagePayload(undefined, 0), undefined);
});

test("aborts quietly", async () => {
  const controller = new AbortController();
  const fetch = async (url, init) => {
    controller.abort();
    const err = new Error("aborted");
    err.name = "AbortError";
    throw err;
  };
  const events = await collect(
    streamKiroChat({ getToken: async () => oauth(), modelId: "m", messages, fetch, signal: controller.signal }),
  );
  assert.deepEqual(events, []);
});
