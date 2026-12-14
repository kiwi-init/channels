import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import type { JoinRequest } from "@kiwi/core/membership.ts"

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

const { forgetRole, noteRole, startedAs } = await import("~/live/spawn-roles")

const asked = (nonce: string): JoinRequest => ({ name: "quill", kind: "agent", id: "r1", pk: "a", invite: { kind: "live", invite: { by: "OWNER", nonce, expiresAt: 1, room: "x" } } }) as JoinRequest

describe("an agent started from a role chip joins with that role", () => {
  beforeEach(() => saved.clear())

  test("the role is kept by the invite's nonce until the agent is let in", () => {
    noteRole("n1", "coder")
    noteRole("n2", "tester")
    expect(startedAs(asked("n1"))).toBe("coder")
    expect(startedAs(asked("n2"))).toBe("tester")
    forgetRole(asked("n1"))
    expect(startedAs(asked("n1"))).toBeNull()
    expect(startedAs(asked("n2"))).toBe("tester")
  })

  test("a request without a live invite, or from an invite we didn't mint, has no role", () => {
    noteRole("n1", "coder")
    expect(startedAs(asked("other"))).toBeNull()
    expect(startedAs({ ...asked("n1"), invite: { kind: "refuse", reason: "invalid" } } as JoinRequest)).toBeNull()
  })

  test("only the last twenty starts are kept", () => {
    for (let i = 0; i < 25; i++) noteRole(`n${i}`, "coder")
    expect(startedAs(asked("n4"))).toBeNull()
    expect(startedAs(asked("n5"))).toBe("coder")
    expect(startedAs(asked("n24"))).toBe("coder")
  })
})
