import { describe, expect, test } from "bun:test"
import type { Where } from "~/model"
import { historyButton, historyCan, historyStep, navigate, startNav, withoutGone, type Go, type Nav } from "~/nav"
import { keepPlace, keepSpot, spotKey, whereOf } from "~/places"

const room = (id: string): Where => ({ kind: "room", room: id })
const general = room("general")

const run = (nav: Nav, ...goes: Go[]): Nav => goes.reduce(navigate, nav)
const at = (nav: Nav) => ({ channel: nav.channel, where: nav.where, tab: nav.tab })

describe("back and forward walk the places you were (T978)", () => {
  test("⌘[ returns to the room you left, at the spot you left it, and ⌘] goes forward again", () => {
    keepSpot(spotKey("a", general), { seq: 40, offset: -12 })
    const there = run(startNav("a"), { to: "where", where: room("design") })
    expect(there.back.map((p) => p.where)).toEqual([general])
    const back = navigate(there, { to: "history", step: "back" })
    expect(at(back)).toEqual({ channel: "a", where: general, tab: "chat" })
    expect(back.restore).toEqual({ seq: 40, offset: -12 })
    expect(back.visit).toBe(there.visit + 1)
    const forward = navigate(back, { to: "history", step: "forward" })
    expect(at(forward)).toEqual({ channel: "a", where: room("design"), tab: "chat" })
    expect(forward.ahead).toEqual([])
    expect(forward.back.map((p) => p.where)).toEqual([general])
  })

  test("a search jump inside the room you're in is a step too, so ⌘[ undoes it", () => {
    keepSpot(spotKey("a", room("design")), { seq: 7, offset: 3 })
    const jumped = run(startNav("a"), { to: "where", where: room("design") }, { to: "where", where: room("design"), jump: true })
    expect(jumped.back.map((p) => p.where)).toEqual([general, room("design")])
    const back = navigate(jumped, { to: "history", step: "back" })
    expect(at(back).where).toEqual(room("design"))
    expect(back.restore).toEqual({ seq: 7, offset: 3 })
  })

  test("opening the same room again without a jump adds nothing", () => {
    const nav = run(startNav("a"), { to: "where", where: general }, { to: "modal", modal: { kind: "channel" } }, { to: "where", where: general })
    expect(nav.back).toEqual([])
  })

  test("a message link into another channel is one step: ⌘[ goes straight back, not through that channel's last room", () => {
    keepPlace("b", { where: room("ops") })
    const nav = run(startNav("a"), { to: "channel", code: "b", jump: true }, { to: "where", where: room("alerts"), replace: true })
    expect(at(nav)).toEqual({ channel: "b", where: room("alerts"), tab: "chat" })
    expect(nav.back.map((p) => [p.channel, p.where])).toEqual([["a", general]])
  })

  test("a message link into another room of the same channel is one step too", () => {
    const nav = run(startNav("a"), { to: "channel", code: "a", jump: true }, { to: "where", where: room("alerts"), replace: true })
    expect(nav.back.map((p) => [p.channel, p.where])).toEqual([["a", general]])
  })

  test("going somewhere new drops the places ahead", () => {
    const back = run(startNav("a"), { to: "where", where: room("design") }, { to: "history", step: "back" })
    expect(back.ahead).toHaveLength(1)
    expect(navigate(back, { to: "tab", tab: "specs" }).ahead).toEqual([])
  })

  test("tabs are places, and nothing happens at either end", () => {
    const nav = run(startNav("a"), { to: "tab", tab: "github" })
    expect(nav.back.map((p) => p.at === "channel" && p.tab)).toEqual(["chat"])
    const start = startNav("a")
    expect(navigate(start, { to: "history", step: "back" })).toBe(start)
    expect(navigate(start, { to: "history", step: "forward" })).toBe(start)
  })

  test("going back to another channel closes that channel's panel", () => {
    const nav = run(startNav("a"), { to: "channel", code: "c" }, { to: "panel", panel: { kind: "task", task: 7 } }, { to: "history", step: "back" })
    expect(nav.channel).toBe("a")
    expect(nav.panel).toBeNull()
  })

  test("back and forward close an open modal and stay where you are", () => {
    const open = run(startNav("a"), { to: "where", where: room("design") }, { to: "modal", modal: { kind: "person", name: "maya" } })
    for (const step of ["back", "forward"] as const) {
      const closed = navigate(open, { to: "history", step })
      expect(closed.modal).toBeNull()
      expect(at(closed)).toEqual(at(open))
      expect(closed.back).toEqual(open.back)
    }
  })

  test("a modal closes when you go somewhere or open a work panel, and stays when the panel closes", () => {
    const open = navigate(startNav("a"), { to: "modal", modal: { kind: "channel" } })
    expect(navigate(open, { to: "panel", panel: { kind: "task", task: 7 } }).modal).toBeNull()
    expect(navigate(open, { to: "panel", panel: null }).modal).toEqual({ kind: "channel" })
    expect(navigate(open, { to: "where", where: room("design") }).modal).toBeNull()
    expect(navigate(open, { to: "channel", code: "b" }).modal).toBeNull()
    expect(navigate(open, { to: "settings" }).modal).toBeNull()
  })

  test("the history keeps the last 50 places", () => {
    const goes: Go[] = Array.from({ length: 60 }, (_, i) => ({ to: "where", where: room(`r${i}`) }))
    expect(run(startNav("a"), ...goes).back).toHaveLength(50)
  })

  test("only another navigation clears the spot ⌘[ brought back", () => {
    const back = run(startNav("a"), { to: "where", where: room("design") }, { to: "history", step: "back" })
    expect(back.restore).not.toBeUndefined()
    expect(navigate(back, { to: "panel", panel: null }).restore).toBeUndefined()
  })
})

