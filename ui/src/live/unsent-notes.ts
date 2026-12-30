import { entriesUnder, type TextShelf } from "~/live/unsent-shelf"

const NOTE = "kiwi:unsent:note:"

export const parsed = (text: string | null): unknown => {
  try {
    return JSON.parse(text ?? "null")
  } catch {
    // Junk is no message.
    return null
  }
}

export class Notes extends Map<string, unknown> {
  retire: (key: string) => void = () => {}
  private readonly saved = new Set<string>()

  constructor(private readonly on: TextShelf | null) {
    super()
    for (const [key, value] of this.onDisk()) {
      super.set(key, value)
      this.saved.add(key)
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

  noteSaved(key: string): void {
    this.saved.add(key)
  }

  override delete(key: string): boolean {
    if (this.saved.delete(key)) this.on?.removeItem(NOTE + key)
    this.retire(key)
    return super.delete(key)
  }

  onDisk(): [string, unknown][] {
    try {
      return entriesUnder(this.on, NOTE).map((key) => [key.slice(NOTE.length), parsed(this.on?.getItem(key) ?? null)])
    } catch {
      // Not readable now: what is on the disk stays there for the next start.
      return []
    }
  }
}
