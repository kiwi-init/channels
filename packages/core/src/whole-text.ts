const HALF = /\p{Surrogate}/gu;
const HALF_ESCAPED = /\\ud[89a-f]/;

export const holdsHalf = (json: string): boolean => HALF_ESCAPED.test(json);

const wholeText = (s: string): string => s.replace(HALF, "\ufffd");

function mend(value: unknown): unknown {
  if (typeof value === "string") return wholeText(value);
  if (!value || typeof value !== "object") return value;
  for (const key of Object.keys(value)) {
    const mended = mend(Reflect.get(value, key));
    const name = wholeText(key);
    if (name !== key) Reflect.deleteProperty(value, key);
    Reflect.set(value, name, mended);
  }
  return value;
}

export function wholeCopy<T extends object>(value: T): T {
  const copy = structuredClone(value);
  mend(copy);
  return copy;
}

export const cutText = (s: string, max: number): string => s.slice(0, s.length > max && (s.codePointAt(max - 1) ?? 0) > 0xffff ? max - 1 : max);
