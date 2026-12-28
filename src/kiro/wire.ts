/**
 * Kiro wire constants, hosts, and headers, adapted from OMP's
 * `@oh-my-pi/pi-catalog/src/wire/kiro.ts` and `kiro-cli.ts`.
 * No vscode import: usable from pure tests.
 */

export const KIRO_API_KEY_PREFIX = "ksk_";
export const KIRO_BOOTSTRAP_REGIONS = ["us-east-1", "eu-central-1"] as const;

export const KIRO_CLI_APP_VERSION = "3.2.0";
export const KIRO_CLI_SOCIAL_CLIENT_ID = "Kiro-CLI";
export const KIRO_SOCIAL_AUTH_URL = "https://prod.us-east-1.auth.desktop.kiro.dev";
export const KIRO_BUILDER_ID_START_URL = "https://view.awsapps.com/start";
export const KIRO_BUILDER_ID_REGION = "us-east-1";
export const KIRO_BUILDER_ID_PROFILE_ARN =
  "arn:aws:codewhisperer:us-east-1:638616132270:profile/AAAACCCCXXXX";
export const KIRO_SOCIAL_DEFAULT_PROFILE_ARN =
  "arn:aws:codewhisperer:us-east-1:699475941385:profile/EHGA3GRVQMUK";
export const KIRO_SCOPES = [
  "codewhisperer:completions",
  "codewhisperer:analysis",
  "codewhisperer:conversations",
] as const;

const REGION = /^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/;
const PROFILE_ARN =
  /^arn:aws(?:-us-gov)?:codewhisperer:([a-z]{2}(?:-[a-z0-9]+)+-\d+):\d+:profile\/[A-Za-z0-9_-]+$/;

export function isKiroRegion(value: unknown): value is string {
  return typeof value === "string" && REGION.test(value);
}

export function kiroProfileRegion(profileArn: unknown): string | undefined {
  return typeof profileArn === "string" ? PROFILE_ARN.exec(profileArn)?.[1] : undefined;
}

export function kiroProfileRegions(oidcRegion: string): readonly string[] {
  return oidcRegion.startsWith("us-gov-") ? ["us-gov-west-1", "us-gov-east-1"] : KIRO_BOOTSTRAP_REGIONS;
}

export function kiroRuntimeBaseUrl(region: string): string {
  return `https://runtime.${region}.kiro.dev/`;
}

export function kiroManagementBaseUrl(region: string): string {
  return `https://management.${region}.kiro.dev/`;
}

export type KiroCliOperation =
  | "GenerateAssistantResponse"
  | "ListAvailableModels"
  | "ListAvailableProfiles"
  | "GetUsageLimits";

interface SdkClient {
  api: string;
  features: string;
  appVersion: boolean;
  target: string;
}

const OPERATIONS: Readonly<Record<KiroCliOperation, SdkClient>> = {
  GenerateAssistantResponse: {
    target: "AmazonCodeWhispererStreamingService.GenerateAssistantResponse",
    api: "api/codewhispererstreaming/0.1.19636",
    features: "F",
    appVersion: true,
  },
  ListAvailableModels: {
    target: "KiroControlPlaneBearerService.ListAvailableModels",
    api: "api/kirocontrolplanebearer/0.1.0",
    features: "F,C",
    appVersion: true,
  },
  ListAvailableProfiles: {
    target: "AmazonCodeWhispererService.ListAvailableProfiles",
    api: "api/codewhispererruntime/0.1.19636",
    features: "F",
    appVersion: true,
  },
  GetUsageLimits: {
    target: "AmazonCodeWhispererService.GetUsageLimits",
    api: "api/codewhispererruntime/0.1.19636",
    features: "F",
    appVersion: true,
  },
};

const SSO_OIDC_CLIENT: Omit<SdkClient, "target"> = {
  api: "api/ssooidc/1.100.0",
  features: "E,N",
  appVersion: false,
};

const AWS_SDK_RUST_UA = "aws-sdk-rust/1.6.0 ua/2.1";
const RUST_LANG = "lang/rust/1.94.1";
const KIRO_CLI_APP = "app/AmazonQ-For-CLI";
const KIRO_CODEWHISPERER_OPTOUT = "true";

const OS_FAMILY =
  ({ linux: "linux", darwin: "macos", win32: "windows" } as Record<string, string>)[process.platform] ??
  "other";

export interface KiroCliAttempt {
  attempt: number;
  maxAttempts: number;
}

