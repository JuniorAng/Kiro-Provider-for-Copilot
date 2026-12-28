const test = require("node:test");
const assert = require("node:assert/strict");
const { DEFAULT_SESSION_EXPIRY_HOURS, sessionExpiresAt } = require("../out/auth/kiroAuth.js");

const now = 1_700_000_000_000;
const oidc = {
  kind: "oauth",
  access: "a",
  refresh: "r",
  expires: now + 3_600_000,
  authorizedAt: now,
  region: "us-east-1",
  accountId: "acct",
  kiroClientId: "cid",
  kiroClientSecret: "sec",
  kiroOidcRegion: "us-east-1",
  kiroProfileArn: "arn:aws:codewhisperer:us-east-1:1:profile/ABC",
};

test("session expiry counts from authorizedAt for OIDC logins", () => {
  assert.equal(DEFAULT_SESSION_EXPIRY_HOURS, 8);
  assert.equal(sessionExpiresAt(oidc), now + 8 * 3_600_000);
  assert.equal(sessionExpiresAt(oidc, 12), now + 12 * 3_600_000);
});

test("session countdown is absent for social logins, API keys and missing authorizedAt", () => {
  assert.equal(sessionExpiresAt({ ...oidc, kiroClientId: undefined }), undefined);
  assert.equal(sessionExpiresAt({ ...oidc, authorizedAt: undefined }), undefined);
  assert.equal(sessionExpiresAt({ kind: "api_key", token: "ksk_x", region: "us-east-1" }), undefined);
});
