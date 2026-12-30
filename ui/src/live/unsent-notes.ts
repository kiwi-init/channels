import { entriesUnder, type TextShelf } from "~/live/unsent-shelf"

const NOTE = "kiwi:unsent:note:"
const TOGETHER = "kiwi:unsent:notes"

const parsed = (text: string | null): unknown => {
  try {
    return JSON.parse(text ?? "null")
  } catch {
    // Junk is no message.
    return null
  }
}

export class Notes extends Map<string, unknown> {
  private readonly saved = new Set<string>()

  constructor(private readonly on: TextShelf | null) {
    super()
    for (const [key, value] of this.onDisk()) {
      super.set(key, value)
      this.saved.add(key)
    }
    this.takeOver()
  }

  private takeOver(): void {
    this.changeTogether((all) => {
      for (const [key, value] of all) {
        if (this.has(key) || this.keep(key, value)) all.delete(key)
        else this.saved.add(key)
      }
    })
  }

  private changeTogether(change: (all: Map<string, unknown>) => void): void {
    try {
      const read = this.on?.getItem(TOGETHER) ?? null
      const value = parsed(read)
      if (typeof value !== "object" || value === null) return
      const all = new Map<string, unknown>(Object.entries(value))
      const { size } = all
      change(all)
      if ((all.size && all.size === size) || this.on?.getItem(TOGETHER) !== read) return
      if (all.size) this.on?.setItem(TOGETHER, JSON.stringify(Object.fromEntries(all)))
      else this.on?.removeItem(TOGETHER)
    } catch {
      // Not readable now: what is in it stays there for the next start.
    }
  }

  keep(key: string, value: unknown): boolean {
    super.set(key, value)
    try {
      this.on?.setItem(NOTE + key, JSON.stringify(value))
    } catch {
      // Full or off: the caller hears that it isn't kept.
      return false
    }
    if (this.on) this.saved.add(key)
    return this.on !== null
  }

  isSaved(key: string): boolean {
    return this.saved.has(key)
  }

  override delete(key: string): boolean {
    if (this.saved.delete(key)) this.on?.removeItem(NOTE + key)
    this.changeTogether((all) => void all.delete(key))
    return super.delete(key)
  }

  dropWhere(isGone: (key: string, value: unknown) => boolean): void {
    for (const [key, value] of [...this.onDisk(), ...this]) {
      if (!isGone(key, value)) continue
      this.saved.add(key)
      this.delete(key)
    }
  }

  private onDisk(): [string, unknown][] {
    try {
      return entriesUnder(this.on, NOTE).map((key) => [key.slice(NOTE.length), parsed(this.on?.getItem(key) ?? null)])
    } catch {
      // Not readable now: what is on the disk stays there for the next start.
      return []
    }
  }
}
