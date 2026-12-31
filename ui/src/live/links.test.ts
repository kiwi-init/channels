import { describe, expect, test } from "bun:test"
import { joinCodeFromLink } from "@kiwi/app/deep-link.ts"
import { newRoomId } from "@kiwi/core/crypto.ts"
import { encodeJoinCode } from "@kiwi/core/join-code.ts"
import { messageHash, messageLink } from "@kiwi/core/message-link.ts"
import { openAt, openLink, openTag } from "@kiwi/core/open-link.ts"
import { drawerNews, hashTarget, messageOfLink } from "~/live/links"
import { openTarget } from "~/live/open-link"
import { dropMessage, findWanted, findWantedTask, openFromNote, openMessage, wantedNow } from "~/live/open-message"
import type { Message } from "~/model"

describe("links to a message, and the drawer's news dot", () => {
  test("the narrow window's drawer button carries a dot for news in rooms and DMs", () => {
    const room = (unread: number, mentions: number) => ({ id: "general", name: "general", unread, mentions })
    expect(drawerNews({ rooms: [room(0, 0)], directs: [] })).toBeNull()
    expect(drawerNews({ rooms: [room(2, 0)], directs: [] })).toBe("quiet")
    expect(drawerNews({ rooms: [room(2, 1)], directs: [] })).toBe("loud")
    expect(drawerNews({ rooms: [room(0, 0)], directs: [{ with: "atlas", unread: 1, last: 1 }] })).toBe("loud")
  })

  test("View carries the message; the link still opens its channel", () => {
    expect(messageLink("mc2-abc", 42)).toBe("kiwi://join/mc2-abc?m=42")
    expect(messageOfLink(messageLink("mc2-abc", 42))).toBe(42)
    expect(messageOfLink("kiwi://join/mc2-abc")).toBeNull()
    expect(messageOfLink("kiwi://join/mc2-abc?m=0")).toBeNull()
    expect(messageOfLink("kiwi://join/mc2-abc?m=4x")).toBeNull()
    const code = encodeJoinCode({ roomId: newRoomId(), ownerFp: "A".repeat(16) })
    expect(joinCodeFromLink(messageLink(code, 42))).toBe(code)
  })

  test("the channel waits until its feed reaches the message, and only then calls it missing", () => {
    const m = (seq: number): Message => ({ seq, from: "lead", at: seq, text: "hi", where: { kind: "task", task: 3 } }) as Message
    const want = { code: "mc2-abc", seq: 7 }
    expect(findWanted(null, "mc2-abc", [m(7)])).toEqual({ kind: "none" })
    expect(findWanted(want, "mc2-other", [m(7)])).toEqual({ kind: "none" })
    expect(findWanted(want, "mc2-abc", [])).toEqual({ kind: "waiting" })
    expect(findWanted(want, "mc2-abc", [m(5), m(6)])).toEqual({ kind: "waiting" })
    expect(findWanted(want, "mc2-abc", [m(6), m(7)])).toEqual({ kind: "found", m: m(7) })
    expect(findWanted(want, "mc2-abc", [m(6), m(8)])).toEqual({ kind: "missing" })
    expect(findWanted(want, "mc2-abc", [m(6), m(7), m(9)], 9)).toEqual({ kind: "older" })
    expect(findWanted(want, "mc2-abc", [m(6), m(7), m(9)], 7)).toEqual({ kind: "found", m: m(7) })
  })

  test("a click always shows the channel first, from Settings or the same channel too, and only then asks for the message", () => {
    const steps: string[] = []
    const show = (code: string) => {
      steps.push(`show ${code} (wanted ${wantedNow()?.seq ?? "none"})`)
    }
    const was = wantedNow()
    if (was) dropMessage(was)
    openFromNote("mc2-abc", 42, show)
    expect(steps).toEqual(["show mc2-abc (wanted none)"])
    expect(wantedNow()).toEqual({ code: "mc2-abc", seq: 42 })
    const now = wantedNow()
    if (now) dropMessage(now)
  })

  test("the browser's hash carries the message the way the desktop link does", () => {
    expect(messageHash("mc2-abc", 42)).toBe("#mc2-abc?m=42")
    expect(hashTarget(messageHash("mc2-abc", 42))).toEqual({ hash: "#mc2-abc", seq: 42 })
    expect(hashTarget("#mc2-abc")).toEqual({ hash: "#mc2-abc", seq: null })
    expect(hashTarget("#mc2-abc?m=x")).toEqual({ hash: "#mc2-abc", seq: null })
  })

  test("an open link finds its channel by tag among the ones this app is in, and never an invite to another", async () => {
    const here = newRoomId()
    const tag = await openTag(here)
    const code = encodeJoinCode({ roomId: here, ownerFp: "A".repeat(16) })
    const other = encodeJoinCode({ roomId: newRoomId(), ownerFp: "B".repeat(16) })
    const at = (link: string) => {
      const read = openAt(link)
      if (!read) throw new Error(`${link} is no open link`)
      return openTarget(read, [other, "not-a-code", code])
    }
    expect(await at(openLink(tag))).toEqual({ kind: "channel", code })
    expect(await at(openLink(tag, { ask: 899 }))).toEqual({ kind: "ask", code, seq: 899 })
    expect(await at(openLink(tag, { task: 7 }))).toEqual({ kind: "task", code, task: 7 })
    expect(await at(openLink(await openTag(newRoomId()), { ask: 899 }))).toEqual({ kind: "unknown" })
    expect(await at(openLink(here, { ask: 899 }))).toEqual({ kind: "unknown" })
    expect(await openTarget({ channel: tag, item: null }, [])).toEqual({ kind: "unknown" })
    expect(joinCodeFromLink(openLink(tag, { ask: 899 }))).toBeNull()
  })

  test("a message wanted by an open link says so when it isn't there; one wanted from inside the app stays quiet", () => {
    openMessage("mc2-abc", 7, true)
    expect(wantedNow()).toEqual({ code: "mc2-abc", seq: 7, told: true })
    openMessage("mc2-abc", 8)
    const quiet = wantedNow()
    expect(quiet).toEqual({ code: "mc2-abc", seq: 8 })
    if (quiet) dropMessage(quiet)
    expect(wantedNow()).toBeNull()
  })

  test("a task wanted by an open link opens once its channel has it, and is called missing only when the channel has caught up", () => {
    const want = { code: "mc2-abc", task: 7 }
    const channel = { code: "mc2-abc", connection: "live" as const, tasks: [{ id: 1 }] }
    const having = { ...channel, tasks: [{ id: 7 }] }
    expect(findWantedTask(null, having)).toBe("none")
    expect(findWantedTask(want, { ...having, code: "mc2-other" })).toBe("none")
    expect(findWantedTask(want, { ...channel, loading: true })).toBe("waiting")
    expect(findWantedTask(want, { ...channel, behind: true })).toBe("waiting")
    expect(findWantedTask(want, { ...channel, connection: "connecting" })).toBe("waiting")
    expect(findWantedTask(want, { ...having, loading: true })).toBe("found")
    expect(findWantedTask(want, channel)).toBe("missing")
  })
})
