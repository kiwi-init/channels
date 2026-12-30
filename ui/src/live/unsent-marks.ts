import type { Pending } from "~/live/map"
import type { Owner, TextShelf } from "~/live/unsent-shelf"

const GONE = "kiwi:unsent:gone:"
const OUT = "kiwi:unsent:out:"
const MARK_MS = 7 * 24 * 60 * 60_000

export const EVERYONE = ""

export type Standing = "open" | "gone" | "leaving" | "unknown"

interface Mark {
  id: string
  at: number
}

const isMark = (v: unknown): v is Mark => typeof v === "object" && v !== null && "id" in v && typeof v.id === "string" && "at" in v && typeof v.at === "number"

const isExit = (v: unknown): v is Mark & { who: string } => isMark(v) && "who" in v && typeof v.who === "string"

export class Marks {
  private readonly over = new Map<string, string>()

  constructor(
    private readonly on: TextShelf | null,
    private readonly isShared: boolean
  ) {
    this.tidy()
  }

  isReadable(): boolean {
    if (!this.on) return !this.isShared
    try {
      this.on.getItem(GONE)
      return true
    } catch {
      // Not readable is not the same as no mark: the caller must not send by itself.
      return false
    }
  }

  of(owner: Owner, row: Pick<Pending, "id" | "at" | "first">): Standing {
    if (!this.on) return this.isShared ? "unknown" : "open"
    try {
      const mark = this.read(GONE + row.id)
      if (mark !== null && !isMark(mark)) return "unknown"
      if (mark && mark.id !== this.over.get(row.id)) return "gone"
      const isLeaving = this.under(OUT).some((key) => {
        const exit = this.read(key)
        return isExit(exit) && (exit.who === EVERYONE || exit.who === owner) && (row.first ?? row.at) <= exit.at
      })
      return isLeaving ? "leaving" : "open"
    } catch {
      // Storage that refuses, or junk in the entry, says nothing about the message.
      return "unknown"
    }
  }

  mark(id: string): boolean {
    if (!this.on) return true
    const mark: Mark = { id: crypto.randomUUID(), at: Date.now() }
    if (!this.write(GONE + id, mark)) return false
    this.over.set(id, mark.id)
    return true
  }

  goesOver(id: string, mark: string): void {
    this.over.set(id, mark)
  }

  stamped(row: Pending): Pending {
    const over = this.over.get(row.id)
    return over === undefined ? row : { ...row, over }
  }

  leave(who: string, at: number): { noted: boolean; undo: () => void } {
    const id = crypto.randomUUID()
    return {
      noted: !this.on || this.write(OUT + id, { id, at, who }),
      undo: () => this.on?.removeItem(OUT + id),
    }
  }

  private read(key: string): unknown {
    const got = this.on?.getItem(key) ?? null
    return got === null ? null : JSON.parse(got)
  }

  private write(key: string, value: Mark & { who?: string }): boolean {
    try {
      this.on?.setItem(key, JSON.stringify(value))
      return true
    } catch {
      // Full or off: the caller says so.
      return false
    }
  }

  private under(prefix: string): string[] {
    const on = this.on
    if (!on) return []
    return Array.from({ length: on.length }, (_, i) => on.key(i)).filter((key): key is string => !!key?.startsWith(prefix))
  }

  private tidy(): void {
    try {
      const now = Date.now()
      for (const key of [...this.under(GONE), ...this.under(OUT)]) {
        const value = this.read(key)
        if (!isMark(value) || now - value.at > MARK_MS || (isExit(value) && value.at > now)) this.on?.removeItem(key)
      }
    } catch {
      // The old marks stay a little longer: the next start tries again.
    }
  }
}
