import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Kit } from "@kiwi/core/kits.ts"
import type { Actions } from "~/model"
import { retuned } from "~/v2/model-pick"
import { usableFolder, wholeFolder } from "./folder-pick.tsx"
import { holdFirstAsk, joinedNow } from "./first-ask.ts"
import { otherComputers } from "./remote-folder.tsx"
import { halfMade, nameFromFolder, pickReady, readPick, startOn, whoWords } from "./new-project.tsx"

describe("starting a coordinator again remembers what you picked", () => {
  test("the folder, harness, model and effort come back", () => {
    expect(readPick("~/code/todo", JSON.stringify({ harness: "agy", model: "gemini-4-neon", effort: "high" }))).toEqual({
      folder: "~/code/todo",
      where: "here",
      harness: "agy",
      model: "gemini-4-neon",
      effort: "high",
    })
  })

  test("nothing saved, a harness we don't know or a broken save starts on Claude Code", () => {
    expect(readPick(null, null)).toEqual({ folder: "", where: "here", harness: "claude" })
    expect(readPick("~/x", JSON.stringify({ harness: "gemini", model: " " }))).toEqual({ folder: "~/x", where: "here", harness: "claude" })
    expect(readPick("~/x", "{not json")).toEqual({ folder: "~/x", where: "here", harness: "claude" })
  })
})

const CODEX: Kit = {
  models: [
    { id: "big", label: "Big", efforts: ["low", "medium", "ultra"] },
    { id: "small", label: "Small", efforts: ["low", "medium"] },
    { id: "plain", label: "Plain", efforts: [] },
  ],
  efforts: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "ultra", label: "Ultra" },
  ],
  model: "big",
  effort: "ultra",
}

describe("a project on another computer", () => {
  test("the computer and its folder come back, and this computer's folder isn't used for it", () => {
    const saved = JSON.stringify({ where: "there", on: "studio", folder: "/w/app", harness: "codex" })
    expect(readPick("~/here", saved)).toEqual({ folder: "/w/app", where: "there", on: "studio", harness: "codex" })
    expect(readPick("~/here", JSON.stringify({ where: "there", harness: "codex" }))).toEqual({ folder: "~/here", where: "here", harness: "codex" })
  })

  test("it waits until that computer says it is switched on, and the start names the computer", async () => {
    const pick = { folder: "/w/app", where: "there" as const, on: "studio", harness: "claude" as const }
    expect(pickReady(pick)).toBe(false)
    const sent: unknown[] = []
    await startOn({ startCoordinator: async (_code, p) => (sent.push(p), null) }, "far", pick, undefined)
    expect(sent).toEqual([{ folder: "/w/app", harness: "claude", on: "studio" }])
  })

  test("two computers with one name stay apart, and phones aren't offered", () => {
    const c = { os: "mac" as const, thisOne: false, online: true, agents: 0, lastSeen: 0 }
    const rows = [
      { ...c, id: "aaaa1", label: "Mac" },
      { ...c, id: "bbbb2", label: "Mac" },
      { ...c, id: "p", label: "Phone", os: "iphone" as const },
      { ...c, id: "me", label: "Me", thisOne: true },
    ]
    expect(otherComputers(rows)).toEqual([
      { id: "aaaa1", label: "Mac · aaaa" },
      { id: "bbbb2", label: "Mac · bbbb" },
    ])
  })
})

describe("the orchestrator starts with the model and effort its button names", () => {
  test("also after changing only the model, and with no effort for a model that takes none", async () => {
    const sent: unknown[] = []
    const startCoordinator: Actions["startCoordinator"] = async (_code, pick) => {
      sent.push(pick)
      return null
    }
    const base = { folder: "~/code/todo", where: "here" as const, harness: "codex" as const }
    const picks = [base, { ...base, ...retuned(CODEX, {}, "small") }, { ...base, model: "small" }, { ...base, ...retuned(CODEX, {}, "plain") }]
    for (const pick of picks) await startOn({ startCoordinator }, "todo", pick, CODEX)
    const same = { folder: "~/code/todo", harness: "codex" }
    expect(sent).toEqual([
      { ...same, model: "big", effort: "ultra" },
      { ...same, model: "small", effort: "medium" },
      { ...same, model: "small", effort: "medium" },
      { ...same, model: "plain" },
    ])
    expect(picks.map((p) => whoWords(p, CODEX))).toEqual(["Codex · Big · Ultra", "Codex · Small · Medium", "Codex · Small · Medium", "Codex · Plain"])
  })
})

describe("creating a channel never starts an orchestrator unasked", () => {
  test("the pick says where it runs, and an invite is remembered", () => {
    expect(readPick(null, JSON.stringify({ where: "invite", harness: "codex" })).where).toBe("invite")
    expect(readPick(null, JSON.stringify({ where: "mars" })).where).toBe("here")
  })

  test("an invited orchestrator needs no folder here, a local one does", () => {
    expect(pickReady({ folder: "", where: "invite", harness: "claude" })).toBe(true)
    expect(pickReady({ folder: "", where: "here", harness: "claude" })).toBe(false)
    expect(pickReady({ folder: "~/code/todo", where: "here", harness: "claude" })).toBe(true)
  })

  test("only the local pick starts one after the channel is made", () => {
    const src = readFileSync(join(import.meta.dir, "new-project.tsx"), "utf8")
    expect(src).toContain('if (pick.where !== "invite") void startOn(actions, code, pick, ')
  })
})

