// Streams one Kiro chat turn from the runtime endpoint. Pure module: no vscode import.
// Retries happen only before any visible output; once text, reasoning, or a tool call was yielded, errors propagate.

import type { KiroChatEvent, KiroCredential, TokenUsage, VscodeMessageLike, VscodeToolLike } from "../types";
import { decodeEventStream, type EventStreamMessage } from "./eventstream";
import { transformKiroRequest } from "./transform";
import { KiroHttpError, kiroCliServiceHeaders, kiroHttpError, kiroRuntimeBaseUrl } from "./wire";

export interface StreamKiroChatOptions {
  getToken: (forceRefresh?: boolean) => Promise<KiroCredential>;
  modelId: string;
  messages: readonly VscodeMessageLike[];
  tools?: readonly VscodeToolLike[];
  requestFields?: Record<string, unknown>;
  conversationId?: string;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  maxAttempts?: number;
  backoffMs?: (attempt: number) => number;
  log?: (msg: string) => void;
}

export interface ChatUsagePayload {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details: { cached_tokens: number };
}

/**
 * VS Code usage payload for the Copilot context indicator. Kiro often omits
 * `tokenUsage`, so the caller supplies `fallbackPromptTokens` (a local estimate
 * of the request size). `contextUsagePercentage` is not a token count and is not used here.
 */
export function toUsagePayload(
  tokenUsage: TokenUsage | undefined,
  fallbackPromptTokens: number,
): ChatUsagePayload | undefined {
  if (tokenUsage) {
    const prompt = tokenUsage.uncachedInputTokens + tokenUsage.cacheReadInputTokens + tokenUsage.cacheWriteInputTokens;
    if (prompt > 0 || tokenUsage.outputTokens > 0) {
      return {
        prompt_tokens: prompt,
        completion_tokens: tokenUsage.outputTokens,
        total_tokens: prompt + tokenUsage.outputTokens,
        prompt_tokens_details: { cached_tokens: tokenUsage.cacheReadInputTokens },
      };
    }
  }
  if (fallbackPromptTokens <= 0) return undefined;
  return {
    prompt_tokens: fallbackPromptTokens,
    completion_tokens: 0,
    total_tokens: fallbackPromptTokens,
    prompt_tokens_details: { cached_tokens: 0 },
  };
}

type OutputEvent = Exclude<KiroChatEvent, { type: "end" }>;

interface StreamMeta {
  stopReason?: string;
  refusal?: { category?: string; explanation?: string };
  tokenUsage?: TokenUsage;
  credits?: number;
  contextUsagePercentage?: number;
}

interface PendingTool {
  name: string;
  fragments: string;
  snapshot?: Record<string, unknown>;
  done: boolean;
}

/** HTTP-equivalent status of an in-stream exception frame, keyed by lowercase exception name. */
const EXCEPTION_STATUS: Record<string, number> = {
  accessdeniedexception: 403,
  internalserverexception: 500,
  internalservererror: 500,
  modeltimeoutexception: 408,
  serviceunavailableexception: 503,
  throttlingerror: 429,
  throttlingexception: 429,
};

const utf8 = new TextDecoder();

const rec = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const num = (v: unknown): number => (typeof v === "number" && v >= 0 ? v : 0);

function parsePayload(bytes: Uint8Array): Record<string, unknown> | undefined {
  try {
    return rec(JSON.parse(utf8.decode(bytes)));
  } catch {
    return undefined;
  }
}

function exceptionError(frame: EventStreamMessage): Error {
  const header = frame.headers[":exception-type"] ?? frame.headers[":error-code"];
  const code = typeof header === "string" ? header : "";
  const payload = parsePayload(frame.payload) ?? {};
  const message = typeof payload.message === "string" ? payload.message : "";
  const reason = typeof payload.reason === "string" ? payload.reason : undefined;
  const status = EXCEPTION_STATUS[code.toLowerCase()] ?? (reason === "INSUFFICIENT_MODEL_CAPACITY" ? 429 : undefined);
  if (status === undefined) return new Error(`Kiro stream error ${code || "unknown"}${message ? `: ${message}` : ""}`);
  return new KiroHttpError("GenerateAssistantResponse", status, message, code || undefined, reason);
}

