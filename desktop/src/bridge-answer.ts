import type { KeysRequest } from "./bridge.ts";
import type { Call, Handlers } from "./calls.ts";

export function keysRequest(params: unknown): KeysRequest | null {
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  const id = (params as { id?: unknown }).id;
  return typeof id === "number" && Number.isSafeInteger(id) ? (params as KeysRequest) : null;
}

const isCall = (table: Handlers, method: unknown): method is Call => typeof method === "string" && Object.hasOwn(table, method);

export async function answer(table: Handlers, method: unknown, params: unknown): Promise<unknown> {
  if (!isCall(table, method)) throw new Error("the app has no such call");
  if (!Array.isArray(params)) throw new Error(`${method} takes its arguments as a list`);
  const fn: (...args: unknown[]) => unknown = table[method];
  return fn(...params);
}
