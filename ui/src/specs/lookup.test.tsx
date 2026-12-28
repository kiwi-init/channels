import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { act, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"

import { useAttach } from "~/chat/attach"
import { AttachedFiles } from "~/chat/attached"
import type { Upload } from "~/model"
import { useLookup } from "~/specs/lookup"

const container = () => ({
  nodeType: 1,
  tagName: "DIV",
  nodeName: "DIV",
  namespaceURI: "http://www.w3.org/1999/xhtml",
  addEventListener() {},
  removeEventListener() {},
  ownerDocument: { addEventListener() {}, removeEventListener() {}, defaultView: { HTMLIFrameElement: class {}, document: { activeElement: null } } },
})
const names = ["window", "IS_REACT_ACT_ENVIRONMENT", "addEventListener", "removeEventListener"] as const
const saved = names.map((name) => [name, Reflect.get(globalThis, name)] as const)
beforeAll(() => {
  Reflect.set(globalThis, "window", globalThis)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
  Reflect.set(globalThis, "addEventListener", () => {})
  Reflect.set(globalThis, "removeEventListener", () => {})
})
afterAll(() => {
  for (const [name, value] of saved) Reflect.set(globalThis, name, value)
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
type Shown = Awaited<ReturnType<typeof shown>>

async function shown() {
  const found: string[] = []
  const said: string[] = []
  const asked: ((where: string | null) => void)[] = []
  let now: ReturnType<typeof useLookup<string>> & { attach: (files: readonly File[]) => void; reading: number; files: readonly Upload[] }
  function Probe({ subject }: { subject: string }) {
    const [files, setFiles] = useState<Upload[]>([])
    const zone = useRef<HTMLElement>(null)
    const lookup = useLookup<string>(subject)
    const { attach, reading } = useAttach({ files, setFiles, zone, toast: (text) => void said.push(text), locked: lookup.busy })
    now = { ...lookup, attach, reading, files }
    return null
  }
  const root = createRoot(container() as unknown as HTMLElement)
  const show = (subject: string) => act(async () => root.render(<Probe subject={subject} />))
  await show("spec 9")
  return {
    now: () => now,
    found,
    said,
    asked,
    show,
    look: () =>
      act(async () =>
        now.look(
          () => new Promise((ok) => void asked.push(ok)),
          (where) => void found.push(where)
        )
      ),
    answer: (where: string | null) => act(async () => asked.at(-1)?.(where)),
    unmount: () => act(async () => root.unmount()),
  }
}

describe("a comment that waits for the place of its spec", () => {
  test("asks once for two clicks, is busy until the place is known, and then goes out once", async () => {
    const p = await shown()
    await p.look()
    await p.look()
    expect([p.asked.length, p.now().busy]).toEqual([1, true])
    await p.answer("design")
    expect([p.found, p.now().busy]).toEqual([["design"], false])
    await p.unmount()
  })

  test("stays in the box when there is no place, and can be sent again", async () => {
    const p = await shown()
    await p.look()
    await p.answer(null)
    expect([p.found, p.now().busy]).toEqual([[], false])
    await p.look()
    expect(p.asked).toHaveLength(2)
    await p.unmount()
  })

  test("doesn't go out after a cancel, after the box closed, or when it is about something else by then", async () => {
    const ends = [(p: Shown) => act(async () => p.now().cancel()), (p: Shown) => p.show("spec 12"), (p: Shown) => p.unmount()]
    for (const end of ends) {
      const p = await shown()
      await p.look()
      await end(p)
      await p.answer("design")
      expect(p.found).toEqual([])
    }
  })

  test("takes no new file while it waits", async () => {
    const p = await shown()
    const image = new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" })
    await p.look()
    await act(async () => p.now().attach([image]))
    expect([p.now().reading, p.now().files.length, p.said.length]).toEqual([0, 0, 0])
    await p.answer("design")
    await act(async () => p.now().attach([image]))
    for (let i = 0; i < 100 && !p.now().files.length && !p.said.length; i++) await act(async () => sleep(5))
    expect(p.now().files.length + p.said.length).toBe(1)
    await p.unmount()
  })

  test("lets no file go while it waits", () => {
    const files: Upload[] = [{ name: "a.png", mime: "image/png", data: "" }]
    const html = (locked: boolean) => renderToStaticMarkup(<AttachedFiles files={files} onRemove={() => {}} locked={locked} />)
    expect([html(true), html(false)].map((h) => h.includes("disabled"))).toEqual([true, false])
  })
})
