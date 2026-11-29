const GET = 0;
const HAS = 1;
const ALL = 2;
const EVERY = 3;
const STEP = 5;

export type Reads = unknown[];

interface Sink {
  reads: Reads;
}

const plain = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && Object.getPrototypeOf(x) === Object.prototype;

class Watched<K, V> implements ReadonlyMap<K, V> {
  readonly #of: ReadonlyMap<K, V>;
  readonly #field: string;
  readonly #sub: string | undefined;
  readonly #sink: Sink;

  constructor(of: ReadonlyMap<K, V>, field: string, sub: string | undefined, sink: Sink) {
    this.#of = of;
    this.#field = field;
    this.#sub = sub;
    this.#sink = sink;
  }

  #whole(): ReadonlyMap<K, V> {
    this.#sink.reads.push(this.#field, this.#sub, ALL, undefined, this.#of);
    return this.#of;
  }

  get(key: K): V | undefined {
    const value = this.#of.get(key);
    this.#sink.reads.push(this.#field, this.#sub, GET, key, value);
    return value;
  }

  has(key: K): boolean {
    const has = this.#of.has(key);
    this.#sink.reads.push(this.#field, this.#sub, HAS, key, has);
    return has;
  }

  get size(): number {
    return this.#whole().size;
  }

  keys(): MapIterator<K> {
    return this.#whole().keys();
  }

  values(): MapIterator<V> {
    return this.#whole().values();
  }

  entries(): MapIterator<[K, V]> {
    return this.#whole().entries();
  }

  forEach(fn: (value: V, key: K, map: ReadonlyMap<K, V>) => void, self?: unknown): void {
    this.#whole().forEach(fn, self);
  }

  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.#whole().entries();
  }
}

const shown = (of: object, field: string | symbol): PropertyDescriptor | undefined => {
  const own = Reflect.getOwnPropertyDescriptor(of, field);
  return own && { ...own, configurable: true };
};

export function watcher<S extends object>(state: S, unwatched: ReadonlySet<string> = new Set()): (into: Reads) => S {
  const sink: Sink = { reads: [] };
  const made = new Map<string, unknown>();
  const mapOf = (value: ReadonlyMap<unknown, unknown>, field: string, sub: string | undefined): unknown => {
    const name = sub === undefined ? field : `${field}\u0000${sub}`;
    let seen = made.get(name);
    if (!seen) made.set(name, (seen = new Watched(value, field, sub, sink)));
    return seen;
  };
  const inside = (value: Record<string, unknown>, field: string): unknown => {
    let seen = made.get(field);
    if (seen) return seen;
    const whole = (): void => void sink.reads.push(field, undefined, ALL, undefined, value);
    seen = new Proxy(
      {},
      {
        get(_, sub) {
          const got = Reflect.get(value, sub) as unknown;
          if (typeof sub !== "string") return got;
          if (got instanceof Map) return mapOf(got, field, sub);
          sink.reads.push(field, sub, ALL, undefined, got);
          return got;
        },
        has(_, sub) {
          whole();
          return Reflect.has(value, sub);
        },
        ownKeys() {
          whole();
          return Reflect.ownKeys(value);
        },
        getOwnPropertyDescriptor: (_, sub) => shown(value, sub),
      },
    );
    made.set(field, seen);
    return seen;
  };
  const every = (): void => void sink.reads.push(undefined, undefined, EVERY, undefined, state);
  const seen = new Proxy({} as S, {
    get(_, field) {
      const got = Reflect.get(state, field) as unknown;
      if (typeof field !== "string" || unwatched.has(field)) return got;
      if (got instanceof Map) return mapOf(got, field, undefined);
      if (plain(got)) return inside(got, field);
      sink.reads.push(field, undefined, ALL, undefined, got);
      return got;
    },
    has(_, field) {
      every();
      return Reflect.has(state, field);
    },
    ownKeys() {
      every();
      return Reflect.ownKeys(state);
    },
    getOwnPropertyDescriptor: (_, field) => shown(state, field),
  });
  return (into) => {
    sink.reads = into;
    return seen;
  };
}

export function unchanged(state: object, reads: Reads): boolean {
  const fields = state as Record<string, unknown>;
  for (let i = 0; i < reads.length; i += STEP) {
    const op = reads[i + 2];
    if (op === EVERY) {
      if (state !== reads[i + 4]) return false;
      continue;
    }
    const top = fields[reads[i] as string];
    const sub = reads[i + 1] as string | undefined;
    const at = sub === undefined ? top : plain(top) ? top[sub] : undefined;
    if (op === ALL) {
      if (!Object.is(at, reads[i + 4])) return false;
      continue;
    }
    if (!(at instanceof Map)) return false;
    if (op === GET ? !Object.is(at.get(reads[i + 3]), reads[i + 4]) : at.has(reads[i + 3]) !== reads[i + 4]) return false;
  }
  return true;
}
