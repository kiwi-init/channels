const TAG = { array: 1, object: 2, undefined: 3, null: 4, int: 5, zero: 6, one: 7, no: 8, yes: 9, double: 10, string: 16, empty: 17 } as const;
const END = 0xffffffff;
const POOLED = 0xfffffffe;
const LATIN1 = 0x80000000;
const DEEPEST = 32;

export function webkitValue(bytes: Uint8Array): unknown {
  const b = Buffer.from(bytes);
  const pool: string[] = [];
  const version = b.readUInt32LE(0);
  const major = version & 0xffffff;
  const listsNameFields = major >= 15 || (major === 12 && version >>> 24 === 1);
  let at = 4;

  const byte = (): number => b.readUInt8(at++);
  const word = (): number => {
    const n = b.readUInt32LE(at);
    at += 4;
    return n;
  };
  const text = (head: number): string => {
    if (head === POOLED) {
      const wide = pool.length <= 0xff ? 1 : pool.length <= 0xffff ? 2 : 4;
      const known = pool[b.readUIntLE(at, wide)];
      at += wide;
      if (known === undefined) throw new Error("a string the value never named");
      return known;
    }
    const latin1 = head >= LATIN1;
    const size = latin1 ? head - LATIN1 : head * 2;
    if (at + size > b.length) throw new Error("a string past the value's end");
    const s = b.toString(latin1 ? "latin1" : "utf16le", at, at + size);
    at += size;
    pool.push(s);
    return s;
  };
  const fields = (depth: number): [string, unknown][] => {
    const got: [string, unknown][] = [];
    for (let head = word(); head !== END; head = word()) got.push([text(head), value(depth + 1)]);
    return got;
  };
  const list = (depth: number): unknown[] => {
    word();
    const got: unknown[] = [];
    for (let i = word(); i !== END; i = word()) {
      if (i !== got.length) throw new Error("a list with holes");
      got.push(value(depth + 1));
    }
    if (listsNameFields) fields(depth);
    return got;
  };
  const value = (depth: number): unknown => {
    if (depth > DEEPEST) throw new Error("a value nested too deep");
    const tag = byte();
    if (tag === TAG.array) return list(depth);
    if (tag === TAG.object) return Object.fromEntries(fields(depth));
    if (tag === TAG.undefined) return undefined;
    if (tag === TAG.null) return null;
    if (tag === TAG.zero) return 0;
    if (tag === TAG.one) return 1;
    if (tag === TAG.no) return false;
    if (tag === TAG.yes) return true;
    if (tag === TAG.empty) return "";
    if (tag === TAG.string) return text(word());
    if (tag === TAG.int) return word() | 0;
    if (tag === TAG.double) {
      at += 8;
      return b.readDoubleLE(at - 8);
    }
    throw new Error(`a kind of value this can't read: ${tag}`);
  };
  return value(0);
}
