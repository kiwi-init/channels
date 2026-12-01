export type TextMiss = { value: unknown; max: number; oneLine: boolean };

let misses: TextMiss[] | null = null;

export function missed(miss: TextMiss): false {
  misses?.push(miss);
  return false;
}

export function watchMisses<T>(run: () => T): { result: T; misses: readonly TextMiss[] } {
  const was = misses;
  const seen: TextMiss[] = [];
  misses = seen;
  try {
    return { result: run(), misses: seen };
  } finally {
    misses = was;
  }
}

export function textWhy(miss: TextMiss, field: string): string {
  if (typeof miss.value !== "string") return `${field} must be text`;
  if (miss.value.length > miss.max) return `${field} is at most ${miss.max} characters; this one is ${miss.value.length}`;
  if (miss.oneLine && !miss.value.trim()) return `${field} can't be blank`;
  if (miss.oneLine && /[\r\n]/.test(miss.value)) return `${field} is one line, with no line breaks`;
  return `${field} is malformed`;
}

export function fieldOf(x: unknown, value: unknown, depth = 3): string | null {
  if (depth === 0 || !x || typeof x !== "object") return null;
  for (const [key, v] of Object.entries(x)) {
    if (v === value) return key;
    const inner = fieldOf(v, value, depth - 1);
    if (inner) return `${key}.${inner}`;
  }
  return null;
}
