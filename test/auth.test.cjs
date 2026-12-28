const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const auth = require("../out/auth/kiroAuth.js");

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Successive [status, body] replies for one route; the last reply repeats. */
function seq(...items) {
  let i = 0;
  return () => {
    const [status, body] = items[Math.min(i, items.length - 1)];
    i += 1;
    return json(status, body);
  };
}

/** Fake fetch: the first route whose substring matches the URL answers; every call is recorded. */
function fakeFetch(routes) {
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = String(input);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, body });
    const route = routes.find(([match]) => url.includes(match));
    if (!route) throw new Error(`unexpected fetch ${url}`);
    return route[1]();
  };
  return { fetch, calls };
}

const ctx = (fetch, extra = {}) => ({ fetch, sleep: async () => {}, onCode: () => {}, ...extra });

const PROFILE_1 = "arn:aws:codewhisperer:us-east-1:111111111111:profile/AAAA1111";
const PROFILE_2 = "arn:aws:codewhisperer:us-east-1:111111111111:profile/BBBB2222";
const SOCIAL_DEFAULT = "arn:aws:codewhisperer:us-east-1:699475941385:profile/EHGA3GRVQMUK";
const NO_PROFILES = [200, { profiles: [] }];

const oauthCred = (over = {}) => ({
  kind: "oauth",
  access: "old-access",
  refresh: "old-refresh",
  expires: 0,
  region: "us-east-1",
  accountId: "acct",
  kiroProfileArn: PROFILE_1,
  ...over,
});

const oidcCred = (over = {}) =>
  oauthCred({ kiroClientId: "cid", kiroClientSecret: "csec", kiroOidcRegion: "us-east-1", ...over });

describe("KiroAuthError", () => {
  test("takes message first and defaults definitive to false", () => {
    const err = new auth.KiroAuthError("boom", { status: 401 });
    assert.equal(err.message, "boom");
    assert.equal(err.definitive, false);
    assert.equal(err.status, 401);
  });
});

describe("token expiry", () => {
  test("expiresIn seconds sets expiry relative to now", async () => {
    const { fetch } = fakeFetch([
      ["/refreshToken", seq([200, { accessToken: "A", refreshToken: "R2", expiresIn: 120 }])],
    ]);
    const before = Date.now();
    const next = await auth.refreshCredential(oauthCred(), { fetch });
    assert.equal(next.access, "A");
    assert.equal(next.refresh, "R2");
    assert.ok(next.expires >= before + 120_000 && next.expires <= Date.now() + 120_000);
  });

  test("expiresAt ISO is used when expiresIn is absent", async () => {
    const at = new Date(Date.now() + 600_000).toISOString();
    const { fetch } = fakeFetch([["/refreshToken", seq([200, { accessToken: "A", expiresAt: at }])]]);
    const next = await auth.refreshCredential(oauthCred(), { fetch });
    assert.equal(next.expires, Date.parse(at));
  });

  test("one-hour default lifetime when the response names none", async () => {
    const { fetch } = fakeFetch([["/refreshToken", seq([200, { accessToken: "A" }])]]);
    const before = Date.now();
    const next = await auth.refreshCredential(oauthCred(), { fetch });
    assert.ok(next.expires >= before + 3_600_000 && next.expires <= Date.now() + 3_600_000);
  });
});

