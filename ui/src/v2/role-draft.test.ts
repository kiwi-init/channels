import { afterEach, describe, expect, test } from "bun:test"

import { forgetKeptWords } from "~/v2/kept-words"
import { type Facts, NEW_ROLE, type NewRole, newRoles, type Part, saveRole, theirs } from "~/v2/role-draft"

const typed: NewRole = { text: "someone who counts the beans", named: null }
const role: Part = { key: "role", text: "claude", once: true }
const brief: Part = { key: "brief", text: "counts the beans" }
const none: Part = { key: "area", text: null }
const kept = () => newRoles.get("garden", NEW_ROLE)

function channel(start: Record<string, string> = {}) {
  const live = new Map(Object.entries(start))
  const sent: string[] = []
  let refuse: (key: string) => boolean = () => false
  let meanwhile: (key: string) => void = () => {}
  let seen = true
  const facts: Facts = {
    now: (key) => live.get(key) ?? null,
    seen: async () => seen,
    put: async (key, text) => {
      sent.push(key)
      if (refuse(key)) return false
      if (text === null) live.delete(key)
      else live.set(key, text)
      meanwhile(key)
      return true
    },
  }
  return {
    live,
    sent,
    refusing: (key: string | null) => (refuse = (k) => k === key),
    after: (key: string, run: () => void) => (meanwhile = (k) => void (k === key && run())),
    blind: () => (seen = false),
    save: (parts: Part[] = [role, brief, none]) => saveRole("garden", kept() ?? typed, "counts", parts, facts),
  }
}

describe("words for a new role go only when the whole role is saved", () => {
  afterEach(() => forgetKeptWords())

  test("all saved: they go, and the writes are known for Undo", async () => {
    const c = channel()
    expect([...((await c.save()) ?? [])]).toEqual([
      ["role", { text: "claude", was: null }],
      ["brief", { text: "counts the beans", was: null }],
    ])
    expect(kept()).toBeUndefined()
  })

  test("the first refused: they stay, nothing more is sent, and the name is free again", async () => {
    const c = channel()
    c.refusing("role")
    expect(await c.save()).toBeNull()
    expect(c.sent).toEqual(["role"])
    expect(kept()).toEqual(typed)
  })

  test("a later one refused: the next try finishes the begun role", async () => {
    const c = channel()
    c.refusing("brief")
    expect(await c.save()).toBeNull()
    expect(kept()?.begun?.name).toBe("counts")
    c.refusing(null)
    expect([...((await c.save()) ?? new Map()).keys()]).toEqual(["role", "brief"])
    expect(c.sent).toEqual(["role", "brief", "brief"])
  })

  test("cancelled or signed out between two writes: the next one is not sent", async () => {
    const c = channel()
    c.after("role", () => forgetKeptWords())
    expect(await c.save()).toBeNull()
    expect(c.sent).toEqual(["role"])
    expect(kept()).toBeUndefined()
  })
})

describe("what somebody else wrote into the role is not overwritten unseen", () => {
  afterEach(() => forgetKeptWords())

  test("words that came between two writes stop the save", async () => {
    const c = channel()
    c.after("role", () => c.live.set("brief", "counts the tea"))
    expect(await c.save()).toBeNull()
    expect(c.sent).toEqual(["role"])
    expect(c.live.get("brief")).toBe("counts the tea")
    expect(theirs(brief, "counts the tea", kept()?.begun?.wrote)).toBe(true)
  })

  test("seen and saved over on purpose: Undo knows their words; their model and folders stay", async () => {
    const c = channel()
    c.refusing("brief")
    await c.save()
    c.refusing(null)
    c.live.set("role", "codex").set("brief", "counts the tea").set("area", "src/tea")
    const wrote = await c.save()
    expect(wrote?.get("brief")).toEqual({ text: "counts the beans", was: "counts the tea" })
    expect(Object.fromEntries(c.live)).toEqual({ role: "codex", brief: "counts the beans", area: "src/tea" })
  })

  test("a role of that name made by somebody else is not taken over", async () => {
    const c = channel({ role: "claude" })
    expect(await c.save()).toBeNull()
    expect(c.sent).toEqual([])
    expect(kept()).toEqual(typed)
  })

  test("a write that does not show up in the channel stops the save", async () => {
    const c = channel()
    c.blind()
    expect(await c.save()).toBeNull()
    expect(c.sent).toEqual(["role"])
    expect(kept()?.begun?.wrote.has("role")).toBe(true)
  })

  test("folders written by an earlier try go when the words no longer name them", async () => {
    const c = channel()
    const last: Part = { key: "last", text: "x" }
    c.refusing("last")
    await c.save([role, { key: "area", text: "src/beans" }, last])
    c.refusing(null)
    await c.save([role, none, last])
    expect(c.live.has("area")).toBe(false)
  })
})