async function* byteChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Closes a tool call: string fragments parse as JSON, an object `input` is a complete snapshot. */
function finishTool(id: string, tool: PendingTool, reverse: Map<string, string>): OutputEvent {
  let input = tool.snapshot;
  if (!input) {
    try {
      input = rec(JSON.parse(tool.fragments.trim() || "{}"));
    } catch {
      input = undefined;
    }
    if (!input) throw new Error(`Kiro tool ${id} completed with malformed JSON input`);
  }
  tool.done = true;
  return { type: "toolCall", id, name: reverse.get(tool.name) ?? tool.name, input };
}

/** Yields visible output events and fills `meta` with stream metadata. */
async function* outputEvents(
  body: ReadableStream<Uint8Array>,
  reverse: Map<string, string>,
  meta: StreamMeta,
): AsyncGenerator<OutputEvent> {
  const tools = new Map<string, PendingTool>();
  for await (const frame of decodeEventStream(byteChunks(body))) {
    const messageType = frame.headers[":message-type"];
    if (messageType === "exception" || messageType === "error") throw exceptionError(frame);
    const type = frame.headers[":event-type"];
    if (messageType !== "event" || typeof type !== "string") continue;
    switch (type) {
      case "initial-response":
      case "metadataEvent": {
        const payload = parsePayload(frame.payload);
        if (!payload) throw new Error(`Kiro sent a malformed ${type} payload`);
        if (typeof payload.stopReason === "string") meta.stopReason = payload.stopReason;
        const refusal = rec(rec(payload.stopDetails)?.refusal);
        if (refusal) {
          meta.refusal = {
            category: typeof refusal.category === "string" ? refusal.category : undefined,
            explanation: typeof refusal.explanation === "string" ? refusal.explanation : undefined,
          };
        }
        const usage = rec(payload.tokenUsage);
        if (usage) {
          meta.tokenUsage = {
            uncachedInputTokens: num(usage.uncachedInputTokens),
            outputTokens: num(usage.outputTokens),
            cacheReadInputTokens: num(usage.cacheReadInputTokens),
            cacheWriteInputTokens: num(usage.cacheWriteInputTokens),
          };
        }
        break;
      }
      case "reasoningContentEvent": {
        const payload = parsePayload(frame.payload);
        if (!payload) throw new Error("Kiro sent a malformed reasoningContentEvent payload");
        const text = typeof payload.text === "string" ? payload.text : "";
        const signature = typeof payload.signature === "string" ? payload.signature : undefined;
        if (text) yield { type: "reasoning", text, ...(signature ? { signature } : {}) };
        break;
      }
      case "assistantResponseEvent": {
        const payload = parsePayload(frame.payload);
        if (!payload || typeof payload.content !== "string") throw new Error("Kiro assistant event has no content");
        if (payload.content) yield { type: "text", text: payload.content };
        break;
      }
      case "toolUseEvent": {
        const payload = parsePayload(frame.payload);
        if (!payload) throw new Error("Kiro sent a malformed toolUseEvent payload");
        const id = payload.toolUseId;
        if (typeof id !== "string" || !id) throw new Error("Kiro tool event has no toolUseId");
        let tool = tools.get(id);
        if (tool?.done) throw new Error(`Kiro tool ${id} received data after completion`);
        if (!tool) {
          if (typeof payload.name !== "string" || !payload.name) throw new Error(`Kiro tool ${id} started without a name`);
          tool = { name: payload.name, fragments: "", done: false };
          tools.set(id, tool);
        }
        const input = payload.input;
        if (typeof input === "string") tool.fragments += input;
        else if (rec(input)) tool.snapshot = rec(input);
        if (payload.stop === true) yield finishTool(id, tool, reverse);
        break;
      }
      case "contextUsageEvent": {
        const payload = parsePayload(frame.payload);
        const pct = payload?.contextUsagePercentage;
        if (typeof pct === "number" && pct >= 0 && pct <= 100) meta.contextUsagePercentage = pct;
        break;
      }
      case "meteringEvent": {
        const payload = parsePayload(frame.payload);
        if (payload?.unit === "credit" && typeof payload.usage === "number" && payload.usage >= 0) {
          meta.credits = (meta.credits ?? 0) + payload.usage;
        }
        break;
      }
    }
  }
  // A truncated or filtered turn can leave tool arguments cut off: drop those calls instead of completing them.
  const dropUnfinished = meta.stopReason === "MAX_TOKENS" || meta.stopReason === "LENGTH" || meta.stopReason === "CONTENT_FILTERED";
  if (dropUnfinished) return;
  for (const [id, tool] of tools) if (!tool.done) yield finishTool(id, tool, reverse);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

export async function* streamKiroChat(opts: StreamKiroChatOptions): AsyncGenerator<KiroChatEvent> {
  const doFetch = opts.fetch ?? fetch;
  const maxAttempts = opts.maxAttempts ?? 3;
  const backoffMs = opts.backoffMs ?? ((attempt: number) => 1000 * 2 ** (attempt - 1));
  const conversationId = opts.conversationId ?? crypto.randomUUID();
  let forceRefresh: true | undefined;
  let authRetried = false;
  let visible = false;
  let finalOutput = false;
  let meta: StreamMeta = {};

  for (let attempt = 1; ; attempt++) {
    const cred = await opts.getToken(forceRefresh);
    forceRefresh = undefined;
    const token = cred.kind === "oauth" ? cred.access : cred.token;
    const { body, toolNameReverseMap } = transformKiroRequest({
      modelId: opts.modelId,
      messages: opts.messages,
      tools: opts.tools,
      profileArn: cred.kind === "oauth" ? cred.kiroProfileArn : undefined,
      requestFields: opts.requestFields,
      conversationId,
    });
    visible = false;
    finalOutput = false;
    meta = {};
    try {
      const res = await doFetch(kiroRuntimeBaseUrl(cred.region), {
        method: "POST",
        headers: kiroCliServiceHeaders("GenerateAssistantResponse", token, { attempt, maxAttempts }),
        body: JSON.stringify(body),
        signal: opts.signal,
      });
      if (!res.ok) throw await kiroHttpError("GenerateAssistantResponse", res);
      if (!res.body) throw new Error("Kiro response has no body");
      for await (const ev of outputEvents(res.body, toolNameReverseMap, meta)) {
        visible = true;
        if (ev.type === "text" || ev.type === "toolCall") finalOutput = true;
        yield ev;
      }
      break;
    } catch (err) {
      if (opts.signal?.aborted || (err instanceof Error && err.name === "AbortError")) return;
      if (visible) throw err;
      const status = err instanceof KiroHttpError ? err.status : undefined;
      if ((status === 401 || status === 403) && cred.kind === "oauth" && !authRetried) {
        authRetried = true;
        forceRefresh = true;
        opts.log?.(`Kiro HTTP ${status}, refreshing token and retrying`);
        continue;
      }
      const transient = status === 429 || (status !== undefined && status >= 500) || err instanceof TypeError;
      if (transient && attempt < maxAttempts) {
        opts.log?.(`Kiro attempt ${attempt} failed (${status ?? "network"}), retrying`);
        await sleep(backoffMs(attempt), opts.signal);
        continue;
      }
      throw err;
    }
  }

  if (!finalOutput && !meta.refusal) throw new Error("Kiro returned an empty response");
  yield {
    type: "end",
    stopReason: meta.stopReason,
    refusal: meta.refusal,
    tokenUsage: meta.tokenUsage,
    credits: meta.credits,
    contextUsagePercentage: meta.contextUsagePercentage,
  };
}
