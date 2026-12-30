import { beforeEach, describe, expect, test } from "bun:test"

import { BLANK_ROOM, makeRoom, NEW_ROOM, newRoomName, newRooms, unsavedNewRoom, unsavedRooms } from "~/v2/room-drafts"
import { drafts, forgetKeptWords } from "~/v2/kept-words"
import { catchUpOn, roomField } from "~/v2/unsaved-sections"

const draft = { typed: "launch plan", only: true, picked: ["maya"] }

beforeEach(() => forgetKeptWords())

describe("a new room's form keeps what was typed", () => {
  test("it goes once the room is made", async () => {
    newRooms.keep("kiwi", NEW_ROOM, draft)
    const made = makeRoom("kiwi", draft, async () => "launch-plan")
    expect(newRooms.get("kiwi", NEW_ROOM)?.saving).toBeDefined()
    expect(await made).toBe("launch-plan")
    expect(newRooms.get("kiwi", NEW_ROOM)).toBeUndefined()
  })

  test("a room that couldn't be made leaves the form as it was", async () => {
    newRooms.keep("kiwi", NEW_ROOM, draft)
    await expect(makeRoom("kiwi", draft, () => Promise.reject(new Error("offline")))).rejects.toThrow("offline")
    expect(newRooms.get("kiwi", NEW_ROOM)).toEqual(draft)
  })

  test("words forgotten while it was being made don't come back", async () => {
    newRooms.keep("kiwi", NEW_ROOM, draft)
    const failed = makeRoom("kiwi", draft, async () => {
      forgetKeptWords("kiwi")
      throw new Error("offline")
    })
    await expect(failed).rejects.toThrow("offline")
    expect(newRooms.get("kiwi", NEW_ROOM)).toBeUndefined()
  })
})

describe("what counts as not saved", () => {
  test("a name or picked people, but not an empty form", () => {
    expect(unsavedNewRoom(undefined)).toBe(false)
    expect(unsavedNewRoom({ ...BLANK_ROOM, typed: " # " })).toBe(false)
    expect(unsavedNewRoom({ ...BLANK_ROOM, typed: "ux" })).toBe(true)
    expect(unsavedNewRoom({ ...BLANK_ROOM, only: true, picked: ["maya"] })).toBe(true)
  })

  test("a room with another name typed for it, not one that already has that name", () => {
    const kept = new Map([
      [roomField("design"), { text: "ux", base: "design" }],
      [roomField("general"), { text: "general", base: "main" }],
    ])
    expect(
      unsavedRooms(kept, [
        { id: "design", name: "design" },
        { id: "general", name: "general" },
      ])
    ).toEqual(["design"])
  })
})

describe("a typed name that somebody else saved", () => {
  const room = (name: string) => [{ id: "design", name, unread: 0, mentions: 0 }]
  const waits = (name: string) => unsavedRooms(drafts.in("kiwi"), room(name))

  beforeEach(() => drafts.keep("kiwi", roomField("design"), { text: "ux", base: "design" }))

  test("doesn't come back when the room is renamed again (#3723)", () => {
    catchUpOn({ code: "kiwi", rooms: room("ux") })
    expect(waits("ux")).toEqual([])
    catchUpOn({ code: "kiwi", rooms: room("art") })
    expect(waits("art")).toEqual([])
  })

  test("still waits after a rename to something else, or while the channel is loading or behind", () => {
    catchUpOn({ code: "kiwi", rooms: room("art") })
    expect(waits("art")).toEqual(["design"])
    catchUpOn({ code: "kiwi", rooms: room("ux"), loading: true })
    catchUpOn({ code: "kiwi", rooms: room("ux"), behind: true })
    expect(waits("art")).toEqual(["design"])
  })
})

test("a name reads as a room's name", () => {
  expect(newRoomName("  #Launch  Plan ")).toBe("launch-plan")
})