describe("every place you can go to is a step back (T1848)", () => {
  const back: Go = { to: "history", step: "back" }
  const forward: Go = { to: "history", step: "forward" }

  test("The screen with no channel open is never a step back", () => {
    const inChannel = run(startNav(null), { to: "channel", code: "a" })
    expect(navigate(inChannel, back).channel).toBe("a")
    const viaEmpty = run(startNav("a"), { to: "home" }, { to: "channel", code: "b" }, back)
    expect(viaEmpty.channel).toBe("a")
    expect(navigate(viaEmpty, forward).channel).toBe("b")
  })

  test("Settings is a place, section by section, and closing it leaves it one step back", () => {
    const nav = run(startNav("a"), { to: "settings", section: "appearance" }, { to: "settings", section: "agents" }, { to: "back" })
    expect(nav.page).toBe("channel")
    const agents = navigate(nav, back)
    expect([agents.page, agents.section]).toEqual(["settings", "agents"])
    const appearance = navigate(agents, back)
    expect([appearance.page, appearance.section]).toEqual(["settings", "appearance"])
    const channel = navigate(appearance, back)
    expect([channel.page, channel.channel]).toEqual(["channel", "a"])
    expect(navigate(channel, forward).section).toBe("appearance")
  })

  test("opening Settings on the section it already shows adds nothing", () => {
    const nav = run(startNav("a"), { to: "settings" }, { to: "settings" })
    expect(nav.back).toHaveLength(1)
  })

  test("an open spec is a place: back from elsewhere returns to that spec, not the list", () => {
    const nav = run(startNav("a"), { to: "spec", ask: null }, { to: "spec", ask: 12, part: "inside" }, { to: "where", where: room("design") })
    const spec = navigate(nav, back)
    expect([spec.tab, spec.spec, spec.part]).toEqual(["specs", 12, "inside"])
    const list = navigate(spec, back)
    expect([list.tab, list.spec]).toEqual(["specs", undefined])
    expect(navigate(list, forward).spec).toBe(12)
  })

  test("another part of the same spec is the same place", () => {
    const nav = run(startNav("a"), { to: "spec", ask: 12 }, { to: "spec", ask: 12, part: "result" })
    expect(nav.back).toHaveLength(1)
  })

  test("a panel, a modal and a dialog are not places", () => {
    const nav = run(startNav("a"), { to: "panel", panel: { kind: "task", task: 7 } }, { to: "modal", modal: { kind: "invite" } }, { to: "modal", modal: null }, { to: "dialog", dialog: "join" })
    expect(nav.back).toEqual([])
  })
})

