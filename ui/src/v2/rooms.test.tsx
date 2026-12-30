import "~/i18n/en/modals"
import "~/i18n/en/v2"
import { beforeEach, describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import { t } from "~/i18n/i18n"
import type { Channel, Person } from "~/model"
import { ActContext, AppContext, type Act, type Ctx } from "~/nav"
import { forgetKeptWords } from "~/v2/kept-words"
import { changeMembers, memberSaves, membersLanded } from "~/v2/room-drafts"
import { RoomsPage } from "~/v2/rooms"

const person = (name: string, more: Partial<Person> = {}): Person => ({ name, kind: "human", owner: false, you: false, presence: "online", lastSeen: 1, joined: 1, messages: 0, ...more })
const channel = (members: string[], more: Partial<Channel> = {}): Channel => ({
  code: "c",
  title: "c",
  youOwn: true,
  you: "jow",
  repos: [],
  rooms: [{ id: "plan", name: "plan", unread: 0, mentions: 0, members }],
  directs: [],
  theirs: [],
  people: [person("jow", { you: true, owner: true }), person("maya"), person("lena")],
  nicknames: new Map(),
  messages: [],
  tasks: [],
  taskGroups: [],
  asks: [],
  connection: "live",
  ...more,
})

const drawn = (c: Channel): string =>
  renderToStaticMarkup(
    <AppContext.Provider value={{ app: { actions: {} }, nav: {}, go: () => {} } as unknown as Ctx}>
      <ActContext.Provider value={{ actions: {}, go: () => {}, toast: () => {} } as unknown as Act}>
        <RoomsPage channel={c} />
      </ActContext.Provider>
    </AppContext.Provider>
  ).replaceAll("&#x27;", "'")

const change = (html: string): string => new RegExp(`<button[^>]*aria-label="${t("modals.channel.settings.room.change.members")} #plan"[^>]*>`).exec(html)?.[0] ?? ""
const locked = (html: string): boolean => {
  expect(change(html)).not.toBe("")
  return change(html).includes("disabled")
}

beforeEach(() => forgetKeptWords())

describe("a change of who's in that is on its way", () => {
  test("keeps the room locked until the list shows it, also once it was sent", async () => {
    const sent = Promise.withResolvers<boolean>()
    const saving = changeMembers("c", "plan", ["lena"], () => sent.promise)
    expect(locked(drawn(channel(["jow", "maya"])))).toBe(true)
    sent.resolve(true)
    expect(await saving).toBe(true)
    expect(locked(drawn(channel(["jow", "maya"])))).toBe(true)
    expect(locked(drawn(channel(["jow", "lena"])))).toBe(false)
  })

  test("a second one is not sent meanwhile", async () => {
    let calls = 0
    const send = () => {
      calls += 1
      return Promise.resolve(true)
    }
    expect(await changeMembers("c", "plan", ["lena"], send)).toBe(true)
    expect(await changeMembers("c", "plan", ["maya", "lena"], send)).toBe(false)
    expect(calls).toBe(1)
  })

  test("one that failed leaves the room free", async () => {
    expect(await changeMembers("c", "plan", ["lena"], async () => false)).toBe(false)
    expect(locked(drawn(channel(["jow", "maya"])))).toBe(false)
  })

  test("another room stays free, and so does one nobody changed", async () => {
    await changeMembers("c", "other", ["lena"], async () => true)
    expect(locked(drawn(channel(["jow", "maya"])))).toBe(false)
  })

  test("forgetting the channel forgets it", async () => {
    const saving = changeMembers("c", "plan", ["lena"], async () => {
      forgetKeptWords("c")
      return true
    })
    await saving
    expect(memberSaves.get("c", "plan")).toBeUndefined()
  })
})

test("a change has landed when the list has the same names, in any order", () => {
  expect(membersLanded({ picked: ["maya", "lena"], sent: true }, ["lena", "maya"])).toBe(true)
  expect(membersLanded({ picked: ["maya", "lena"], sent: true }, ["lena"])).toBe(false)
  expect(membersLanded({ picked: ["lena"] }, ["lena"])).toBe(false)
})
