import type { Pending } from "~/live/map"
import type { Owner, TextShelf } from "~/live/unsent-shelf"

const GONE = "kiwi:unsent:gone:"
const OUT = "kiwi:unsent:out:"
const MARK_MS = 7 * 24 * 60 * 60_000
const LEAVING_MS = 60_000

export const EVERYONE = ""

export type Standing = "open" | "gone" | "leaving" | "unknown"

interface Mark {
  id: string
  at: number
}

const isMark = (v: unknown): v is Mark => typeof v === "object" && v !== null && "id" in v && typeof v.id === "string" && "at" in v && typeof v.at === "number"

type Exit = Mark & { who: string; isTrying?: true }

const isExit = (v: unknown): v is Exit => isMark(v) && "who" in v && typeof v.who === "string" && (!("isTrying" in v) || v.isTrying === true)

const isStale = (exit: Exit): boolean => Date.now() - exit.at > LEAVING_MS

export class Marks {
  private readonly over = new Map<string, string>()

  constructor(
    private readonly on: TextShelf | null,
    private readonly isShared: boolean
  ) {
    this.tidy()
  }

  of(owner: Owner, row: Pick<Pending, "id" | "at" | "first">): Standing {
    if (!this.on) return this.isShared ? "unknown" : "open"
    try {
      const mark = this.read(GONE + row.id)
      if (mark !== null && !isMark(mark)) return "unknown"
      if (mark && mark.id !== this.over.get(row.id)) return "gone"
      const over = this.exits().filter((exit) => (exit.who === EVERYONE || exit.who === owner) && (row.first ?? row.at) <= exit.at)
      if (over.some((exit) => !exit.isTrying)) return "gone"
      return over.some((exit) => !isStale(exit)) ? "leaving" : "open"
    } catch {
      // Storage that refuses says nothing about the message.
      return "unknown"
    }
  }

  mark(id: string): boolean {
    if (!this.on) return !this.isShared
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

  tryToLeave(at: number): () => void {
    const id = crypto.randomUUID()
    this.write(OUT + id, { id, at, who: EVERYONE, isTrying: true })
    return () => this.on?.removeItem(OUT + id)
  }

  left(who: string, at: number): boolean {
    const id = crypto.randomUUID()
    if (!this.write(OUT + id, { id, at, who })) return false
    if (who === EVERYONE) for (const exit of this.exits()) if (exit.isTrying) this.on?.removeItem(OUT + exit.id)
    return true
  }

  wasLeaving(): boolean {
    try {
      return this.exits().some((exit) => exit.isTrying)
    } catch {
      // Not readable: asked again the next time.
      return false
    }
  }

  stayed(): void {
    try {
      for (const exit of this.exits()) if (exit.isTrying && isStale(exit)) this.on?.removeItem(OUT + exit.id)
    } catch {
      // It counts for a minute only, and goes the next time.
    }
  }

  private exits(): Exit[] {
    return this.under(OUT)
      .map((key) => this.read(key))
      .filter(isExit)
  }

  private read(key: string): unknown {
    const got = this.on?.getItem(key) ?? null
    if (got === null) return null
    try {
      return JSON.parse(got)
    } catch {
      // Junk is an entry all the same: the caller must not take it for none.
      return got
    }
  }

  private write(key: string, value: Mark | Exit): boolean {
    try {
      this.on?.setItem(key, JSON.stringify(value))
      return this.on !== null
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
      const isOld = (value: unknown): boolean => isMark(value) && now - value.at > MARK_MS
      for (const key of this.under(GONE)) if (isOld(this.read(key))) this.on?.removeItem(key)
      for (const key of this.under(OUT)) {
        const value = this.read(key)
        if (!isExit(value) || isOld(value) || value.at > now) this.on?.removeItem(key)
      }
    } catch {
      // The old marks stay a little longer: the next start tries again.
    }
  }
}