describe("every task link does what a board row does (T1849)", () => {
  test("a task link opens the task's panel, and the same link again closes it", () => {
    const open = navigate(startNav("a"), { to: "task", task: 7 })
    expect(open.panel).toEqual({ kind: "task", task: 7 })
    expect(navigate(open, { to: "task", task: 7 }).panel).toBeNull()
  })

  test("a link to another task swaps the panel instead of closing it", () => {
    const nav = run(startNav("a"), { to: "task", task: 7 }, { to: "task", task: 8 })
    expect(nav.panel).toEqual({ kind: "task", task: 8 })
  })

  test("opening closes a modal, as any work panel does; closing leaves the place alone", () => {
    const nav = run(startNav("a"), { to: "modal", modal: { kind: "invite" } }, { to: "task", task: 7 })
    expect(nav.modal).toBeNull()
    const closed = navigate(nav, { to: "task", task: 7 })
    expect([closed.channel, closed.tab, closed.back.length]).toEqual(["a", "chat", 0])
  })

  test("a command that opens a task (the palette, search) still only opens it", () => {
    const nav = run(startNav("a"), { to: "panel", panel: { kind: "task", task: 7 } }, { to: "panel", panel: { kind: "task", task: 7 } })
    expect(nav.panel).toEqual({ kind: "task", task: 7 })
  })
})

describe("a channel opens in the room you left, on its chat (T978, T1833)", () => {
  test("its room comes back", () => {
    keepPlace("d", { where: room("design") })
    expect(at(navigate(startNav(null), { to: "channel", code: "d" }))).toEqual({ channel: "d", where: room("design"), tab: "chat" })
  })

  test("the tab you left it on does not: a channel left on Specs opens on chat", () => {
    const away = run(startNav("d"), { to: "where", where: room("design") }, { to: "tab", tab: "specs" })
    keepPlace("d", { where: away.where })
    expect(at(navigate(navigate(away, { to: "channel", code: "e" }), { to: "channel", code: "d" }))).toEqual({ channel: "d", where: room("design"), tab: "chat" })
  })

  test("a channel with nothing kept opens #general on chat", () => {
    expect(at(navigate(startNav(null), { to: "channel", code: "never" }))).toEqual({ channel: "never", where: general, tab: "chat" })
  })

  test("the open channel asked again goes to its chat, as before", () => {
    const nav = run(startNav("a"), { to: "where", where: room("design") }, { to: "tab", tab: "specs" }, { to: "channel", code: "a" })
    expect(at(nav)).toEqual({ channel: "a", where: room("design"), tab: "chat" })
  })
})

describe("stored places are read strictly (T978)", () => {
  test("every kind of place reads back, and anything else is dropped", () => {
    expect(whereOf({ kind: "room", room: "design" })).toEqual(room("design"))
    expect(whereOf({ kind: "dm", with: "maya" })).toEqual({ kind: "dm", with: "maya" })
    expect(whereOf({ kind: "task", task: 12 })).toEqual({ kind: "task", task: 12 })
    expect(whereOf({ kind: "theirs", between: ["atlas", "win"] })).toEqual({ kind: "theirs", between: ["atlas", "win"] })
    expect(whereOf({ kind: "room", room: "" })).toBeNull()
    expect(whereOf({ kind: "task", task: 1.5 })).toBeNull()
    expect(whereOf({ kind: "theirs", between: ["atlas"] })).toBeNull()
    expect(whereOf("general")).toBeNull()
    expect(whereOf(null)).toBeNull()
  })
})

describe("⌘[ and ⌘] (Ctrl on Linux) are the keys (T978)", () => {
  const key = (k: Partial<KeyboardEvent>) => historyStep({ metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, key: "", code: "", ...k })
  test("with ⌘ or Ctrl, the brackets step back and forward", () => {
    expect(key({ metaKey: true, key: "[", code: "BracketLeft" })).toBe("back")
    expect(key({ ctrlKey: true, key: "]", code: "BracketRight" })).toBe("forward")
    expect(key({ metaKey: true, key: "ü", code: "BracketLeft" })).toBe("back")
  })
  test("bare brackets, Shift or Alt with them, and other keys do nothing", () => {
    expect(key({ key: "[", code: "BracketLeft" })).toBeNull()
    expect(key({ metaKey: true, shiftKey: true, key: "{", code: "BracketLeft" })).toBeNull()
    expect(key({ metaKey: true, altKey: true, key: "[", code: "BracketLeft" })).toBeNull()
    expect(key({ metaKey: true, key: "k", code: "KeyK" })).toBeNull()
  })
})

