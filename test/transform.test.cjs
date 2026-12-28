const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { transformKiroRequest } = require("../out/kiro/transform.js");

const user = (...content) => ({ role: 1, content });
const assistant = (...content) => ({ role: 2, content });
const system = (...content) => ({ role: 3, content });
const text = (value) => ({ value });
const call = (callId, name, input) => ({ callId, name, input });
const result = (callId, ...content) => ({ callId, content });
const opts = (messages, extra = {}) => ({ modelId: "claude-x", messages, conversationId: "conv-1", ...extra });

const userInput = (body) => body.conversationState.currentMessage.userInputMessage;

test("folds system text into the first user turn", () => {
  const { body } = transformKiroRequest(opts([system(text("Be brief.")), user(text("hi"))]));
  assert.equal(userInput(body).content, "Be brief.\n\nhi");
  assert.equal(body.conversationState.history, undefined);
});

test("keeps turns alternating and ends on the user turn", () => {
  const { body } = transformKiroRequest(
    opts([user(text("a")), user(text("b")), assistant(text("c")), assistant(text("d")), user(text("e")), assistant(text("f"))]),
  );
  const history = body.conversationState.history;
  assert.deepEqual(
    history.map((h) => (h.userInputMessage ? "user" : "assistant")),
    ["user", "assistant", "user", "assistant"],
  );
  assert.equal(history[0].userInputMessage.content, "a\nb");
  assert.equal(history[1].assistantResponseMessage.content, "c\nd");
  assert.equal(userInput(body).content, "(no content)");
});

test("starts with a user turn when the transcript opens with the assistant", () => {
  const { body } = transformKiroRequest(opts([assistant(text("hello"))]));
  assert.equal(body.conversationState.history[0].userInputMessage.content, "(no content)");
  assert.equal(body.conversationState.history[1].assistantResponseMessage.content, "hello");
});

test("pairs tool results with the previous tool use when tools are declared", () => {
  const { body } = transformKiroRequest(
    opts(
      [user(text("run")), assistant(call("t1", "read", { path: "a" })), user(result("t1", text("file body")))],
      { tools: [{ name: "read", description: "Read", inputSchema: { type: "object" } }] },
    ),
  );
  const history = body.conversationState.history;
  assert.deepEqual(history[1].assistantResponseMessage.toolUses, [
    { toolUseId: "t1", name: "read", input: { path: "a" } },
  ]);
  assert.deepEqual(userInput(body).userInputMessageContext.toolResults, [
    { toolUseId: "t1", content: [{ text: "file body" }], status: "success" },
  ]);
});

test("inlines tool calls and results as text when no tools are declared", () => {
  const { body } = transformKiroRequest(
    opts([
      user(text("run")),
      assistant(text("ok"), call("t1", "read", { path: "a" })),
      user(result("t1", text("boom")), text("next")),
    ]),
  );
  const history = body.conversationState.history;
  assert.equal(
    history[1].assistantResponseMessage.content,
    'ok\n[Tool: read (t1)]\n{"path":"a"}',
  );
  assert.equal(history[1].assistantResponseMessage.toolUses, undefined);
  assert.equal(userInput(body).content, "next\n[Tool Result (t1)]\nboom");
  assert.equal(userInput(body).userInputMessageContext, undefined);
});

test("marks inlined error tool results", () => {
  const { body } = transformKiroRequest(
    opts([
      user(text("run")),
      assistant(call("t1", "read", {})),
      user({ callId: "t1", content: [text("bad")], isError: true }),
    ]),
  );
  assert.equal(userInput(body).content, "[Tool Result (t1)] [error]\nbad");
});

test("sanitizes tool schemas and forces a top-level object", () => {
  const { body } = transformKiroRequest(
    opts([user(text("x"))], {
      tools: [
        {
          name: "a",
          inputSchema: {
            type: "object",
            additionalProperties: false,
            required: [],
            properties: { n: { type: "number", additionalProperties: true, required: ["n"] } },
          },
        },
        { name: "b", description: "  ", inputSchema: {} },
      ],
    }),
  );
  const [a, b] = userInput(body).userInputMessageContext.tools;
  assert.deepEqual(a.toolSpecification.inputSchema.json, {
    type: "object",
    properties: { n: { type: "number", required: ["n"] } },
  });
  assert.deepEqual(b.toolSpecification.inputSchema.json, { type: "object", properties: {} });
  assert.equal(b.toolSpecification.description, "Tool: b");
});

