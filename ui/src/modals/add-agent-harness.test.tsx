import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import type { HarnessRow } from "@kiwi/core/harnesses.ts"
import { standInAgents, type AgentPort } from "~/agents/port"
import { t } from "~/i18n/i18n"
import { harnessChoices, harnessLoader } from "~/live/harness-rows"
import { AddAgent } from "~/modals/add-agent"
import type { App, Channel } from "~/model"
import { AppContext, type Ctx } from "~/nav"

const row = (harness: HarnessRow["harness"], path: string | null): HarnessRow => ({ harness, path, version: path ? "1.0.0" : null, wake: null, why: null })

const channel = { code: "mc2-x", asks: [], people: [], youOwn: true } as unknown as Channel

const port: AgentPort = {
  agentNew: async () => ({ ok: false, detail: "not in this test" }),
  agents: async () => [],
  agentStop: async () => ({ ok: true }),
  agentRestart: async () => ({ ok: true }),
  chooseFolder: async () => null,
} as unknown as AgentPort

const saved = Reflect.get(globalThis, "localStorage")

beforeAll(() => {
  Reflect.set(globalThis, "localStorage", { getItem: () => null, setItem: () => {} })
  standInAgents(port)
})

afterAll(() => {
  Reflect.set(globalThis, "localStorage", saved)
})

const shown = (harnesses: App["harnesses"]) =>
  plain(
    renderToStaticMarkup(
      <AppContext.Provider value={{ app: { harnesses, personas: [] }, go: () => {} } as unknown as Ctx}>
        <AddAgent channel={channel} onClose={() => {}} />
      </AppContext.Provider>
    )
  )

const plain = (html: string) => html.replaceAll("&#x27;", "'").replaceAll("&amp;", "&")

const options = (html: string) => {
  const select = /<select id="[^"]*-harness"[^>]*>([\s\S]*?)<\/select>/.exec(html)?.[1] ?? ""
  return [...select.matchAll(/<option(?: [^>]*)?>([^<]*)<\/option>/g)].map(([, label]) => label)
}

const none = t("modals.add.agent.harness.none")
const reading = t("modals.add.agent.harness.reading")

describe("Add an agent while the daemon starts late (T878)", () => {
  test("with the daemon held it reads the harnesses, never says none is installed; let go, the list fills", async () => {
    let held = true
    let harnesses: App["harnesses"] = []
    const loader = harnessLoader(
      () => (held ? Promise.reject(new Error("no daemon yet")) : Promise.resolve([row("claude", "/bin/claude"), row("codex", null)])),
      (rows) => {
        harnesses = harnessChoices(rows)
      },
      5,
      100
    )
    loader.load()
    await Bun.sleep(30)
    const waiting = shown(harnesses)
    expect(waiting).toContain(reading)
    expect(waiting).not.toContain(none)
    expect(options(waiting)).toEqual([reading])
    expect(waiting).toMatch(/<select id="[^"]*-harness" class="input" disabled="" aria-busy="true">/)
    held = false
    for (let i = 0; i < 100 && !harnesses.length; i++) await Bun.sleep(5)
    loader.stop()
    const filled = shown(harnesses)
    expect(options(filled)).toEqual(["Claude Code"])
    expect(filled).not.toContain(reading)
    expect(filled).not.toContain(none)
  })

  test("a daemon that answers with none Channels can start installed gets the none copy", () => {
    const html = shown(harnessChoices([row("claude", null), row("codex", null), row("cursor", "/bin/cursor")]))
    expect(html).toContain(none)
    expect(html).not.toContain(reading)
    expect(options(html)).toEqual([])
    expect(html).not.toContain('aria-busy="true"')
  })
})
