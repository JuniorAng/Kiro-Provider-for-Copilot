const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parseRequestSchema, resolveRequestFields, thinkingConfigurationSchema } = require("../out/kiro/effort.js");
const { parseKiroModel, listAvailableModels } = require("../out/kiro/models.js");

const claudeSchema = {
  type: "object",
  properties: {
    thinking: { type: "object", properties: { type: { type: "string", enum: ["adaptive", "disabled"] } } },
    output_config: {
      type: "object",
      properties: {
        effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"], default: "high" },
      },
    },
    max_tokens: { type: "integer", maximum: 64000 },
  },
};

const gptSchema = {
  type: "object",
  properties: {
    reasoning: {
      type: "object",
      properties: {
        effort: { type: "string", enum: ["none", "low", "medium", "high", "xhigh", "max"], default: "medium" },
        summary: { type: "string", enum: ["auto", "none"] },
      },
    },
  },
};

const raw = (overrides = {}) => ({
  modelId: "claude-x",
  modelName: "Claude X",
  description: "d",
  tokenLimits: { maxInputTokens: 200000, maxOutputTokens: 8192 },
  supportedInputTypes: ["TEXT", "IMAGE"],
  rateUnit: "Credit",
  rateMultiplier: 1.3,
  additionalModelRequestFieldsSchema: claudeSchema,
  ...overrides,
});

test("adaptive Claude schema maps to anthropic thinking with disable and max tokens", () => {
  const parsed = parseRequestSchema(claudeSchema);
  assert.deepEqual(parsed, {
    thinking: {
      mode: "anthropic-adaptive",
      levels: ["none", "low", "medium", "high", "xhigh", "max"],
      default: "high",
      supportsDisable: true,
    },
    maxTokens: 64000,
  });
});

test("GPT effort schema maps to effort mode with none as disable", () => {
  const parsed = parseRequestSchema(gptSchema);
  assert.deepEqual(parsed, {
    thinking: {
      mode: "effort",
      levels: ["none", "low", "medium", "high", "xhigh", "max"],
      default: "medium",
      supportsDisable: true,
    },
  });
});

test("unknown schema yields no thinking controls", () => {
  assert.deepEqual(parseRequestSchema(undefined), {});
  assert.deepEqual(parseRequestSchema({ type: "object", properties: {} }), {});
});

test("parseKiroModel maps adaptive Claude model with image support and credit rate", () => {
  const model = parseKiroModel(raw());
  assert.equal(model.id, "claude-x");
  assert.equal(model.name, "Claude X");
  assert.equal(model.maxInputTokens, 200000);
  assert.equal(model.maxOutputTokens, 64000);
  assert.equal(model.supportsImages, true);
  assert.equal(model.rateMultiplier, 1.3);
  assert.equal(model.rateUnit, "Credit");
  assert.equal(model.thinking.mode, "anthropic-adaptive");
});

test("parseKiroModel without schema keeps token-limit output and no thinking", () => {
  const model = parseKiroModel(
    raw({ modelId: "auto", modelName: undefined, additionalModelRequestFieldsSchema: undefined, supportedInputTypes: ["TEXT"], rateUnit: "Other" }),
  );
  assert.equal(model.name, "auto");
  assert.equal(model.maxOutputTokens, 8192);
  assert.equal(model.supportsImages, false);
  assert.equal(model.rateMultiplier, undefined);
  assert.equal(model.thinking, undefined);
});

test("parseKiroModel skips models without id or valid token limits", () => {
  assert.equal(parseKiroModel(raw({ modelId: "" })), undefined);
  assert.equal(parseKiroModel(raw({ tokenLimits: { maxInputTokens: 0, maxOutputTokens: 1 } })), undefined);
  assert.equal(parseKiroModel(raw({ tokenLimits: { maxInputTokens: 1.5, maxOutputTokens: 1 } })), undefined);
  assert.equal(parseKiroModel(null), undefined);
});