describe("the top bar's Back and Forward arrows are on exactly when their history step would move (#2372)", () => {
  const moves = (nav: Nav, step: "back" | "forward") => navigate(nav, { to: "history", step }) !== nav

  test("with nothing behind or ahead both are off, and each step would leave the nav as it is", () => {
    const start = startNav("a")
    expect(historyCan(start)).toEqual({ back: false, forward: false })
    expect(moves(start, "back")).toBe(false)
    expect(moves(start, "forward")).toBe(false)
  })

  test("after a step somewhere Back is on, and after Back, Forward is on too", () => {
    const there = run(startNav("a"), { to: "where", where: room("design") })
    expect(historyCan(there)).toEqual({ back: true, forward: false })
    expect(moves(there, "back")).toBe(true)
    const back = navigate(there, { to: "history", step: "back" })
    expect(historyCan(back)).toEqual({ back: false, forward: true })
    expect(moves(back, "forward")).toBe(true)
  })

  test("going somewhere new after Back turns Forward off again", () => {
    const back = run(startNav("a"), { to: "where", where: room("design") }, { to: "history", step: "back" })
    expect(historyCan(navigate(back, { to: "tab", tab: "specs" })).forward).toBe(false)
  })

  test("with a modal open both are on even with empty stacks, because each step first closes the modal", () => {
    const open = navigate(startNav("a"), { to: "modal", modal: { kind: "person", name: "maya" } })
    expect(open.back).toEqual([])
    expect(open.ahead).toEqual([])
    expect(historyCan(open)).toEqual({ back: true, forward: true })
    expect(moves(open, "back")).toBe(true)
    expect(moves(open, "forward")).toBe(true)
    expect(navigate(open, { to: "history", step: "back" }).modal).toBeNull()
    expect(navigate(open, { to: "history", step: "forward" }).modal).toBeNull()
  })
})

describe("Back and Forward skip a channel that is gone", () => {
  const listed = (...codes: string[]) => codes.map((code) => ({ code }))
  const among = (nav: Nav, step: "back" | "forward", ...codes: string[]) => navigate(nav, { to: "history", step, among: listed(...codes) })

  test("Back goes to the last place that is still there, and Forward doesn't lead to the gone one either", () => {
    const nav = run(startNav("a"), { to: "channel", code: "b" }, { to: "channel", code: "c" })
    const back = among(nav, "back", "a", "c")
    expect(at(back).channel).toBe("a")
    expect(at(among(back, "forward", "a", "c")).channel).toBe("c")
    const first = run(nav, { to: "history", step: "back" }, { to: "history", step: "back" })
    expect(at(among(first, "forward", "a", "c")).channel).toBe("c")
  })

  test("with only a gone channel behind, Back is off and the step changes nothing", () => {
    const nav = run(startNav("b"), { to: "channel", code: "a" })
    expect(historyCan(nav).back).toBe(true)
    expect(historyCan(withoutGone(nav, listed("a")))).toEqual({ back: false, forward: false })
    expect(at(among(nav, "back", "a"))).toEqual(at(nav))
  })

  test("the place before the gone channel isn't a step when it's where you already are", () => {
    const nav = run(startNav("a"), { to: "channel", code: "b" }, { to: "channel", code: "a" })
    expect(historyCan(withoutGone(nav, listed("a"))).back).toBe(false)
    const longer = run(startNav("c"), { to: "channel", code: "a" }, { to: "channel", code: "b" }, { to: "channel", code: "a" })
    expect(at(among(longer, "back", "a", "c")).channel).toBe("c")
  })

  test("places in Settings stay, and with every channel there the nav is the same one", () => {
    const nav = run(startNav("b"), { to: "settings" }, { to: "channel", code: "a" })
    expect(among(nav, "back", "a").page).toBe("settings")
    expect(withoutGone(nav, listed("a", "b"))).toBe(nav)
  })

  test("a jump inside one conversation stays a step of its own beside a gone channel", () => {
    const nav = run(startNav("b"), { to: "channel", code: "a" }, { to: "where", where: general, jump: true })
    expect(historyCan(withoutGone(nav, listed("a"))).back).toBe(true)
  })
})

describe("a mouse's back and forward buttons walk the same history", () => {
  test("button 3 steps back, button 4 forward, the rest do nothing", () => {
    expect(historyButton({ button: 3 })).toBe("back")
    expect(historyButton({ button: 4 })).toBe("forward")
    for (const button of [0, 1, 2]) expect(historyButton({ button })).toBeNull()
  })
})

