// Builds the GenerateAssistantResponse request body from VS Code chat messages. Pure module: no vscode import.
// Structure rules follow OMP's Kiro transform: alternating turns, paired tool results, sanitized schemas.

import { createHash } from "node:crypto";
import type { VscodeMessageLike, VscodeToolLike } from "../types";

export interface TransformOptions {
  modelId: string;
  messages: readonly VscodeMessageLike[];
  tools?: readonly VscodeToolLike[];
  profileArn?: string;
  requestFields?: Record<string, unknown>;
  conversationId: string;
}

export interface TransformResult {
  body: Record<string, unknown>;
  toolNameReverseMap: Map<string, string>;
}

const PLACEHOLDER = "(no content)";
const HISTORICAL_IMAGE = "(image omitted from history)";
const HISTORICAL_TOOL_DESCRIPTION = "Tool used in conversation history.";
const MAX_TOOL_NAME = 64;
const IMAGE_FORMATS: Record<string, string> = {
  "image/jpeg": "jpeg",
  "image/jpg": "jpeg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
};
const utf8 = new TextDecoder();

interface Image {
  mimeType: string;
  data: Uint8Array;
}
interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}
interface ToolResult {
  id: string;
  text: string;
  isError: boolean;
}
interface Turn {
  role: "user" | "assistant";
  text: string;
  images: Image[];
  results: ToolResult[];
  toolUses: ToolCall[];
}

const rec = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const userTurn = (): Turn => ({ role: "user", text: "", images: [], results: [], toolUses: [] });

function joinText(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return `${a}\n${b}`;
}

/** Collects text and images of a content item; thinking and unknown parts are skipped. */
function collect(item: unknown, texts: string[], images: Image[]): void {
  const p = rec(item);
  if (!p) return;
  if (typeof p.value === "string") texts.push(p.value);
  else if (typeof p.mimeType === "string" && p.data instanceof Uint8Array) {
    if (p.mimeType.startsWith("image/")) images.push({ mimeType: p.mimeType, data: p.data });
    else if (p.mimeType.startsWith("text/") || p.mimeType === "application/json" || p.mimeType.endsWith("+json")) {
      texts.push(utf8.decode(p.data));
    }
  }
}

function parseTurns(messages: readonly VscodeMessageLike[], toolsDeclared: boolean): { system: string; turns: Turn[] } {
  let system = "";
  const turns: Turn[] = [];
  const turnFor = (role: Turn["role"]): Turn => {
    const last = turns.at(-1);
    if (last?.role === role) return last;
    const turn = role === "user" ? userTurn() : { ...userTurn(), role };
    turns.push(turn);
    return turn;
  };

  for (const message of messages) {
    const texts: string[] = [];
    const images: Image[] = [];
    const calls: ToolCall[] = [];
    const results: ToolResult[] = [];
    for (const item of message.content) {
      const p = rec(item);
      if (!p) continue;
      if (typeof p.callId === "string" && typeof p.name === "string" && "input" in p) {
        calls.push({ id: p.callId, name: p.name, input: p.input });
      } else if (typeof p.callId === "string" && Array.isArray(p.content)) {
        const resultTexts: string[] = [];
        for (const part of p.content) collect(part, resultTexts, images);
        results.push({ id: p.callId, text: resultTexts.join("\n"), isError: p.isError === true });
      } else if ("id" in p && "metadata" in p && "value" in p) {
        // Thinking parts are dropped: Kiro rejects reasoning without a valid signature.
      } else collect(item, texts, images);
    }
    const text = texts.join("\n");

    if (message.role === 3) {
      system = joinText(system, text);
    } else if (message.role === 2) {
      if (!text && calls.length === 0) continue;
      const turn = turnFor("assistant");
      turn.text = joinText(turn.text, text);
      for (const call of calls) {
        if (toolsDeclared) turn.toolUses.push(call);
        else turn.text = joinText(turn.text, `[Tool: ${call.name} (${call.id})]\n${JSON.stringify(call.input ?? {})}`);
      }
    } else {
      const turn = turnFor("user");
      turn.text = joinText(turn.text, text);
      turn.images.push(...images);
      turn.results.push(...results);
    }
  }

  // Tool results pair only with a tool use in the preceding assistant turn; the rest become text.
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    if (turn.role !== "user" || turn.results.length === 0) continue;
    const prev = turns[i - 1];
    const known = new Set(prev?.role === "assistant" ? prev.toolUses.map((u) => u.id) : []);
    const kept: ToolResult[] = [];
    for (const r of turn.results) {
      if (toolsDeclared && known.has(r.id)) kept.push(r);
      else {
        const tag = r.isError ? " [error]" : "";
        turn.text = joinText(turn.text, `[Tool Result (${r.id})]${tag}\n${r.text}`);
      }
    }
    turn.results = kept;
  }

  if (turns[0]?.role !== "user") turns.unshift(userTurn());
  // Kiro needs the conversation to end on the user's turn.
  if (turns.at(-1)?.role === "assistant") turns.push(userTurn());
  return { system, turns };
}

