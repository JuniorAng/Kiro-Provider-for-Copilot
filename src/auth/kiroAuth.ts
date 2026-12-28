/**
 * Kiro sign-in and token refresh: IAM Identity Center and Builder ID (SSO-OIDC device grant),
 * Google/GitHub (Kiro's social device flow), and `ksk_` API keys. Pure: no vscode import.
 * Adapted from OMP's registry/oauth/kiro.ts.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  combineSignals,
  isKiroRegion,
  KIRO_API_KEY_PREFIX,
  KIRO_BOOTSTRAP_REGIONS,
  KIRO_BUILDER_ID_PROFILE_ARN,
  KIRO_BUILDER_ID_REGION,
  KIRO_BUILDER_ID_START_URL,
  KIRO_CLI_SOCIAL_CLIENT_ID,
  KIRO_CLI_SOCIAL_HEADERS,
  KIRO_SCOPES,
  KIRO_SOCIAL_AUTH_URL,
  KIRO_SOCIAL_DEFAULT_PROFILE_ARN,
  kiroCliOidcHeaders,
  kiroManagementRequest,
  kiroProfileRegion,
  kiroProfileRegions,
} from "../kiro/wire";
import type { KiroApiKeyCredential, KiroCredential, KiroOAuthCredential } from "../types";

const REQUEST_TIMEOUT_MS = 30_000;
/** Access-token lifetime assumed when a token response names none (the social service omits it). */
const DEFAULT_TOKEN_LIFETIME_MS = 3_600_000;
/** RFC 8628: each `slow_down` lengthens the poll interval by five seconds. */
const SLOW_DOWN_STEP_MS = 5_000;
/** AWS SSO-OIDC refresh errors (`error`, or the `__type` exception name) no retry can fix. */
const DEFINITIVE_OIDC_ERRORS: Record<string, true> = {
  invalid_grant: true,
  InvalidGrantException: true,
  expired_token: true,
  ExpiredTokenException: true,
  invalid_client: true,
  InvalidClientException: true,
};

export class KiroAuthError extends Error {
  readonly definitive: boolean;
  readonly status?: number;

  constructor(message: string, opts: { definitive?: boolean; status?: number; cause?: unknown } = {}) {
    super(message, { cause: opts.cause });
    this.name = "KiroAuthError";
    this.definitive = opts.definitive ?? false;
    this.status = opts.status;
  }
}

export interface KiroProfile {
  arn: string;
  name?: string;
}

export interface LoginContext {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  onCode: (url: string, instructions: string) => void;
  onProgress?: (message: string) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  pickProfile?: (profiles: KiroProfile[]) => Promise<string | undefined>;
}

interface RequestOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

interface JsonResponse {
  ok: boolean;
  status: number;
  data: unknown;
}

interface Tokens {
  access: string;
  refresh: string;
  expires: number;
}

interface ProfileRow {
  kiroProfileArn: string;
  region: string;
  orgName?: string;
}

type PollStep<T> = { value: T } | { slow: boolean };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new KiroAuthError("Login cancelled");
}

function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new KiroAuthError("Login cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  opts: RequestOptions,
): Promise<JsonResponse> {
  throwIfCancelled(opts.signal);
  let res: Response;
  try {
    res = await (opts.fetch ?? fetch)(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: combineSignals(opts.signal, REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    throwIfCancelled(opts.signal);
    throw new KiroAuthError("Kiro request failed", { cause });
  }
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => undefined) };
}

function requireRecord(res: JsonResponse, what: string): Record<string, unknown> {
  if (!res.ok) throw new KiroAuthError(`${what}: HTTP ${res.status}`, { status: res.status });
  if (!isRecord(res.data)) throw new KiroAuthError(`${what}: invalid response`, { status: res.status });
  return res.data;
}

function str(data: Record<string, unknown>, key: string): string {
  const value = data[key];
  if (typeof value !== "string" || value.length === 0) throw new KiroAuthError(`Kiro response missing ${key}`);
  return value;
}

