/**
 * Runtime lookups for VS Code language-model part classes that are proposed or
 * absent on some VS Code versions. Pure module: takes the namespace object, no vscode import.
 */

export type ThinkingPartCtor = new (
  value: string | string[],
  id?: string,
  metadata?: Record<string, unknown>,
) => unknown;

export type DataPartCtor = new (data: Uint8Array, mimeType: string) => unknown;

/** `LanguageModelThinkingPart` exists only on newer builds; undefined means omit reasoning. */
export function runtimeThinkingPartCtor(ns: unknown): ThinkingPartCtor | undefined {
  if (typeof ns !== "object" || ns === null || !("LanguageModelThinkingPart" in ns)) return undefined;
  const value = ns.LanguageModelThinkingPart;
  // typeof narrowing cannot express the constructor signature here.
  return typeof value === "function" ? (value as ThinkingPartCtor) : undefined;
}

/** `LanguageModelDataPart` exposes usage/image parts; guard before `new` or `instanceof`. */
export function runtimeDataPartCtor(ns: unknown): DataPartCtor | undefined {
  if (typeof ns !== "object" || ns === null || !("LanguageModelDataPart" in ns)) return undefined;
  const value = ns.LanguageModelDataPart;
  // typeof narrowing cannot express the constructor signature here.
  return typeof value === "function" ? (value as DataPartCtor) : undefined;
}

/** Runtime-safe data-part check: instanceof when available, conservative shape check otherwise. */
export function isDataPartValue(
  ns: unknown,
  part: unknown,
): part is { mimeType: string; data: Uint8Array } {
  const ctor = runtimeDataPartCtor(ns);
  if (ctor) return part instanceof ctor;
  if (typeof part !== "object" || part === null || !("mimeType" in part) || !("data" in part)) return false;
  return typeof part.mimeType === "string" && part.data instanceof Uint8Array;
}
