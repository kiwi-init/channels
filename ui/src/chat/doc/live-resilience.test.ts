import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import * as Y from "yjs"
import { appendToBlock, blocksOf, newBlock, removeBlock, type BlockMedia } from "@kiwi/core/doc/blocks.ts"
import { heldPipe } from "@kiwi/core/doc/held-pipe.ts"
import { EditorState, type Plugin, type PluginView, type Transaction } from "prosemirror-state"
import type { EditorView } from "prosemirror-view"
import { ySyncPlugin, ySyncPluginKey } from "y-prosemirror"

import type { DocEvent } from "../../../../desktop/src/bridge.ts"
import { unreply } from "~/chat/doc/blocks"
import { setDocFeed } from "~/chat/doc/feed-of"
import { docFeeds, EMPTY_FEED, forgetChannelFeeds } from "~/chat/doc/finished"
import { giveBackBlock, notifyForgetChannelDocs, onGiveBack, onTakeOut, takeOutBlock } from "~/chat/doc/give-back"
import { forgetChannelDocs, holdDoc, LiveDoc, type OpenDoc, type Poster } from "~/chat/doc/live"
import { forgetChannelMade, madeFor } from "~/chat/doc/made"
import { writeOwnLinesOnly } from "~/chat/doc/own-writes"
import { FRAGMENT, schema } from "~/chat/doc/schema"

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

const IMAGE_MEDIA: readonly BlockMedia[] = [{ image: { name: "shot.png", mime: "image/png", ref: { id: "a".repeat(64), key: "k".repeat(43), size: 12 } } }]

afterEach(() => {
  jest.useRealTimers()
})

describe("holdDoc reuse rebinds poster callbacks", () => {
  test("a reused LiveDoc calls the newly mounted holder's post and posted callbacks instead of stale closures", async () => {
    let on: ((e: DocEvent) => void) | null = null
    const open: OpenDoc = (_th, take) => {
      on = take
      return heldPipe().pipe
    }
    const callsA: string[] = []
    const callsB: string[] = []
    const knownA = new Set<string>()
    const knownB = new Set<string>()
    const posterA: Poster = {
      me: "jow",
      post: (text) => {
        callsA.push(text)
        return Promise.resolve(true)
      },
      posted: (block) => knownA.has(block),
    }
    const posterB: Poster = {
      me: "jow",
      post: (text) => {
        callsB.push(text)
        return Promise.resolve(true)
      },
      posted: (block) => knownB.has(block),
    }

    const key = "reuse-ch\nmain"
    const first = holdDoc(key, () => new LiveDoc(open, undefined, () => {}, posterA, undefined, "reuse-ch"), posterA)
    first.live.say("from first mount", null, () => {})
    ;(on as ((e: DocEvent) => void) | null)?.({ _tag: "Open", th: "th1" })
    await flush()
    expect(callsA).toEqual(["from first mount"])
    first.release()

    const second = holdDoc(
      key,
      () => {
        throw new Error("should reuse held LiveDoc")
      },
      posterB
    )
    expect(second.live).toBe(first.live)

    second.live.say("from second mount", null, () => {})
    await flush()
    expect(callsA).toEqual(["from first mount"])
    expect(callsB).toEqual(["from second mount"])

    const blockId = newBlock(second.live.doc, "text", "jow", "already known to mount B").id
    knownB.add(blockId)
    newBlock(second.live.doc, "text", "jow", "")
    await flush()
    expect(callsA).toEqual(["from first mount"])
    expect(callsB).toEqual(["from second mount"])

    second.release()
    forgetChannelDocs("reuse-ch")
  })

  test("releasing a second concurrent holder restores the first holder's poster", async () => {
    let on: ((e: DocEvent) => void) | null = null
    const open: OpenDoc = (_th, take) => {
      on = take
      return heldPipe().pipe
    }
    const callsA: string[] = []
    const callsB: string[] = []
    const posterA: Poster = {
      me: "jow",
      post: (text) => {
        callsA.push(text)
        return Promise.resolve(true)
      },
    }
    const posterB: Poster = {
      me: "jow",
      post: (text) => {
        callsB.push(text)
        return Promise.resolve(true)
      },
    }

    const key = "concurrent-ch\nmain"
    const a = holdDoc(key, () => new LiveDoc(open, undefined, () => {}, posterA, undefined, "concurrent-ch"), posterA)
    const b = holdDoc(key, () => new LiveDoc(open, undefined, () => {}, posterB, undefined, "concurrent-ch"), posterB)
    b.live.say("while b active", null, () => {})
    ;(on as ((e: DocEvent) => void) | null)?.({ _tag: "Open", th: "th1" })
    await flush()
    expect(callsB).toEqual(["while b active"])

    b.release()
    a.live.say("after b left", null, () => {})
    await flush()
    expect(callsA).toEqual(["after b left"])

    a.release()
    forgetChannelDocs("concurrent-ch")
  })
})