test("resolveRequestFields handles picker values", () => {
  const adaptive = parseKiroModel(raw());
  const gpt = parseKiroModel(raw({ modelId: "gpt-x", additionalModelRequestFieldsSchema: gptSchema }));
  assert.deepEqual(resolveRequestFields(adaptive, { reasoningEffort: "low" }), {
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: "low" },
  });
  assert.deepEqual(resolveRequestFields(adaptive, { reasoningEffort: "none" }), { thinking: { type: "disabled" } });
  assert.equal(resolveRequestFields(adaptive, {}), undefined);
  assert.equal(resolveRequestFields(adaptive, { reasoningEffort: "bogus" }), undefined);
  assert.equal(resolveRequestFields(adaptive, undefined), undefined);
  assert.deepEqual(resolveRequestFields(gpt, { reasoningEffort: "none" }), { reasoning: { effort: "none" } });
  assert.deepEqual(resolveRequestFields(gpt, { reasoningEffort: "high" }), { reasoning: { effort: "high" } });
  const noDisable = parseKiroModel(
    raw({ additionalModelRequestFieldsSchema: { properties: { thinking: { properties: { type: { enum: ["adaptive"] } } }, output_config: { properties: { effort: { enum: ["low"] } } } } } }),
  );
  assert.equal(resolveRequestFields(noDisable, { reasoningEffort: "none" }), undefined);
});

test("thinkingConfigurationSchema lists levels with labels and default", () => {
  const adaptive = parseKiroModel(raw());
  const schema = thinkingConfigurationSchema(adaptive.thinking);
  const prop = schema.properties.reasoningEffort;
  assert.equal(schema.type, "object");
  assert.deepEqual(prop.enum, ["none", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(prop.enumItemLabels, ["None", "Low", "Medium", "High", "Extra High", "Max"]);
  assert.equal(prop.default, "high");
});

test("listAvailableModels pages with profileArn and bearer token, dedupes by id", async () => {
  const calls = [];
  const pages = [
    { models: [raw(), raw({ modelId: "bad" , tokenLimits: {} })], nextToken: "t1", defaultModel: { modelId: "claude-x" } },
    { models: [raw({ modelName: "dup" }), raw({ modelId: "gpt-x", additionalModelRequestFieldsSchema: gptSchema })], nextToken: "t1" },
  ];
  const fetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const page = pages.shift();
    return new Response(JSON.stringify(page), { status: 200 });
  };
  const result = await listAvailableModels({
    credential: { kind: "oauth", access: "tok-a", refresh: "r", expires: 0, region: "us-east-1", accountId: "a", kiroProfileArn: "arn:p" },
    fetch,
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://management.us-east-1.kiro.dev/");
  assert.equal(calls[0].headers["x-amz-target"], "KiroControlPlaneBearerService.ListAvailableModels");
  assert.equal(calls[0].headers.authorization, "Bearer tok-a");
  assert.equal(calls[0].body.profileArn, "arn:p");
  assert.equal(calls[0].body.origin, "KIRO_CLI");
  assert.equal(calls[1].body.nextToken, "t1");
  assert.deepEqual(result.models.map(m => m.id), ["claude-x", "gpt-x"]);
  assert.equal(result.models[0].name, "Claude X");
  assert.equal(result.defaultModelId, "claude-x");
});

test("listAvailableModels uses api key token and omits profileArn; empty list is valid", async () => {
  let seen;
  const fetch = async (_url, init) => {
    seen = { headers: init.headers, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({ models: [] }), { status: 200 });
  };
  const result = await listAvailableModels({
    credential: { kind: "api_key", token: "ksk_abc", region: "eu-central-1" },
    fetch,
  });
  assert.deepEqual(result, { models: [] });
  assert.equal(seen.headers.authorization, "Bearer ksk_abc");
  assert.equal(seen.headers.tokentype, "API_KEY");
  assert.equal("profileArn" in seen.body, false);
});
