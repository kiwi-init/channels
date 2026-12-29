const HALF = /\p{Surrogate}/gu;
const HALF_FOUND = /\p{Surrogate}/u;
const HALF_ESCAPED = /\\ud[89a-f]/;

export const holdsHalf = (json: string): boolean => HALF_ESCAPED.test(json);

export const wholeText = (s: string): string => s.replace(HALF, "\ufffd");

const holdsAny = (value: unknown): boolean =>
  typeof value === "string" ? HALF_FOUND.test(value) : !!value && typeof value === "object" && Object.entries(value).some(([key, v]) => HALF_FOUND.test(key) || holdsAny(v));

function mend(value: unknown): unknown {
  if (typeof value === "string") return wholeText(value);
  if (!value || typeof value !== "object") return value;
  const fields = Object.entries(value).map(([key, v]) => [key, wholeText(key), mend(v)] as const);
  for (const [key, name] of fields) if (name !== key) Reflect.deleteProperty(value, key);
  for (const [, name, v] of fields) Reflect.set(value, name, v);
  return value;
}

export function wholeCopy<T extends object>(value: T): T {
  const copy = structuredClone(value);
  mend(copy);
  return copy;
}

export const whole = <T extends object>(value: T): T => (holdsAny(value) ? wholeCopy(value) : value);

export const cutText = (s: string, max: number): string => s.slice(0, s.length > max && (s.codePointAt(max - 1) ?? 0) > 0xffff ? max - 1 : max);