describe("LiveDoc.post rejection rollback and LiveDoc.say post-destroy guard", () => {
  test("a rejected poster.post rolls back the block and returns the draft text", async () => {
    let on: ((e: DocEvent) => void) | null = null
    const live = new LiveDoc(
      (_th, take) => {
        on = take
        return heldPipe().pipe
      },
      undefined,
      () => {},
      {
        me: "jow",
        post: () => Promise.reject(new Error("network boom")),
      }
    )
    const back: string[] = []
    live.say("must not vanish", null, (text) => back.push(text))
    ;(on as ((e: DocEvent) => void) | null)?.({ _tag: "Open", th: "th1" })
    await flush()
    expect(blocksOf(live.doc)).toEqual([])
    expect(back).toEqual(["must not vanish"])
    live.destroy()
  })

  test("a rejected poster.post from postFinished gives the block back instead of leaving it stuck posted", async () => {
    let on: ((e: DocEvent) => void) | null = null
    const givenBack: string[] = []
    const off = onGiveBack((id) => givenBack.push(id), "reject-ch")
    const live = new LiveDoc(
      (_th, take) => {
        on = take
        return heldPipe().pipe
      },
      undefined,
      () => {},
      {
        me: "jow",
        post: () => Promise.reject(new Error("send rejected")),
      },
      undefined,
      "reject-ch"
    )
    const id = newBlock(live.doc, "text", "jow", "hello").id
    newBlock(live.doc, "text", "jow", "")
    ;(on as ((e: DocEvent) => void) | null)?.({ _tag: "Open", th: "th1" })
    await flush()
    expect(givenBack).toEqual([id])
    expect(blocksOf(live.doc).find((b) => b.id === id)?.sent ?? false).toBe(false)
    off()
    live.destroy()
  })

  test("LiveDoc.say ignores async media resolution and rejection after destroy without mutating the destroyed doc or posting", async () => {
    let on: ((e: DocEvent) => void) | null = null
    const posts: string[] = []
    const back: string[] = []
    const live = new LiveDoc(
      (_th, take) => {
        on = take
        return heldPipe().pipe
      },
      undefined,
      () => {},
      {
        me: "jow",
        post: (text) => {
          posts.push(text)
          return Promise.resolve(true)
        },
      }
    )
    ;(on as ((e: DocEvent) => void) | null)?.({ _tag: "Open", th: "th1" })
    const resolveUpload = Promise.withResolvers<readonly BlockMedia[]>()
    const rejectUpload = Promise.withResolvers<readonly BlockMedia[]>()
    live.say(
      "first",
      null,
      (t) => back.push(t),
      () => resolveUpload.promise
    )
    live.say(
      "second",
      null,
      (t) => back.push(t),
      () => rejectUpload.promise
    )

    let updatesAfterDestroy = 0
    live.destroy()
    live.doc.on("update", () => updatesAfterDestroy++)

    resolveUpload.resolve(IMAGE_MEDIA)
    rejectUpload.reject(new Error("upload aborted"))
    await flush()

    expect(updatesAfterDestroy).toBe(0)
    expect(posts).toEqual([])
    expect(back).toEqual([])
  })
})

