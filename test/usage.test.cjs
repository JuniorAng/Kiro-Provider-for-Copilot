const test = require("node:test");
const assert = require("node:assert/strict");
const {
  parseKiroUsage,
  usagePercent,
  formatCreditCount,
  formatResetDuration,
  usageSummaryText,
  fetchKiroUsage,
} = require("../out/kiro/usage.js");

const live = {
  nextDateReset: 1.7987616e9,
  overageConfiguration: { overageStatus: "ENABLED" },
  subscriptionInfo: { subscriptionTitle: "KIRO PRO", type: "Q_DEVELOPER_STANDALONE_PRO" },
  usageBreakdownList: [
    {
      bonuses: [],
      currentOverages: 3459,
      currentOveragesWithPrecision: 3459.2,
      currentUsage: 4459,
      currentUsageWithPrecision: 4459.2,
      displayName: "Credit",
      displayNamePlural: "Credits",
      nextDateReset: 1.7987616e9,
      overageCap: 10000,
      overageCapWithPrecision: 10000.0,
      overageCharges: 138.368017374996,
      overageCredits: [],
      overageRate: 0.04,
      resourceType: "CREDIT",
      usageLimit: 1000,
      usageLimitWithPrecision: 1000.0,
    },
  ],
};

test("parses live response, subtracting overage from the plan meter", () => {
  const fetchedAt = 1_798_000_000_000;
  const usage = parseKiroUsage(live, fetchedAt);
  assert.equal(usage.planName, "Kiro Pro");
  assert.equal(usage.used, 1000);
  assert.equal(usage.totalUsed, 4459.2);
  assert.equal(usage.limit, 1000);
  assert.equal(usage.resetsAt, 1.7987616e12);
  assert.equal(usage.overage.used, 3459.2);
  assert.equal(usage.overage.limit, 10000);
  assert.equal(usage.overage.charges, 138.368017374996);
  assert.equal(usagePercent(usage), 446);
});

test("plan meter stays raw when overage is disabled", () => {
  const usage = parseKiroUsage(
    {
      subscriptionInfo: { subscriptionTitle: "KIRO FREE" },
      usageBreakdownList: [{ resourceType: "CREDIT", currentUsageWithPrecision: 25.5, usageLimitWithPrecision: 50, nextDateReset: 1.7987616e9 }],
    },
    1_700_000_000_000,
  );
  assert.equal(usage.planName, "Kiro Free");
  assert.equal(usage.used, 25.5);
  assert.equal(usage.totalUsed, 25.5);
  assert.equal(usage.limit, 50);
  assert.equal(usage.overage, undefined);
  assert.equal(usagePercent(usage), 51);
});

test("keeps active bonuses and unexpired add-ons, skips expired ones", () => {
  const fetchedAt = 1_700_000_000_000;
  const usage = parseKiroUsage(
    {
      usageBreakdownList: [
        {
          resourceType: "CREDIT",
          currentUsageWithPrecision: 10,
          usageLimitWithPrecision: 100,
          bonuses: [
            { status: "ACTIVE", displayName: "Welcome bonus", currentUsage: 3, usageLimit: 20, expiresAt: 1_700_500_000 },
            { status: "EXHAUSTED", displayName: "Old bonus", currentUsage: 5, usageLimit: 5 },
          ],
          addOnMetadata: {
            addOns: [
              { currentUsageWithPrecision: 1, usageLimitWithPrecision: 10, expiresAt: 1_700_100_000 },
              { currentUsageWithPrecision: 2, usageLimitWithPrecision: 10, expiresAt: 1_600_000_000 },
            ],
          },
        },
      ],
    },
    fetchedAt,
  );
  assert.equal(usage.bonuses.length, 1);
  assert.equal(usage.bonuses[0].label, "Welcome bonus");
  assert.equal(usage.bonuses[0].expiresAt, 1_700_500_000_000);
  assert.equal(usage.addOns.length, 1);
  assert.equal(usage.addOns[0].expiresAt, 1_700_100_000_000);
});

test("returns null for unreadable payloads", () => {
  assert.equal(parseKiroUsage({}), null);
  assert.equal(parseKiroUsage({ usageBreakdownList: [] }), null);
  assert.equal(parseKiroUsage({ usageBreakdownList: [{ resourceType: "CREDIT", currentUsage: 1 }] }), null);
});

test("formats counts, reset durations and summary", () => {
  assert.equal(formatCreditCount(1000), "1.0K");
  assert.equal(formatCreditCount(3459.2), "3.5K");
  assert.equal(formatCreditCount(138.368), "138");
  assert.equal(formatCreditCount(4.5), "4.5");
  assert.equal(formatResetDuration(1_700_000_000_000 + 2 * 86_400_000 + 5 * 3_600_000, 1_700_000_000_000), "2D5H");
  assert.equal(formatResetDuration(1_700_000_000_000 + 3 * 3_600_000 + 12 * 60_000, 1_700_000_000_000), "3H12M");
  assert.equal(formatResetDuration(1_700_000_000_000 + 45_000, 1_700_000_000_000), "1M");
  const usage = parseKiroUsage(live, 1_798_000_000_000);
  const summary = usageSummaryText(usage);
  assert.match(summary, /Kiro Pro: 446% · 4\.5K credits/);
  assert.match(summary, /overage 3\.5K credits/);
  assert.match(summary, /charges \$138\.37/);
  assert.doesNotMatch(summary, /1\.0K \/ 1\.0K|10\.0K/);
});

test("requests GetUsageLimits with profileArn for oauth and omits it for api keys", async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(live), { status: 200, headers: { "content-type": "application/json" } });
  };
  const oauth = await fetchKiroUsage({
    credential: { kind: "oauth", access: "tok", refresh: "r", expires: 0, region: "us-east-1", accountId: "a", kiroProfileArn: "arn:aws:codewhisperer:us-east-1:1:profile/P" },
    fetch: fakeFetch,
  });
  assert.equal(oauth.planName, "Kiro Pro");
  assert.equal(calls[0].url, "https://management.us-east-1.kiro.dev/");
  assert.equal(calls[0].headers["x-amz-target"], "AmazonCodeWhispererService.GetUsageLimits");
  assert.equal(calls[0].body.profileArn, "arn:aws:codewhisperer:us-east-1:1:profile/P");
  assert.equal(calls[0].body.resourceType, "AGENTIC_REQUEST");

  await fetchKiroUsage({ credential: { kind: "api_key", token: "ksk_x", region: "eu-central-1" }, fetch: fakeFetch });
  assert.equal(calls[1].url, "https://management.eu-central-1.kiro.dev/");
  assert.equal(calls[1].body.profileArn, undefined);
  assert.equal(calls[1].headers.tokentype, "API_KEY");
});