function positive(data: Record<string, unknown>, key: string): number {
  const value = data[key];
  if (typeof value !== "number" || !(value > 0)) throw new KiroAuthError(`Kiro response has invalid ${key}`);
  return value;
}

/**
 * Tokens from an OIDC or social token response. A refresh reply may omit the refresh
 * token (the current one is kept) and the lifetime (`expiresIn` seconds, else ISO `expiresAt`, else the default).
 */
function parseTokens(data: unknown, currentRefresh?: string): Tokens {
  if (!isRecord(data)) throw new KiroAuthError("Kiro returned invalid token data");
  const access = str(data, "accessToken");
  const refresh = typeof data.refreshToken === "string" && data.refreshToken ? data.refreshToken : currentRefresh;
  if (!refresh) throw new KiroAuthError("Kiro response missing refreshToken");
  const now = Date.now();
  const expiresAt = typeof data.expiresAt === "string" ? Date.parse(data.expiresAt) : Number.NaN;
  const expires =
    typeof data.expiresIn === "number" && data.expiresIn > 0
      ? now + data.expiresIn * 1000
      : expiresAt > now
        ? expiresAt
        : now + DEFAULT_TOKEN_LIFETIME_MS;
  return { access, refresh, expires };
}

async function pollDevice<T>(
  ctx: LoginContext,
  intervalSec: number,
  expiresSec: number,
  step: () => Promise<PollStep<T>>,
): Promise<T> {
  const deadline = Date.now() + expiresSec * 1000;
  const sleep = ctx.sleep ?? sleepFor;
  let intervalMs = intervalSec * 1000;
  while (Date.now() < deadline) {
    throwIfCancelled(ctx.signal);
    const result = await step();
    if ("value" in result) return result.value;
    if (result.slow) intervalMs += SLOW_DOWN_STEP_MS;
    await sleep(Math.min(intervalMs, deadline - Date.now()), ctx.signal);
  }
  throw new KiroAuthError("Device authorization timed out");
}

function profileRow(profileArn: string, orgName?: string): ProfileRow {
  const region = kiroProfileRegion(profileArn);
  if (!region) throw new KiroAuthError("Kiro profile ARN has no region");
  return { kiroProfileArn: profileArn, region, orgName };
}

async function listRegionProfiles(region: string, token: string, opts: RequestOptions): Promise<KiroProfile[]> {
  const profiles: KiroProfile[] = [];
  const seen = new Set<string>();
  let nextToken: string | undefined;
  do {
    const page = await kiroManagementRequest({
      region,
      token,
      target: "ListAvailableProfiles",
      body: nextToken ? { nextToken } : {},
      fetch: opts.fetch,
      signal: opts.signal,
    });
    if (!isRecord(page)) throw new KiroAuthError("ListAvailableProfiles: invalid response");
    for (const entry of Array.isArray(page.profiles) ? page.profiles : []) {
      if (!isRecord(entry) || typeof entry.arn !== "string" || !kiroProfileRegion(entry.arn)) continue;
      const name = typeof entry.profileName === "string" && entry.profileName ? entry.profileName : undefined;
      profiles.push({ arn: entry.arn, ...(name ? { name } : {}) });
    }
    const next = typeof page.nextToken === "string" ? page.nextToken : undefined;
    nextToken = next && !seen.has(next) ? next : undefined;
    if (nextToken) seen.add(nextToken);
  } while (nextToken);
  return profiles;
}

/**
 * Profiles visible across `regions`, deduplicated by ARN. An empty result counts only
 * when every region answered: a failed region may hold the account's only profile.
 */
async function listProfiles(opts: RequestOptions, token: string, regions: readonly string[]): Promise<KiroProfile[]> {
  const results = await Promise.allSettled(regions.map(region => listRegionProfiles(region, token, opts)));
  throwIfCancelled(opts.signal);
  const profiles = results.flatMap(result => (result.status === "fulfilled" ? result.value : []));
  const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (profiles.length === 0 && failed) {
    throw new KiroAuthError("Unable to discover Kiro profiles", { cause: failed.reason });
  }
  return [...new Map(profiles.map(profile => [profile.arn, profile])).values()];
}