describe("LiveDoc reconnect backoff on Down", () => {
  test("backs off exponentially with jitter, caps at 30s, resets on Ready, and cancels on destroy", () => {
    jest.useFakeTimers()
    const randomSpy = spyOn(Math, "random").mockReturnValue(1)
    try {
      const listeners: ((e: DocEvent) => void)[] = []
      let closes = 0
      const live = new LiveDoc(
        (_th, on) => {
          listeners.push(on)
          return { update: () => {}, aware: () => {}, close: () => void closes++ }
        },
        "th1",
        () => {}
      )
      expect(listeners).toHaveLength(1)

      const expectedDelays = [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]
      for (let i = 0; i < expectedDelays.length; i++) {
        const delay = expectedDelays[i]!
        listeners.at(-1)!({ _tag: "Down" })
        expect(listeners).toHaveLength(i + 1)
        jest.advanceTimersByTime(delay - 1)
        expect(listeners).toHaveLength(i + 1)
        jest.advanceTimersByTime(1)
        expect(listeners).toHaveLength(i + 2)
      }

      listeners.at(-1)!({ _tag: "Ready" })
      listeners.at(-1)!({ _tag: "Down" })
      jest.advanceTimersByTime(499)
      expect(listeners).toHaveLength(expectedDelays.length + 1)
      jest.advanceTimersByTime(1)
      expect(listeners).toHaveLength(expectedDelays.length + 2)

      listeners.at(-1)!({ _tag: "Down" })
      live.destroy()
      jest.advanceTimersByTime(60_000)
      expect(listeners).toHaveLength(expectedDelays.length + 2)
      expect(closes).toBeGreaterThan(0)
    } finally {
      randomSpy.mockRestore()
    }
  })

  test("applies jitter between 50% and 100% of the exponential base", () => {
    jest.useFakeTimers()
    const randomSpy = spyOn(Math, "random").mockReturnValue(0)
    try {
      const listeners: ((e: DocEvent) => void)[] = []
      const live = new LiveDoc(
        (_th, on) => {
          listeners.push(on)
          return { update: () => {}, aware: () => {}, close: () => {} }
        },
        "th1",
        () => {}
      )
      listeners.at(-1)!({ _tag: "Down" })
      jest.advanceTimersByTime(249)
      expect(listeners).toHaveLength(1)
      jest.advanceTimersByTime(1)
      expect(listeners).toHaveLength(2)
      live.destroy()
    } finally {
      randomSpy.mockRestore()
    }
  })
})

describe("channel doc cache eviction and scoped buses", () => {
  test("forgetting a channel evicts its feeds, made blocks, held docs, and scoped give-back buses without touching sibling channels", () => {
    setDocFeed("ab12\nmain", { ...EMPTY_FEED, hidden: new Set(["b1"]) })
    setDocFeed("ab12\nT7", { ...EMPTY_FEED, hidden: new Set(["b2"]) })
    setDocFeed("ab123\nmain", { ...EMPTY_FEED, hidden: new Set(["b3"]) })

    const madeA = madeFor("ab12")
    const madeB = madeFor("ab123")
    madeA.add("block-a")
    madeB.add("block-b")

    const heardA: string[] = []
    const heardB: string[] = []
    const removedA: string[] = []
    const removedB: string[] = []
    const offA = onGiveBack((id) => heardA.push(id), "ab12")
    const offB = onGiveBack((id) => heardB.push(id), "ab123")
    const offRemA = onTakeOut((id) => removedA.push(id), "ab12")
    const offRemB = onTakeOut((id) => removedB.push(id), "ab123")

    giveBackBlock("only-a", "ab12")
    takeOutBlock("out-a", "ab12")
    expect(heardA).toEqual(["only-a"])
    expect(heardB).toEqual([])
    expect(removedA).toEqual(["out-a"])
    expect(removedB).toEqual([])

    let destroyedA = false
    let destroyedB = false
    const quiet = { update: () => {}, aware: () => {}, close: () => {} }
    const heldA = holdDoc(
      "ab12\nmain",
      () =>
        new LiveDoc(
          () => quiet,
          undefined,
          () => {},
          undefined,
          undefined,
          "ab12"
        )
    )
    const heldB = holdDoc(
      "ab123\nmain",
      () =>
        new LiveDoc(
          () => quiet,
          undefined,
          () => {},
          undefined,
          undefined,
          "ab123"
        )
    )
    heldA.live.doc.on("destroy", () => void (destroyedA = true))
    heldB.live.doc.on("destroy", () => void (destroyedB = true))

    forgetChannelFeeds("ab12")
    notifyForgetChannelDocs("ab12")

    expect(docFeeds.get().has("ab12\nmain")).toBe(false)
    expect(docFeeds.get().has("ab12\nT7")).toBe(false)
    expect(docFeeds.get().has("ab123\nmain")).toBe(true)

    expect(madeFor("ab12").has("block-a")).toBe(false)
    expect(madeFor("ab123").has("block-b")).toBe(true)

    expect(destroyedA).toBe(true)
    expect(destroyedB).toBe(false)

    giveBackBlock("after-forget", "ab12")
    takeOutBlock("after-forget", "ab12")
    expect(heardA).toEqual(["only-a"])
    expect(removedA).toEqual(["out-a"])

    giveBackBlock("still-b", "ab123")
    expect(heardB).toEqual(["still-b"])

    offA()
    offB()
    offRemA()
    offRemB()
    heldA.release()
    heldB.release()
    forgetChannelDocs("ab123")
    forgetChannelMade("ab12")
  })
})

