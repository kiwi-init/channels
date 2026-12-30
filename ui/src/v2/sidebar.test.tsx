import "~/i18n/en/v2"

import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import type { ChannelTile } from "~/model"
import { AppContext, NavContext, type Ctx, type Nav } from "~/nav"
import { Sidebar } from "~/v2/sidebar"

function row(more: Partial<ChannelTile>): string {
  const tile: ChannelTile = { code: "docs", title: "docs", state: "member", unread: 0, needsYou: 0, last: 0, ...more }
  const ctx = { app: { channels: [tile], home: [], channel: null, actions: {}, prefs: { muted: [] } }, go: () => {} } as unknown as Ctx
  return renderToStaticMarkup(
    <AppContext.Provider value={ctx}>
      <NavContext.Provider value={{ page: "home" } as unknown as Nav}>
        <Sidebar over={false} close={() => {}} onToggle={() => {}} />
      </NavContext.Provider>
    </AppContext.Provider>
  )
}

test("a channel with new messages nobody counted shows a dot, never a number", () => {
  const html = row({ unread: "some" })
  expect(html).toContain('aria-label="docs, new messages"')
  expect(html).toContain('<span class="v2-side-count num is-some"></span>')
  expect(html).toContain("v2-side-read")
})

test("a counted channel shows its number, and one without news shows nothing", () => {
  expect(row({ unread: 4 })).toContain('<span class="v2-side-count num">4</span>')
  expect(row({ needsYou: 3, unread: "some" })).toContain('<span class="v2-side-count num is-needs">3</span>')
  expect(row({})).not.toContain("v2-side-count")
})
