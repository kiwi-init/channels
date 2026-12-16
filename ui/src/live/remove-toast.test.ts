import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"

import { KeyNotRenewed, NotRemoved, RelayError, StillListed } from "@kiwi/core/client.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"
import { t } from "~/i18n/i18n"
import { onAnnounce } from "~/kit/toasts"
import { makeActions } from "~/live/actions"
import { publish } from "~/live/store"

const roster: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human" },
  { name: "tidy-ibis", pk: "pk-ibis", owner: false, at: 0, active: true, kind: "agent" },
]

function opened(remove: () => Promise<void>): void {
  const run = {
    code: "c1",
    me: "jow",
    isOwner: true,
    state: fold([], roster),
    roster,
    ch: { remove },
    send: () => Promise.resolve(),
    refreshRoster: () => Promise.resolve(),
  }
  publish({ code: "c1", channel: { code: "c1" } as never, run: run as never })
}

async function toastOf(remove: () => Promise<void>): Promise<{ text: string; tone: string }> {
  opened(remove)
  const said = new Promise<{ text: string; tone: string }>((resolve) => {
    const stop = onAnnounce((text, tone) => {
      stop()
      resolve({ text, tone })
    })
  })
  makeActions().removeMember("c1", "tidy-ibis")
  return said
}

let logged: ReturnType<typeof spyOn<Console, "error">>

beforeEach(() => {
  logged = spyOn(console, "error").mockImplementation(() => {})
})

afterEach(() => {
  logged.mockRestore()
  publish(null)
})

const RAW = /undefined is not an object|NotRemoved|KeyNotRenewed|StillListed|TypeError|ECONNRESET|relay's answer/

describe("removing a member: every toast is words a person can act on, never a raw exception (#21948)", () => {
  test("the owner's crash, a type error from below, shows the plain next step, not its text", async () => {
    const said = await toastOf(() => Promise.reject(new TypeError("undefined is not an object (evaluating 'm of members')")))
    expect(said.tone).toBe("error")
    expect(said.text).toStartWith(t("live.actions.remove.member.failed", { name: "tidy-ibis" }))
    expect(said.text).not.toMatch(RAW)
    expect(logged).toHaveBeenCalledWith(t("live.actions.remove.member.failed", { name: "tidy-ibis" }), expect.any(TypeError))
  })

  test("a remove that stopped before the relay dropped them says nothing was changed", async () => {
    const said = await toastOf(() => Promise.reject(new NotRemoved({ message: "tidy-ibis wasn't removed: the relay's answer came back empty. Nothing was changed" })))
    expect(said.tone).toBe("error")
    expect(said.text).toContain("nothing was changed")
    expect(said.text).not.toMatch(RAW)
  })

  test("logged as removed while the relay still lists them asks for the remove again", async () => {
    const said = await toastOf(() => Promise.reject(new StillListed({ message: "tidy-ibis is logged as removed, but the relay still lists their key" })))
    expect(said.text).toContain("Remove it again")
    expect(said.text).not.toMatch(RAW)
  })

  test("removed with the key not renewed yet: it says they're gone and the key renews by itself", async () => {
    const said = await toastOf(() => Promise.reject(new KeyNotRenewed({ message: "removed tidy-ibis, but the channel's key isn't renewed yet" })))
    expect(said.text).toBe(t("live.manage.removed.key.later", { name: "tidy-ibis" }))
    expect(said.text).not.toMatch(RAW)
  })

  test("a relay refusal is named by kind, and a clean remove says Removed", async () => {
    const refused = await toastOf(() => Promise.reject(new RelayError(403, "only the owner may remove members", "Forbidden")))
    expect(refused.text).not.toMatch(RAW)
    expect(refused.text).toContain(t("kit.failed.denied"))
    const done = await toastOf(() => Promise.resolve())
    expect(done).toEqual({ text: t("live.manage.removed", { name: "tidy-ibis" }), tone: "info" })
  })
})
