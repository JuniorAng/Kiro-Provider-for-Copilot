/**
 * Kiro model roster from `ListAvailableModels`. Pure: no vscode import.
 * Server fields are read leniently: a model missing its id or token limits is
 * skipped, and an unrecognised request schema leaves it without thinking controls.
 */
import type { KiroCredential, KiroModel, KiroModelList } from "../types";
import { kiroManagementRequest } from "./wire";
import { parseRequestSchema } from "./effort";

type Obj = Record<string, unknown>;

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

export function parseKiroModel(raw: unknown): KiroModel | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const model = raw as Obj;
  const limits = model.tokenLimits as Obj | undefined;
  if (
    typeof model.modelId !== "string" ||
    model.modelId.length === 0 ||
    typeof limits !== "object" ||
    limits === null ||
    !isPositiveInteger(limits.maxInputTokens) ||
    !isPositiveInteger(limits.maxOutputTokens)
  ) {
    return undefined;
  }
  const id = model.modelId;
  const { thinking, maxTokens } = parseRequestSchema(model.additionalModelRequestFieldsSchema);
  const rateMultiplier = model.rateMultiplier;
  return {
    id,
    name: typeof model.modelName === "string" && model.modelName ? model.modelName : id,
    ...(typeof model.description === "string" ? { description: model.description } : {}),
    maxInputTokens: limits.maxInputTokens,
    maxOutputTokens: maxTokens ?? limits.maxOutputTokens,
    supportsImages: Array.isArray(model.supportedInputTypes) && model.supportedInputTypes.includes("IMAGE"),
    ...(model.rateUnit === "Credit" && typeof rateMultiplier === "number" && Number.isFinite(rateMultiplier) && rateMultiplier >= 0
      ? { rateMultiplier }
      : {}),
    ...(typeof model.rateUnit === "string" ? { rateUnit: model.rateUnit } : {}),
    ...(thinking ? { thinking } : {}),
  };
}

const MAX_PAGES = 10;

/** Every model visible to the credential, following `nextToken` (at most 10 pages), deduped by id. */
export async function listAvailableModels(opts: {
  credential: KiroCredential;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}): Promise<KiroModelList> {
  const { credential } = opts;
  const profileArn = credential.kind === "oauth" ? credential.kiroProfileArn : undefined;
  const token = credential.kind === "oauth" ? credential.access : credential.token;
  const models = new Map<string, KiroModel>();
  const seen = new Set<string>();
  let defaultModelId: string | undefined;
  let nextToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = (await kiroManagementRequest({
      region: credential.region,
      token,
      target: "ListAvailableModels",
      body: { origin: "KIRO_CLI", ...(profileArn ? { profileArn } : {}), ...(nextToken ? { nextToken } : {}) },
      fetch: opts.fetch,
      signal: opts.signal,
    })) as Obj;
    for (const raw of Array.isArray(body.models) ? body.models : []) {
      const model = parseKiroModel(raw);
      if (model && !models.has(model.id)) models.set(model.id, model);
    }
    const defaultModel = body.defaultModel as Obj | undefined;
    if (defaultModelId === undefined && typeof defaultModel?.modelId === "string") defaultModelId = defaultModel.modelId;
    if (typeof body.nextToken !== "string" || body.nextToken.length === 0 || seen.has(body.nextToken)) break;
    seen.add(body.nextToken);
    nextToken = body.nextToken;
  }
  return { models: [...models.values()], ...(defaultModelId ? { defaultModelId } : {}) };
}
