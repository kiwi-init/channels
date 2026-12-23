import { describe, expect, test } from "bun:test"

import { ChannelGone, RelayError } from "@kiwi/core/client/relay-errors.ts"
import type { checkJoin } from "@kiwi/channel/join.ts"
import type { PendingJoin, StoredMember } from "@kiwi/channel/store.ts"
import { pollJoin, type JoinNews } from "~/live/pending-joins"

const pending: PendingJoin = { code: "mc2-waiting", identity: { name: "me", pk: "pk-me" }, requestId: "r-1" }
const member: StoredMember = { code: pending.code, identity: pending.identity, access: { roomId: "room-1", ownerPk: "pk-owner" } as StoredMember["access"], at: 1 }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type Answer = Awaited<ReturnType<typeof checkJoin>> | Error

async function polled(answers: Answer[], ms = 40) {
  const news: JoinNews[] = []
  let asked = 0
  const stop = pollJoin(
    pending,
    1,
    (n) => news.push(n),
    async () => {
      const next = answers[Math.min(asked++, answers.length - 1)]!
      if (next instanceof Error) throw next
      return next
    }
  )
  await sleep(ms)
  const before = asked
  stop()
  await sleep(10)
  return { news, asked: before, after: asked }
}

describe("a join request that waits", () => {
  test("is asked about until it is approved, and then no more", async () => {
    const { news, asked } = await polled([{ code: null }, { code: "205-318" }, member])
    expect(news).toEqual([
      { kind: "waiting", code: null },
      { kind: "waiting", code: "205-318" },
    ])
    expect(asked).toBe(3)
  })

  test("a declined one is not asked about again", async () => {
    const { news, asked } = await polled([{ code: null }, "denied"])
    expect(news.at(-1)).toEqual({ kind: "declined" })
    expect(asked).toBe(2)
  })

  test("a relay that can't be reached and a lasting error are told apart, and both are tried again", async () => {
    const { news } = await polled([new RelayError(502, "bad gateway", "Internal"), new ChannelGone("closed"), member])
    expect(news).toEqual([{ kind: "unreachable" }, { kind: "failing", why: new ChannelGone("closed").message }])
  })

  test("closing it ends the asking", async () => {
    const { asked, after } = await polled([{ code: null }])
    expect(asked).toBeGreaterThan(1)
    expect(after).toBeLessThanOrEqual(asked + 1)
  })
})
