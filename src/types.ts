/** Shared types for the Kiro provider. Pure data: no vscode import. */

export interface KiroOAuthCredential {
  kind: "oauth";
  access: string;
  refresh: string;
  /** Epoch milliseconds. */
  expires: number;
  /** Epoch milliseconds of the interactive login that minted this grant; survives refresh. */
  authorizedAt?: number;
  /** Runtime/management AWS region, taken from the profile ARN. */
  region: string;
  /** Random login id minted at sign-in; survives refresh. */
  accountId: string;
  kiroProfileArn?: string;
  /** Present for IAM Identity Center and Builder ID logins. */
  kiroClientId?: string;
  kiroClientSecret?: string;
  kiroOidcRegion?: string;
  orgName?: string;
  email?: string;
}

export interface KiroApiKeyCredential {
  kind: "api_key";
  token: string;
  region: string;
}

export type KiroCredential = KiroOAuthCredential | KiroApiKeyCredential;

export type KiroSignInMethod = "idc" | "builder" | "google" | "github" | "apikey";

/** Non-credential sign-in state remembered across sign-outs and expired sessions. */
export interface KiroLoginPreferences {
  method?: KiroSignInMethod;
  idcStartUrl?: string;
  idcRegion?: string;
  apiKeyRegion?: string;
  lastProfileArn?: string;
}

export interface ThinkingSupport {
  /** Anthropic adaptive thinking (`thinking` + `output_config`) or GPT-style `reasoning.effort`. */
  mode: "anthropic-adaptive" | "effort";
  /** Selectable levels sent to the backend. Includes "none" when disabling thinking is supported. */
  levels: string[];
  default?: string;
  supportsDisable: boolean;
}

export interface KiroModel {
  id: string;
  name: string;
  description?: string;
  maxInputTokens: number;
  maxOutputTokens: number;
  supportsImages: boolean;
  rateMultiplier?: number;
  rateUnit?: string;
  thinking?: ThinkingSupport;
}

export interface KiroModelList {
  models: KiroModel[];
  defaultModelId?: string;
}

export interface TokenUsage {
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
}

export type KiroChatEvent =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string; signature?: string }
  | { type: "toolCall"; id: string; name: string; input: Record<string, unknown> }
  | {
      type: "end";
      stopReason?: string;
      refusal?: { category?: string; explanation?: string };
      tokenUsage?: TokenUsage;
      credits?: number;
      contextUsagePercentage?: number;
    };

/** Structural view of a VS Code LanguageModelChatRequestMessage. */
export interface VscodeMessageLike {
  readonly role: number;
  readonly content: readonly unknown[];
}

/** Structural view of a VS Code LanguageModelChatTool. */
export interface VscodeToolLike {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
}
