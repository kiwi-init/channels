import "~/i18n/en/shell-later"
import "~/i18n/en/v2"
import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import type { ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import type { SendOptions } from "@kiwi/core/client.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"
import QuestionCard from "~/chat/question-card"
import { t } from "~/i18n/i18n"
import { onAnnounce } from "~/kit/toasts"
import { makeActions } from "~/live/actions"
import { answersTaken, forgetAnswers, waits } from "~/live/answering"
import { asksOf } from "~/live/map"
import { publish, publishHome, type Run } from "~/live/store"
import type { Ask, Channel } from "~/model"
import { ActContext, AppContext, type Act, type Ctx } from "~/nav"
import { Deck } from "~/v2/deck"

const roster: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human", sponsor: { user: "u-jow", name: "Jow" } },
  { name: "lead", pk: "pk-lead", owner: false, at: 0, active: true, kind: "agent", sponsor: { user: "u-jow", name: "Jow" } },
]

const wire = (seq: number, from: string, more: Partial<Wire>): Wire => ({ v: 1, id: `m${seq}`, seq, from, pk: `pk-${from}`, sigOk: true, ts: seq * 1000, kind: "msg", body: "", ...more }) as Wire
const choice = wire(1, "lead", { kind: "blocking", body: "Ship it?", to: ["jow"], esc: true, choices: ["A: yes", "B: no"] })
const step = wire(1, "lead", { kind: "blocking", body: "Sign in", to: ["jow"], esc: true, step: { why: "Only you can", needsPerson: "jow" } })

const settled = () => new Promise((r) => setTimeout(r, 0))
const actions = makeActions()

function room(ask: Wire) {
  const sent: { body: string; opts: SendOptions; ok: (seq: number) => void; fail: (why: Error) => void }[] = []
  const send = (body: string, opts: SendOptions) => new Promise<number>((ok, fail) => void sent.push({ body, opts, ok, fail }))
  const denied: { id: string; done: () => void }[] = []
  const deny = (id: string) => new Promise<void>((done) => void denied.push({ id, done }))
  let messages: Wire[] = [ask]
  const channel = (): Channel =>
    ({
      code: "c",
      title: "c",
      youOwn: true,
      you: "jow",
      repos: [],
      rooms: [],
      directs: [],
      theirs: [],
      people: [],
      nicknames: new Map(),
      messages: [],
      tasks: [],
      asks: asksOf(fold(messages, roster, 0), messages, "jow", true, [], roster, new Map()).asks,
      connection: "live",
    }) as unknown as Channel
  const run = (): Run =>
    ({
      code: "c",
      me: "jow",
      isOwner: true,
      state: fold(messages, roster, 0),
      messages,
      roster,
      requests: [{ id: "j1", name: "sam" }],
      send,
      ch: { deny },
      refreshRequests: async () => {},
    }) as unknown as Run
  const show = () => publish({ code: "c", channel: channel(), run: run() })
  show()
  const draw = (node: (ask: Extract<Ask, { kind: "question" }>, channel: Channel) => ReactNode): string => {
    const ch = channel()
    const found = ch.asks.find((a) => a.kind === "question")
    if (found?.kind !== "question") throw new Error("no question is shown")
    return renderToStaticMarkup(
      <AppContext.Provider value={{ app: { channel: ch, actions }, go: () => {} } as unknown as Ctx}>
        <ActContext.Provider value={{ actions, go: () => {}, toast: () => {} } as unknown as Act}>{node(found, ch)}</ActContext.Provider>
      </AppContext.Provider>
    )
  }
  return {
    sent,
    denied,
    show,
    atHome: () => publishHome("c", { channel: { code: "c" } as never, run: run() }),
    card: () => draw((q, ch) => <QuestionCard channel={ch} ask={q} />),
    deck: () => draw((_, ch) => <Deck channel={ch} draft={{ text: "", clear: () => {}, restore: () => {} }} />),
    land: (m: Wire) => {
      messages = [...messages, m]
      show()
    },
  }
}

const reply = (seq: number, body: string): Wire => wire(seq, "jow", { body, to: ["lead"], re: [1], side: true, pick: true })
const off = (html: string): number => html.match(/disabled=""/g)?.length ?? 0

const open: ReturnType<typeof room>[] = []
const opened = (ask: Wire) => {
  const r = room(ask)
  open.push(r)
  return r
}

beforeAll(async () => {
  await Promise.all([import("~/live/rare"), import("~/live/manage")])
})

afterEach(async () => {
  for (const r of open.splice(0)) {
    for (const s of r.sent) s.fail(new Error("over"))
    for (const d of r.denied) d.done()
  }
  publish(null)
  publishHome("c", null)
  await settled()
  forgetAnswers("c")
})