async function chooseProfile(ctx: LoginContext, profiles: KiroProfile[], orgName?: string): Promise<ProfileRow> {
  const arn = profiles.length > 1 && ctx.pickProfile ? await ctx.pickProfile(profiles) : undefined;
  const profile = profiles.find(entry => entry.arn === arn) ?? profiles[0];
  return profileRow(profile.arn, profile.name ?? orgName);
}

function newCredential(tokens: Tokens, profile: ProfileRow): KiroOAuthCredential {
  return {
    kind: "oauth",
    access: tokens.access,
    refresh: tokens.refresh,
    expires: tokens.expires,
    authorizedAt: Date.now(),
    region: profile.region,
    accountId: randomUUID(),
    kiroProfileArn: profile.kiroProfileArn,
    orgName: profile.orgName,
  };
}

/** IAM Identity Center or Builder ID: register an OIDC client, run the device grant, then resolve the profile. */
async function deviceLogin(
  ctx: LoginContext,
  startUrl: string,
  oidcRegion: string,
  profileOf: (access: string) => Promise<ProfileRow>,
): Promise<KiroOAuthCredential> {
  const oidc = `https://oidc.${oidcRegion}.amazonaws.com`;
  const client = requireRecord(
    await postJson(
      `${oidc}/client/register`,
      { clientName: "Kiro CLI", clientType: "public", scopes: KIRO_SCOPES },
      kiroCliOidcHeaders({ attempt: 1, maxAttempts: 1 }),
      ctx,
    ),
    "Kiro client registration failed",
  );
  const clientId = str(client, "clientId");
  const clientSecret = str(client, "clientSecret");
  const device = requireRecord(
    await postJson(
      `${oidc}/device_authorization`,
      { clientId, clientSecret, startUrl },
      kiroCliOidcHeaders({ attempt: 1, maxAttempts: 1 }),
      ctx,
    ),
    "Kiro device authorization failed",
  );
  const deviceCode = str(device, "deviceCode");
  ctx.onCode(str(device, "verificationUriComplete"), `Confirm code ${str(device, "userCode")} in the browser`);
  ctx.onProgress?.("Waiting for device authorization...");
  const tokens = await pollDevice<Tokens>(
    ctx,
    positive(device, "interval"),
    positive(device, "expiresIn"),
    async () => {
      const res = await postJson(
        `${oidc}/token`,
        { clientId, clientSecret, deviceCode, grantType: "urn:ietf:params:oauth:grant-type:device_code" },
        kiroCliOidcHeaders({ attempt: 1, maxAttempts: 1 }),
        ctx,
      );
      const error = isRecord(res.data) ? res.data.error : undefined;
      if (error === "authorization_pending") return { slow: false };
      if (error === "slow_down") return { slow: true };
      return { value: parseTokens(requireRecord(res, "Kiro device authorization rejected")) };
    },
  );
  const profile = await profileOf(tokens.access);
  return {
    ...newCredential(tokens, profile),
    kiroClientId: clientId,
    kiroClientSecret: clientSecret,
    kiroOidcRegion: oidcRegion,
  };
}

export async function loginIdc(opts: LoginContext & { startUrl: string; region: string }): Promise<KiroOAuthCredential> {
  if (!URL.canParse(opts.startUrl) || new URL(opts.startUrl).protocol !== "https:") {
    throw new KiroAuthError("Invalid AWS access portal URL");
  }
  if (!isKiroRegion(opts.region)) throw new KiroAuthError("Invalid AWS Identity Center region");
  return deviceLogin(opts, opts.startUrl, opts.region, async access => {
    const profiles = await listProfiles(opts, access, kiroProfileRegions(opts.region));
    if (profiles.length === 0) throw new KiroAuthError("No Kiro profiles are available");
    return chooseProfile(opts, profiles);
  });
}

