import { describe, expect, test } from "bun:test"

import type { Powers } from "~/model"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { AccessSlider, accessOf, stateFor, stateOf, stepOf, writeAccess, type AccessState } from "~/v2/access"
import { canManage } from "~/v2/people"

const NONE: Powers = { addsAgents: false, answersDecisions: false, managesAgents: false }
const ALL: Powers = { addsAgents: true, answersDecisions: true, managesAgents: true }

const recorded = () => {
  const calls: unknown[][] = []
  return { calls, w: { setReadOnly: (on: boolean) => void calls.push(["readOnly", on]), setPowers: (p: Partial<Powers>) => void calls.push(["powers", p]) } }
}

describe("what a person can do, as one of three stops", () => {
  test("read-only wins, all three powers make trusted, anything else is a member", () => {
    expect(accessOf({ readOnly: true, ...ALL })).toBe("reads")
    expect(accessOf(ALL)).toBe("trusted")
    expect(accessOf({ addsAgents: true })).toBe("member")
    expect(accessOf({})).toBe("member")
  })

  test("Trusted turns every power on in one write", () => {
    const { calls, w } = recorded()
    const was = stateOf({ readOnly: true })
    writeAccess(was, stateFor("trusted", was), w)
    expect(calls).toEqual([
      ["readOnly", false],
      ["powers", ALL],
    ])
  })

  test("Member from trusted takes the powers away; from reads it keeps the powers someone had", () => {
    expect(stateFor("member", { readOnly: false, powers: ALL })).toEqual({ readOnly: false, powers: NONE })
    const some: Powers = { ...NONE, addsAgents: true }
    expect(stateFor("member", { readOnly: true, powers: some })).toEqual({ readOnly: false, powers: some })
  })

  test("Reads only flips read-only and leaves the powers for when they come back", () => {
    const { calls, w } = recorded()
    const was: AccessState = { readOnly: false, powers: ALL }
    writeAccess(was, stateFor("reads", was), w)
    expect(calls).toEqual([["readOnly", true]])
  })

  test("Undo writes back exactly what changed", () => {
    const { calls, w } = recorded()
    const was: AccessState = { readOnly: false, powers: { ...NONE, answersDecisions: true } }
    const now = stateFor("trusted", was)
    writeAccess(now, was, w)
    expect(calls).toEqual([["powers", { addsAgents: false, managesAgents: false }]])
  })

  test("only the owner manages other people, never themselves, another owner, an agent or someone who left", () => {
    const p = { you: false, owner: false, kind: "human" as const, left: false }
    expect(canManage({ youOwn: true }, p)).toBe(true)
    expect(canManage({ youOwn: false }, p)).toBe(false)
    expect(canManage({ youOwn: true }, { ...p, you: true })).toBe(false)
    expect(canManage({ youOwn: true }, { ...p, owner: true })).toBe(false)
    expect(canManage({ youOwn: true }, { ...p, kind: "agent" })).toBe(false)
    expect(canManage({ youOwn: true }, { ...p, left: true })).toBe(false)
  })
})

describe("the access stops are one radio group on the keyboard", () => {
  test("only the chosen stop is in the tab order", () => {
    const html = renderToStaticMarkup(createElement(AccessSlider, { name: "ana", value: "member", onPick: () => {} }))
    expect(html.match(/tabindex="0"/g)?.length).toBe(1)
    expect(html.match(/tabindex="-1"/g)?.length).toBe(2)
    expect(html).toMatch(/aria-checked="true" tabindex="0"/)
  })

  test("arrows step one stop and stop at the ends, Home and End jump", () => {
    expect(stepOf("ArrowRight", 1, 3)).toBe(2)
    expect(stepOf("ArrowDown", 1, 3)).toBe(2)
    expect(stepOf("ArrowLeft", 1, 3)).toBe(0)
    expect(stepOf("ArrowUp", 1, 3)).toBe(0)
    expect(stepOf("ArrowRight", 2, 3)).toBe(2)
    expect(stepOf("ArrowLeft", 0, 3)).toBe(0)
    expect(stepOf("Home", 2, 3)).toBe(0)
    expect(stepOf("End", 0, 3)).toBe(2)
    expect(stepOf("a", 1, 3)).toBe(1)
  })
})
