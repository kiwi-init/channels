import type { Upload } from "~/model"

export type Say = (text: string, reply: { re: number; quote: string | null } | null, back: (text: string, files: readonly Upload[]) => void, files: readonly Upload[]) => boolean

const sayers = new Map<string, Say>()

export function letSay(key: string, say: Say): () => void {
  sayers.set(key, say)
  return () => void (sayers.get(key) === say && sayers.delete(key))
}

export const sayerAt = (key: string): Say | null => sayers.get(key) ?? null

export function checkedSay(doc: {
  takes: () => boolean
  say: Say
  answers: (re: number) => Promise<boolean>
  send: (text: string, reply: { re: number; quote: string | null }, files: readonly Upload[]) => void
}): Say {
  return (text, reply, back, files) => {
    if (!reply) return doc.say(text, reply, back, files)
    if (!doc.takes()) return false
    void doc.answers(reply.re).then((ok) => {
      if (!ok) back(text, files)
      else if (!doc.say(text, reply, back, files)) doc.send(text, reply, files)
    })
    return true
  }
}
