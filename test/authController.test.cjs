const test = require("node:test");
const assert = require("node:assert/strict");
const { KiroAuthController } = require("../out/authController.js");
const { KIRO_BUILDER_ID_PROFILE_ARN } = require("../out/kiro/wire.js");

function fakeSecrets(entries = {}) {
  const map = new Map(Object.entries(entries));
  return {
    map,
    get: async (key) => map.get(key),
    store: async (key, value) => {
      map.set(key, value);
    },
    delete: async (key) => {
      map.delete(key);
    },
  };
}

const idcCred = {
  kind: "oauth",
  access: "a",
  refresh: "r",
  expires: Date.now() + 3600_000,
  region: "us-east-1",
  accountId: "acct",
  kiroClientId: "cid",
  kiroClientSecret: "sec",
  kiroOidcRegion: "ap-southeast-1",
  kiroProfileArn: "arn:aws:codewhisperer:us-east-1:1:profile/ABC",
};

test("derives preferences from existing IdC, Builder ID and API key credentials", async () => {
  const secrets = fakeSecrets({ "kiroProvider.credential": JSON.stringify(idcCred) });
  const controller = new KiroAuthController(secrets);
  assert.deepEqual(await controller.preferences(), {
    method: "idc",
    idcRegion: "ap-southeast-1",
    lastProfileArn: "arn:aws:codewhisperer:us-east-1:1:profile/ABC",
  });

  const builderSecrets = fakeSecrets({
    "kiroProvider.credential": JSON.stringify({ ...idcCred, kiroOidcRegion: "us-east-1", kiroProfileArn: KIRO_BUILDER_ID_PROFILE_ARN }),
  });
  assert.deepEqual(await new KiroAuthController(builderSecrets).preferences(), {
    method: "builder",
    lastProfileArn: KIRO_BUILDER_ID_PROFILE_ARN,
  });

  const keySecrets = fakeSecrets({
    "kiroProvider.credential": JSON.stringify({ kind: "api_key", token: "ksk_x", region: "eu-central-1" }),
  });
  assert.deepEqual(await new KiroAuthController(keySecrets).preferences(), {
    method: "apikey",
    apiKeyRegion: "eu-central-1",
  });
});

test("merges and trims preferences, preserving fields from earlier sign-ins", async () => {
  const secrets = fakeSecrets();
  const controller = new KiroAuthController(secrets);
  await controller.savePreferences({ method: "idc", idcStartUrl: "  https://x.awsapps.com/start  " });
  await controller.savePreferences({ idcRegion: " us-east-1 " });
  assert.deepEqual(await controller.preferences(), {
    method: "idc",
    idcStartUrl: "https://x.awsapps.com/start",
    idcRegion: "us-east-1",
  });
});

test("migrates existing oauth credentials with an authorizedAt timestamp", async () => {
  const secrets = fakeSecrets({ "kiroProvider.credential": JSON.stringify(idcCred) });
  const controller = new KiroAuthController(secrets);
  const cred = await controller.current();
  assert.equal(typeof cred.authorizedAt, "number");
  const stored = JSON.parse(secrets.map.get("kiroProvider.credential"));
  assert.equal(stored.authorizedAt, cred.authorizedAt);
});

test("sign-out removes credential only and keeps remembered login info", async () => {
  const secrets = fakeSecrets({ "kiroProvider.credential": JSON.stringify(idcCred) });
  const controller = new KiroAuthController(secrets);
  await controller.savePreferences({ method: "idc", idcStartUrl: "https://x.awsapps.com/start", idcRegion: "ap-southeast-1" });
  await controller.clear();
  assert.equal(await controller.current(), undefined);
  assert.deepEqual(await controller.preferences(), {
    method: "idc",
    idcStartUrl: "https://x.awsapps.com/start",
    idcRegion: "ap-southeast-1",
    lastProfileArn: "arn:aws:codewhisperer:us-east-1:1:profile/ABC",
  });
});

test("ignores malformed preference data and invalid methods", async () => {
  const secrets = fakeSecrets({ "kiroProvider.loginPreferences": "{not json" });
  const controller = new KiroAuthController(secrets);
  assert.deepEqual(await controller.preferences(), {});

  secrets.map.set("kiroProvider.loginPreferences", JSON.stringify({ method: "wrong", idcRegion: "  ", apiKeyRegion: "us-east-1" }));
  assert.deepEqual(await controller.preferences(), { apiKeyRegion: "us-east-1" });
});
