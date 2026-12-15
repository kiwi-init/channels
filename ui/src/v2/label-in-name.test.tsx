import { afterEach, describe, expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { t } from "~/i18n/i18n"
import { FolderPick } from "./folder-pick.tsx"

const g = globalThis as { window?: unknown }
const was = g.window
afterEach(() => {
  g.window = was
})

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim()

/** The accessible name of the first button with aria-labelledby: the text of each element it names, in order. */
function nameOf(html: string): { name: string; shown: string } {
  const open = /<button[^>]*aria-labelledby="([^"]+)"[^>]*>/.exec(html)
  if (!open) throw new Error("no labelled button")
  const button = html.slice(open.index, html.indexOf("</button>", open.index))
  const name = open[1]!
    .split(" ")
    .map((id) => {
      const at = html.indexOf(`id="${id}"`)
      if (at < 0) throw new Error(`nothing has id ${id}`)
      const start = html.lastIndexOf("<", at)
      const tag = /^<(\w+)/.exec(html.slice(start))![1]!
      return text(html.slice(start, html.indexOf(`</${tag}>`, at)))
    })
    .join(" ")
  return { name, shown: text(button) }
}

describe("the folder button's spoken name says what it shows (WCAG 2.5.3 label in name)", () => {
  test("the field's label, then the button's own words, Change included", () => {
    g.window = { kiwi: { getSnapshot: () => ({}), chooseFolder: async () => null } }
    const html = renderToStaticMarkup(createElement(FolderPick, { label: "Folder", note: "", value: "/Users/jow/www/channels", onChange: () => {} }))
    const { name, shown } = nameOf(html)
    expect(shown).toContain(t("v2.new.folder.change"))
    expect(name).toBe(`Folder ${shown}`)
    expect(html).not.toContain("aria-label=")
  })

  test("an empty pick still reads as the field and its prompt", () => {
    g.window = { kiwi: { getSnapshot: () => ({}), chooseFolder: async () => null } }
    const { name, shown } = nameOf(renderToStaticMarkup(createElement(FolderPick, { label: "Folder", note: "", value: "", onChange: () => {} })))
    expect(name).toBe(`Folder ${shown}`)
  })
})
