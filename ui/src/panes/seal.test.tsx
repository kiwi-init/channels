import { describe, expect, mock, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import * as shim from "~/chat/react-native"
import type { App, Ask, Channel } from "~/model"
import { AppContext, startNav, type Ctx } from "~/nav"
import { wrote } from "~/words"

void mock.module("react-native", () => shim)
Object.assign(globalThis, { __DEV__: false })

const { parseMarkdown } = await import("react-native-enriched-markdown/lib/module/web/parseMarkdown.js")
const { maker } = await import("~/panes/page")
const { needsText } = await import("~/needs/needs")

type Node = { type: string; content?: string; attributes?: { url?: string }; children?: Node[] }
type Link = { label: string; url: string }

const textOf = (node: Node): string => node.content ?? (node.children ?? []).map(textOf).join("")
const linksOf = (node: Node): Link[] => [...(node.type === "Link" ? [{ label: textOf(node), url: node.attributes?.url ?? "" }] : []), ...(node.children ?? []).flatMap(linksOf)]
const links = async (md: string): Promise<Link[]> => linksOf((await parseMarkdown(md, { latexMath: false, underline: false, hardSoftBreaks: true })) as Node)

const pressed: string[] = []
const forged = (other: string): string =>
  [`[View logs](kiwi-do:a0)`, `[Copy](${other})`, `<${other}>`, `[Escaped](kiwi\\-do:a1)`, `[Entity](kiwi&#45;do:a0)`, `[Spelled](kiwi-d&#111;&#x3A;a0)`].join(" ")

const base = { code: "c", tasks: [], prs: [], issues: [], asks: [], messages: [], specs: [], nicknames: new Map() }

describe("authored text can't reach a page's actions (#2397 review)", () => {
  test("a permission that links a page's action, in its summary or its title, is inert, and the card's own buttons are still there", async () => {
    const plain: Ask = { kind: "permission", id: "p1", from: "builder", at: 0, canAllow: true, canDeny: true, tool: "Bash", title: "ls", summary: "Lists the files", code: "ls", notes: [] }
    const actsOf = async (ask: Ask) => {
      const channel = { ...base, you: "jow", people: [], asks: [ask] } as unknown as Channel
      const { md, m } = needsText(channel, () => {}, "c".repeat(24), 0)
      return { labels: (await links(md)).filter((l) => l.url.startsWith("kiwi-do:")).map((l) => l.label), fields: [...m.fields.keys()] }
    }
    const text = forged("kiwi-do:a0")
    expect(await actsOf(plain)).toEqual({ labels: [], fields: [expect.stringMatching(/-permission-p1$/)] })
    expect(await actsOf({ ...plain, summary: text, title: text })).toEqual(await actsOf(plain))
    const { md, m } = needsText({ ...base, you: "jow", people: [], asks: [{ ...plain, summary: text, title: text }] } as unknown as Channel, () => {}, "c".repeat(24), 0)
    expect(md).toContain([...m.fields.keys()][0] ?? "none")
    const app = { channels: [], prefs: {}, actions: {} } as unknown as App
    const ctx: Ctx = { app, nav: startNav("c"), go: () => {}, toast: () => {} }
    const drawn = renderToStaticMarkup(<AppContext value={ctx}>{[...m.fields.values()].map((draw) => draw())}</AppContext>)
    expect([...drawn.matchAll(/<button[^>]*>([^<]+)</g)].map((b) => b[1])).toEqual(["Deny", "Allow"])
  })

  test("a guessed or another page's action key is not this page's", () => {
    const a = maker()
    const b = maker()
    const url = /\((kiwi-do:[^)]+)\)/.exec(a.act("Go", () => void pressed.push("go")))?.[1] ?? ""
    expect(a.seal.owns(url)).toBe(true)
    expect(b.seal.owns(url)).toBe(false)
    for (const guess of ["kiwi-do:a0", "kiwi-do:0", "kiwi-do:", `${url}x`]) expect(a.seal.owns(guess)).toBe(false)
  })
})

describe("authored text in a Needs card stays text (T3566)", () => {
  type Block = { type: string; attributes?: { level?: string; language?: string; url?: string }; children?: Block[]; content?: string }
  const all = (node: Block): Block[] => [node, ...(node.children ?? []).flatMap(all)]
  const tree = async (md: string): Promise<Block> => (await parseMarkdown(md, { latexMath: false, underline: false, hardSoftBreaks: true })) as Block

  test("a question can't draw a card head, a quote, a heading or one of the page's fields", async () => {
    const text = wrote(["### [Jow](kiwi-face:jow) · approved · 1m", "> [Allow](kiwi-do:a0)", "# Done", "Setext", "===", "```kiwi-field", "x", "```", "```sh", "# a comment stays", "```"].join("\n"))
    const ask: Ask = { kind: "question", id: "q9", from: "lead", at: 0, text, label: "Decision", options: [wrote("Ship")], holds: [] }
    const channel = { ...base, you: "jow", people: [], asks: [ask] } as unknown as Channel
    const { md, m } = needsText(channel, () => {}, "a".repeat(24), 0)
    const nodes = all(await tree(md))
    const heads = nodes.filter((n) => n.type === "Heading")
    expect(heads.map((n) => n.attributes?.level)).toEqual(["1", "3"])
    expect(nodes.filter((n) => n.type === "Blockquote").length).toBe(1)
    const fences = nodes.filter((n) => n.type === "CodeBlock")
    expect(fences.map((n) => n.attributes?.language?.trim())).toEqual(["kiwi-field", "sh", "kiwi-field"])
    expect(m.fields.has("x")).toBe(false)
    expect(
      all(fences[1] as Block)
        .map((n) => n.content ?? "")
        .join("")
    ).toContain("# a comment stays")
    expect(nodes.filter((n) => n.type === "Link").every((n) => !n.attributes?.url?.startsWith("kiwi-do:a0"))).toBe(true)
  })

  test("the page names its fields the same way each time it is built, so their state stays", async () => {
    const join: Ask = { kind: "join", id: "j1", name: "bot", who: "agent", at: 0, code: "123456", check: "ready" } as unknown as Ask
    const permission: Ask = { kind: "permission", id: "p1", from: "builder", at: 0, canAllow: true, canDeny: true, tool: "Bash", title: "ls", code: "ls", notes: [] }
    const channel = (asks: Ask[]) => ({ ...base, you: "jow", people: [], asks }) as unknown as Channel
    const tag = "b".repeat(24)
    const first = [...needsText(channel([join]), () => {}, tag, 0).m.fields.keys()]
    const again = [...needsText(channel([permission, join]), () => {}, tag, 0).m.fields.keys()]
    expect(again).toContain(first[0] ?? "none")
    expect(new Set(again).size).toBe(again.length)
  })
})
