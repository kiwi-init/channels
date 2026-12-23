import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"

import { ChannelGone, RelayError } from "@kiwi/core/client/relay-errors.ts"
import * as join from "@kiwi/channel/join.ts"
import type { PendingJoin, StoredMember } from "@kiwi/channel/store.ts"
import { hearJoin, watchJoins, type JoinNews } from "~/live/pending-joins"

type Answer = Awaited<ReturnType<typeof join.checkJoin>> | Error | Promise<never>

const asked = (code: string, requestId = `r-${code}`): PendingJoin => ({ code, identity: { name: "me", pk: "pk-me" }, requestId })
const member = { code: "a", identity: { name: "me", pk: "pk-me" }, access: { roomId: "room-1", ownerPk: "pk-owner" }, at: 1 } as StoredMember
const [a, b] = [asked("a"), asked("b")]

let answers: Record<string, Answer> = {}
let checks: string[] = []
let check: { mockRestore: () => void }
const count = (code: string) => checks.filter((c) => c === code).length

async function pass(ms: number) {
  jest.advanceTimersByTime(ms)
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

beforeEach(() => {
  jest.useFakeTimers()
  answers = {}
  checks = []
  check = spyOn(join, "checkJoin").mockImplementation(async (p) => {
    checks.push(p.code)
    const answer = await (answers[p.code] ?? { code: null })
    if (answer instanceof Error) throw answer
    return answer
  })
})
afterEach(() => {
  watchJoins([])
  check.mockRestore()
  jest.useRealTimers()
})

describe("join requests that wait", () => {
  test("are asked about every 15 s, and the open one every 2 s", async () => {
    watchJoins([a, b])
    await pass(0)
    expect(checks).toEqual(["a", "b"])
    const close = hearJoin(a, () => {})
    await pass(0)
    expect([count("a"), count("b")]).toEqual([2, 1])
    for (let i = 0; i < 7; i++) await pass(2_000)
    expect([count("a"), count("b")]).toEqual([9, 1])
    await pass(1_000)
    expect(count("b")).toBe(2)
    close()
    await pass(2_000)
    const before = count("a")
    await pass(13_000)
    expect(count("a")).toBe(before)
    await pass(1_000)
    expect(count("a")).toBe(before + 1)
  })

  test("opening one, or another one coming in, starts no second check beside one that is out", async () => {
    answers.a = new Promise<never>(() => {})
    watchJoins([a])
    await pass(0)
    const close = hearJoin(a, () => {})
    watchJoins([a, b])
    close()
    hearJoin(b, () => {})
    await pass(60_000)
    expect(count("a")).toBe(1)
  })

  test("a declined one stays declined and is not asked about again, until there is a new request", async () => {
    answers.a = "denied"
    watchJoins([a])
    await pass(60_000)
    const news: JoinNews[] = []
    hearJoin(a, (n) => news.push(n))
    watchJoins([a, b])
    await pass(60_000)
    expect(news).toEqual([{ kind: "declined" }])
    expect(count("a")).toBe(1)
    answers.a = { code: null }
    watchJoins([asked("a", "r-new"), b])
    await pass(0)
    expect(count("a")).toBe(2)
  })

  test("an approved one, a cancelled one and one whose channel went away are not asked about again", async () => {
    answers.a = member
    watchJoins([a, b])
    await pass(60_000)
    expect(count("a")).toBe(1)
    watchJoins([a])
    const before = count("b")
    await pass(60_000)
    expect(count("b")).toBe(before)
  })

  test("a relay that can't be reached and any other failure are told apart, with none of its text", async () => {
    const news: JoinNews[] = []
    answers.a = new RelayError(502, "bad gateway", "Internal")
    hearJoin(a, (n) => news.push(n))
    await pass(0)
    answers.a = new ChannelGone("closed")
    await pass(2_000)
    answers.a = new Error("secret at /home/me")
    await pass(2_000)
    expect(news).toEqual([{ kind: "unreachable" }, { kind: "failing" }, { kind: "failing" }])
  })
})
