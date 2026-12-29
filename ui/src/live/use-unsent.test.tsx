import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"

import { sendsInTurn } from "@kiwi/app/send-order.ts"
import { Rejected } from "@kiwi/core/refusals.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"
import { Unsent } from "~/chat/message"
import { postFromHome } from "~/live/home"
import { messagesOf, type Pending } from "~/live/map"
import { changeUnsent, resendDue, resendOf, restoreUnsent, retryIn, unsentIn, unsentToDraft } from "~/live/unsent"
import { useResend, useUnsent } from "~/live/use-unsent"
import type { Channel, Message, SendExtras, Where } from "~/model"
import { ActContext, type Act } from "~/nav"

const ROOM = "r"
const general: Where = { kind: "room", room: "general" }
const media = { imgs: [], files: [{ name: "note.txt", mime: "text/plain", size: 6, pieces: [{ id: "f1", key: "k2", size: 6 }] }] }
const line = { id: "send-1", block: { th: "th", id: "b1" }, media } as unknown as SendExtras
const roster: Roster = [{ name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human" }]
const state = fold([], roster, 0)
const NOBODY: ReadonlySet<string> = new Set()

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

afterEach(() => restoreUnsent(null))

const rowsOf = (list: Pending[]): Message[] => messagesOf(state, [], "jow", new Map(), { get: () => ({ spot: "", alt: "", state: "waiting" as const }) }, list)

async function opened(retry: (key: number) => Promise<number>) {
  let list: Pending[] = []
  const View = ({ connected }: { connected: boolean }) => {
    list = useUnsent(ROOM)
    useResend(ROOM, connected, retry, NOBODY)
    return null
  }
  const root = createRoot(container() as unknown as HTMLElement)
  const show = (connected: boolean) => act(async () => root.render(<View connected={connected} />))
  await show(false)
  return { rows: () => rowsOf(list), connect: () => show(true), close: () => act(async () => root.unmount()) }
}

function sentElsewhere() {
  const upload = Promise.withResolvers<number>()
  const from = { ch: {}, code: "c", me: "jow", messages: [], roomId: ROOM, roster, people: [], settled: true, state, title: "Team", inTurn: sendsInTurn(), send: () => upload.promise }
  const done = postFromHome(from as unknown as Parameters<typeof postFromHome>[0], general, "the plan", line).catch(() => null)
  return {
    fail: () =>
      act(async () => {
        upload.reject(new Error("offline"))
        await done
      }),
  }
}

describe("a send that fails after its channel was opened again", () => {
  test("shows in the open channel with Retry, and goes out again when the connection is back", async () => {
    const tried: SendExtras[] = []
    const post = async (_: Where, _text: string, extras: SendExtras) => tried.push(extras)
    const sending = sentElsewhere()
    const view = await opened((key) => retryIn(ROOM, key, post, () => true))
    expect(view.rows()).toMatchObject([{ pending: true, block: "b1" }])
    await sending.fail()
    expect(view.rows()).toMatchObject([{ failed: "offline", block: "b1" }])
    expect(tried).toEqual([])
    await view.connect()
    expect(tried).toMatchObject([line])
    expect(view.rows()).toEqual([])
    await view.close()
  })
})

describe("a Retry the channel refuses", () => {
  const failed = { key: 1, where: general, text: "the plan", at: Date.now(), failed: "offline", replyTo: 2, ...line } as Pending
  const refuse = async () => {
    throw new Rejected("no")
  }
  const buttons = (): string =>
    renderToStaticMarkup(
      <ActContext.Provider value={{ actions: {} } as unknown as Act}>
        <Unsent channel={{ code: "c", connection: "live" } as unknown as Channel} m={rowsOf(unsentIn(ROOM))[0]!} />
      </ActContext.Provider>
    )

  test("leaves the list once its doc has the words back", async () => {
    changeUnsent(ROOM, () => [failed])
    await expect(retryIn(ROOM, 1, refuse, () => true)).rejects.toThrow("no")
    expect(unsentIn(ROOM)).toEqual([])
  })

  test("stays with the reason, its files and its reply when no doc takes it, isn't sent again by itself, and can be deleted", async () => {
    changeUnsent(ROOM, () => [failed])
    await expect(retryIn(ROOM, 1, refuse, () => false)).rejects.toThrow("no")
    expect(unsentIn(ROOM)).toEqual([{ ...failed, failed: "no", held: true }])
    expect(resendOf(unsentIn(ROOM)[0]!)).toEqual(resendOf(failed))
    const again: number[] = []
    await resendDue(ROOM, Date.now(), async (key) => again.push(key))
    expect(again).toEqual([])
    expect(buttons()).toContain("Delete")
    unsentToDraft(
      ROOM,
      1,
      () => false,
      () => true
    )
    expect(unsentIn(ROOM)).toEqual([])
  })

  test("a line held while another is being sent again doesn't go out after it", async () => {
    changeUnsent(ROOM, () => [failed, { ...failed, key: 2, id: "send-2" }])
    const first = Promise.withResolvers<number>()
    const tried: number[] = []
    const resending = resendDue(ROOM, Date.now(), async (key) => {
      tried.push(key)
      return first.promise
    })
    unsentToDraft(
      ROOM,
      2,
      () => false,
      () => false
    )
    first.resolve(9)
    await resending
    expect(tried).toEqual([1])
    expect(unsentIn(ROOM)).toMatchObject([{ key: 1 }, { key: 2, held: true }])
  })

  test("a held line is still held after a restart", () => {
    const disk = new Map<string, string>()
    const on = { getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => void disk.set(k, v) }
    restoreUnsent(on)
    changeUnsent(ROOM, () => [failed])
    unsentToDraft(
      ROOM,
      1,
      () => false,
      () => false
    )
    restoreUnsent(on)
    expect(unsentIn(ROOM)).toEqual([{ ...failed, held: true }])
  })

  test("Back to draft keeps the line when no doc takes it", () => {
    changeUnsent(ROOM, () => [failed])
    expect(buttons()).toContain("Back to draft")
    unsentToDraft(
      ROOM,
      1,
      () => false,
      () => false
    )
    expect(unsentIn(ROOM)).toEqual([{ ...failed, held: true }])
  })
})
