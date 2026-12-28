/**
 * Maps a Kiro model's `additionalModelRequestFieldsSchema` to thinking controls,
 * and turns a picked effort level into request fields. Pure: no vscode import.
 */
import type { KiroModel, ThinkingSupport } from "../types";

type Obj = Record<string, unknown>;

const ADAPTIVE_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
const LEVEL_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

/** `schema.properties[k0].properties[k1]…`, or undefined when any step is missing or not an object. */
function at(schema: unknown, ...keys: string[]): Obj | undefined {
  let node: unknown = schema;
  for (const key of keys) {
    const props = (node as { properties?: unknown } | null | undefined)?.properties;
    node = typeof props === "object" && props !== null ? (props as Obj)[key] : undefined;
  }
  return typeof node === "object" && node !== null && !Array.isArray(node) ? (node as Obj) : undefined;
}

function stringEnum(node: Obj | undefined): string[] {
  return Array.isArray(node?.enum) ? node.enum.filter((value): value is string => typeof value === "string") : [];
}

function parseThinking(schema: unknown): ThinkingSupport | undefined {
  const effortNode = at(schema, "output_config", "effort");
  const thinkingTypes = stringEnum(at(schema, "thinking", "type"));
  const advertised = stringEnum(effortNode);
  if (thinkingTypes.includes("adaptive") && advertised.length > 0) {
    const efforts = ADAPTIVE_LEVELS.filter(level => advertised.includes(level));
    if (efforts.length > 0) {
      const supportsDisable = thinkingTypes.includes("disabled");
      const levels = supportsDisable ? ["none", ...efforts] : efforts;
      const adaptiveDefault = effortNode?.default;
      return {
        mode: "anthropic-adaptive",
        levels,
        ...(typeof adaptiveDefault === "string" && levels.includes(adaptiveDefault) ? { default: adaptiveDefault } : {}),
        supportsDisable,
      };
    }
  }

  const gptNode = at(schema, "reasoning", "effort");
  const levels = stringEnum(gptNode);
  if (levels.length === 0) return undefined;
  const gptDefault = gptNode?.default;
  return {
    mode: "effort",
    levels,
    ...(typeof gptDefault === "string" && levels.includes(gptDefault) ? { default: gptDefault } : {}),
    supportsDisable: levels.includes("none"),
  };
}

export function parseRequestSchema(schema: unknown): { thinking?: ThinkingSupport; maxTokens?: number } {
  const maxTokens = at(schema, "max_tokens")?.maximum;
  const thinking = parseThinking(schema);
  return {
    ...(thinking ? { thinking } : {}),
    ...(typeof maxTokens === "number" && Number.isSafeInteger(maxTokens) && maxTokens > 0 ? { maxTokens } : {}),
  };
}

/** Request fields for the picked `reasoningEffort`, or undefined to send no thinking controls. */
export function resolveRequestFields(
  model: KiroModel,
  modelConfiguration?: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  const thinking = model.thinking;
  const selected = modelConfiguration?.reasoningEffort;
  if (!thinking || typeof selected !== "string" || !thinking.levels.includes(selected)) return undefined;
  if (thinking.mode === "effort") return { reasoning: { effort: selected } };
  // "none" is only among the levels when disabling is supported.
  if (selected === "none") return { thinking: { type: "disabled" } };
  return { thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: selected } };
}

/** VS Code `configurationSchema` for the thinking-effort picker. */
export function thinkingConfigurationSchema(support: ThinkingSupport): Record<string, unknown> {
  const { levels } = support;
  return {
    type: "object",
    properties: {
      reasoningEffort: {
        type: "string",
        title: "Thinking Effort",
        group: "navigation",
        enum: levels,
        enumItemLabels: levels.map(level => LEVEL_LABELS[level] ?? level),
        ...(support.default && levels.includes(support.default) ? { default: support.default } : {}),
      },
    },
  };
}
