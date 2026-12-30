import "~/i18n/en/live"
import "~/i18n/en/v2"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import type { JoinRequest, Member } from "@kiwi/core/membership.ts"
import { onAnnounce } from "~/kit/toasts"
import { admitSpawned } from "~/live/coordinator"
import { noteFork } from "~/live/fork-starts"
import { cancelStarts, forgetStarts, noteNonce, noteStart } from "~/live/lead-start"
import { noteRole, rolesDue } from "~/live/spawn-roles"
import { publish, type Run } from "~/live/store"

const owner = { name: "jow", pk: "OWNER", owner: true, active: true, kind: "human", at: 0 } as Member
let turn = 0

function room() {
  const pk = `pk-${++turn}`
  const nonce = `nonce-${turn}`
  const agent = { name: "quill", pk, owner: false, active: true, kind: "agent", at: 1 } as Member
  const request = {
    name: "quill",
    kind: "agent",
    id: `r${turn}`,
    pk,
    check: "ready",
    code: "123456",
    invite: { kind: "live", invite: { by: "OWNER", nonce, expiresAt: 1, room: "x" } },
  } as unknown as JoinRequest
  const roles: unknown[] = []
  const denied: string[] = []
  const it = {
    roles,
    denied,
    agent,
    request,
    roster: [owner] as Member[],
    requests: [request],
    refused: 0,
    deny: async (id: string) => void denied.push(id),
  }
  const send = async (_: string, opts: { ev?: unknown }) => {
    if (it.refused > 0) {
      it.refused--
      throw new Error("relay away")
    }
    roles.push(opts.ev)
    return 1
  }
  const run = (): Run =>
    ({
      code: "c",
      roomId: "room",
      me: "jow",
      isOwner: true,
      state: { lead: null, members: new Map() },
      messages: [],
      roster: it.roster,
      requests: it.requests,
      send,
      refreshRequests: async () => {},
      refreshRoster: async () => {},
      ch: { approve: async () => {}, members: async () => [], deny: (id: string) => it.deny(id) },
    }) as unknown as Run
  const pass = () => {
    const now = run()
    publish({ code: "c", channel: { code: "c" } as never, run: now })
    return admitSpawned(now)
  }
  noteFork("c", nonce)
  noteRole(nonce, "coder")
  return Object.assign(it, { pass })
}

const said: string[] = []
let stop = () => {}
beforeEach(() => {
  said.length = 0
  stop = onAnnounce((text) => void said.push(text))
})
afterEach(() => {
  stop()
  publish(null)
})

test("a start turned away is denied once, not again while the first try is still out", async () => {
  const r = room()
  r.request.invite = { kind: "live", invite: { by: "OWNER", nonce: `lead-${r.agent.pk}`, expiresAt: 1, room: "x", persona: { id: "lead" } } } as never
  noteStart("c", "s1")
  noteNonce("c", "s1", `lead-${r.agent.pk}`)
  cancelStarts("c")
  const asked: string[] = []
  let answer = () => {}
  r.deny = (id) =>
    new Promise<void>((done) => {
      asked.push(id)
      answer = done
    })
  const first = r.pass()
  await r.pass()
  expect(asked).toEqual([r.request.id])
  answer()
  await first
  forgetStarts("c")
})

describe("an agent started with a role gets it, also when the first try can't work", () => {
  test("let in before the page lists it: the role goes out once it is listed, and only once", async () => {
    const r = room()
    await r.pass()
    expect(r.roles).toEqual([])
    r.requests = []
    r.roster = [owner, r.agent]
    await r.pass()
    await r.pass()
    expect(r.roles).toEqual([{ op: "role.set", member: "quill", role: "coder" }])
  })

  test("a send that fails is tried again", async () => {
    const r = room()
    await r.pass()
    r.requests = []
    r.roster = [owner, r.agent]
    r.refused = 2
    await r.pass()
    await r.pass()
    expect(r.roles).toEqual([])
    await r.pass()
    expect(r.roles).toHaveLength(1)
    expect(said).toEqual([])
  })

  test("a role that never goes out is said, not dropped in silence", async () => {
    const r = room()
    await r.pass()
    r.requests = []
    r.roster = [owner, r.agent]
    r.refused = 100
    for (let i = 0; i < 20; i++) await r.pass()
    expect(said).toEqual(["quill is in, but without the role coder: relay away. Set it from quill's menu"])
    expect(rolesDue("c", r.roster)).toEqual([])
  })
})
