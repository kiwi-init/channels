import "~/i18n/en/live"
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test"

import { ChannelGone } from "@kiwi/core/client/relay-errors.ts"
import * as channelOps from "@kiwi/channel/channel-ops.ts"
import * as kept from "@kiwi/channel/store.ts"
import type { RelayHas } from "@kiwi/secrets/secrets.ts"
import * as run from "~/live/run"

const real = { ops: { ...channelOps }, kept: { ...kept }, run: { ...run } }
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
mock.module("~/live/run", () => ({ ...real.run, owner: () => ({ ch: link }) }))
afterAll(() => {
  mock.module("@kiwi/channel/channel-ops.ts", () => real.ops)
  mock.module("@kiwi/channel/store.ts", () => real.kept)
  mock.module("~/live/run", () => real.run)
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

  test("a relay that is away, still has it, or can't be asked keeps the channel and its key", async () => {
    refusal = new Error("the connection broke off")
    has = "away"
    expect(await actions.closeChannel("c")).toBe("away")
    has = "yes"
    expect(await actions.closeChannel("c")).toBe("failed")
    has = new Error("the keys process ended")
    expect(await actions.closeChannel("c")).toBe("failed")
    expect(forgotten).toEqual([])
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