/** Names over the backend limit become the first 55 characters, `_`, and 8 hex of SHA-256. */
function shortToolName(name: string): string {
  if (name.length <= MAX_TOOL_NAME) return name;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 8);
  return `${name.slice(0, MAX_TOOL_NAME - 9)}_${hash}`;
}

function inputObject(input: unknown): Record<string, unknown> {
  if (typeof input === "string") {
    try {
      return inputObject(JSON.parse(input));
    } catch {
      return {};
    }
  }
  return rec(input) ?? {};
}

/** Drops what the backend rejects: `additionalProperties` anywhere and empty `required` arrays. */
function sanitizeSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeSchema);
  const obj = rec(schema);
  if (!obj) return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "additionalProperties") continue;
    if (k === "required" && Array.isArray(v) && v.length === 0) continue;
    out[k] = sanitizeSchema(v);
  }
  return out;
}

/** Tool input schema with `type: "object"` at the top, which Bedrock requires. */
function toolInputSchema(schema: unknown): Record<string, unknown> {
  const obj = rec(sanitizeSchema(schema));
  if (!obj || (obj.type !== undefined && obj.type !== "object")) return { type: "object", properties: {} };
  return { ...obj, type: "object", properties: obj.properties ?? {} };
}

function imageBlock(image: Image): { format: string; source: { bytes: string } } {
  const format = IMAGE_FORMATS[image.mimeType.toLowerCase()];
  if (!format) throw new Error(`Kiro does not support image type: ${image.mimeType}`);
  const { data } = image;
  return { format, source: { bytes: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64") } };
}

export function transformKiroRequest(opts: TransformOptions): TransformResult {
  const tools = opts.tools ?? [];
  const { system, turns } = parseTurns(opts.messages, tools.length > 0);
  // The system prompt rides in the first user turn: the backend has no systemPrompt field.
  if (system) {
    const first = turns[0]!;
    first.text = first.text ? `${system}\n\n${first.text}` : system;
  }

  const reverse = new Map<string, string>();
  const alias = (name: string): string => {
    const short = shortToolName(name);
    if (short !== name) reverse.set(short, name);
    return short;
  };
  const declared = new Set<string>();
  const specs = tools.map((tool) => {
    const name = alias(tool.name);
    if (declared.has(name)) throw new Error(`duplicate tool name after shortening: ${name}`);
    declared.add(name);
    return {
      toolSpecification: {
        name,
        description: tool.description?.trim() || `Tool: ${tool.name}`,
        inputSchema: { json: toolInputSchema(tool.inputSchema) },
      },
    };
  });
  // Kiro rejects history tool uses whose tool is undeclared: declare retired tools as placeholders.
  for (const turn of turns) {
    for (const use of turn.toolUses) {
      const name = alias(use.name);
      if (declared.has(name)) continue;
      declared.add(name);
      specs.push({
        toolSpecification: {
          name,
          description: HISTORICAL_TOOL_DESCRIPTION,
          inputSchema: { json: { type: "object", properties: {} } },
        },
      });
    }
  }

  const history = turns.slice(0, -1).map((turn) => {
    if (turn.role === "assistant") {
      const toolUses = turn.toolUses.map((use) => ({
        toolUseId: use.id,
        name: alias(use.name),
        input: inputObject(use.input),
      }));
      return {
        assistantResponseMessage: {
          content: turn.text || PLACEHOLDER,
          ...(toolUses.length ? { toolUses } : {}),
        },
      };
    }
    // Historical images are not re-sent; a placeholder keeps the turn's text honest.
    const text = turn.images.length ? joinText(turn.text, HISTORICAL_IMAGE) : turn.text;
    const results = turn.results.map((r) => ({
      toolUseId: r.id,
      content: [{ text: r.text || "(empty result)" }],
      status: r.isError ? "error" : "success",
    }));
    return {
      userInputMessage: {
        content: text || PLACEHOLDER,
        modelId: opts.modelId,
        origin: "KIRO_CLI",
        ...(results.length ? { userInputMessageContext: { toolResults: results } } : {}),
      },
    };
  });

  const current = turns.at(-1)!;
  const userInputMessage: Record<string, unknown> = {
    content: current.text || PLACEHOLDER,
    modelId: opts.modelId,
    origin: "KIRO_CLI",
  };
  if (current.images.length) userInputMessage.images = current.images.map(imageBlock);
  const context: Record<string, unknown> = {};
  if (current.results.length) {
    context.toolResults = current.results.map((r) => ({
      toolUseId: r.id,
      content: [{ text: r.text || "(empty result)" }],
      status: r.isError ? "error" : "success",
    }));
  }
  if (specs.length) context.tools = specs;
  if (Object.keys(context).length) userInputMessage.userInputMessageContext = context;

  const conversationState: Record<string, unknown> = {
    chatTriggerType: "MANUAL",
    agentTaskType: "vibe",
    conversationId: opts.conversationId,
    currentMessage: { userInputMessage },
  };
  if (history.length) conversationState.history = history;

  const body: Record<string, unknown> = { agentMode: "vibe", conversationState };
  if (opts.profileArn) body.profileArn = opts.profileArn;
  if (opts.requestFields && Object.keys(opts.requestFields).length) {
    body.additionalModelRequestFields = opts.requestFields;
  }
  return { body, toolNameReverseMap: reverse };
}
