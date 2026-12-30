import { entriesUnder, TextMap, type TextShelf } from "~/live/unsent-shelf"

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
  private readonly before: TextMap
  private readonly saved = new Set<string>()

  constructor(private readonly on: TextShelf | null) {
    super()
    this.before = new TextMap(on, TOGETHER)
    for (const [key, value] of this.onDisk()) {
      super.set(key, value)
      this.saved.add(key)
    }
    this.takeOver()
  }

  private takeOver(): void {
    for (const [key, value] of [...this.before]) {
      if (this.has(key) || this.keep(key, value)) this.before.delete(key)
      else this.saved.add(key)
    }
    if (this.before.size) return void this.before.save()
    try {
      if (this.on?.getItem(TOGETHER)) this.on.removeItem(TOGETHER)
    } catch {
      // Taken over already: the next start finds nothing new in it.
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
    if (this.before.delete(key)) this.before.save()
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
