import { afterAll, beforeEach, expect, mock, test } from "bun:test"

const disk = new Map<string, string>()
const files = new Map<string, unknown>()
let isFull = false
let filesRefused = false
let putHeld = Promise.resolve()
let afterPut = () => {}
const was = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => disk.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (isFull) throw new Error("QuotaExceededError")
      disk.set(k, v)
    },
    removeItem: (k: string) => void disk.delete(k),
    key: (i: number) => [...disk.keys()][i] ?? null,
    get length() {
      return disk.size
    },
  },
})
const stores = {
  files: {
    put: (v: unknown, k: string) => {
      if (filesRefused) throw new Error("QuotaExceededError")
      files.set(k, v)
      afterPut()
    },
    get: (k: string) => {
      const asked = { result: files.get(k), onsuccess: () => {} }
      queueMicrotask(() => asked.onsuccess())
      return asked
    },
    delete: (k: string) => void files.delete(k),
  },
}
void mock.module("~/chat/kept-db", () => ({
  hasDatabase: () => true,
  everyIn: async () => [...files],
  oneIn: async () => undefined,
  change: async (act: (s: typeof stores) => void) => {
    await putHeld
    act(stores)
  },
}))
const { attached, chooseReply, composerKey, drafts, giveBackAs, isBack, keptAttached, keptDrafts, replyBack, replyIn } = await import("~/chat/drafts")
const { dropLine, linesNow, park } = await import("~/chat/stash")
const { DRAFT_ROW, rowsOf } = await import("~/chat/stash-rows")
const { dropDraft, takeLine } = await import("~/chat/take-line")
const { draftedWith } = await import("~/chat/drafted")

afterAll(() => {
  if (was) Object.defineProperty(globalThis, "localStorage", was)
  else Reflect.deleteProperty(globalThis, "localStorage")
})

const picture = (name: string) => ({ name, mime: "image/png", data: `data of ${name}` })
let code = ""
let box = ""
let older = ""
let n = 0
beforeEach(async () => {
  isFull = false
  filesRefused = false
  putHeld = Promise.resolve()
  afterPut = () => {}
  code = `c${++n}`
  box = composerKey(code, { kind: "room", room: "general" })
  older = composerKey(code, { kind: "dm", with: "atlas" })
  await attached.settled()
})
const rows = () => rowsOf(box, older).map(({ from, text, files: names }) => [from === box ? "here" : "older", text, ...names])
const take = (at = 0) => {
  const row = rowsOf(box, older)[at]
  if (!row) throw new Error("no such row")
  return takeLine(box, row.from, row.id)
}
const drop = async (text: string) => {
  const row = rowsOf(box, older).find((one) => one.text === text && one.id === DRAFT_ROW)
  if (!row) throw new Error("no such row")
  await dropDraft(row)
}
const afterReload = async (key: string) => {
  await attached.settled()
  const again = keptAttached({ all: async () => [...files] as [string, unknown][], put: async () => {}, drop: async () => {} })
  await again.settled()
  return [keptDrafts(localStorage).get(key) ?? "", (again.get(key) ?? []).map((f) => f.name)]
}
const inBox = () => [drafts.get(box) ?? "", (attached.get(box) ?? []).map((f) => f.name)]
const onDisk = () => [[...disk.keys()].filter((k) => k.endsWith(older)), [...files.keys()].filter((k) => k === older)]

test("the older draft and its lines are shown, newest first, and showing them writes nothing", () => {
  park(box, { id: "l", text: "stashed here", at: 1 })
  park(older, { id: "l", text: "stashed there", at: 2 })
  drafts.set(older, "half a thought")
  drafts.flush()
  attached.set(older, [picture("a.png")])
  const before = [...disk]
  expect(rows()).toEqual([
    ["older", "half a thought", "a.png"],
    ["older", "stashed there"],
    ["here", "stashed here"],
  ])
  expect([...disk]).toEqual(before)
  expect(rowsOf(box, null).map((row) => row.text)).toEqual(["stashed here"])
})

test("taken into the empty box, words and file are there and nowhere else", async () => {
  drafts.set(older, "half a thought")
  attached.set(older, [picture("a.png")])
  expect(await take()).toBe("taken")
  await attached.settled()
  expect([inBox(), rows(), onDisk()]).toEqual([["half a thought", ["a.png"]], [], [[], []]])
  expect([...files.keys()].filter((k) => k === box)).toHaveLength(1)
})

