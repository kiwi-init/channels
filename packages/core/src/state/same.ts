export const quietValues = <K, V>(map: ReadonlyMap<K, V>): MapIterator<V> => Map.prototype.values.call(map) as MapIterator<V>;

export const quietEntries = <K, V>(map: ReadonlyMap<K, V>): MapIterator<[K, V]> => Map.prototype.entries.call(map) as MapIterator<[K, V]>;

export type Leaf = (a: object, b: object) => boolean | undefined;

const plain = (x: object): boolean => {
  const proto = Object.getPrototypeOf(x);
  return proto === Object.prototype || proto === null || proto === Array.prototype;
};

const keysOf = Map.prototype.keys as (this: ReadonlyMap<unknown, unknown>) => MapIterator<unknown>;
const valueOf = Map.prototype.get as (this: ReadonlyMap<unknown, unknown>, key: unknown) => unknown;

export function same(a: unknown, b: unknown, leaf?: Leaf): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return Number.isNaN(a) && Number.isNaN(b);
  const told = leaf?.(a, b);
  if (told !== undefined) return told;
  if (a instanceof Map) {
    if (!(b instanceof Map) || a.size !== b.size) return false;
    const others = keysOf.call(b);
    for (const k of keysOf.call(a)) {
      const other = others.next().value;
      if (!same(k, other, leaf) || !same(valueOf.call(a, k), valueOf.call(b, other), leaf)) return false;
    }
    return true;
  }
  if (a instanceof Set) {
    if (!(b instanceof Set) || a.size !== b.size) return false;
    const others = b.values();
    for (const v of a) if (!same(v, others.next().value, leaf)) return false;
    return true;
  }
  if (!plain(a) || !plain(b)) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!same(a[i], b[i], leaf)) return false;
    return true;
  }
  const as = a as Record<string, unknown>;
  const bs = b as Record<string, unknown>;
  for (const k in as) if (!Object.hasOwn(bs, k) || !same(as[k], bs[k], leaf)) return false;
  for (const k in bs) if (!Object.hasOwn(as, k)) return false;
  return true;
}