describe("loginIdc", () => {
  test("device grant polls past pending and uses the picked profile", async () => {
    const { fetch, calls } = fakeFetch([
      ["/client/register", seq([200, { clientId: "cid", clientSecret: "csec" }])],
      [
        "/device_authorization",
        seq([
          200,
          {
            deviceCode: "dc",
            userCode: "UC",
            verificationUriComplete: "https://verify",
            interval: 1,
            expiresIn: 60,
          },
        ]),
      ],
      [
        "/token",
        seq(
          [400, { error: "authorization_pending" }],
          [200, { accessToken: "A", refreshToken: "R", expiresIn: 3600 }],
        ),
      ],
      [
        "management.us-east-1",
        seq([
          200,
          {
            profiles: [
              { arn: PROFILE_1, profileName: "One" },
              { arn: PROFILE_2, profileName: "Two" },
            ],
          },
        ]),
      ],
      ["management.eu-central-1", seq(NO_PROFILES)],
    ]);
    const codes = [];
    const cred = await auth.loginIdc(
      ctx(fetch, {
        startUrl: "https://example.awsapps.com/start",
        region: "us-east-1",
        onCode: (url, text) => codes.push([url, text]),
        pickProfile: async profiles => profiles[1].arn,
      }),
    );
    assert.equal(cred.kind, "oauth");
    assert.equal(cred.access, "A");
    assert.equal(cred.refresh, "R");
    assert.equal(cred.kiroProfileArn, PROFILE_2);
    assert.equal(cred.region, "us-east-1");
    assert.equal(cred.kiroClientId, "cid");
    assert.equal(cred.kiroClientSecret, "csec");
    assert.equal(cred.kiroOidcRegion, "us-east-1");
    assert.equal(typeof cred.authorizedAt, "number");
    assert.match(cred.accountId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(codes, [["https://verify", "Confirm code UC in the browser"]]);
    const register = calls.find(c => c.url.endsWith("/client/register")).body;
    assert.deepEqual(register.scopes, [
      "codewhisperer:completions",
      "codewhisperer:analysis",
      "codewhisperer:conversations",
    ]);
  });

  test("rejects a non-https start URL before any request", async () => {
    const { fetch, calls } = fakeFetch([]);
    await assert.rejects(
      auth.loginIdc(ctx(fetch, { startUrl: "http://insecure.example", region: "us-east-1" })),
      auth.KiroAuthError,
    );
    assert.equal(calls.length, 0);
  });
});

describe("loginSocial", () => {
  const social = routes =>
    fakeFetch([
      [
        "/oauth/device/authorization",
        seq([
          200,
          {
            deviceCode: "dc",
            userCode: "UC",
            verificationUriComplete: "https://verify",
            intervalInMilliseconds: 1000,
            expiresInMilliseconds: 60_000,
          },
        ]),
      ],
      ...routes,
    ]);

  test("happy path takes the profile ARN from the completed poll", async () => {
    const { fetch, calls } = social([
      [
        "/oauth/device/poll",
        seq(
          [200, { status: "authorization_pending" }],
          [200, { accessToken: "A", refreshToken: "R", expiresIn: 3600, profileArn: PROFILE_1 }],
        ),
      ],
    ]);
    const cred = await auth.loginSocial(ctx(fetch, { provider: "Google" }));
    assert.equal(cred.access, "A");
    assert.equal(cred.refresh, "R");
    assert.equal(cred.kiroProfileArn, PROFILE_1);
    assert.equal(cred.region, "us-east-1");
    assert.equal(cred.kiroClientId, undefined);
    assert.equal(calls.some(c => c.url.includes("ListAvailable") || c.url.includes("management.")), false);
  });

  test("falls back to the default social profile when no profile is listed", async () => {
    const { fetch } = social([
      ["/oauth/device/poll", seq([200, { accessToken: "A", refreshToken: "R", expiresIn: 3600 }])],
      ["management.us-east-1", seq(NO_PROFILES)],
      ["management.eu-central-1", seq(NO_PROFILES)],
    ]);
    const cred = await auth.loginSocial(ctx(fetch, { provider: "Github" }));
    assert.equal(cred.kiroProfileArn, SOCIAL_DEFAULT);
    assert.equal(cred.orgName, "GitHub");
  });
});

describe("refreshCredential", () => {
  test("social refresh keeps the current refresh token when the reply omits it", async () => {
    const { fetch } = fakeFetch([["/refreshToken", seq([200, { accessToken: "A2", expiresIn: 3600 }])]]);
    const next = await auth.refreshCredential(oauthCred(), { fetch });
    assert.equal(next.access, "A2");
    assert.equal(next.refresh, "old-refresh");
    assert.equal(next.kiroProfileArn, PROFILE_1);
  });

  test("social refresh takes a profile ARN the service moved the login to", async () => {
    const { fetch } = fakeFetch([
      ["/refreshToken", seq([200, { accessToken: "A2", expiresIn: 3600, profileArn: PROFILE_2 }])],
    ]);
    const next = await auth.refreshCredential(oauthCred(), { fetch });
    assert.equal(next.kiroProfileArn, PROFILE_2);
  });

  test("OIDC refresh posts the refresh_token grant and keeps the refresh token", async () => {
    const { fetch, calls } = fakeFetch([
      ["oidc.us-east-1.amazonaws.com/token", seq([200, { accessToken: "A3", expiresIn: 3600 }])],
    ]);
    const next = await auth.refreshCredential(oidcCred(), { fetch });
    assert.equal(next.access, "A3");
    assert.equal(next.refresh, "old-refresh");
    assert.equal(next.kiroClientId, "cid");
    assert.equal(calls[0].body.grantType, "refresh_token");
  });

  test("OIDC invalid_grant is definitive", async () => {
    const { fetch } = fakeFetch([
      ["oidc.us-east-1.amazonaws.com/token", seq([400, { error: "invalid_grant" }])],
    ]);
    await assert.rejects(auth.refreshCredential(oidcCred(), { fetch }), err => {
      assert.ok(err instanceof auth.KiroAuthError);
      assert.equal(err.definitive, true);
      assert.equal(err.status, 400);
      assert.ok(!err.message.includes("old-refresh"));
      return true;
    });
  });

  test("OIDC __type exception name is matched after the namespace", async () => {
    const { fetch } = fakeFetch([
      [
        "oidc.us-east-1.amazonaws.com/token",
        seq([400, { __type: "com.amazonaws.ssooidc#ExpiredTokenException" }]),
      ],
    ]);
    await assert.rejects(auth.refreshCredential(oidcCred(), { fetch }), err => err.definitive === true);
  });

  test("a transient OIDC failure is not definitive", async () => {
    const { fetch } = fakeFetch([["oidc.us-east-1.amazonaws.com/token", seq([503, {}])]]);
    await assert.rejects(auth.refreshCredential(oidcCred(), { fetch }), err => {
      assert.equal(err.definitive, false);
      assert.equal(err.status, 503);
      return true;
    });
  });
});

describe("needsRefresh", () => {
  const now = 1_000_000;
  test("oauth expiring inside the default five-minute leeway needs refresh", () => {
    assert.equal(auth.needsRefresh(oauthCred({ expires: now + 299_999 }), undefined, now), true);
    assert.equal(auth.needsRefresh(oauthCred({ expires: now + 300_001 }), undefined, now), false);
  });

  test("a custom leeway is honored", () => {
    assert.equal(auth.needsRefresh(oauthCred({ expires: now + 5_000 }), 10_000, now), true);
  });

  test("api keys never need refresh", () => {
    const key = { kind: "api_key", token: "ksk_x", region: "us-east-1" };
    assert.equal(auth.needsRefresh(key, 300_000, 0), false);
  });
});

describe("credentialCacheKey", () => {
  test("oauth key joins account, profile ARN and region", () => {
    assert.equal(auth.credentialCacheKey(oauthCred()), `acct\0${PROFILE_1}\0us-east-1`);
  });

  test("api key is a hash that differs by region and omits the token", () => {
    const token = "ksk_secret_value";
    const key = auth.credentialCacheKey({ kind: "api_key", token, region: "us-east-1" });
    const digest = createHash("sha256").update(token + "us-east-1").digest("hex");
    assert.equal(key, `api_key\0${digest}`);
    assert.ok(!key.includes(token));
    assert.notEqual(key, auth.credentialCacheKey({ kind: "api_key", token, region: "eu-central-1" }));
  });
});

describe("loginApiKey", () => {
  test("probes bootstrap regions and pins the single one that accepts the key", async () => {
    const { fetch, calls } = fakeFetch([
      ["management.us-east-1", seq([200, { models: [] }])],
      ["management.eu-central-1", seq([403, { message: "denied" }])],
    ]);
    const cred = await auth.loginApiKey({ token: " ksk_abc ", fetch });
    assert.deepEqual(cred, { kind: "api_key", token: "ksk_abc", region: "us-east-1" });
    assert.deepEqual(calls[0].body, { origin: "KIRO_CLI" });
  });

  test("fails when no region or several regions accept the key", async () => {
    const { fetch } = fakeFetch([
      ["management.us-east-1", seq([200, { models: [] }])],
      ["management.eu-central-1", seq([200, { models: [] }])],
    ]);
    await assert.rejects(auth.loginApiKey({ token: "ksk_abc", fetch }), auth.KiroAuthError);
  });

  test("rejects keys without the ksk_ prefix", async () => {
    await assert.rejects(auth.loginApiKey({ token: "sk_abc" }), auth.KiroAuthError);
  });
});