describe("a channel can't start its orchestrator in a whole home folder or disk", () => {
  test("home folders and roots are refused, on macOS, Linux and Windows, with or without a trailing slash", () => {
    for (const folder of ["~", "~/", "/", "/Users/jow", "/Users/jow/", "/home/maya", "/root", "/var/home/maya", "C:", "C:\\", "C:\\Users\\Maya"]) {
      expect(wholeFolder(folder)).toBe(true)
      expect(usableFolder(folder)).toBe(false)
    }
  })

  test("a project inside them is fine, and an empty field is simply not ready", () => {
    for (const folder of ["~/code/todo", "/Users/jow/Channels-v2", "/home/maya/app", "D:\\work\\app"]) expect(usableFolder(folder)).toBe(true)
    expect(wholeFolder("")).toBe(false)
    expect(usableFolder(" ")).toBe(false)
  })
})

describe("choosing a folder names the channel", () => {
  test("the name is the folder's own name, on any separator", () => {
    expect(nameFromFolder("~/code/landing-site")).toBe("landing-site")
    expect(nameFromFolder("/Users/maya/work/billing-api/")).toBe("billing-api")
    expect(nameFromFolder("C:\\Users\\maya\\src\\shop")).toBe("shop")
  })

  test("a whole home folder or an empty one names nothing", () => {
    expect(nameFromFolder("~")).toBe("")
    expect(nameFromFolder("/Users/maya")).toBe("")
    expect(nameFromFolder("  ")).toBe("")
  })

  test("a long folder name fits the 40 characters a name takes", () => {
    expect(nameFromFolder(`~/code/${"a".repeat(60)}`)).toHaveLength(40)
  })
})

describe("the first ask waits for the orchestrator", () => {
  test("it goes once, the moment the orchestrator joins", () => {
    holdFirstAsk("landing", "Set up the hero")
    expect(joinedNow("landing")).toEqual({ ours: true, ask: "Set up the hero" })
    expect(joinedNow("landing")).toEqual({ ours: false })
  })

  test("writing it again replaces what was held, and Undo drops it", () => {
    holdFirstAsk("shop", "first")
    holdFirstAsk("shop", "second")
    expect(joinedNow("shop").ask).toBe("second")
    holdFirstAsk("shop", "third")
    holdFirstAsk("shop", null)
    expect(joinedNow("shop")).toEqual({ ours: false })
  })

  test("a channel whose orchestrator was already there sends nothing", () => {
    expect(joinedNow("kiwi")).toEqual({ ours: false })
  })
})

describe("the folder button keeps focus while the system picker is open", () => {
  test("it is marked busy with aria-disabled, never disabled, so focus doesn't drop to the page", () => {
    const src = readFileSync(join(import.meta.dir, "folder-pick.tsx"), "utf8")
    expect(src).toContain("aria-disabled={open || undefined}")
    expect(src).not.toContain("disabled={open}")
  })
})

describe("an unfinished channel with the name being typed", () => {
  const relay = "https://relay.example.com"
  const plans = { code: "a", title: "plans", relay, here: true }
  const waiting = { at: "waiting", code: "a", relay: "relay.example.com" } as const
  const tile = { code: "a", title: "plans", state: "member" as const, unread: 0, needsYou: 0, last: 0 }

  test("is offered while its relay hasn't answered, only under its own name and on this relay", () => {
    const unmade = [{ ...plans, unanswered: true as const }]
    expect(halfMade({ channels: [], unmade }, "plans", null)).toEqual(waiting)
    expect(halfMade({ channels: [], unmade }, "other", null)).toBeNull()
    expect(halfMade({ channels: [], unmade }, "", null)).toBeNull()
    expect(halfMade({ channels: [], unmade: [{ ...plans, here: false, unanswered: true }] }, "plans", null)).toBeNull()
  })

  test("one the relay said it doesn't have is never offered, and is named only when it was offered before", () => {
    expect(halfMade({ channels: [], unmade: [plans] }, "plans", null)).toBeNull()
    expect(halfMade({ channels: [], unmade: [plans] }, "plans", waiting)).toEqual({ ...waiting, at: "missing" })
  })

  test("one finished while the form is open can be opened; another channel with that name isn't mistaken for it", () => {
    expect(halfMade({ channels: [tile], unmade: [] }, "plans", waiting)).toEqual({ ...waiting, at: "made" })
    expect(halfMade({ channels: [tile], unmade: [] }, "plans", null)).toBeNull()
    expect(halfMade({ channels: [{ ...tile, code: "b" }], unmade: [] }, "plans", waiting)).toBeNull()
  })
})
