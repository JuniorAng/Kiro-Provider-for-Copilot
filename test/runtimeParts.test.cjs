const test = require("node:test");
const assert = require("node:assert/strict");
const {
  runtimeThinkingPartCtor,
  runtimeDataPartCtor,
  isDataPartValue,
} = require("../out/runtimeParts.js");

class FakeThinking {
  constructor(value, id, metadata) {
    this.value = value;
    this.id = id;
    this.metadata = metadata;
  }
}

class FakeData {
  constructor(data, mimeType) {
    this.data = data;
    this.mimeType = mimeType;
  }
}

test("thinking part constructor is resolved only when the runtime exposes a function", () => {
  const ctor = runtimeThinkingPartCtor({ LanguageModelThinkingPart: FakeThinking });
  assert.equal(ctor, FakeThinking);
  assert.equal(new ctor("hmm").value, "hmm");

  assert.equal(runtimeThinkingPartCtor({}), undefined);
  assert.equal(runtimeThinkingPartCtor({ LanguageModelThinkingPart: undefined }), undefined);
  assert.equal(runtimeThinkingPartCtor({ LanguageModelThinkingPart: {} }), undefined);
  assert.equal(runtimeThinkingPartCtor(null), undefined);
  assert.equal(runtimeThinkingPartCtor(undefined), undefined);
});

test("data part constructor is guarded and falls back to a shape check", () => {
  assert.equal(runtimeDataPartCtor({ LanguageModelDataPart: FakeData }), FakeData);
  assert.equal(runtimeDataPartCtor({}), undefined);
  assert.equal(runtimeDataPartCtor({ LanguageModelDataPart: "nope" }), undefined);

  const bytes = new Uint8Array([1, 2, 3]);
  assert.equal(isDataPartValue({ LanguageModelDataPart: FakeData }, new FakeData(bytes, "image/png")), true);
  assert.equal(isDataPartValue({ LanguageModelDataPart: FakeData }, { value: "text" }), false);

  // Older runtime without LanguageModelDataPart: shape check still recognizes data parts.
  assert.equal(isDataPartValue({}, { mimeType: "usage", data: bytes }), true);
  assert.equal(isDataPartValue({}, { mimeType: "usage", data: "nope" }), false);
  assert.equal(isDataPartValue({}, null), false);
  assert.equal(isDataPartValue({}, new FakeThinking("x")), false);
});
