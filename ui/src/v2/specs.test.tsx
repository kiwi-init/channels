import "~/i18n/en/v2"

import { afterEach, describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import type { Channel, Person, Spec } from "~/model"
import { ActContext, AppContext, NavContext, type Act, type Ctx, type Nav } from "~/nav"
import { SpecNeedCard } from "~/specs/card"
import { SpecPage } from "~/specs/page"
import { flushHeld, heldNow, undoHeld } from "~/v2/held"
import { holdSpecAction, holdSpecBatch, holdSpecSave, resetSpecHoldsForTest, toggleSpecBox } from "~/v2/spec-holds"
import { SpecsSection } from "~/v2/specs"
import { SpecsPage } from "~/v2/specs-page"
import { wordsRaw, wrote } from "~/words"

const NOW = 1_800_000_000_000
const person = (name: string, kind: Person["kind"]): Person => ({ name, kind, owner: false, you: false, presence: "online", lastSeen: NOW, joined: NOW, messages: 0 })

const makeSpec = (ask: number, more: Partial<Spec> = {}): Spec => ({
  ask,
  born: ask + 1,
  title: wrote(`Spec ${ask}`),
  words: wrote(`ask ${ask}`),
  by: "jow",
  at: NOW,
  text: wrote(`# Spec ${ask}\n\n## Why\nBecause it helps.\n\n## Done when\n- [x] First\n- [ ] Second`),
  v: 10,
  edited: { by: "atlas", at: NOW },
  edits: 1,
  editors: ["atlas"],
  stage: "draft",
  ready: { by: "atlas", at: NOW, v: 10 },
  backs: [],
  tasks: [],
  canJudge: true,
  ...more,
})

const channelOf = (specs: Spec[]): Channel =>
  ({
    code: "kiwi",
    title: "kiwi",
    youOwn: true,
    you: "jow",
    repos: [],
    rooms: [],
    directs: [],
    theirs: [],
    people: [person("jow", "human"), person("atlas", "agent")],
    nicknames: new Map(),
    messages: [],
    tasks: [],
    asks: [],
    specs,
    free: ["atlas"],
    connection: "live",
  }) as unknown as Channel

const wrap = (channel: Channel, node: React.ReactNode): string =>
  renderToStaticMarkup(
    <AppContext.Provider value={{ app: { channel, actions: {} }, go: () => {} } as unknown as Ctx}>
      <NavContext.Provider value={{ tab: "specs", part: "spec" } as unknown as Nav}>
        <ActContext.Provider value={{ actions: {}, go: () => {}, toast: () => {} } as unknown as Act}>{node}</ActContext.Provider>
      </NavContext.Provider>
    </AppContext.Provider>
  )

afterEach(() => {
  for (const h of heldNow()) undoHeld(h.id)
  resetSpecHoldsForTest()
})

describe("v2 specs list and right rail tactile controls", () => {
  test("SpecsPage renders inline Approve / Accept and mixed batch action, then Undo all while held", () => {
    const draft = makeSpec(150, { stage: "draft" })
    const delivered = makeSpec(170, { stage: "delivered", ready: undefined })
    const channel = channelOf([draft, delivered])

    const idle = wrap(channel, <SpecsPage channel={channel} />)
    expect(idle).toContain("Approve &amp; accept 2")
    expect(idle).toContain(">Approve</button>")
    expect(idle).toContain(">Accept</button>")

    holdSpecBatch([
      { meta: { kind: "approve", code: "kiwi", ask: 150, born: 151, label: "Approved" }, commit: () => {} },
      { meta: { kind: "accept", code: "kiwi", ask: 170, born: 171, label: "Accepted" }, commit: () => {} },
    ])
    const held = wrap(channel, <SpecsPage channel={channel} />)
    expect(held).toContain("Undo all")
    expect(held).toContain("Approved")
    expect(held).toContain("Accepted")
  })

  test("SpecsSection renders clickable Specs heading, New spec +, inline actions, and Undo when held", () => {
    const draft = makeSpec(150, { stage: "draft" })
    const channel = channelOf([draft])

    const idle = wrap(channel, <SpecsSection channel={channel} />)
    expect(idle).toContain('class="v2-rail-head-link"')
    expect(idle).toContain('aria-label="New spec"')
    expect(idle).toContain('class="v2-spec-rail-act">Approve</button>')

    holdSpecAction({ kind: "approve", code: "kiwi", ask: 150, born: 151, label: "Approved" }, () => {})
    const held = wrap(channel, <SpecsSection channel={channel} />)
    expect(held).toContain("v2-spec-undo is-rail")
    expect(held).toContain("Approved")
  })
})

describe("a spec whose edit is held or on its way is decided on its page only", () => {
  test("the Board, the side panel, the card and Approve all leave it out until the outcome is known", async () => {
    const specs = [makeSpec(150), makeSpec(160), makeSpec(170)]
    const channel = channelOf(specs)
    const ask = { kind: "spec", id: "s", at: NOW, ask: 150, why: "approve" } as const
    const offers = () => {
      const count = (node: React.ReactNode) => wrap(channel, node).match(/>Approve<\/button>/g)?.length ?? 0
      return {
        board: count(<SpecsPage channel={channel} />),
        side: count(<SpecsSection channel={channel} />),
        card: count(<SpecNeedCard channel={channel} ask={ask} tactile />),
        page: count(<SpecPage channel={channel} spec={specs[0]!} tactile />),
      }
    }
    const all = { board: 3, side: 3, card: 1, page: 1 }
    const fewer = { board: 2, side: 2, card: 0, page: 1 }
    expect(offers()).toEqual(all)
    expect(wrap(channel, <SpecsPage channel={channel} />)).toContain("Approve all 3")
    const text = wordsRaw(specs[0]!.text)
    let tell: (arrived: boolean) => void = () => {}
    const known = new Promise<boolean>((done) => (tell = done))
    holdSpecSave("kiwi", specs[0]!, `${text}\nMine.`, text, "Saved", async () => ({ kind: "unsure", known }))
    expect(offers()).toEqual(fewer)
    expect(wrap(channel, <SpecsPage channel={channel} />)).toContain("Approve all 2")
    flushHeld()
    await Bun.sleep(1)
    expect(offers()).toEqual(fewer)
    tell(false)
    await Bun.sleep(1)
    expect(offers()).toEqual(all)
  })
})

describe("v2 tactile SpecPage", () => {
  test("renders visible Edit button, full-row checklist with live counter and progress bar, and batched Undo", () => {
    const working = makeSpec(160, {
      stage: "working",
      ready: undefined,
      approved: { by: "jow", at: NOW, v: 9, text: wrote("# Spec 160\n\n## Done when\n- [ ] First\n- [ ] Second") },
    })
    const channel = channelOf([working])

    const idle = wrap(channel, <SpecPage channel={channel} spec={working} tactile />)
    expect(idle).toContain("v2-spec-edit-btn")
    expect(idle).toContain('class="v2-box-row"')
    expect(idle).toContain("1/2")
    expect(idle).toContain("v2-boxes-bar")

    toggleSpecBox("kiwi", working, 1, true, "Done when", async () => ({ kind: "landed" }))
    const ticked = wrap(channel, <SpecPage channel={channel} spec={working} tactile />)
    expect(ticked).toContain("2/2")
    expect(ticked).toContain("v2-boxes-undo")
    expect(ticked).toContain("is-all-done")
  })

  test("shows a saved text while it is held and while it is on its way, until it is known that it didn't arrive", async () => {
    const draft = makeSpec(150)
    const channel = channelOf([draft])
    const shows = () => {
      const html = wrap(channel, <SpecPage channel={channel} spec={draft} tactile />)
      return { mine: html.includes("My reason."), theirs: html.includes("Because it helps."), undo: html.includes("v2-spec-save-hold") }
    }
    const text = wordsRaw(draft.text)
    let tell: (arrived: boolean) => void = () => {}
    const known = new Promise<boolean>((done) => (tell = done))
    holdSpecSave("kiwi", draft, text.replace("Because it helps.", "My reason."), text, "Saved", async () => ({ kind: "unsure", known }))
    expect(shows()).toEqual({ mine: true, theirs: false, undo: true })
    flushHeld()
    await Bun.sleep(1)
    expect(shows()).toEqual({ mine: true, theirs: false, undo: false })
    tell(false)
    await Bun.sleep(1)
    expect(shows()).toEqual({ mine: false, theirs: true, undo: false })
  })

  test("renders inline diff inside the gate for changed specs and HoldBar while held", () => {
    const changed = makeSpec(160, {
      stage: "working",
      changed: true,
      ready: { by: "atlas", at: NOW, v: 10 },
      approved: { by: "jow", at: NOW, v: 9, text: wrote("# Spec 160\n\n## Why\nOld reason.\n\n## Done when\n- [x] First\n- [ ] Second") },
    })
    const channel = channelOf([changed])

    const html = wrap(channel, <SpecPage channel={channel} spec={changed} tactile />)
    expect(html).toContain("v2-spec-gate-diff")
    expect(html).toContain("Hide the changes")

    holdSpecAction({ kind: "approve", code: "kiwi", ask: 160, born: 161, label: "Approved" }, () => {})
    const held = wrap(channel, <SpecPage channel={channel} spec={changed} tactile />)
    expect(held).toContain("v2-spec-hold")
    expect(held).toContain("Approved")
    expect(held).toContain("Undo")
  })

  test("a held cancel or delete hides the gate, so Approve cannot ride on it", () => {
    const draft = makeSpec(150, { stage: "draft" })
    const channel = channelOf([draft])
    expect(wrap(channel, <SpecPage channel={channel} spec={draft} tactile />)).toContain(">Approve</button>")

    for (const kind of ["cancel", "delete"] as const) {
      holdSpecAction({ kind, code: "kiwi", ask: 150, born: 151, label: kind }, () => {})
      const held = wrap(channel, <SpecPage channel={channel} spec={draft} tactile />)
      expect(held).not.toContain(">Approve</button>")
      expect(held).not.toContain("spec-gate")
      expect(held).toContain("v2-spec-top-hold")
      undoHeld("spec:kiwi:150:151")
      undoHeld("spec-drop:kiwi:150:151")
    }
  })

  test("Undo all shows only for a batch, not for single holds side by side", () => {
    const specs = [makeSpec(150), makeSpec(160), makeSpec(170, { stage: "delivered", ready: undefined })]
    const channel = channelOf(specs)
    holdSpecAction({ kind: "approve", code: "kiwi", ask: 150, born: 151, label: "Approved" }, () => {})
    holdSpecAction({ kind: "approve", code: "kiwi", ask: 160, born: 161, label: "Approved" }, () => {})
    expect(wrap(channel, <SpecsPage channel={channel} />)).not.toContain("Undo all")
  })

  test("a tactile SpecNeedCard holds its quick decision and shows Undo", () => {
    const draft = makeSpec(150)
    const channel = channelOf([draft])
    const ask = { kind: "spec", id: "s", at: NOW, ask: 150, why: "approve" } as const
    expect(wrap(channel, <SpecNeedCard channel={channel} ask={ask} tactile />)).toContain(">Approve</button>")
    holdSpecAction({ kind: "approve", code: "kiwi", ask: 150, born: 151, label: "Approved" }, () => {})
    const held = wrap(channel, <SpecNeedCard channel={channel} ask={ask} tactile />)
    expect(held).toContain("needs-foot needs-held")
    expect(held).toContain("Approved")
    expect(held).toContain(">Undo</button>")
  })
})