test("shortens long tool names and maps them back", () => {
  const long = "x".repeat(70);
  const hash = createHash("sha256").update(long).digest("hex").slice(0, 8);
  const alias = `${"x".repeat(55)}_${hash}`;
  const { body, toolNameReverseMap } = transformKiroRequest(
    opts([user(text("x")), assistant(call("t1", long, {})), user(result("t1", text("ok")))], {
      tools: [{ name: long }],
    }),
  );
  assert.equal(alias.length, 64);
  assert.equal(userInput(body).userInputMessageContext.tools[0].toolSpecification.name, alias);
  assert.equal(body.conversationState.history[1].assistantResponseMessage.toolUses[0].name, alias);
  assert.equal(toolNameReverseMap.get(alias), long);
  assert.equal(toolNameReverseMap.size, 1);
});

test("throws on duplicate tool names", () => {
  assert.throws(
    () => transformKiroRequest(opts([user(text("x"))], { tools: [{ name: "dup" }, { name: "dup" }] })),
    /duplicate tool name/,
  );
});

test("declares placeholder tools for historical tool uses not in the current tools", () => {
  const { body } = transformKiroRequest(
    opts([user(text("x")), assistant(call("t1", "retired", { a: 1 })), user(result("t1", text("ok")))], {
      tools: [{ name: "current", description: "Now" }],
    }),
  );
  const tools = userInput(body).userInputMessageContext.tools;
  assert.deepEqual(
    tools.map((t) => t.toolSpecification.name),
    ["current", "retired"],
  );
  assert.deepEqual(tools[1].toolSpecification.description, "Tool used in conversation history.");
  assert.deepEqual(tools[1].toolSpecification.inputSchema.json, { type: "object", properties: {} });
});

test("sends images only on the current user turn in the right format", () => {
  const png = new Uint8Array([1, 2, 3]);
  const { body } = transformKiroRequest(
    opts([
      user({ mimeType: "image/png", data: png }, text("old")),
      assistant(text("seen")),
      user(text("now"), { mimeType: "image/jpg", data: new Uint8Array([9]) }),
    ]),
  );
  assert.equal(body.conversationState.history[0].userInputMessage.images, undefined);
  assert.deepEqual(userInput(body).images, [{ format: "jpeg", source: { bytes: "CQ==" } }]);
  assert.throws(
    () => transformKiroRequest(opts([user({ mimeType: "image/bmp", data: png })])),
    /does not support image type/,
  );
});

test("reads text data parts and drops thinking parts", () => {
  const json = new TextEncoder().encode('{"a":1}');
  const { body } = transformKiroRequest(
    opts([
      user({ value: "secret", id: "k", metadata: {} }, { mimeType: "application/json", data: json }, text("q")),
    ]),
  );
  assert.equal(userInput(body).content, '{"a":1}\nq');
});

test("builds the request body with profileArn and requestFields", () => {
  const { body } = transformKiroRequest(
    opts([user(text("hi"))], { profileArn: "arn:aws:codewhisperer:us-east-1:1:profile/P", requestFields: { reasoning: { effort: "high" } } }),
  );
  assert.equal(body.agentMode, "vibe");
  assert.equal(body.profileArn, "arn:aws:codewhisperer:us-east-1:1:profile/P");
  assert.deepEqual(body.additionalModelRequestFields, { reasoning: { effort: "high" } });
  const state = body.conversationState;
  assert.equal(state.chatTriggerType, "MANUAL");
  assert.equal(state.agentTaskType, "vibe");
  assert.equal(state.conversationId, "conv-1");
  assert.deepEqual(userInput(body), { content: "hi", modelId: "claude-x", origin: "KIRO_CLI" });
  assert.equal(state.history, undefined);
});

test("omits profileArn and empty requestFields", () => {
  const { body } = transformKiroRequest(opts([user(text("hi"))], { requestFields: {} }));
  assert.equal("profileArn" in body, false);
  assert.equal("additionalModelRequestFields" in body, false);
});
