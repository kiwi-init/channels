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
import { keptDrafts } from "~/chat/drafts"
import { answerKey, reasonNow, setReason } from "~/tasks/drafts"
import { Deck, sendHeld } from "~/v2/deck"

const solo: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human", sponsor: { user: "u-jow", name: "Jow" } },
  { name: "lead", pk: "pk-lead", owner: false, at: 0, active: true, kind: "agent", sponsor: { user: "u-jow", name: "Jow" } },
]

const withMaya: Roster = [...solo, { name: "maya", pk: "pk-maya", owner: false, at: 0, active: true, kind: "human", answersDecisions: true, sponsor: { user: "u-maya", name: "Maya" } }]

const wire = (seq: number, from: string, more: Partial<Wire>): Wire => ({ v: 1, id: `m${seq}`, seq, from, pk: `pk-${from}`, sigOk: true, ts: seq * 1000, kind: "msg", body: "", ...more }) as Wire
const choice = wire(1, "lead", { kind: "blocking", body: "Ship it?", to: ["jow"], esc: true, choices: ["A: yes", "B: no"] })
const step = wire(1, "lead", { kind: "blocking", body: "Sign in", to: ["jow"], esc: true, step: { why: "Only you can", needsPerson: "jow" } })

const settled = () => new Promise((r) => setTimeout(r, 0))
const actions = makeActions()

function room(ask: Wire, roster: Roster = solo) {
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
    deck: () => draw((_, ch) => <Deck channel={ch} draft={{ text: "", lend: () => ({ back: () => false, gone: () => {} }) }} />),
    land: (m: Wire) => {
      messages = [...messages, m]
      show()
    },
  }
}

const reply = (seq: number, body: string): Wire => wire(seq, "jow", { body, to: ["lead"], re: [1], side: true, pick: true })
const off = (html: string): number => html.match(/disabled=""/g)?.length ?? 0

const open: ReturnType<typeof room>[] = []
const opened = (ask: Wire, roster?: Roster) => {
  const r = room(ask, roster)
  open.push(r)
  return r
}