function userAgents(client: Omit<SdkClient, "target">): {
  "user-agent": string;
  "x-amz-user-agent": string;
} {
  const base = `${AWS_SDK_RUST_UA} ${client.api} os/${OS_FAMILY} ${RUST_LANG}`;
  return {
    "user-agent": client.appVersion
      ? `${base} md/appVersion-${KIRO_CLI_APP_VERSION} ${KIRO_CLI_APP}`
      : `${base} m/${client.features} ${KIRO_CLI_APP}`,
    "x-amz-user-agent": `${base} m/${client.features} ${KIRO_CLI_APP}`,
  };
}

function sdkRequest(attempt: KiroCliAttempt): Record<string, string> {
  return {
    "amz-sdk-request": `attempt=${attempt.attempt}; max=${attempt.maxAttempts}`,
    "amz-sdk-invocation-id": crypto.randomUUID(),
    accept: "*/*",
    "accept-encoding": "gzip",
  };
}

/** Headers for one bearer-authenticated AWS JSON 1.0 call. */
export function kiroCliServiceHeaders(
  operation: KiroCliOperation,
  token: string,
  attempt: KiroCliAttempt,
): Record<string, string> {
  const client = OPERATIONS[operation];
  return {
    "content-type": "application/x-amz-json-1.0",
    "x-amz-target": client.target,
    ...userAgents(client),
    "x-amzn-codewhisperer-optout": KIRO_CODEWHISPERER_OPTOUT,
    ...(operation === "GenerateAssistantResponse"
      ? {
          "x-amzn-kiro-attempt": `${attempt.attempt};max=${attempt.maxAttempts}`,
          "x-amzn-kiro-fallback": "0;max=0",
        }
      : {}),
    authorization: `Bearer ${token}`,
    ...(token.startsWith(KIRO_API_KEY_PREFIX) ? { tokentype: "API_KEY" } : {}),
    ...sdkRequest(attempt),
  };
}

/** Headers for one AWS SSO-OIDC call (`client/register`, `device_authorization`, `token`). */
export function kiroCliOidcHeaders(attempt: KiroCliAttempt): Record<string, string> {
  return {
    "content-type": "application/json",
    ...userAgents(SSO_OIDC_CLIENT),
    ...sdkRequest(attempt),
  };
}

/** Headers for Kiro's social auth service (Google/GitHub device flow, refresh). */
export const KIRO_CLI_SOCIAL_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "application/json",
  "user-agent": "Kiro-CLI",
  accept: "*/*",
  "accept-encoding": "gzip",
});

/** HTTP error from a Kiro endpoint. Message never contains credentials. */
export class KiroHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly reason?: string;

  constructor(operation: string, status: number, detail: string, code?: string, reason?: string) {
    super(`${operation}: HTTP ${status}${detail ? `: ${detail}` : ""}${reason ? ` (${reason})` : ""}`);
    this.name = "KiroHttpError";
    this.status = status;
    this.code = code;
    this.reason = reason;
  }
}

/** Build a KiroHttpError from a non-2xx response, parsing `__type`/`code`, `message`, `reason`. */
export async function kiroHttpError(operation: string, res: Response): Promise<KiroHttpError> {
  const text = await res.text().catch(() => "");
  let detail = text.slice(0, 300) || res.statusText || "unknown error";
  let code: string | undefined;
  let reason: string | undefined;
  try {
    const body = JSON.parse(text) as Record<string, unknown> | null;
    if (body && typeof body === "object") {
      const type = body.__type ?? body.code;
      if (typeof type === "string" && type) code = type.split("#").at(-1);
      if (typeof body.message === "string" && body.message) detail = body.message;
      if (typeof body.reason === "string" && body.reason && body.reason !== "null") reason = body.reason;
    }
  } catch {
    // not JSON: keep text excerpt
  }
  return new KiroHttpError(operation, res.status, detail, code, reason);
}

export type KiroManagementTarget = "ListAvailableModels" | "ListAvailableProfiles" | "GetUsageLimits";

export function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** One AWS JSON 1.0 POST to the region's management host; returns parsed JSON. */
export async function kiroManagementRequest(options: {
  region: string;
  token: string;
  target: KiroManagementTarget;
  body: unknown;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<unknown> {
  const doFetch = options.fetch ?? fetch;
  const res = await doFetch(kiroManagementBaseUrl(options.region), {
    method: "POST",
    headers: kiroCliServiceHeaders(options.target, options.token, { attempt: 1, maxAttempts: 1 }),
    body: JSON.stringify(options.body),
    signal: combineSignals(options.signal, options.timeoutMs ?? 15_000),
  });
  if (!res.ok) throw await kiroHttpError(options.target, res);
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${options.target}: invalid JSON response`);
  }
}