describe("read-only EditorView with writeOwnLinesOnly guard", () => {
  const NET = Symbol("net")
  const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 5))
  const show = (d: Y.Doc): string[] => blocksOf(d).map((b) => `${b.author}:${b.text}`)

  function readOnlyViewer(doc: Y.Doc) {
    const sync: Plugin = ySyncPlugin(doc.getXmlFragment(FRAGMENT))
    let state = EditorState.create({ schema, plugins: [sync] })
    const views: PluginView[] = []
    const host = {
      get state() {
        return state
      },
      isDestroyed: false,
      hasFocus: () => false,
      dispatch: (tr: Transaction) => {
        const prev = state
        state = state.apply(tr)
        const meta: unknown = tr.getMeta(ySyncPluginKey)
        const isRemote = !!meta && typeof meta === "object" && "isChangeOrigin" in meta && !!meta.isChangeOrigin
        if (tr.docChanged && !isRemote) own?.touched(prev.doc, state.doc)
        for (const v of views) v.update?.(view, prev)
      },
    }
    const view = host as unknown as EditorView
    const own = writeOwnLinesOnly(state, () => view)
    const mounted = sync.spec.view?.(view)
    if (mounted) views.push(mounted)
    return {
      state: () => state,
      dispatch: (tr: Transaction) => host.dispatch(tr),
      setProps: () => {
        for (const v of views) v.update?.(view, state)
      },
      stop: () => {
        own?.stop()
        for (const v of views) v.destroy?.()
      },
    }
  }

  test("removing the thread's only line then calling setProps writes no blank block into the Y.Doc", async () => {
    const doc = new Y.Doc()
    const v = readOnlyViewer(doc)
    await settle()
    const block = newBlock(doc, "text", "jow", "refused")
    v.setProps()
    removeBlock(doc, block.id)
    let sent = 0
    doc.on("update", () => sent++)
    v.setProps()
    v.setProps()
    await settle()
    expect(sent).toBe(0)
    expect(doc.getXmlFragment(FRAGMENT).length).toBe(0)
    v.stop()
  })

  test("remote changes landing during a local unreply write survive in the Y.Doc", async () => {
    const doc = new Y.Doc()
    const v = readOnlyViewer(doc)
    await settle()
    const mine = newBlock(doc, "text", "jow", "mine")
    const el = doc.getXmlFragment(FRAGMENT).get(0)
    if (!(el instanceof Y.XmlElement)) throw new Error("missing block element")
    el.setAttribute("re", 1)
    const theirs = newBlock(doc, "text", "ana", "hello")
    const far = new Y.Doc()
    Y.applyUpdate(far, Y.encodeStateAsUpdate(doc))
    appendToBlock(far, theirs.id, " more words")
    newBlock(far, "text", "bob", "new line")
    const update = Y.encodeStateAsUpdate(far, Y.encodeStateVector(doc))
    doc.once("update", () => Y.applyUpdate(doc, update, NET))
    const tr = unreply(v.state(), mine.id)
    expect(tr).not.toBeNull()
    v.dispatch(tr!)
    v.setProps()
    await settle()
    v.setProps()
    const rendered = show(doc)
    expect(rendered).toContain("ana:hello more words")
    expect(rendered).toContain("bob:new line")
    expect(blocksOf(doc).find((b) => b.id === mine.id)?.re).toBeUndefined()
    v.stop()
  })
})
