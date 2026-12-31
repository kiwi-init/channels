import { describe, expect, test } from "bun:test"

import { channelMenu } from "~/shell/channel-menu"

function menu(row: { own?: boolean; muted?: boolean; news?: boolean }) {
  const went: string[] = []
  const shown = channelMenu(
    { x: 60, y: 120 },
    {
      title: "#a",
      muted: row.muted ?? false,
      setMute: (on) => void went.push(on ? "mute" : "unmute"),
      read: row.news ? () => void went.push("read") : null,
      settings: () => void went.push("settings"),
      own: row.own,
      invite: () => void went.push("invite"),
      end: () => void went.push("end"),
    }
  )
  for (const item of shown.groups.flat()) item.run()
  return { labels: shown.groups.map((g) => g.map((i) => i.label)), went, label: shown.label }
}

describe("the menu of a channel in the sidebar (T1845, T3486)", () => {
  test("a channel you own offers Invite people, and Delete last behind its own separator", () => {
    const { labels, went, label } = menu({ own: true })
    expect(label).toBe("#a")
    expect(labels).toEqual([["Mute channel"], ["Channel settings", "Invite people"], ["Delete channel…"]])
    expect(went).toEqual(["mute", "settings", "invite", "end"])
  })

  test("a channel you are a member of offers Leave, and no Invite", () => {
    expect(menu({ own: false }).labels).toEqual([["Mute channel"], ["Channel settings"], ["Leave this channel…"]])
  })

  test("a channel that hasn't loaded since this was stored offers neither", () => {
    expect(menu({}).labels).toEqual([["Mute channel"], ["Channel settings"]])
  })

  test("a muted channel offers to unmute it", () => {
    const { labels, went } = menu({ muted: true })
    expect(labels[0]).toEqual(["Unmute channel"])
    expect(went[0]).toBe("unmute")
  })

  test("a channel with news offers Mark as read first (T3487)", () => {
    const { labels, went } = menu({ news: true })
    expect(labels[0]).toEqual(["Mark as read", "Mute channel"])
    expect(went[0]).toBe("read")
  })
})
