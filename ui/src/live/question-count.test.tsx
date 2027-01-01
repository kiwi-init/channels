import { afterAll, beforeAll, expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"

import { markSeen, type RowNews, useMarks, useOpenNews } from "@kiwi/channel/news.ts"
import { readerOf } from "@kiwi/channel/reader.ts"
import { useNewsHere, useRowNews } from "~/live/question-count"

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

const NONE: string[] = []

interface Counts {
  shown: number | undefined
  stored: number | undefined
}

async function counted(room: string, Reader: (p: { whole: boolean; say: (c: Counts) => void }) => null): Promise<Counts[]> {
  markSeen(readerOf(room, "pk-jow"), 9, 2)
  const out: Counts[] = []
  let last: Counts = { shown: undefined, stored: undefined }
  const root = createRoot(container() as unknown as Element)
  for (const whole of [false, true]) {
    await act(async () => root.render(<Reader whole={whole} say={(c) => (last = c)} />))
    out.push(last)
  }
  await act(async () => root.unmount())
  return out
}

const heldThenReal: Counts[] = [
  { shown: 2, stored: 2 },
  { shown: 0, stored: 0 },
]

test("another channel's row keeps the two questions known before, until the history is in and there are none", async () => {
  const rows = [{ code: "garden", room: "room-garden", pk: "pk-jow", head: 9 }]
  const partial = [{ code: "garden", asks: [], behind: true as const }]
  const complete = [{ code: "garden", asks: [] }]
  expect(
    await counted("room-garden", ({ whole, say }) => {
      const news: RowNews[] = useRowNews(rows, NONE, whole ? complete : partial)
      say({ shown: news[0]?.needs, stored: useMarks()["room-garden:pk-jow"]?.needs })
      return null
    })
  ).toEqual(heldThenReal)
})

test("the open channel does the same", async () => {
  expect(
    await counted("room-open", ({ whole, say }) => {
      useNewsHere({ reader: readerOf("room-open", "pk-jow"), unread: 0, needs: 0, mentions: 0, top: 9, shown: true, whole })
      say({ shown: useOpenNews()?.needs, stored: useMarks()["room-open:pk-jow"]?.needs })
      return null
    })
  ).toEqual(heldThenReal)
})

test("a row shows the dot and the questions of the account that is active in its channel, also after a change of account (#3827)", async () => {
  const row = (pk: string) => [{ code: "shared", room: "room-shared", pk, head: 12 }]
  markSeen(readerOf("room-shared", "pk-maya"), 12, 0)
  markSeen(readerOf("room-shared", "pk-sam"), 9, 2)
  const seen: unknown[] = []
  const List = ({ rows }: { rows: ReturnType<typeof row> }) => {
    const [news] = useRowNews(rows, NONE, [])
    seen.push([rows[0]?.pk, news?.fresh, news?.needs])
    return null
  }
  const root = createRoot(container() as unknown as Element)
  const [maya, sam] = [row("pk-maya"), row("pk-sam")]
  await act(async () => root.render(<List rows={maya} />))
  await act(async () => root.render(<List rows={sam} />))
  await act(async () => root.render(<List rows={maya} />))
  await act(async () => root.unmount())
  expect(seen).toEqual([
    ["pk-maya", false, 0],
    ["pk-sam", true, 2],
    ["pk-maya", false, 0],
  ])
})