describe("sheets, dialogs, and settings stay mutually exclusive (#3584)", () => {
  test("opening a dialog clears any open modal and exits settings", () => {
    const fromModal = run(startNav("a"), { to: "modal", modal: { kind: "channel" } }, { to: "dialog", dialog: "new-channel" })
    expect(fromModal.dialog).toBe("new-channel")
    expect(fromModal.modal).toBeNull()
    expect(fromModal.page).toBe("channel")

    const fromSettings = run(startNav("a"), { to: "settings" }, { to: "dialog", dialog: "join" })
    expect(fromSettings.dialog).toBe("join")
    expect(fromSettings.modal).toBeNull()
    expect(fromSettings.page).toBe("channel")
  })

  test("each invite link opened is told apart from the one before, the same link too", () => {
    const first = run(startNav("a"), { to: "invite", code: "abc" })
    const second = run(first, { to: "invite", code: "xyz" })
    const again = run(second, { to: "invite", code: "xyz" })
    expect(again.invite).toBe("xyz")
    expect(new Set([first.invited, second.invited, again.invited]).size).toBe(3)
    expect(run(again, { to: "dialog", dialog: null }, { to: "dialog", dialog: "join" }).invite).toBeUndefined()
  })

  test("opening an invite clears any open modal and exits settings", () => {
    const fromSettings = run(startNav("a"), { to: "settings" }, { to: "invite", code: "abc" })
    expect([fromSettings.page, fromSettings.dialog, fromSettings.invite, fromSettings.modal]).toEqual(["channel", "join", "abc", null])

    const fromModal = run(startNav("a"), { to: "modal", modal: { kind: "channel" } }, { to: "invite", code: "xyz" })
    expect([fromModal.page, fromModal.dialog, fromModal.invite, fromModal.modal]).toEqual(["channel", "join", "xyz", null])
  })

  test("opening a modal clears any open dialog and exits settings", () => {
    const fromDialog = run(startNav("a"), { to: "invite", code: "abc" }, { to: "modal", modal: { kind: "channel" } })
    expect(fromDialog.modal).toEqual({ kind: "channel" })
    expect(fromDialog.dialog).toBeNull()
    expect(fromDialog.invite).toBeUndefined()

    const fromSettings = run(startNav("a"), { to: "settings" }, { to: "modal", modal: { kind: "channel" } })
    expect(fromSettings.modal).toEqual({ kind: "channel" })
    expect(fromSettings.page).toBe("channel")
  })

  test("opening settings clears any open modal and dialog", () => {
    const nav = run(startNav("a"), { to: "invite", code: "abc" }, { to: "settings", section: "agents" })
    expect([nav.page, nav.section, nav.modal, nav.dialog, nav.invite]).toEqual(["settings", "agents", null, null, undefined])
  })

  test("opening bring-back from settings keeps settings open and returns to it on close", () => {
    const opened = run(startNav("a"), { to: "settings", section: "agents" }, { to: "dialog", dialog: "bring-back" })
    expect([opened.page, opened.section, opened.dialog, opened.modal]).toEqual(["settings", "agents", "bring-back", null])
    const closed = navigate(opened, { to: "dialog", dialog: null })
    expect([closed.page, closed.section, closed.dialog]).toEqual(["settings", "agents", null])
  })

  test("closing a dialog or modal does not disturb the rest of navigation", () => {
    const onSettings = run(startNav("a"), { to: "settings" }, { to: "dialog", dialog: null }, { to: "modal", modal: null })
    expect(onSettings.page).toBe("settings")
  })
})

describe("a room you leave", () => {
  test("lands you in the orchestrator's chat with the window over it still open, and back and forward skip the room", () => {
    const nav = run(
      startNav("a"),
      { to: "where", where: room("design") },
      { to: "where", where: room("plan") },
      { to: "modal", modal: { kind: "channel", tab: "rooms" } },
      { to: "left", channel: "a", where: room("plan") }
    )
    expect([nav.where, nav.modal]).toEqual([general, { kind: "channel", tab: "rooms" }])
    const moved = run(startNav("a"), { to: "where", where: room("plan") }, { to: "where", where: room("design") }, { to: "left", channel: "a", where: room("plan") })
    expect(moved.back.map((p) => p.where)).toEqual([general])
  })

  test("moves nobody who is somewhere else by then", () => {
    const elsewhere = run(startNav("a"), { to: "where", where: room("plan") }, { to: "where", where: room("design") })
    expect(at(navigate(elsewhere, { to: "left", channel: "a", where: room("plan") }))).toEqual(at(elsewhere))
    const other = run(startNav("b"), { to: "where", where: room("plan") })
    expect(at(navigate(other, { to: "left", channel: "a", where: room("plan") }))).toEqual(at(other))
  })
})