export function loginBuilder(opts: LoginContext): Promise<KiroOAuthCredential> {
  return deviceLogin(opts, KIRO_BUILDER_ID_START_URL, KIRO_BUILDER_ID_REGION, async () =>
    profileRow(KIRO_BUILDER_ID_PROFILE_ARN, "Builder ID"),
  );
}

/**
 * Google/GitHub through Kiro's social device flow. The completed poll's profile ARN wins;
 * otherwise a listed profile is chosen, and an account that lists none takes the default social profile.
 */
export async function loginSocial(opts: LoginContext & { provider: "Google" | "Github" }): Promise<KiroOAuthCredential> {
  const label = opts.provider === "Github" ? "GitHub" : "Google";
  const device = requireRecord(
    await postJson(
      `${KIRO_SOCIAL_AUTH_URL}/oauth/device/authorization`,
      { clientId: KIRO_CLI_SOCIAL_CLIENT_ID, loginProvider: opts.provider },
      KIRO_CLI_SOCIAL_HEADERS,
      opts,
    ),
    "Kiro device authorization failed",
  );
  const deviceCode = str(device, "deviceCode");
  opts.onCode(
    str(device, "verificationUriComplete"),
    `Confirm code ${str(device, "userCode")} in the browser and sign in with ${label}`,
  );
  opts.onProgress?.("Waiting for device authorization...");
  const completed = await pollDevice<Record<string, unknown>>(
    opts,
    positive(device, "intervalInMilliseconds") / 1000,
    positive(device, "expiresInMilliseconds") / 1000,
    async () => {
      const res = await postJson(
        `${KIRO_SOCIAL_AUTH_URL}/oauth/device/poll`,
        { deviceCode, clientId: KIRO_CLI_SOCIAL_CLIENT_ID },
        KIRO_CLI_SOCIAL_HEADERS,
        opts,
      );
      const data = requireRecord(res, "Kiro device poll failed");
      if (data.status === "authorization_pending") return { slow: false };
      if (data.status === "slow_down") return { slow: true };
      if (!data.accessToken) throw new KiroAuthError(`Kiro ${label} sign-in was not completed`);
      return { value: data };
    },
  );
  const tokens = parseTokens(completed);
  let profile: ProfileRow;
  if (typeof completed.profileArn === "string" && kiroProfileRegion(completed.profileArn)) {
    profile = profileRow(completed.profileArn, label);
  } else {
    const profiles = await listProfiles(opts, tokens.access, KIRO_BOOTSTRAP_REGIONS);
    profile =
      profiles.length > 0
        ? await chooseProfile(opts, profiles, label)
        : profileRow(KIRO_SOCIAL_DEFAULT_PROFILE_ARN, label);
  }
  return newCredential(tokens, profile);
}

/** Pin a `ksk_` key to `region`, or, without one, to the single bootstrap region whose model listing accepts it. */
export async function loginApiKey(opts: {
  token: string;
  region?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}): Promise<KiroApiKeyCredential> {
  const token = opts.token.trim();
  if (!token.startsWith(KIRO_API_KEY_PREFIX)) throw new KiroAuthError("Kiro API keys must use the ksk_… format");
  if (opts.region !== undefined) {
    if (!isKiroRegion(opts.region)) throw new KiroAuthError("Invalid Kiro region");
    return { kind: "api_key", token, region: opts.region };
  }
  const results = await Promise.allSettled(
    KIRO_BOOTSTRAP_REGIONS.map(region =>
      kiroManagementRequest({
        region,
        token,
        target: "ListAvailableModels",
        body: { origin: "KIRO_CLI" },
        fetch: opts.fetch,
        signal: opts.signal,
      }).then(() => region),
    ),
  );
  throwIfCancelled(opts.signal);
  const hits = results.flatMap(result => (result.status === "fulfilled" ? [result.value] : []));
  if (hits.length !== 1) {
    throw new KiroAuthError("Kiro API key did not resolve to one region; set the key's region explicitly");
  }
  return { kind: "api_key", token, region: hits[0] };
}