beforeAll(async () => {
  await Promise.all([import("~/live/rare"), import("~/live/manage"), import("~/live/where-is")])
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

  test("words typed for a question stay when the answer isn't sent, and go once it is in the channel", async () => {
    const typed = answerKey("c", "1", "ask")
    const other = answerKey("c", "2", "ask")
    setReason(typed, "maybe later")
    setReason(other, "for another question")
    const r = opened(choice)
    actions.answerQuestion("c", "1", "maybe later")
    await settled()
    r.sent[0]?.fail(new Error("503"))
    await settled()
    expect(reasonNow(typed)).toBe("maybe later")
    actions.answerQuestion("c", "1", "maybe later")
    await settled()
    r.sent[1]?.ok(2)
    await settled()
    expect(reasonNow(typed)).toBe("maybe later")
    r.land(reply(2, "maybe later"))
    await settled()
    expect([reasonNow(typed), reasonNow(other)]).toEqual(["", "for another question"])
    setReason(other, "")
  })

  test("only the words that were sent go: what was typed since stays, and so does what another answer left unsent", async () => {
    const typed = answerKey("c", "1", "ask")
    waits.land = 15
    try {
      const r = opened(choice)
      setReason(typed, "first")
      actions.answerQuestion("c", "1", "first")
      await settled()
      r.sent[0]?.ok(2)
      setReason(typed, "second")
      await new Promise((done) => setTimeout(done, 40))
      expect(reasonNow(typed)).toBe("second")
      r.land(reply(2, "first"))
      await settled()
      expect(reasonNow(typed)).toBe("second")
    } finally {
      waits.land = 30_000
      setReason(typed, "")
    }
  })

  test("words that were sent stay while the channel doesn't show the answer, and go when it does, however late", async () => {
    const typed = answerKey("c", "1", "ask")
    waits.land = 15
    try {
      const r = opened(choice)
      setReason(typed, "first")
      actions.answerQuestion("c", "1", "first")
      await settled()
      r.sent[0]?.ok(2)
      await new Promise((done) => setTimeout(done, 40))
      expect(reasonNow(typed)).toBe("first")
      publish(null)
      await settled()
      r.show()
      expect(reasonNow(typed)).toBe("first")
      r.land(reply(2, "first"))
      expect(reasonNow(typed)).toBe("")
    } finally {
      waits.land = 30_000
      setReason(typed, "")
    }
  })

  test("a step's way and reason go together or not at all, so a newer reason stays in sight", async () => {
    const [reason, how] = (["step/reason", "step/how"] as const).map((box) => answerKey("c", "1", box))
    for (const [changed, to] of [
      [reason!, "second"],
      [how!, "not-needed"],
    ] as const) {
      waits.land = 15
      const r = opened(step)
      try {
        setReason(reason!, "first")
        setReason(how!, "cant")
        actions.answerStep("c", "1", { outcome: "cant", reason: "first" })
        await settled()
        await settled()
        r.sent[0]?.ok(2)
        await settled()
        setReason(changed, to)
        const kept = [reasonNow(reason!), reasonNow(how!)]
        await new Promise((done) => setTimeout(done, 40))
        expect(r.card()).toContain(`value="${kept[0]}"`)
        r.land(reply(2, "first"))
        await settled()
        expect([reasonNow(reason!), reasonNow(how!)]).toEqual(kept)
      } finally {
        waits.land = 30_000
        setReason(reason!, "")
        setReason(how!, "")
        forgetAnswers("c")
      }
    }
  })

  test("a step: the sent reason goes, the output typed beside it stays", async () => {
    const [output, reason, how] = (["step/output", "step/reason", "step/how"] as const).map((box) => answerKey("c", "1", box))
    const r = opened(step)
    setReason(output!, "half a log")
    setReason(reason!, "no login here")
    setReason(how!, "cant")
    actions.answerStep("c", "1", { outcome: "cant", reason: "no login here" })
    await settled()
    await settled()
    r.sent[0]?.ok(2)
    r.land(reply(2, "no login here"))
    await settled()
    expect([output, reason, how].map((k) => reasonNow(k!))).toEqual(["half a log", "", ""])
    setReason(output!, "")
  })

  test("a message's edit says whether it was sent", async () => {
    const r = opened(wire(1, "jow", { body: "said before" }))
    for (const ok of [false, true]) {
      const saved = actions.editMessage("c", 1, "other words")
      await settled()
      await settled()
      const last = r.sent.at(-1)
      if (ok) last?.ok(2)
      else last?.fail(new Error("503"))
      expect(await saved).toBe(ok)
    }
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

  test("an answer still held isn't sent after somebody else answered", async () => {
    const r = opened(choice, withMaya)
    r.land(wire(2, "maya", { body: "B: no", to: ["lead"], re: [1], side: true, pick: true }))
    actions.answerQuestion("c", "1", "A: yes")
    await settled()
    expect(r.sent).toEqual([])
  })

  describe("typed words leave the draft only when the answer has gone out", () => {
    const typed = () => {
      const drafts = keptDrafts(null)
      drafts.set("k", "only on the runner")
      const loan = drafts.lend("k")
      const fate: string[] = []
      return {
        fate,
        held: { ask: "1", text: "only on the runner", loan: { back: () => (fate.push("back"), loan.back()), gone: () => void fate.push("gone") } },
      }
    }
    const answer = (id: string, text: string) => actions.answerQuestion("c", id, text)

    test("a slow answer from elsewhere is still on its way: this one is skipped and the words come back", async () => {
      const r = opened(choice)
      void actions.answerQuestion("c", "1", "B: no")
      const { fate, held } = typed()
      await sendHeld(held, true, answer)
      expect(fate).toEqual(["back"])
      r.sent[0]?.fail(new Error("offline"))
      await settled()
      expect(r.sent.map((s) => s.body)).toEqual(["B: no"])
      expect(fate).toEqual(["back"])
    })

    test("they go once the relay took the answer, before it lands", async () => {
      const r = opened(choice)
      const { fate, held } = typed()
      const going = sendHeld(held, true, answer)
      await settled()
      expect(fate).toEqual([])
      r.sent[0]?.ok(2)
      await going
      expect(fate).toEqual(["gone"])
      expect(off(r.card())).toBe(2)
    })

    test("they come back when the send fails, and when the question is no longer open", async () => {
      const r = opened(choice)
      const failed = typed()
      const going = sendHeld(failed.held, true, answer)
      await settled()
      r.sent[0]?.fail(new Error("offline"))
      await going
      expect(failed.fate).toEqual(["back"])
      const closed = typed()
      await sendHeld(closed.held, false, answer)
      expect(closed.fate).toEqual(["back"])
      expect(r.sent).toHaveLength(1)
    })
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
    await settled()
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
    await settled()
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
    await settled()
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
    await settled()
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
