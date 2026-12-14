import "~/i18n/en/v2"
import { afterAll, beforeEach, describe, expect, test } from "bun:test"

const before = globalThis.localStorage
const saved = new Map<string, string>()
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => void saved.set(k, v),
    removeItem: (k: string) => saved.delete(k),
  },
})
afterAll(() => Object.assign(globalThis, { localStorage: before }))

const { chipsOf, CHIPS_MAX } = await import("./pick.tsx")
const { stopAt } = await import("./model-pick.tsx")
const { folderName, noteFolder, recentFolders } = await import("./folder-pick.tsx")

const opt = (id: string, disabled?: boolean) => ({ id, label: id, ...(disabled ? { disabled } : {}) })

describe("a short pick shows its choices in place", () => {
  test("two to five usable choices become chips; the rest stay a menu", () => {
    expect(chipsOf([opt("fable"), opt("opus"), opt("sonnet"), opt("haiku")], "opus")?.map((o) => o.id)).toEqual(["fable", "opus", "sonnet", "haiku"])
    expect(chipsOf([opt("only")], "only")).toBeNull()
    expect(
      chipsOf(
        Array.from({ length: CHIPS_MAX + 1 }, (_, i) => opt(`m${i}`)),
        "m0"
      )
    ).toBeNull()
  })

  test("choices that can't be picked are left out, unless one is the current value", () => {
    const harnesses = [opt("claude"), opt("codex"), opt("gemini", true), opt("opencode", true)]
    expect(chipsOf(harnesses, "claude")?.map((o) => o.id)).toEqual(["claude", "codex"])
    expect(chipsOf(harnesses, "gemini")?.map((o) => o.id)).toEqual(["claude", "codex", "gemini"])
  })
})

describe("the effort slider snaps to the nearest stop", () => {
  test("a point along the track picks the closest of the stops, clamped to the ends", () => {
    expect(stopAt(0, 0, 100, 5)).toBe(0)
    expect(stopAt(49, 0, 100, 5)).toBe(2)
    expect(stopAt(63, 0, 100, 5)).toBe(3)
    expect(stopAt(100, 0, 100, 5)).toBe(4)
    expect(stopAt(-40, 0, 100, 5)).toBe(0)
    expect(stopAt(400, 0, 100, 5)).toBe(4)
    expect(stopAt(150, 100, 100, 3)).toBe(1)
  })

  test("a track with no width or a single stop stays on the first", () => {
    expect(stopAt(50, 0, 0, 5)).toBe(0)
    expect(stopAt(50, 0, 100, 1)).toBe(0)
  })
})

describe("recent folders are one tap away", () => {
  beforeEach(() => saved.clear())

  test("the newest folder comes first, without repeats, and only four are kept", () => {
    for (const f of ["~/a", "~/b", "~/c", "~/d", "~/e", "~/b"]) noteFolder(f)
    expect(recentFolders()).toEqual(["~/b", "~/e", "~/d", "~/c"])
  })

  test("a whole home folder is never offered", () => {
    noteFolder("~")
    noteFolder("/Users/jow")
    noteFolder("~/code/app")
    expect(recentFolders()).toEqual(["~/code/app"])
  })

  test("before any list exists, the last folder a project used is offered", () => {
    saved.set("kiwi:v2:folder", "~/code/channels")
    expect(recentFolders()).toEqual(["~/code/channels"])
  })

  test("a chip shows the folder's own name", () => {
    expect(folderName("~/code/landing")).toBe("landing")
    expect(folderName("/Users/jow/work/app/")).toBe("app")
    expect(folderName("C:\\code\\site")).toBe("site")
  })
})
