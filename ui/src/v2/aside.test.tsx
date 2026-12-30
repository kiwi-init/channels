import "~/i18n/en/modals"
import "~/i18n/en/shell-later"
import "~/i18n/en/v2"
import { describe, expect, test } from "bun:test"
import type { ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { t } from "~/i18n/i18n"
import { End } from "~/modals/channel-settings"
import type { App, AsideChannel, Channel, GoneChannel } from "~/model"
import { ActContext, AppContext, type Act, type Ctx } from "~/nav"
import { Gone } from "~/start/gone"
import { AsideList, UnmadeList } from "~/v2/aside-list"

const account = { relay: "https://relay.example.com" } as App["account"]
const draw = (node: ReactNode, aside?: AsideChannel[]): string =>
  renderToStaticMarkup(
    <AppContext.Provider value={{ app: { account, channels: [], actions: {}, ...(aside ? { aside } : {}) }, nav: {}, go: () => {}, toast: () => {} } as unknown as Ctx}>
      <ActContext.Provider value={{ actions: {}, go: () => {}, toast: () => {} } as unknown as Act}>{node}</ActContext.Provider>
    </AppContext.Provider>
  ).replaceAll("&#x27;", "'")

const channel = (connection: Channel["connection"], youOwn = true) => ({ code: "c", title: "away", youOwn, connection }) as unknown as Channel
const end = (c: Channel, v2 = true, aside: AsideChannel[] | undefined = []) => draw(<End channel={c} open {...(v2 ? { aside: true } : {})} onClose={() => {}} onEnded={() => {}} />, aside)

describe("deleting or leaving a channel whose relay can't be reached", () => {
  test("offers to set it aside, and says which relay is missing and where the key stays", () => {
    for (const own of [true, false]) {
      const html = end(channel("reconnecting", own))
      expect(html).toContain(t("modals.channel.settings.away.aside"))
      expect(html).toContain("relay.example.com")
      expect(html).toContain("its key stays in this app")
      expect(html).not.toContain(t("modals.channel.settings.delete.type", { title: "away" }))
    }
  })

  test("a live channel is deleted or left as before", () => {
    expect(end(channel("live"))).toContain(t("modals.channel.settings.delete.type", { title: "away" }))
    expect(end(channel("live", false))).toContain(t("modals.channel.settings.leave.sub"))
  })

  test("the classic look and an app that can't set aside don't offer it", () => {
    expect(end(channel("reconnecting"), false)).not.toContain(t("modals.channel.settings.away.aside"))
    expect(draw(<End channel={channel("reconnecting")} open aside onClose={() => {}} onEnded={() => {}} />)).not.toContain(t("modals.channel.settings.away.aside"))
  })
})

describe("an owner's channel the relay no longer has", () => {
  const lost: GoneChannel = { code: "c", title: "away", why: "closed", lost: true }

  test("isn't called deleted: its key is still here and it can be set aside", () => {
    const html = draw(<Gone gone={lost} aside />, [])
    expect(html).toContain(t("start.gone.lost", { name: "away" }))
    expect(html).toContain(t("start.gone.lost.aside"))
    expect(html).not.toContain(t("start.gone.nothing.left"))
  })

  test("the classic look says the same without the button", () => {
    const html = draw(<Gone gone={lost} />, [])
    expect(html).toContain(t("start.gone.lost.sub", { relay: "relay.example.com" }))
    expect(html).not.toContain(t("start.gone.lost.aside"))
  })

  test("one that was deleted still says so", () => {
    expect(draw(<Gone gone={{ code: "c", title: "away", why: "closed" }} aside />, [])).toContain(t("start.gone.deleted", { name: "away" }))
  })
})

test("a channel whose creation never reached its relay is listed with its reason and a button that names it", () => {
  const html = draw(<UnmadeList unmade={[{ code: "a", title: "plans", relay: "https://relay.example.com", here: true }]} />)
  expect(html).toContain(t("v2.unmade.why", { relay: "relay.example.com" }))
  expect(html).toContain(t("v2.unmade.delete.named", { name: "plans" }))
  const elsewhere = draw(<UnmadeList unmade={[{ code: "a", title: "plans", relay: "https://notes.example.org", here: false }]} />)
  expect(elsewhere).toContain(t("v2.unmade.elsewhere", { relay: "notes.example.org" }))
  expect(draw(<UnmadeList unmade={[]} />)).toBe("")
})

test("one whose relay hasn't answered offers to try again and never to delete its key", () => {
  const html = draw(<UnmadeList unmade={[{ code: "a", title: "plans", relay: "https://relay.example.com", here: true, unanswered: true }]} />)
  expect(html).toContain(t("v2.unmade.waiting", { relay: "relay.example.com" }))
  expect(html).toContain(t("v2.unmade.again.named", { name: "plans" }))
  expect(html).not.toContain(t("v2.unmade.delete"))
  const elsewhere = draw(<UnmadeList unmade={[{ code: "a", title: "plans", relay: "https://notes.example.org", here: false, unanswered: true }]} />)
  expect(elsewhere).toContain(t("v2.unmade.waiting.elsewhere", { relay: "notes.example.org" }))
  expect(elsewhere).not.toContain("<button")
})

describe("the channels set aside", () => {
  test("come back with one click on the relay they belong to; one of another relay says which", () => {
    const html = draw(
      <AsideList
        aside={[
          { code: "a", title: "away", relay: "https://relay.example.com", here: true },
          { code: "b", title: "notes", relay: "https://notes.example.org", here: false },
        ]}
      />
    )
    expect(html).toContain(t("v2.aside.back.named", { name: "away" }))
    expect(html).not.toContain(t("v2.aside.back.named", { name: "notes" }))
    expect(html).toContain(t("v2.aside.elsewhere", { relay: "notes.example.org" }))
  })

  test("an address that can't be read is never shown as it is", () => {
    const html = draw(<AsideList aside={[{ code: "a", title: "away", relay: "https://me:secret@ not a host", here: false }]} />)
    expect(html).toContain(t("live.relay.unreadable"))
    expect(html).not.toContain("secret")
  })

  test("nothing set aside shows nothing", () => {
    expect(draw(<AsideList aside={[]} />)).toBe("")
  })
})
