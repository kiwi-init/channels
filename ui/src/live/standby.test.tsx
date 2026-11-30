import { afterEach, describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import { standbyEvent } from "@kiwi/core/duty.ts"
import { generateIdentity, sign, verify } from "@kiwi/core/identity.ts"
import type { Event, Message, SendOptions } from "@kiwi/core/protocol.ts"
import { fold, type ChannelState, type Roster } from "@kiwi/core/state.ts"
import { DEMO_CHANNEL } from "~/demo/data"
import { withLeadDuty } from "~/demo/lead-duty"
import { t } from "~/i18n/i18n"
import { peopleOf } from "~/live/map"
import { setStandby } from "~/live/manage"
import { publish, type Run } from "~/live/store"
import { Profile } from "~/modals/profile"
import type { Channel } from "~/model"
import { AppContext, type Ctx } from "~/nav"

const roster: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human" },
  { name: "maya", pk: "pk-maya", owner: false, at: 0, active: true, kind: "human", addsAgents: true, answersDecisions: true, managesAgents: true },
  { name: "lin", pk: "pk-lin", owner: false, at: 0, active: true, kind: "human", managesAgents: true },
  { name: "win", pk: "pk-win", owner: false, at: 0, active: true, kind: "agent" },
]

const ctx = { app: { actions: {}, personas: [] }, go: () => {}, toast: () => {} } as unknown as Ctx

const profile = (channel: Channel, name: string): string =>
  renderToStaticMarkup(
    <AppContext.Provider value={ctx}>
      <Profile channel={channel} name={name} onClose={() => {}} />
    </AppContext.Provider>
  )

const control = (html: string): "on" | "off" | null => (html.includes(t("modals.profile.standby.on")) ? "on" : html.includes(t("modals.profile.standby.off")) ? "off" : null)

const duty = withLeadDuty(DEMO_CHANNEL)
const owned: Channel = { ...duty, youOwn: true }
const trustedSeat: Channel = { ...duty, youOwn: false, youManageAgents: true, youTrusted: true }
const managerOnly: Channel = { ...duty, youOwn: false, youManageAgents: true, youTrusted: false }

describe("the owner approves a standby lead from an agent's profile (#2723)", () => {
  test("the owner and a person the owner trusts see the control on an agent; a manager who isn't trusted doesn't, nor does anyone on the channel's own lead", () => {
    const plain = duty.people.find((p) => p.kind === "agent" && !p.duty && !p.you)!.name
    expect([control(profile(owned, "win")), control(profile(owned, plain)), control(profile(trustedSeat, "win"))]).toEqual(["on", "off", "on"])
    expect([control(profile(managerOnly, "win")), control(profile(owned, "nova"))]).toEqual([null, null])
  })
})

describe("the app sends the op the CLI sends", () => {
  const sent: { body: string; opts: SendOptions }[] = []
  const runAs = (me: string, isOwner: boolean, state: ChannelState): Run =>
    ({ code: "c", me, isOwner, state, send: async (body: string, opts: SendOptions) => (sent.push({ body, opts }), 1) }) as unknown as Run
  const open = (run: Run) => publish({ code: "c", channel: { code: "c" } as Channel, run })
  afterEach(() => {
    publish(null)
    sent.length = 0
  })

  test("approving and withdrawing send lead.standby with the CLI's words, from the owner or a trusted person", async () => {
    const state = fold([], roster, 0)
    open(runAs("jow", true, state))
    await setStandby("c", "win", true)
    await setStandby("c", "win", false)
    open(runAs("maya", false, state))
    await setStandby("c", "win", true)
    const cli = [standbyEvent("win", true), standbyEvent("win", false), standbyEvent("win", true)]
    expect(sent).toEqual(cli.map(({ ev, body }) => ({ body, opts: { kind: "event", ev } })))
  })

  test("a manager who isn't trusted is refused before anything is sent", async () => {
    open(runAs("lin", false, fold([], roster, 0)))
    expect(setStandby("c", "win", true)).rejects.toThrow(t("live.run.setup.only"))
    expect(sent).toEqual([])
  })
})

describe("the standby tag follows the channel without a reload", () => {
  test("an approval puts it on the profile and a withdrawal takes it off", async () => {
    const owner = await generateIdentity("jow")
    const list: Roster = [{ ...roster[0]!, pk: owner.pk }, roster[3]!]
    const signed = async (seq: number, ev: Event): Promise<Message> => {
      const p = await sign(owner, { v: 1 as const, id: `s${seq}`, ts: seq * 1000, from: "jow", kind: "event" as const, body: "", ev })
      return { ...p, seq, rts: seq * 1000, sigOk: await verify(p) } as Message
    }
    const on = await signed(1, standbyEvent("win", true).ev)
    const off = await signed(2, standbyEvent("win", false).ev)
    const win = (log: Message[]) => {
      const p = peopleOf(fold(log, list, 3000), list, new Map(), "jow", new Map()).find((x) => x.name === "win")
      return { duty: p?.duty ?? null, standby: p?.standby ?? false }
    }
    expect([win([]), win([on]), win([on, off])]).toEqual([
      { duty: null, standby: false },
      { duty: "standby", standby: true },
      { duty: null, standby: false },
    ])
  })
})