test("a draft with a file goes only into an empty box, and only words change places", async () => {
  drafts.set(box, "written here")
  drafts.set(older, "half a thought")
  attached.set(older, [picture("a.png")])
  expect(await take()).toBe("busy")
  attached.delete(older)
  expect(await take()).toBe("taken")
  expect([inBox(), rows(), linesNow(older)]).toEqual([["half a thought", []], [["here", "written here"]], []])
})

test("the reply it was given back with stays behind, whom it was for as well", async () => {
  giveBackAs({ id: "m", replyTo: 7, dmRoom: "r", aim: { pk: "p", person: false } }, older, "my answer", [])
  expect(await take()).toBe("taken")
  expect([replyBack(box), isBack(box, "m"), isBack(older, "m")]).toEqual([undefined, false, false])
})

test("a draft another window took or changed is not taken, and nothing changes in either box", async () => {
  drafts.set(older, "first")
  drafts.set(box, "second")
  drafts.flush()
  const saved = disk.get(`kiwi:draft:${older}`)
  disk.delete(`kiwi:draft:${older}`)
  expect(await takeLine(box, older, "draft")).toBe("changed")
  disk.set(`kiwi:draft:${older}`, JSON.stringify({ text: "first and more", at: Date.now() + 1000 }))
  expect(await takeLine(box, older, "draft")).toBe("changed")
  expect([inBox(), rows()]).toEqual([["second", []], [["older", "first"]]])
  disk.set(`kiwi:draft:${older}`, saved ?? "")
  expect(await take()).toBe("taken")
})

test("a file another window added to the older draft counts as well", async () => {
  drafts.set(older, "first")
  files.set(older, { files: [picture("a.png")], at: Date.now() + 1000 })
  expect(await take()).toBe("changed")
  expect([inBox(), rows(), files.has(older)]).toEqual([["", []], [["older", "first"]], true])
})

test("with 50 drafts saved, taking one pushes no other out", async () => {
  drafts.set(older, "half a thought")
  drafts.flush()
  const others = Array.from({ length: 49 }, (_, i) => composerKey(code, { kind: "room", room: `r${i}` }))
  for (const [i, key] of others.entries()) drafts.set(key, `draft ${i}`)
  drafts.flush()
  expect(await take()).toBe("taken")
  const saved = (key: string) => disk.has(`kiwi:draft:${key}`)
  expect([others.every(saved), saved(box), saved(older)]).toEqual([true, true, false])
})

test("with files at 20 drafts, taking one pushes no other out", async () => {
  attached.set(older, [picture("a.png")])
  const others = Array.from({ length: 19 }, (_, i) => composerKey(code, { kind: "room", room: `r${i}` }))
  for (const key of others) attached.set(key, [picture("b.png")])
  expect(await take()).toBe("taken")
  await attached.settled()
  expect([...others, box, older].map((key) => files.has(key))).toEqual([...others.map(() => true), true, false])
})

for (const [what, refuse] of [
  ["words", () => (isFull = true)],
  ["file", () => (filesRefused = true)],
] as const)
  test(`with no room for the ${what}, nothing is taken, and the draft is whole at its old place, also after a reload`, async () => {
    drafts.set(older, "half a thought")
    drafts.flush()
    attached.set(older, [picture("a.png")])
    await attached.settled()
    refuse()
    expect(await take()).toBe("unmoved")
    const whole = ["half a thought", ["a.png"]]
    expect([inBox(), rows()]).toEqual([["", []], [["older", "half a thought", "a.png"]]])
    expect([await afterReload(older), await afterReload(box)]).toEqual([whole, ["", []]])
    isFull = filesRefused = false
    expect(await take()).toBe("taken")
    expect([await afterReload(older), await afterReload(box)]).toEqual([["", []], whole])
  })

test("words that can't change places with words stay where they are, and the stash as it was", async () => {
  drafts.set(box, "written here")
  drafts.set(older, "half a thought")
  drafts.flush()
  const setItem = localStorage.setItem
  localStorage.setItem = (k: string, v: string) => {
    if (k.startsWith("kiwi:draft:")) throw new Error("QuotaExceededError")
    setItem(k, v)
  }
  expect(await take()).toBe("unmoved")
  localStorage.setItem = setItem
  expect([inBox(), rows()]).toEqual([["written here", []], [["older", "half a thought"]]])
})

test("words typed here while the file is stored stay, and so does the old draft", async () => {
  drafts.set(older, "half a thought")
  drafts.flush()
  attached.set(older, [picture("a.png")])
  await attached.settled()
  let show = () => {}
  putHeld = new Promise((go) => (show = go))
  const taking = take()
  await Bun.sleep(5)
  drafts.set(box, "typed meanwhile")
  show()
  expect(await taking).toBe("busy")
  expect([await afterReload(older), inBox()]).toEqual([
    ["half a thought", ["a.png"]],
    ["typed meanwhile", []],
  ])
  expect(files.has(box)).toBe(false)
})

