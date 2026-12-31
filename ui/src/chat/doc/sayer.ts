import type { Lent, Message, Upload } from "~/model"

export type Say = (text: string, reply: { re: number; quote: string | null } | null, back: (text: string, files: readonly Upload[]) => void, files: readonly Upload[], box: Lent) => boolean

interface Sayer {
  say: Say
  takes: () => boolean
}

const sayers = new Map<string, Sayer>()

export function letSay(key: string, say: Say, takes: () => boolean): () => void {
  const sayer = { say, takes }
  sayers.set(key, sayer)
  return () => void (sayers.get(key) === sayer && sayers.delete(key))
}

export function sayerAt(key: string): Say | null {
  const sayer = sayers.get(key)
  return sayer?.takes() ? sayer.say : null
}

export const sayerFor = (code: string, doc: string | null | undefined, answered: Pick<Message, "apart"> | null): Say | null => (doc && !answered?.apart ? sayerAt(`${code}\n${doc}`) : null)
