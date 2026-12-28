/**
 * Kiro credit usage from `AmazonCodeWhispererService.GetUsageLimits`,
 * adapted from OMP's `usage/kiro.ts`. Pure: no vscode import.
 */
import type { KiroCredential } from "../types";
import { kiroManagementRequest } from "./wire";

export interface KiroUsageGrant {
  label: string;
  used: number;
  limit: number;
  expiresAt?: number;
}

export interface KiroUsageOverage {
  used: number;
  limit: number;
  charges?: number;
}

export interface KiroUsage {
  planName: string;
  used: number;
  /** Raw `currentUsage`, including overage; drives the percentage shown over 100%. */
  totalUsed: number;
  limit: number;
  resetsAt?: number;
  bonuses: KiroUsageGrant[];
  addOns: KiroUsageGrant[];
  overage?: KiroUsageOverage;
  fetchedAt: number;
}

type Obj = Record<string, unknown>;

const rec = (v: unknown): Obj | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : undefined;

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Prefer the fractional `…WithPrecision` counter over its rounded twin. */
function precise(record: Obj, key: string): number | undefined {
  return num(record[`${key}WithPrecision`]) ?? num(record[key]);
}

/** Timestamps arrive as epoch seconds; accept milliseconds too. */
function timestamp(value: unknown): number | undefined {
  const n = num(value);
  if (n === undefined || n <= 0) return undefined;
  return n > 1e12 ? n : n * 1000;
}

function parseGrants(list: unknown, fetchedAt: number): KiroUsageGrant[] {
  const grants: KiroUsageGrant[] = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const entry = rec(raw);
    if (!entry) continue;
    const used = precise(entry, "currentUsage");
    const limit = precise(entry, "usageLimit");
    const expiresAt = timestamp(entry.expiresAt);
    if (used === undefined || limit === undefined || limit <= 0) continue;
    if (expiresAt !== undefined && expiresAt <= fetchedAt) continue;
    const label = typeof entry.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim() : "Credits";
    grants.push({
      label,
      used,
      limit,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    });
  }
  return grants;
}

/**
 * Parse a GetUsageLimits response. `currentUsage` includes overage, so the
 * plan meter subtracts the overage counter to stay within the plan limit.
 * Null when the response has no readable credit breakdown.
 */
export function parseKiroUsage(payload: unknown, fetchedAt = Date.now()): KiroUsage | null {
  const body = rec(payload);
  if (!body || !Array.isArray(body.usageBreakdownList)) return null;
  const credit = body.usageBreakdownList.map(rec).find((entry) => entry?.resourceType === "CREDIT");
  if (!credit) return null;
  const rawUsed = precise(credit, "currentUsage");
  const limit = precise(credit, "usageLimit");
  if (rawUsed === undefined || limit === undefined || limit < 0) return null;

  const overageConfig = rec(body.overageConfiguration);
  const overageUsed = precise(credit, "currentOverages");
  const overageLimit = precise(credit, "overageCap");
  const overageEnabled =
    overageConfig?.overageStatus === "ENABLED" && overageLimit !== undefined && overageLimit > 0;
  const used = overageEnabled && overageUsed !== undefined ? Math.max(0, rawUsed - overageUsed) : rawUsed;

  const titleField = rec(body.subscriptionInfo)?.subscriptionTitle;
  const title = typeof titleField === "string" && titleField.trim() ? titleField.trim() : undefined;
  const planName = title ? title.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : "Kiro";
  const resetsAt = timestamp(credit.nextDateReset) ?? timestamp(body.nextDateReset);

  // Bonus grants need an ACTIVE status; add-ons are already active purchases.
  const activeBonuses = parseGrants(
    (Array.isArray(credit.bonuses) ? credit.bonuses : []).map(rec).filter((entry) => entry?.status === "ACTIVE"),
    fetchedAt,
  );
  const addOnMetadata = rec(credit.addOnMetadata);
  const currentAddOns = addOnMetadata?.addOns;
  const purchases =
    Array.isArray(currentAddOns) && currentAddOns.length > 0
      ? currentAddOns
      : Array.isArray(credit.overageCredits)
        ? credit.overageCredits
        : [];
  const addOns = parseGrants(purchases, fetchedAt);

  const charges = num(credit.overageCharges);
  return {
    planName,
    used,
    totalUsed: rawUsed,
    limit,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    bonuses: activeBonuses,
    addOns,
    ...(overageEnabled && overageLimit !== undefined
      ? {
          overage: {
            used: overageUsed ?? 0,
            limit: overageLimit,
            ...(charges !== undefined ? { charges } : {}),
          },
        }
      : {}),
    fetchedAt,
  };
}

/** Fetch the plan usage for a credential. Throws on HTTP failure so callers can refresh or log. */
export async function fetchKiroUsage(opts: {
  credential: KiroCredential;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}): Promise<KiroUsage | null> {
  const { credential } = opts;
  const token = credential.kind === "oauth" ? credential.access : credential.token;
  const profileArn = credential.kind === "oauth" ? credential.kiroProfileArn : undefined;
  const payload = await kiroManagementRequest({
    region: credential.region,
    token,
    target: "GetUsageLimits",
    body: { origin: "KIRO_CLI", ...(profileArn ? { profileArn } : {}), resourceType: "AGENTIC_REQUEST" },
    fetch: opts.fetch,
    signal: opts.signal,
  });
  return parseKiroUsage(payload);
}

/** Used share of the plan allowance, rounded; exceeds 100 when overage is active. */
export function usagePercent(usage: KiroUsage): number {
  if (usage.limit <= 0) return 100;
  return Math.max(0, Math.round((usage.totalUsed / usage.limit) * 100));
}

/** Compact credit count, e.g. "1K", "3.5K", "138.37". */
export function formatCreditCount(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  if (value >= 100) return `${Math.round(value)}`;
  if (value >= 10) return `${(Math.round(value * 10) / 10).toFixed(1)}`;
  return `${Math.round(value * 100) / 100}`;
}

/** Compact countdown from now to an epoch-ms time, e.g. "2D5H", "3H12M", "45M". */
export function formatResetDuration(epochMs: number, now = Date.now()): string {
  const minutes = Math.max(1, Math.ceil((epochMs - now) / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return `${days}D${hours}H`;
  if (hours > 0) return `${hours}H${mins}M`;
  return `${mins}M`;
}

/** One-line summary for notifications, e.g. "Kiro Pro: 446% · 4.5K credits · overage 3.5K credits · charges $138.37". */
export function usageSummaryText(usage: KiroUsage): string {
  const parts = [
    `${usage.planName}: ${usagePercent(usage)}%`,
    `${formatCreditCount(usage.totalUsed)} credits`,
  ];
  if (usage.overage) {
    parts.push(`overage ${formatCreditCount(usage.overage.used)} credits`);
    if (usage.overage.charges !== undefined) parts.push(`charges $${usage.overage.charges.toFixed(2)}`);
  }
  if (usage.resetsAt !== undefined) parts.push(`resets in ${formatResetDuration(usage.resetsAt)}`);
  return parts.join(" · ");
}