describe("one pick sends one answer", () => {
  test("two picks in the same tick send once, and so does a different option while the first is on its way", async () => {
    const r = opened(choice)
    actions.answerQuestion("c", "1", "A: yes")
    actions.answerQuestion("c", "1", "A: yes")
    actions.answerQuestion("c", "1", "B: no")
    await settled()
    actions.answerQuestion("c", "1", "B: no")
    await settled()
    expect(r.sent.map((s) => s.body)).toEqual(["A: yes"])
  })

  test("the options stay off until the answer is in the channel, not only until the relay took it", async () => {
    const r = opened(choice)
    expect(off(r.card())).toBe(0)
    expect(off(r.deck())).toBe(0)
    actions.answerQuestion("c", "1", "A: yes")
    expect(off(r.card())).toBe(2)
    expect(off(r.deck())).toBe(2)
    await settled()
    r.sent[0]?.ok(2)
    await settled()
    expect(off(r.card())).toBe(2)
    actions.answerQuestion("c", "1", "B: no")
    r.land(reply(2, "A: yes"))
    await settled()
    expect(r.card()).toContain("You chose <b>A: yes</b>")
    expect(r.sent.map((s) => s.body)).toEqual(["A: yes"])
  })

  test("an answer still held somewhere else isn't sent after yours has landed", async () => {
    const r = opened(choice)
    actions.answerQuestion("c", "1", "A: yes")
    await settled()
    r.sent[0]?.ok(2)
    r.land(reply(2, "A: yes"))
    await settled()
    actions.answerQuestion("c", "1", "B: no")
    await settled()
    expect(r.sent.map((s) => s.body)).toEqual(["A: yes"])
  })

  test("a send that fails says so and the options work again", async () => {
    const r = opened(choice)
    const said: string[] = []
    const stop = onAnnounce((text) => said.push(text))
    actions.answerQuestion("c", "1", "A: yes")
    await settled()
    r.sent[0]?.fail(new Error("offline"))
    await settled()
    stop()
    expect(said).toEqual([t("live.run.failed", { what: t("live.actions.not.answered"), why: "offline" })])
    expect(off(r.card())).toBe(0)
    actions.answerQuestion("c", "1", "B: no")
    await settled()
    expect(r.sent.map((s) => s.body)).toEqual(["A: yes", "B: no"])
  })

  test("a reply that leaves the ask open leaves the options usable", async () => {
    const r = opened(choice)
    actions.answerQuestion("c", "1", "A: yes")
    await settled()
    r.sent[0]?.ok(2)
    r.land(wire(2, "lead", { body: "still here" }))
    await settled()
    expect(off(r.card())).toBe(0)
  })

  test("a channel closed after the relay took the answer, before it landed, frees the options for when it's back", async () => {
    const r = opened(choice)
    actions.answerQuestion("c", "1", "A: yes")
    r.sent[0]?.ok(2)
    await settled()
    expect(off(r.card())).toBe(2)
    publish(null)
    await settled()
    r.show()
    expect(off(r.card())).toBe(0)
  })

  test("an answer the relay took is never sent twice, also when the channel is slow to show it", async () => {
    const r = opened(choice)
    const said: string[] = []
    const stop = onAnnounce((text) => said.push(text))
    const before = waits.land
    waits.land = 20
    actions.answerQuestion("c", "1", "A: yes")
    await settled()
    r.sent[0]?.ok(2)
    await new Promise((done) => setTimeout(done, 60))
    waits.land = before
    expect(off(r.card())).toBe(0)
    actions.answerQuestion("c", "1", "B: no")
    await settled()
    publish(null)
    await settled()
    r.show()
    actions.answerQuestion("c", "1", "B: no")
    await settled()
    stop()
    expect(r.sent.map((s) => s.body)).toEqual(["A: yes"])
    expect(said).toEqual([t("live.answer.on.its.way"), t("live.answer.on.its.way")])
    expect(answersTaken()).toBe(1)
    r.land(reply(2, "A: yes"))
    expect(answersTaken()).toBe(0)
  })

  test("a channel closed while the answer is still going frees the options once the relay took it", async () => {
    const r = opened(choice)
    actions.answerQuestion("c", "1", "A: yes")
    publish(null)
    r.sent[0]?.ok(2)
    await settled()
    r.show()
    expect(off(r.card())).toBe(0)
  })

  test("a channel dropped from Home before the answer landed frees the options", async () => {
    const r = opened(choice)
    r.atHome()
    publish(null)
    actions.answerQuestion("c", "1", "A: yes")
    r.sent[0]?.ok(2)
    await settled()
    expect(off(r.card())).toBe(2)
    publishHome("c", null)
    await settled()
    expect(off(r.card())).toBe(0)
  })

  test("going from the open channel to Home in one step keeps the options off until the answer lands", async () => {
    const r = opened(choice)
    actions.answerQuestion("c", "1", "A: yes")
    r.sent[0]?.ok(2)
    await settled()
    publish(null)
    r.atHome()
    await settled()
    expect(off(r.card())).toBe(2)
    r.land(reply(2, "A: yes"))
    await settled()
    expect(r.card()).toContain("You chose <b>A: yes</b>")
  })

  test("a step's Done sends once and is off while it goes", async () => {
    const r = opened(step)
    actions.answerStep("c", "1", { outcome: "done" })
    actions.answerStep("c", "1", { outcome: "cant", reason: "no" })
    expect(off(r.card())).toBe(1)
    await settled()
    expect(r.sent.map((s) => s.opts.stepReply)).toEqual([{ outcome: "done" }])
  })

  test("turning someone away twice asks the relay once, and can be tried again after", async () => {
    const r = opened(choice)
    actions.answerJoin("c", "j1", false)
    actions.answerJoin("c", "j1", false)
    await settled()
    expect(r.denied.map((d) => d.id)).toEqual(["j1"])
    r.denied[0]?.done()
    await settled()
    actions.answerJoin("c", "j1", false)
    await settled()
    expect(r.denied).toHaveLength(2)
  })
})
