const ALL = {};
const STEP = 3;

export type Reads = unknown[];

export function watcher<S extends object>(state: S, unwatched: ReadonlySet<string>): (into: Reads) => S {
  let reads: Reads = [];
  const made = new Map<string, unknown>();
  const watched = (map: Map<unknown, unknown>, field: string): unknown =>
    new Proxy(map, {
      get(_, read) {
        if (read === "get" || read === "has")
          return (key: unknown): unknown => {
            const value = map.get(key);
            reads.push(field, key, value);
            return read === "get" ? value : map.has(key);
          };
        reads.push(field, ALL, map);
        const got = Reflect.get(map, read, map) as unknown;
        return typeof got === "function" ? (got.bind(map) as unknown) : got;
      },
    });
  const seen = new Proxy(
    { ...state },
    {
      get(_, field) {
        const got = Reflect.get(state, field) as unknown;
        if (typeof field !== "string" || unwatched.has(field)) return got;
        if (!(got instanceof Map)) {
          reads.push(field, ALL, got);
          return got;
        }
        let map = made.get(field);
        if (!map) made.set(field, (map = watched(got, field)));
        return map;
      },
    },
  );
  return (into) => {
    reads = into;
    return seen;
  };
}

export function unchanged(state: object, reads: Reads): boolean {
  const fields = state as Record<string, unknown>;
  for (let i = 0; i < reads.length; i += STEP) {
    const at = fields[reads[i] as string];
    const key = reads[i + 1];
    if (!Object.is(key === ALL ? at : at instanceof Map && at.get(key), reads[i + 2])) return false;
  }
  return true;
}
