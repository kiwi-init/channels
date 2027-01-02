import type { Message } from "../protocol.ts";
import { sameAuthor } from "./people.ts";
import type { ChannelState, Edit, FoldBase, Frozen } from "./types.ts";

export function packEdits(of: ReadonlyMap<number, number>): number[] {
  let last = 0;
  return [...of]
    .sort(([a], [b]) => a - b)
    .flatMap(([seq, edit]) => {
      const pair = [seq - last, edit - seq];
      last = seq;
      return pair;
    });
}

export function unpackEdits(packed: unknown): Map<number, number> | null {
  if (!Array.isArray(packed) || packed.length % 2 || !packed.every((x) => Number.isSafeInteger(x) && x > 0)) return null;
  const of = new Map<number, number>();
  let seq = 0;
  for (let i = 0; i < packed.length; i += 2) {
    seq += packed[i];
    of.set(seq, seq + packed[i + 1]);
  }
  return of;
}

export const editsEndBy = (packed: unknown, n: number): boolean => [...(unpackEdits(packed) ?? [])].every(([, edit]) => edit <= n);

export const olderEditsIn = (base: Pick<FoldBase, "olderEdits"> | null | undefined): Map<number, number> | null => (base ? unpackEdits(base.olderEdits) : new Map());

export function editsAmong(state: Pick<ChannelState, "edits" | "members" | "olderEdits">, messages: readonly Frozen<Message>[]): ReadonlyMap<number, Frozen<Edit>> {
  if (!state.olderEdits.size) return state.edits;
  const all = new Map<number, Frozen<Edit>>(state.edits);
  const writers = new Map(messages.flatMap((m): [number, string][] => (state.olderEdits.has(m.seq) ? [[m.seq, m.from]] : [])));
  for (const m of messages) {
    if (!m.sigOk || m.ev?.op !== "msg.edit" || state.olderEdits.get(m.ev.seq) !== m.seq) continue;
    const writer = writers.get(m.ev.seq);
    if (writer !== undefined && sameAuthor(state.members.get(writer), state.members.get(m.from))) all.set(m.ev.seq, { body: m.ev.body, at: m.rts ?? m.ts, seq: m.seq });
  }
  return all;
}

export const MISSED_EDIT = "edited since, but the new words can't be read here";

export const missedEdit = (state: Pick<ChannelState, "deleted" | "edits" | "olderEdits">, seq: number): number | undefined =>
  state.edits.has(seq) || state.deleted.has(seq) ? undefined : state.olderEdits.get(seq);

export const missedEdits = (state: Pick<ChannelState, "deleted" | "edits" | "olderEdits">, seqs: Iterable<number>): number[] => [...new Set([...seqs].flatMap((seq) => missedEdit(state, seq) ?? []))];

export const withEdits = (state: ChannelState, messages: readonly Frozen<Message>[]): ChannelState => ({ ...state, edits: new Map(editsAmong(state, messages)) });
