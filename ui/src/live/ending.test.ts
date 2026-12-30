import "~/i18n/en/live"
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test"

import { ChannelGone } from "@kiwi/core/client/relay-errors.ts"
import * as channelOps from "@kiwi/channel/channel-ops.ts"
import * as kept from "@kiwi/channel/store.ts"
import type { RelayHas } from "@kiwi/secrets/secrets.ts"
import { t } from "~/i18n/i18n"
import * as toasts from "~/kit/toasts"
import * as run from "~/live/run"

const real = { ops: { ...channelOps }, kept: { ...kept }, run: { ...run }, toasts: { ...toasts } }
const said: string[] = []
let refusal: Error | null = null
let has: RelayHas | Error = "yes"
let own = true
let forgotten: string[] = []

const link = {
  close: async () => {
    if (refusal) throw refusal
  },
  leave: async () => {
    if (refusal) throw refusal
  },
}
mock.module("@kiwi/channel/channel-ops.ts", () => ({
  ...real.ops,
  linkOf: () => link,
  ops: () => ({
    relayHas: async () => {
      if (has instanceof Error) throw has
      return has
    },
  }),
}))
mock.module("@kiwi/channel/store.ts", () => ({
  ...real.kept,
  canSetAside: () => true,
  forgetChannel: async (code: string) => void forgotten.push(code),
  keptWhenLost: (_: string, why: string) => own && why === "removed",
  loadMember: () => ({ code: "c", identity: { name: "me", pk: "me" }, access: { roomId: "r", ownerPk: own ? "me" : "ada" } }),
  loadPending: () => null,
}))
mock.module("~/kit/toasts", () => ({ ...real.toasts, announce: (text: string) => void said.push(text) }))
mock.module("~/live/run", () => ({ ...real.run, owner: () => ({ ch: link }) }))
afterAll(() => {
  mock.module("@kiwi/channel/channel-ops.ts", () => real.ops)
  mock.module("@kiwi/channel/store.ts", () => real.kept)
  mock.module("~/live/run", () => real.run)
  mock.module("~/kit/toasts", () => real.toasts)
})

const { makeActions } = await import("~/live/actions")
const actions = makeActions()

beforeEach(() => {
  refusal = null
  has = "yes"
  own = true
  forgotten = []
})

describe("deleting a channel is done only when the relay has said so", () => {
  test("the relay's yes takes it off this computer", async () => {
    expect(await actions.closeChannel("c")).toBe("done")
    expect(forgotten).toEqual(["c"])
  })

  test("an answer that got lost counts once the relay says it no longer has the channel", async () => {
    refusal = new Error("the connection broke off")
    has = "no"
    expect(await actions.closeChannel("c")).toBe("done")
    expect(forgotten).toEqual(["c"])
  })

  test("a relay that is away or still has it keeps the channel and its key", async () => {
    refusal = new Error("the connection broke off")
    has = "away"
    expect(await actions.closeChannel("c")).toBe("away")
    has = "yes"
    expect(await actions.closeChannel("c")).toBe("failed")
    expect(forgotten).toEqual([])
  })

  test("when the app can't settle it, it says so instead of calling the delete failed", async () => {
    refusal = new Error("the connection broke off")
    has = new Error("the store couldn't be saved")
    expect(await actions.closeChannel("c")).toBe("failed")
    expect(said.at(-1)).toBe(t("live.actions.delete.unsure"))
    expect(forgotten).toEqual([])
    own = false
    expect(await actions.leaveChannel("c")).toBe("failed")
    expect(said.at(-1)).toContain(t("live.actions.leave.failed"))
  })

  test("a server that calls the owner removed keeps the owner's channel, and a member's goes", async () => {
    refusal = new ChannelGone("removed")
    has = "away"
    expect(await actions.closeChannel("c")).toBe("away")
    expect(forgotten).toEqual([])
    own = false
    expect(await actions.leaveChannel("c")).toBe("done")
    expect(forgotten).toEqual(["c"])
  })
})
