import { expect, test } from "bun:test"
import { inviteLine } from "@kiwi/core/join-line.ts"
import { startTokens } from "~/modals/add-agent"

const origin = "https://channels.kiwiinit.com"

test("Start one here hands the daemon the owner's single-use invite, or the personality token a line without one carries", () => {
  expect(startTokens(inviteLine(origin, "mc2-dev", { nick: "nova", invite: "eyJpbnZpdGUiOjF9" }))).toEqual({ invite: "eyJpbnZpdGUiOjF9" })
  expect(startTokens(inviteLine(origin, "mc2-dev", { nick: "nova", persona: "eyJwaW4iOnt9fQ" }))).toEqual({ persona: "eyJwaW4iOnt9fQ" })
  expect(startTokens(inviteLine(origin, "mc2-dev", { nick: "nova" }))).toEqual({})
})