test("a file attached here while the old one is stored stays, on the disk too", async () => {
  attached.set(older, [picture("a.png")])
  await attached.settled()
  let show = () => {}
  putHeld = new Promise((go) => (show = go))
  const taking = take()
  await Bun.sleep(5)
  attached.set(box, [picture("mine.png")])
  show()
  expect(await taking).toBe("busy")
  expect([await afterReload(older), await afterReload(box)]).toEqual([
    ["", ["a.png"]],
    ["", ["mine.png"]],
  ])
})

test("a picture on its way out of the box keeps the old file waiting only while the box's row is on the disk", async () => {
  attached.set(older, [picture("a.png")])
  attached.set(box, [picture("sent.png")])
  await attached.settled()
  const row = files.get(box)
  attached.lend(box)
  expect(await take()).toBe("busy")
  await attached.settled()
  expect([files.get(box), rows()]).toEqual([row, [["older", "", "a.png"]]])
  files.delete(box)
  expect(await take()).toBe("taken")
  expect([inBox(), await afterReload(box)]).toEqual([
    ["", ["a.png"]],
    ["", ["a.png"]],
  ])
})

for (const words of ["", "their words"])
  test(`a file another window puts into the box right after the copy stays${words && ", with its words"}, and the old draft is whole`, async () => {
    drafts.set(older, "half a thought")
    drafts.flush()
    attached.set(older, [picture("a.png")])
    await attached.settled()
    afterPut = () => {
      files.set(box, { files: [picture("theirs.png")], at: Date.now() + 1000 })
      if (words) disk.set(`kiwi:draft:${box}`, JSON.stringify({ text: words, at: Date.now() + 1000 }))
    }
    expect(await take()).toBe("changed")
    expect(inBox()).toEqual(["", []])
    expect([await afterReload(older), await afterReload(box)]).toEqual([
      ["half a thought", ["a.png"]],
      [words, ["theirs.png"]],
    ])
  })

test("a draft with a reply goes only into an empty box, given back or chosen", async () => {
  drafts.set(box, "written here")
  giveBackAs({ id: "m", replyTo: 7 }, older, "my answer", [])
  expect(await take()).toBe("busy")
  expect([inBox(), replyBack(older)]).toEqual([["written here", []], 7])
})

const answered = () => {
  drafts.set(older, "my answer")
  chooseReply(older, { kind: "message", to: { seq: 7, state: null, text: "a question" } } as unknown as Parameters<typeof chooseReply>[1])
}

test("a reply chosen before the agent became the orchestrator: taken without it, and no empty row stays", async () => {
  answered()
  drafts.set(box, "written here")
  expect(await take()).toBe("busy")
  drafts.set(box, "")
  expect(await take()).toBe("taken")
  expect([inBox(), rows(), replyIn(older), replyIn(box)]).toEqual([["my answer", []], [], null, null])
})

test("deleted from the list, the chosen reply goes with the words, and the other chat's line with the same id stays", async () => {
  park(box, { id: "l", text: "stashed here", at: 1 })
  park(older, { id: "l", text: "stashed there", at: 2 })
  answered()
  await drop("my answer")
  dropLine(older, "l")
  expect([rows(), replyIn(older), onDisk()]).toEqual([[["here", "stashed here"]], null, [[], []]])
})

test("deleting a row another window has written over deletes nothing, and shows what is there now", async () => {
  drafts.set(older, "first")
  drafts.flush()
  await attached.settled()
  disk.set(`kiwi:draft:${older}`, JSON.stringify({ text: "second", at: Date.now() + 1000 }))
  files.set(older, { files: [picture("b.png")], at: Date.now() + 1000 })
  await drop("first")
  expect(rows()).toEqual([["older", "second", "b.png"]])
  expect(await afterReload(older)).toEqual(["second", ["b.png"]])
  await drop("second")
  expect([rows(), await afterReload(older)]).toEqual([[], ["", []]])
})

test("whoever has a draft waiting is named, also with only a file or a stashed line; threads and rooms are not", () => {
  const direct = (name: string, inThread?: number) => composerKey(code, { kind: "dm", with: name }, inThread)
  drafts.set(direct("owl"), "words")
  attached.set(direct("wren"), [picture("d.png")])
  park(direct("lynx"), { id: "l", text: "parked", at: 1 })
  drafts.set(direct("crow", 4), "in a thread")
  drafts.set(box, "in a room")
  expect(draftedWith(code).sort()).toEqual(["lynx", "owl", "wren"])
})
