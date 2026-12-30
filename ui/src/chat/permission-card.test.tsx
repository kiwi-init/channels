import "~/i18n/en/chat-later"
import "~/i18n/en/needs"
import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import PermissionCard from "~/chat/permission-card"
import type { Channel, PermissionAsk } from "~/model"
import { ActContext, AppContext, type Act, type Ctx } from "~/nav"

const NOW = Date.now()

const channel = {
  code: "c",
  title: "c",
  youOwn: true,
  you: "jow",
  repos: [],
  rooms: [],
  directs: [],
  theirs: [],
  people: [],
  nicknames: new Map([["maya", "maya"]]),
  messages: [],
  tasks: [],
  asks: [],
  connection: "live",
} as unknown as Channel

const ask = (more: Partial<PermissionAsk> = {}): PermissionAsk => ({
  kind: "permission",
  id: "9",
  from: "atlas",
  at: NOW,
  canAllow: true,
  canDeny: true,
  tool: "Bash",
  title: "Run a command",
  summary: "List files",
  code: "ls",
  notes: [],
  ...more,
})

const render = (card: PermissionAsk): string =>
  renderToStaticMarkup(
    <AppContext.Provider value={{ app: { channel }, go: () => {} } as unknown as Ctx}>
      <ActContext.Provider value={{ actions: {}, go: () => {}, toast: () => {} } as unknown as Act}>
        <PermissionCard channel={channel} ask={card} />
      </ActContext.Provider>
    </AppContext.Provider>
  )

const buttons = (html: string): { allow: boolean; deny: boolean } => ({
  allow: html.includes(">Allow</button>"),
  deny: html.includes(">Deny</button>"),
})

describe("a permission card offers only what the asker allows", () => {
  test("an expired ask says it stopped and offers no buttons", () => {
    const html = render(ask({ expiresAt: NOW - 60_000 }))
    expect(html).toContain("Stopped waiting at")
    expect(html).not.toContain('class="actions"')
    expect(buttons(html)).toEqual({ allow: false, deny: false })
  })

  test("canAllow and canDeny decide each button", () => {
    expect(buttons(render(ask({ canAllow: true, canDeny: false })))).toEqual({ allow: true, deny: false })
    expect(buttons(render(ask({ canAllow: false, canDeny: true })))).toEqual({ allow: false, deny: true })
  })

  test("someone else's computer allows only that person, with a note and no buttons", () => {
    const html = render(ask({ canAllow: false, canDeny: false, allower: "maya" }))
    expect(html).toContain("Only maya can allow it")
    expect(html).not.toContain('class="actions"')
    expect(buttons(html)).toEqual({ allow: false, deny: false })
    expect(render(ask({ canAllow: true, allower: "maya" }))).not.toContain("Only maya can allow it")
  })

  test("an ask with no permission at all shows no actions or notes", () => {
    const html = render(ask({ canAllow: false, canDeny: false }))
    expect(html).not.toContain('class="actions"')
    expect(html).not.toContain("ask-note")
  })

  test("the terminal deadline note appears only while it can be allowed, and an answer outranks expiry", () => {
    const pending = render(ask({ expiresAt: NOW + 3_600_000 }))
    expect(pending).toContain("ask-until")
    expect(pending).toContain("It asks in its terminal too")
    expect(render(ask({ expiresAt: NOW + 3_600_000, canAllow: false, canDeny: false }))).not.toContain("ask-until")
    const answered = render(ask({ expiresAt: NOW - 60_000, answer: { allow: true, by: "jow", at: NOW - 70_000 } }))
    expect(answered).toContain("Allowed by you")
    expect(answered).not.toContain("Stopped waiting")
  })

  test("the code shows the working folder, replacements and content, and notes raise an alert", () => {
    const html = render(ask({ code: "ls", cwd: "/repo", replaced: "old line", content: "new line", notes: ["Always allow this tool"] }))
    expect(html).toContain(" ls · in /repo")
    expect(html).toContain("-old line")
    expect(html).toContain("+new line")
    expect(html).toContain('class="ask-note tone-alert">Always allow this tool</p>')
    expect(render(ask({ code: "pwd", content: "single" }))).toContain(" single")
  })
})
