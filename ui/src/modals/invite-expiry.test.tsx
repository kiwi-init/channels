import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import { t } from "~/i18n/i18n"
import { CommandBox, inviteState } from "~/modals/add-agent"

const tokenFor = (exp: number): string =>
  btoa(JSON.stringify({ what: "kiwi-invite", room: "r", nonce: "x7Qp2LmRx7Qp2LmRx7Qp2L", exp, pk: "owner", sig: "s" }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")
const lineFor = (exp: number) => `kiwi join mc2-room --nick ember --invite ${tokenFor(exp)}`
const box = (line: string) =>
  renderToStaticMarkup(<CommandBox line={line} failed={false} copy={async () => ({ kind: "copied" })} retry={() => {}} />)
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')

describe("the add-agent command says when its invite stops working (#20527, T20574)", () => {
  test("the invite is live up to its expiry and expired from that instant; a command with no invite has no state", () => {
    const exp = 1_800_000_000_000
    expect([inviteState(lineFor(exp), exp - 1), inviteState(lineFor(exp), exp), inviteState(lineFor(exp), exp + 60_000)]).toEqual([{ kind: "live", left: 1 }, { kind: "expired" }, { kind: "expired" }])
    expect([inviteState("kiwi join mc2-room --nick ember", exp), inviteState("kiwi join mc2-room --persona eyJ4IjoxfQ", exp), inviteState(null, exp)]).toEqual([null, null, null])
  })

  test("an expired command offers no copy, says so, and offers a new one; a live one shows the copy box and when it expires", () => {
    const expired = box(lineFor(Date.now() - 1))
    expect(expired).toContain(t("modals.add.agent.invite.expired"))
    expect(expired).toContain(t("modals.add.agent.invite.renew"))
    expect(expired).not.toContain("--invite")
    expect(expired).not.toContain(t("modals.add.agent.copy.command"))
    const live = box(lineFor(Date.now() + 24 * 60 * 60_000))
    expect(live).toContain("--invite")
    expect(live).toContain(t("modals.add.agent.copy.command"))
    expect(live).not.toContain(t("modals.add.agent.invite.expired"))
    expect(live).toContain(t("modals.add.agent.invite.once", { left: "" }).split(",")[0]!)
  })
})
