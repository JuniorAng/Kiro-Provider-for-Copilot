import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { credentialCacheKey, KiroAuthError } from "./auth/kiroAuth";
import type { KiroAuthController } from "./authController";
import { resolveRequestFields, thinkingConfigurationSchema } from "./kiro/effort";
import { listAvailableModels } from "./kiro/models";
import { streamKiroChat } from "./kiro/stream";
import { KiroHttpError } from "./kiro/wire";
import type { KiroStatusBar } from "./statusBar";
import type { KiroCredential, KiroModel, KiroModelList } from "./types";

const CATALOG_TTL_MS = 5 * 60_000;
/** Reasoning text that only shows dots or whitespace is not worth a thinking part. */
const EMPTY_REASONING = /^[\s.…]*$/;

type ThinkingPartCtor = new (value: string | string[], id?: string, metadata?: Record<string, unknown>) => unknown;

/** Runtime VS Code builds expose LanguageModelThinkingPart without a proposed-API flag. */
function getThinkingPartCtor(): ThinkingPartCtor | undefined {
  const ns: unknown = vscode;
  if (ns && typeof ns === "object" && "LanguageModelThinkingPart" in ns) {
    const value = ns.LanguageModelThinkingPart;
    // typeof narrowing alone cannot express a constructor signature here.
    if (typeof value === "function") return value as ThinkingPartCtor;
  }
  return undefined;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** User-facing message for a failed request. */
function friendlyError(e: unknown): Error {
  if (e instanceof KiroAuthError) {
    if (e.definitive && !/not signed in/i.test(e.message)) return new Error(`Kiro: ${e.message}`);
    return new Error("Kiro: Not signed in. Run 'Kiro: Sign In'.");
  }
  if (e instanceof KiroHttpError) {
    if (e.reason === "MONTHLY_REQUEST_COUNT") return new Error("Kiro: usage limit reached for this period.");
    if (e.status === 401 || e.status === 403) {
      return new Error("Kiro: sign-in expired or rejected. Run 'Kiro: Sign In'.");
    }
  }
  return new Error(errorMessage(e));
}

/** Estimated prompt size for the context indicator: messages plus tool declarations. */
function estimateContextTokens(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
  tools: readonly vscode.LanguageModelChatTool[] | undefined,
): number {
  let total = 0;
  for (const message of messages) {
    for (const part of message.content) total += estimatePartTokens(part);
  }
  for (const tool of tools ?? []) {
    total += Math.ceil((tool.name.length + (tool.description?.length ?? 0) + JSON.stringify(tool.inputSchema ?? {}).length) / 4);
  }
  return total;
}

/** Rough token count: about 4 characters per token. Images are estimated from their byte size. */
function estimatePartTokens(part: unknown): number {
  if (part instanceof vscode.LanguageModelTextPart) return Math.ceil(part.value.length / 4);
  if (part instanceof vscode.LanguageModelToolCallPart) {
    return Math.ceil((part.name.length + JSON.stringify(part.input).length) / 4);
  }
  if (part instanceof vscode.LanguageModelToolResultPart) {
    return Math.ceil(JSON.stringify(part.content).length / 4);
  }
  if (part instanceof vscode.LanguageModelDataPart) {
    return part.mimeType.startsWith("image/") ? Math.ceil(part.data.length / 1000) : Math.ceil(part.data.length / 4);
  }
  return 0;
}

export class KiroChatProvider implements vscode.LanguageModelChatProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeLanguageModelChatInformation = this.emitter.event;
  private catalogCache: { key: string; expires: number; list: Promise<KiroModelList> } | undefined;

  constructor(
    private readonly controller: KiroAuthController,
    private readonly log: (message: string) => void,
    private readonly statusBar?: KiroStatusBar,
  ) {}

  /** Drops the cached model list and tells VS Code to ask for models again. */
  refreshModels(): void {
    this.catalogCache = undefined;
    this.emitter.fire();
  }

  dispose(): void {
    this.emitter.dispose();
  }

  /** Model list for the current account, cached for CATALOG_TTL_MS. Concurrent callers share one request. */
  private async catalog(): Promise<KiroModelList> {
    const cred = await this.controller.getAccess();
    const key = credentialCacheKey(cred);
    const hit = this.catalogCache;
    if (hit && hit.key === key && hit.expires > Date.now()) return hit.list;
    const entry = { key, expires: Date.now() + CATALOG_TTL_MS, list: listAvailableModels({ credential: cred }) };
    this.catalogCache = entry;
    entry.list.catch(() => {
      if (this.catalogCache === entry) this.catalogCache = undefined;
    });
    return entry.list;
  }

  private async resolveModel(id: string): Promise<KiroModel> {
    let found = (await this.catalog()).models.find((m) => m.id === id);
    if (!found) {
      this.catalogCache = undefined;
      found = (await this.catalog()).models.find((m) => m.id === id);
    }
    if (!found) throw new Error(`Kiro: model ${id} is not available.`);
    return found;
  }

  async provideLanguageModelChatInformation(
    options: vscode.PrepareLanguageModelChatModelOptions,
    _token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelChatInformation[]> {
    if (!(await this.controller.current())) {
      if (!options.silent) {
        void vscode.window.showWarningMessage("Kiro: sign in to use Kiro models.", "Sign In").then((action) => {
          if (action) void vscode.commands.executeCommand("kiroProvider.signIn");
        }, (e: unknown) => this.log(`sign-in prompt failed: ${errorMessage(e)}`));
      }
      return [];
    }
    try {
      const list = await this.catalog();
      return list.models.map((model): vscode.LanguageModelChatInformation => {
        const unit = model.rateUnit === "Credit" ? "credits" : model.rateUnit;
        const tooltip = [model.description, model.id === list.defaultModelId ? "Default Kiro model." : undefined]
          .filter(Boolean)
          .join(" ");
        return {
          id: model.id,
          name: model.name,
          family: model.id,
          version: model.id,
          tooltip,
          detail: model.rateMultiplier !== undefined && unit ? `${model.rateMultiplier}x ${unit}` : undefined,
          maxInputTokens: model.maxInputTokens,
          maxOutputTokens: model.maxOutputTokens,
          maxContextWindowTokens: model.maxInputTokens,
          capabilities: { imageInput: model.supportsImages, toolCalling: true },
          isUserSelectable: true,
          configurationSchema: model.thinking
            ? (thinkingConfigurationSchema(model.thinking) as unknown as vscode.LanguageModelChatInformation["configurationSchema"])
            : undefined,
        };
      });
    } catch (e) {
      this.log(`model list failed: ${errorMessage(e)}`);
      return [];
    }
  }

  async provideLanguageModelChatResponse(
    model: vscode.LanguageModelChatInformation,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const abort = new AbortController();
    const cancel = token.onCancellationRequested(() => abort.abort());
    const thinkingPart = getThinkingPartCtor();
    let thinking = false;
    const closeThinking = () => {
      if (!thinking || !thinkingPart) return;
      thinking = false;
      progress.report(
        new thinkingPart("", undefined, { vscode_reasoning_done: true }) as unknown as vscode.LanguageModelResponsePart,
      );
    };
    try {
      if (token.isCancellationRequested) abort.abort();
      const kiroModel = await this.resolveModel(model.id);
      this.statusBar?.setContextTokens(estimateContextTokens(messages, options.tools));
      // Older VS Code builds send `modelOptions` or other spellings of the same picker value.
      const picked: { modelConfiguration?: Record<string, unknown>; modelOptions?: Record<string, unknown> } = options;
      const raw = picked.modelConfiguration ?? picked.modelOptions ?? {};
      const modelConfiguration = {
        reasoningEffort: raw.reasoningEffort ?? raw.reasoning_effort ?? raw.thinkingLevel ?? raw.effort,
      };
      const stream = streamKiroChat({
        getToken: (force) => this.controller.getAccess(force),
        modelId: kiroModel.id,
        messages,
        tools: options.tools?.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        requestFields: resolveRequestFields(kiroModel, modelConfiguration),
        conversationId: randomUUID(),
        signal: abort.signal,
        log: this.log,
      });
      for await (const ev of stream) {
        switch (ev.type) {
          case "reasoning":
            if (thinkingPart && !EMPTY_REASONING.test(ev.text)) {
              thinking = true;
              progress.report(new thinkingPart(ev.text) as unknown as vscode.LanguageModelResponsePart);
            }
            break;
          case "text":
            closeThinking();
            progress.report(new vscode.LanguageModelTextPart(ev.text));
            break;
          case "toolCall":
            closeThinking();
            progress.report(new vscode.LanguageModelToolCallPart(ev.id, ev.name, ev.input));
            break;
          case "end": {
            closeThinking();
            this.statusBar?.recordUsage(ev.tokenUsage, ev.credits);
            this.log(`end: stopReason=${ev.stopReason ?? "none"} credits=${ev.credits ?? "none"}`);
            if (ev.refusal || ev.stopReason === "CONTENT_FILTERED") {
              const detail = [ev.refusal?.category, ev.refusal?.explanation].filter(Boolean).join(": ");
              throw new Error(`Kiro refused this request${detail ? ` (${detail})` : "."}`);
            }
            const u = ev.tokenUsage;
            if (u) {
              const prompt = u.uncachedInputTokens + u.cacheReadInputTokens + u.cacheWriteInputTokens;
              progress.report(
                new vscode.LanguageModelDataPart(
                  new TextEncoder().encode(
                    JSON.stringify({
                      prompt_tokens: prompt,
                      completion_tokens: u.outputTokens,
                      total_tokens: prompt + u.outputTokens,
                      prompt_tokens_details: { cached_tokens: u.cacheReadInputTokens },
                    }),
                  ),
                  "usage",
                ),
              );
            }
            break;
          }
        }
      }
      closeThinking();
    } catch (e) {
      closeThinking();
      if (token.isCancellationRequested) {
        this.log("request cancelled");
        return;
      }
      this.log(`request failed: ${errorMessage(e)}`);
      throw friendlyError(e);
    } finally {
      cancel.dispose();
    }
  }

  async provideTokenCount(
    _model: vscode.LanguageModelChatInformation,
    text: string | vscode.LanguageModelChatRequestMessage,
    _token: vscode.CancellationToken,
  ): Promise<number> {
    if (typeof text === "string") return Math.ceil(text.length / 4);
    return text.content.reduce((sum: number, part: unknown) => sum + estimatePartTokens(part), 0);
  }
}