/**
 * Refresh an OAuth credential. A row without an OIDC client is a social login, refreshed by
 * Kiro's auth service, which may move it to another profile. Failures no retry can fix are `definitive`.
 */
export async function refreshCredential(
  current: KiroOAuthCredential,
  opts: RequestOptions = {},
): Promise<KiroOAuthCredential> {
  if (!current.kiroClientId) {
    const res = await postJson(
      `${KIRO_SOCIAL_AUTH_URL}/refreshToken`,
      { refreshToken: current.refresh },
      KIRO_CLI_SOCIAL_HEADERS,
      opts,
    );
    if (!res.ok) {
      const definitive = res.status === 400 || res.status === 401;
      throw new KiroAuthError(
        definitive
          ? `Kiro sign-in expired (HTTP ${res.status}); run 'Kiro: Sign In' again`
          : `Kiro refresh failed: HTTP ${res.status}`,
        { definitive, status: res.status },
      );
    }
    const moved = isRecord(res.data) ? res.data.profileArn : undefined;
    const profileArn = typeof moved === "string" && kiroProfileRegion(moved) ? moved : current.kiroProfileArn;
    const region = kiroProfileRegion(profileArn);
    if (!region) throw new KiroAuthError("Kiro refresh state is incomplete; run 'Kiro: Sign In' again", { definitive: true });
    return { ...current, ...parseTokens(res.data, current.refresh), kiroProfileArn: profileArn, region };
  }
  if (!current.kiroClientSecret || !current.kiroOidcRegion) {
    throw new KiroAuthError("Kiro refresh state is incomplete; run 'Kiro: Sign In' again", { definitive: true });
  }
  const res = await postJson(
    `https://oidc.${current.kiroOidcRegion}.amazonaws.com/token`,
    {
      grantType: "refresh_token",
      refreshToken: current.refresh,
      clientId: current.kiroClientId,
      clientSecret: current.kiroClientSecret,
    },
    kiroCliOidcHeaders({ attempt: 1, maxAttempts: 1 }),
    opts,
  );
  if (!res.ok) {
    const data = isRecord(res.data) ? res.data : {};
    const code = String(data.error ?? data.__type ?? "").split("#").at(-1) ?? "";
    const definitive = DEFINITIVE_OIDC_ERRORS[code] === true;
    throw new KiroAuthError(
      definitive ? `Kiro refresh was rejected (${code}); run 'Kiro: Sign In' again` : `Kiro refresh failed: HTTP ${res.status}`,
      { definitive, status: res.status },
    );
  }
  return { ...current, ...parseTokens(res.data, current.refresh) };
}

export function needsRefresh(credential: KiroCredential, leewayMs = 300_000, now = Date.now()): boolean {
  return credential.kind === "oauth" && credential.expires - leewayMs <= now;
}

/** Default AWS IAM Identity Center/Builder ID session lifetime in hours. */
export const DEFAULT_SESSION_EXPIRY_HOURS = 8;

/**
 * End of the interactive sign-in session (epoch ms). Access tokens refresh automatically;
 * this deadline is the OIDC/Builder ID session itself, which cannot be extended by refresh.
 */
export function sessionExpiresAt(
  credential: KiroCredential,
  hours = DEFAULT_SESSION_EXPIRY_HOURS,
): number | undefined {
  if (credential.kind !== "oauth" || !credential.kiroClientId || credential.authorizedAt === undefined) return undefined;
  return credential.authorizedAt + hours * 3_600_000;
}

export function credentialCacheKey(credential: KiroCredential): string {
  if (credential.kind === "oauth") {
    return `${credential.accountId}\0${credential.kiroProfileArn ?? ""}\0${credential.region}`;
  }
  const digest = createHash("sha256").update(credential.token + credential.region).digest("hex");
  return `api_key\0${digest}`;
}
