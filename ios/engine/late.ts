export interface Late {
  readonly after: number;
  readonly locked: readonly number[];
  readonly opened: readonly number[];
}

export const NONE_LATE: Late = { after: 0, locked: [], opened: [] };

const isSeq = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

const seqsOf = (x: unknown): number[] | null => (Array.isArray(x) && x.every(isSeq) ? x : null);

export function lateFrom(x: unknown): Late {
  if (!x || typeof x !== "object") return NONE_LATE;
  const after = "after" in x && isSeq(x.after) ? x.after : null;
  const locked = "locked" in x ? seqsOf(x.locked) : null;
  const opened = "opened" in x ? seqsOf(x.opened) : null;
  return after !== null && locked && opened ? { after, locked, opened } : NONE_LATE;
}

export function lock(late: Late, seqs: Iterable<number>): Late {
  const known = new Set(late.locked);
  const more = [...new Set(seqs)].filter((seq) => seq > late.after && !known.has(seq));
  return more.length ? { ...late, locked: [...late.locked, ...more] } : late;
}

export function open(late: Late, seqs: Iterable<number>): Late {
  if (!late.locked.length) return late;
  const now = new Set(seqs);
  const opened = late.locked.filter((seq) => now.has(seq));
  return opened.length ? { ...late, locked: late.locked.filter((seq) => !now.has(seq)), opened: [...late.opened, ...opened] } : late;
}

export function read(late: Late, seqs: ReadonlySet<number>): Late {
  const opened = late.opened.filter((seq) => !seqs.has(seq));
  return opened.length === late.opened.length ? late : { ...late, opened };
}

export function drop(late: Late, upTo: number): Late {
  const locked = late.locked.filter((seq) => seq > upTo);
  const opened = late.opened.filter((seq) => seq > upTo);
  return locked.length === late.locked.length && opened.length === late.opened.length ? late : { ...late, locked, opened };
}

export function settle(late: Late, upTo: number): Late {
  return upTo > late.after ? { ...drop(late, upTo), after: upTo } : late;
}
