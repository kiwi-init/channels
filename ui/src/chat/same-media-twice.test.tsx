import { afterAll, beforeAll, expect, spyOn, test } from "bun:test"
import { act, type ReactNode } from "react"
import { createRoot, type Container } from "react-dom/client"

import { BlockFilesView } from "~/chat/block-files"
import { BlockFilesSpots } from "~/chat/block-files-spots"
import type { BlockFiles } from "~/model"
import { ActContext, type Act } from "~/nav"

class Box {
  nodeType = 1
  namespaceURI = "http://www.w3.org/1999/xhtml"
  style = {}
  textContent = ""
  title = ""
  kids: Box[] = []
  ownerDocument = page
  constructor(public nodeName: string) {}
  get tagName() {
    return this.nodeName
  }
  addEventListener() {}
  removeEventListener() {}
  removeAttribute() {}
  setAttribute(name: string, value: string) {
    if (name === "title") this.title = value
  }
  insertBefore(kid: Box, next: Box | null) {
    this.removeChild(kid)
    this.kids.splice(next ? this.kids.indexOf(next) : this.kids.length, 0, kid)
  }
  appendChild(kid: Box) {
    this.insertBefore(kid, null)
  }
  removeChild(kid: Box) {
    this.kids = this.kids.filter((k) => k !== kid)
  }
}

const page = {
  nodeType: 9,
  addEventListener() {},
  removeEventListener() {},
  createElement: (tag: string) => new Box(tag.toUpperCase()),
  createTextNode: () => new Box("#text"),
  defaultView: { HTMLIFrameElement: class {}, document: { activeElement: null } },
}

const saved = { window: Reflect.get(globalThis, "window"), act: Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT") }

beforeAll(() => {
  Reflect.set(globalThis, "window", globalThis)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
})

afterAll(() => {
  Reflect.set(globalThis, "window", saved.window)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", saved.act)
})

const line = (ids: string): BlockFiles => ({
  imgs: ids.split(" ").map((id) => ({ name: id, mime: "image/png", ref: { id, key: "k", size: 1 } })),
  files: ids.split(" ").map((id) => ({ name: id, mime: "text/plain", size: 1, pieces: [{ id, key: "k", size: 1 }] })),
})

const pictures = (box: Box): string[] => [...(box.title ? [box.title] : []), ...box.kids.flatMap(pictures)]
const files = (box: Box): string[] => (box.nodeName === "BUTTON" ? [box.kids[0]!.textContent] : box.kids.flatMap(files))

const actions = { docImage: () => new Promise(() => {}) }

const drawn: Record<string, (media: BlockFiles) => ReactNode> = {
  "before the chunk lands": (media) => <BlockFilesSpots media={media} read={undefined} open={() => {}} />,
  "once it is there": (media) => (
    <ActContext.Provider value={{ actions } as unknown as Act}>
      <BlockFilesView code="c" media={media} read={undefined} kept={new Map()} open={() => {}} />
    </ActContext.Provider>
  ),
}

const changes = [
  ["A B A", "B A"],
  ["A B A C", "C B A"],
  ["A A B", "A B"],
  ["A A", "A"],
  ["A", "A B A"],
] as const

for (const [when, draw] of Object.entries(drawn))
  test.each(changes)(`a line with the same picture or file twice shows what is in it, ${when}: %s, then %s`, async (before, after) => {
    const said = spyOn(console, "error").mockImplementation(() => {})
    const box = new Box("DIV")
    const root = createRoot(box as unknown as Container)
    try {
      for (const ids of [before, after]) {
        await act(async () => root.render(draw(line(ids))))
        expect(pictures(box).join(" ")).toBe(ids)
        expect(files(box).join(" ")).toBe(ids)
      }
      expect(said).not.toHaveBeenCalled()
    } finally {
      await act(async () => root.unmount())
      said.mockRestore()
    }
  })
