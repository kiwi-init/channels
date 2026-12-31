import type { Lent, Message, Upload } from "~/model"

export type Say = (text: string, reply: { re: number; quote: string | null } | null, back: (text: string, files: readonly Upload[]) => void, files: readonly Upload[], box: Lent) => boolean

const sayers = new Map<string, Say>()

export function letSay(key: string, say: Say): () => void {
  sayers.set(key, say)
  return () => void (sayers.get(key) === say && sayers.delete(key))
}

export const sayerAt = (key: string): Say | null => sayers.get(key) ?? null

export const sayerFor = (code: string, doc: string | null | undefined, answered: Pick<Message, "apart"> | null): Say | null => (doc && !answered?.apart ? sayerAt(`${code}\n${doc}`) : null)
