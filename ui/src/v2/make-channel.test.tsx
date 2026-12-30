import "~/i18n/en/v2"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"

import type { AsideChannel, ChannelTile } from "~/model"
import { halfMade, useMaking, type Making } from "~/v2/make-channel"

const relay = "https://relay.example.com"
const plans = { code: "a", title: "plans", relay, here: true }
const away = (code: string): AsideChannel => ({ ...plans, code, unanswered: true })
const tile = (code: string): ChannelTile => ({ code, title: "plans", state: "member", unread: 0, needsYou: 0, last: 0 })

describe("an unfinished channel with the name being typed", () => {
  const waiting = { at: "waiting", code: "a", relay: "relay.example.com" } as const

  test("is offered while its relay hasn't answered, only under its own name and on this relay", () => {
    const unmade = [away("a")]
    expect(halfMade({ channels: [], unmade }, "plans", null)).toEqual(waiting)
    expect(halfMade({ channels: [], unmade }, "other", null)).toBeNull()
    expect(halfMade({ channels: [], unmade }, "", null)).toBeNull()
    expect(halfMade({ channels: [], unmade: [{ ...away("a"), here: false }] }, "plans", null)).toBeNull()
  })

  test("one the relay said it doesn't have is never offered, and is named only when it was offered before", () => {
    expect(halfMade({ channels: [], unmade: [plans] }, "plans", null)).toBeNull()
    expect(halfMade({ channels: [], unmade: [plans] }, "plans", waiting)).toEqual({ ...waiting, at: "missing" })
  })

  test("one finished while the form is open can be opened; another channel with that name isn't mistaken for it", () => {
    expect(halfMade({ channels: [tile("a")], unmade: [] }, "plans", waiting)).toEqual({ ...waiting, at: "made" })
    expect(halfMade({ channels: [tile("a")], unmade: [] }, "plans", null)).toBeNull()
    expect(halfMade({ channels: [tile("b")], unmade: [] }, "plans", waiting)).toBeNull()
  })

  test("of two with the same name the one offered first stays the one, whichever answers first", () => {
    expect(halfMade({ channels: [], unmade: [away("b"), away("a")] }, "plans", waiting)).toEqual(waiting)
    expect(halfMade({ channels: [tile("a")], unmade: [away("b")] }, "plans", waiting)).toEqual({ ...waiting, at: "made" })
    expect(halfMade({ channels: [tile("b")], unmade: [away("a")] }, "plans", waiting)).toEqual(waiting)
  })
})

const container = () => ({
  nodeType: 1,
  tagName: "DIV",
  nodeName: "DIV",
  namespaceURI: "http://www.w3.org/1999/xhtml",
  addEventListener() {},
  removeEventListener() {},
  ownerDocument: { addEventListener() {}, removeEventListener() {}, defaultView: { HTMLIFrameElement: class {}, document: { activeElement: null } } },
})

const saved = { window: Reflect.get(globalThis, "window"), act: Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT") }

beforeAll(() => {
  Reflect.set(globalThis, "window", globalThis)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
})

afterAll(() => {
  Reflect.set(globalThis, "window", saved.window)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", saved.act)
})

async function opened(unmade: AsideChannel[]) {
  const entered: string[] = []
  const asked: { code: string | undefined; answer: (made: boolean) => void }[] = []
  let made = 0
  let form = { title: "plans", picks: "invite", app: { channels: [] as ChannelTile[], unmade } }
  let live: ReturnType<typeof useMaking> | undefined
  const actions: Making["actions"] = {
    newChannel: async () => `new-${++made}`,
    finishCreating: (code) => new Promise((answer) => void asked.push({ code, answer })),
  }
  const Probe = (p: typeof form) => {
    live = useMaking({ ...p, ready: true, actions, enter: (code) => void entered.push(`${code} with ${p.picks}`) })
    return null
  }
  const root = createRoot(container() as unknown as HTMLElement)
  const show = (next: Partial<typeof form>) => {
    form = { ...form, ...next }
    return act(async () => root.render(<Probe {...form} />))
  }
  await show({})
  const now = () => {
    if (!live) throw new Error("the form never rendered")
    return live
  }
  return {
    entered,
    asked,
    show,
    now,
    press: () => act(async () => void now().submit()),
    another: () => act(async () => void now().create()),
    answers: (value: boolean) => act(async () => asked.at(-1)?.answer(value)),
    close: () => act(async () => root.unmount()),
  }
}

describe("a press on Finish that one", () => {
  test("opens the channel it was pressed for, with the picks of that moment, once", async () => {
    const form = await opened([away("a")])
    await form.press()
    await form.press()
    expect(form.asked.map((a) => a.code)).toEqual(["a"])
    await form.show({ app: { channels: [tile("a")], unmade: [] } })
    expect(form.entered).toEqual([])
    await form.answers(true)
    expect(form.entered).toEqual(["a with invite"])
    await form.close()
  })

  test("ends when the check brings nothing: typing never opens the channel later, it only gets Open it", async () => {
    const form = await opened([away("a")])
    await form.press()
    await form.answers(false)
    expect(form.now().asked).toBe(true)
    await form.show({ title: "other" })
    await form.show({ picks: "here" })
    await form.show({ app: { channels: [tile("a")], unmade: [] } })
    await form.show({ title: "plans" })
    expect(form.entered).toEqual([])
    expect(form.now().offered?.at).toBe("made")
    await form.press()
    expect(form.entered).toEqual(["a with here"])
    await form.close()
  })

  test("ends when anything is changed during the check, also when it is changed back", async () => {
    for (const change of [{ title: "other" }, { picks: "here" }]) {
      const form = await opened([away("a")])
      await form.press()
      await form.show(change)
      await form.show({ title: "plans", picks: "invite" })
      await form.show({ app: { channels: [tile("a")], unmade: [] } })
      await form.answers(true)
      expect(form.entered).toEqual([])
      expect(form.now().offered?.at).toBe("made")
      await form.close()
    }
  })

  test("ends when the form is gone", async () => {
    const form = await opened([away("a")])
    await form.press()
    await form.close()
    await form.answers(true)
    expect(form.entered).toEqual([])
  })

  test("of two with the same name opens its own, though the other still waits", async () => {
    const form = await opened([away("a"), away("b")])
    await form.press()
    await form.show({ app: { channels: [tile("a")], unmade: [away("b")] } })
    await form.show({ app: { channels: [tile("a"), tile("b")], unmade: [] } })
    await form.answers(true)
    expect(form.asked.map((a) => a.code)).toEqual(["a"])
    expect(form.entered).toEqual(["a with invite"])
    await form.close()
  })

  test("leaves Create another to make a new one", async () => {
    const form = await opened([away("a")])
    await form.another()
    expect(form.asked).toEqual([])
    expect(form.entered).toEqual(["new-1 with invite"])
    await form.close()
  })
})
