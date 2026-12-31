import "~/i18n/en/live"
import "~/i18n/en/v2"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import type { JoinRequest, Member } from "@kiwi/core/membership.ts"
import { onAnnounce } from "~/kit/toasts"
import { admitSpawned } from "~/live/coordinator"
import { noteFork } from "~/live/fork-starts"
import { forgetStarts, noteNonce } from "~/live/lead-pass"
import { cancelStarts, noteStart } from "~/live/lead-start"
import { setRole } from "~/live/manage"
import { forgetRoles } from "~/live/role-seats"
import { noteRole } from "~/live/spawn-roles"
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
  const roles: { member: string; role: string | null }[] = []
  const denied: string[] = []
  const it = {
    roles,
    denied,
    agent,
    request,
    roster: [owner] as Member[],
    requests: [request],
    refused: 0,
    synced: true,
    chosen: new Map<string, { seq: number; role: string | null }>(),
    slow: null as Promise<void> | null,
    deny: async (id: string) => void denied.push(id),
  }
  const send = async (_: string, opts: { ev?: unknown }) => {
    await it.slow
    if (it.refused > 0) {
      it.refused--
      throw new Error("relay away")
    }
    const { member, role } = opts.ev as { member: string; role: string | null }
    roles.push({ member, role })
    return 1
  }
  const run = (): Run =>
    ({
      code: "c",
      roomId: "room",
      me: "jow",
      isOwner: true,
      synced: it.synced,
      state: { lead: null, members: new Map(it.roster.map((m) => [m.name, m])), roleSets: it.chosen },
      messages: [{ seq: 10 }],
      roster: it.roster,
      requests: it.requests,
      send,
      refreshRequests: async () => {},
      refreshRoster: async () => {},
      ch: { approve: async () => {}, members: async () => [], deny: (id: string) => it.deny(id) },
    }) as unknown as Run
  const show = () => {
    const now = run()
    publish({ code: "c", channel: { code: "c" } as never, run: now })
    return now
  }
  const pass = () => admitSpawned(show())
  const letIn = async () => {
    await pass()
    it.requests = []
    it.roster = [owner, agent]
  }
  noteFork("c", nonce)
  noteRole(nonce, "coder")
  return Object.assign(it, { show, pass, letIn })
}

const said: string[] = []
let stop = () => {}
beforeEach(() => {
  said.length = 0
  stop = onAnnounce((text) => void said.push(text))
})
afterEach(() => {
  stop()
  forgetRoles("c")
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

const coder = [{ member: "quill", role: "coder" }]

describe("an agent started with a role gets it, also when the first try can't work", () => {
  test("let in before the page lists it: the role goes out once it is listed, and only once", async () => {
    const r = room()
    await r.pass()
    expect(r.roles).toEqual([])
    await r.letIn()
    await r.pass()
    await r.pass()
    expect(r.roles).toEqual(coder)
  })

  test("a send that fails is tried again", async () => {
    const r = room()
    await r.letIn()
    r.refused = 2
    await r.pass()
    await r.pass()
    expect(r.roles).toEqual([])
    await r.pass()
    expect(r.roles).toEqual(coder)
    expect(said).toEqual([])
  })

  test("a role that never goes out is said, not dropped in silence, and isn't sent later", async () => {
    const r = room()
    await r.letIn()
    r.refused = 20
    for (let i = 0; i < 22; i++) await r.pass()
    expect(said).toEqual(["quill is in, but without the role coder: relay away. Set it from quill's menu"])
    expect(r.roles).toEqual([])
  })
})

describe("the role goes to the agent it was picked for", () => {
  test("two passes at once send each role once, and not to another agent that took the name meanwhile", async () => {
    const r = room()
    const other = { ...r.agent, name: "wren", pk: `${r.agent.pk}-b` }
    const nonce = `${r.agent.pk}-b`
    noteFork("c", nonce)
    noteRole(nonce, "tester")
    r.requests = [r.request, { ...r.request, id: "rb", name: "wren", pk: other.pk, invite: { kind: "live", invite: { by: "OWNER", nonce, expiresAt: 1, room: "x" } } } as never]
    await r.pass()
    r.requests = []
    r.roster = [owner, r.agent, other]
    let go = () => {}
    r.slow = new Promise((done) => (go = done))
    const first = r.pass()
    r.slow = null
    await r.pass()
    expect(r.roles).toEqual([{ member: "wren", role: "tester" }])
    r.roster = [owner, r.agent, { ...other, pk: "someone-else" }]
    go()
    await first
    await r.pass()
    expect(r.roles).toEqual([{ member: "wren", role: "tester" }, ...coder])
  })

  test("another key under the same name never gets it", async () => {
    const r = room()
    await r.letIn()
    r.roster = [owner, { ...r.agent, pk: "someone-else" }]
    await r.pass()
    expect(r.roles).toEqual([])
  })

  test("removed and let in again later, it doesn't get the old role", async () => {
    const r = room()
    await r.letIn()
    r.refused = 1
    await r.pass()
    r.roster = [owner, { ...r.agent, active: false }]
    await r.pass()
    r.roster = [owner, r.agent]
    await r.pass()
    expect(r.roles).toEqual([])
  })

  test("leaving the channel ends the wait", async () => {
    const r = room()
    await r.letIn()
    forgetRoles("c")
    await r.pass()
    expect(r.roles).toEqual([])
  })
})

describe("a role a person chose always wins", () => {
  for (const role of ["tester", null])
    test(`${role ? "another role" : "clearing it"} here ends the waiting one`, async () => {
      const r = room()
      await r.letIn()
      r.refused = 1
      await r.pass()
      await setRole("c", "quill", role)
      await r.pass()
      expect(r.roles).toEqual([{ member: "quill", role }])
    })

  test("a waiting role that is just going out lands before the person's, not after", async () => {
    const r = room()
    await r.letIn()
    let go = () => {}
    r.slow = new Promise((done) => (go = done))
    const pass = r.pass()
    const mine = setRole("c", "quill", "tester")
    go()
    await Promise.all([pass, mine])
    await r.pass()
    expect(r.roles).toEqual([...coder, { member: "quill", role: "tester" }])
  })

  test("after a dropped connection it waits until the channel has caught up, and sees a role cleared elsewhere", async () => {
    const r = room()
    await r.letIn()
    r.refused = 1
    await r.pass()
    r.synced = false
    for (let i = 0; i < 25; i++) await r.pass()
    expect(r.roles).toEqual([])
    r.chosen.set("quill", { seq: 11, role: null })
    r.synced = true
    await r.pass()
    expect(r.roles).toEqual([])
    expect(said).toEqual([])
  })

  test("it goes to the agent the person picked, not to one that took the name while a send was out", async () => {
    const r = room()
    await r.letIn()
    let go = () => {}
    r.slow = new Promise((done) => (go = done))
    const pass = r.pass()
    const mine = setRole("c", "quill", "tester")
    r.roster = [owner, { ...r.agent, pk: "someone-else" }]
    r.show()
    go()
    await expect(mine).rejects.toThrow("quill isn't in this channel")
    await pass
    expect(r.roles).toEqual(coder)
  })

  test("one set on another computer ends it too", async () => {
    const r = room()
    await r.letIn()
    r.chosen.set("quill", { seq: 11, role: null })
    await r.pass()
    expect(r.roles).toEqual([])
  })

  test("a role an earlier agent of that name had doesn't count", async () => {
    const r = room()
    r.chosen.set("quill", { seq: 5, role: "tester" })
    await r.letIn()
    await r.pass()
    expect(r.roles).toEqual(coder)
  })
})
