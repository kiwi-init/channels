import type { KeysRequest } from "./bridge.ts";
import type { Call, CallArgs, CallValue, Handlers } from "./calls.ts";

export function keysRequest(params: unknown): KeysRequest | null {
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  const id = (params as { id?: unknown }).id;
  return typeof id === "number" && Number.isSafeInteger(id) ? (params as KeysRequest) : null;
}

const isCall = (table: Handlers, method: unknown): method is Call => typeof method === "string" && Object.hasOwn(table, method);

function run<K extends Call>(table: Handlers, name: K, args: CallArgs<K>): Promise<CallValue<K>> {
  const fn: Handlers[K] = table[name];
  return Promise.resolve().then(() => fn(...args));
}

export function answer(table: Handlers, method: unknown, params: unknown): Promise<unknown> {
  if (!isCall(table, method)) return Promise.reject(new Error("the app has no such call"));
  if (!Array.isArray(params)) return Promise.reject(new Error(`${method} takes its arguments as a list`));
  return run(table, method, params as CallArgs<typeof method>);
}
