import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { holdStill } from "~/kit/hold-still"

const css = ["select", "v2"].map((name) => readFileSync(join(import.meta.dir, `../styles/${name}.css`), "utf8")).join("\n")
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m, at) => ({ at, selector: m[1]!.trim(), body: m[2]! }))
const select = (body: string): string | undefined => /(?:^|;|\s)user-select:\s*([a-z]+)/.exec(body)?.[1]
const shared = rules.filter((r) => r.selector.startsWith(':root[data-ui="v2"]') && select(r.body) !== undefined)
const ruleFor = (value: string, part: string) => shared.find((r) => select(r.body) === value && r.selector.includes(part))

const v2Files = readdirSync(import.meta.dir).filter((f) => f.endsWith(".tsx"))
const read = (f: string) => readFileSync(join(import.meta.dir, f), "utf8")

describe("v2 selects only what people want to copy", () => {
  test("the whole v2 page starts unselectable, in WebKit too", () => {
    const base = shared.find((r) => r.selector === ':root[data-ui="v2"]')
    expect(base?.body).toContain("-webkit-user-select: none")
    expect(select(base?.body ?? "")).toBe("none")
  })

  test("message, spec, diff and code text turn selection back on", () => {
    for (const part of [".md", ".msg-text", ".msg-quote-text", ".spec-doc", ".spec-diff-text", "pre", "code"]) expect([part, !!ruleFor("text", part)]).toEqual([part, true])
  })

  test("settings sheets render through markdown but stay chrome: labels never select, their codes and fields still do", () => {
    const sheet = ruleFor("none", ".ctl-page .md")
    expect(sheet).toBeDefined()
    expect(sheet!.at).toBeGreaterThan(ruleFor("text", ".msg-text")!.at)
    expect(sheet!.at).toBeLessThan(ruleFor("text", "textarea")!.at)
    expect(read("../settings/sheet.tsx")).toContain('<div className="ctl-page">')
  })

  test("click-to-copy code in a message stays selectable, so a copied sentence keeps its code", () => {
    const code = ruleFor("text", "code")
    expect(code?.selector).toContain(":is(pre, code, samp):not(button *)")
    expect(code!.at).toBeGreaterThan(ruleFor("none", '[role="button"]')!.at)
  })

  test("controls and drag handles stay unselectable, even inside content, and fields always select", () => {
    const controls = ruleFor("none", '[role="slider"]')
    const fields = ruleFor("text", "textarea")
    const content = ruleFor("text", ".msg-text")
    for (const part of ["button", '[role="button"]', '[role="slider"]', '[role="separator"]', '[role="option"]', ".is-grab"]) expect([part, controls?.selector.includes(part)]).toEqual([part, true])
    expect(controls?.selector).toMatch(/\) \*$/)
    expect(fields?.selector).toContain("[contenteditable]")
    expect(fields?.selector).toContain("input:not(")
    expect(controls!.at).toBeGreaterThan(content!.at)
    expect(fields!.at).toBeGreaterThan(controls!.at)
  })

  test("invite and join codes keep whole-code select", () => {
    const whole = ruleFor("all", ".invite-box code")
    expect(whole?.selector).toContain(".start-code")
    expect(whole!.at).toBeGreaterThan(ruleFor("text", "code")!.at)
  })

  test("no v2 chrome rule turns text selection back on outside the shared rule", () => {
    const opened = [ruleFor("text", ".msg-text"), ruleFor("text", "textarea")]
    const loose = rules.filter((r) => !opened.includes(r) && ["text", "auto"].includes(select(r.body) ?? ""))
    expect(loose.map((r) => r.selector)).toEqual([])
  })

  test("every v2 drag starts through holdStill, never a bare pointer capture", () => {
    const bare = v2Files.filter((f) => read(f).includes("setPointerCapture"))
    expect(bare).toEqual([])
    const drags = v2Files.filter((f) => /onPointerMove=/.test(read(f)))
    expect(drags.length).toBeGreaterThan(0)
    for (const f of drags) expect([f, read(f).includes("holdStill(e)")]).toEqual([f, true])
  })
})

describe("holdStill", () => {
  const page = () => {
    const on = new Map<string, Set<(e: Event) => void>>()
    const key = (type: string, capture: boolean) => `${type}:${capture}`
    return {
      on,
      addEventListener: (type: string, fn: (e: Event) => void, capture: boolean) => void on.set(key(type, capture), (on.get(key(type, capture)) ?? new Set()).add(fn)),
      removeEventListener: (type: string, fn: (e: Event) => void, capture: boolean) => void on.get(key(type, capture))?.delete(fn),
      fire(type: string, capture: boolean) {
        let stopped = false
        for (const fn of [...(on.get(key(type, capture)) ?? [])]) fn({ preventDefault: () => void (stopped = true) } as Event)
        return stopped
      },
      live: () => [...on.values()].reduce((n, s) => n + s.size, 0),
    }
  }
  const grab = (tabIndex: number) => {
    const seen = { prevented: false, captured: -1, focused: false }
    const e = {
      pointerId: 7,
      preventDefault: () => void (seen.prevented = true),
      currentTarget: { tabIndex, setPointerCapture: (id: number) => void (seen.captured = id), focus: () => void (seen.focused = true) },
    }
    return { e, seen }
  }

  test("a drag start selects nothing, captures the pointer and blocks selection until the pointer lets go", () => {
    const p = page()
    const { e, seen } = grab(0)
    holdStill(e, p)
    expect(seen).toEqual({ prevented: true, captured: 7, focused: true })
    expect(p.fire("selectstart", true)).toBe(true)
    p.fire("pointerup", true)
    expect(p.fire("selectstart", true)).toBe(false)
    expect(p.live()).toBe(0)
  })

  test("a cancelled pointer or a lost window ends the hold, and handles that take no focus don't get it", () => {
    for (const [end, capture] of [
      ["pointercancel", true],
      ["blur", false],
    ] as const) {
      const p = page()
      const { e, seen } = grab(-1)
      holdStill(e, p)
      expect(seen.focused).toBe(false)
      p.fire(end, capture)
      expect(p.live()).toBe(0)
    }
  })
})
