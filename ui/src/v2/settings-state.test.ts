import { afterEach, describe, expect, test } from "bun:test"

import type { Account, Device, ThisComputer } from "~/model"
import { nearestStop } from "~/v2/settings-controls"
import { clearSettingsUndo, DAY_MS, dueDevices, holdShownInline, outdatedHooks, recordUndo, settingsBadges, settingsHoldId, settingsUndoNow, undoSettings } from "~/v2/settings-state"

const NOW = 1_700_000_000_000

const device = (id: string, daysLeft: number, extra: Partial<Device> = {}): Device => ({
  id,
  label: id,
  as: "desktop",
  os: "macOS",
  until: NOW + daysLeft * DAY_MS,
  thisOne: false,
  ...extra,
})

afterEach(() => {
  clearSettingsUndo()
})

describe("settings attention badges and batch helpers", () => {
  test("counts expiring and expired top-level device rows and collects their paired runner ids", () => {
    const devices: Device[] = [
      device("studio", 80, { thisOne: true }),
      device("air", 11),
      device("air-runner", 11, { as: "computer", app: "air" }),
      device("iphone", 9, { as: "phone", os: "iOS" }),
      device("build-box", -2, { as: "computer", os: "Linux" }),
    ]
    const due = dueDevices(devices, NOW)
    expect(due.rows).toBe(3)
    expect(due.ids).toEqual(["air", "air-runner", "iphone", "build-box"])
  })

  test("finds outdated and partial hooks only", () => {
    const hooks: ThisComputer["hooks"] = [
      { harness: "claude", label: "Claude Code", state: "installed" },
      { harness: "codex", label: "Codex", state: "outdated" },
      { harness: "cursor", label: "Cursor", state: "partial" },
      { harness: "opencode", label: "OpenCode", state: "missing" },
    ]
    expect(outdatedHooks(hooks).map((h) => h.harness)).toEqual(["codex", "cursor"])
  })

  test("computes live section badges for computers, agents and about", () => {
    const account = {
      name: "jow",
      version: "1.0.0",
      desktop: true,
      computers: [],
      devices: [device("a", 5), device("b", 40)],
      update: { version: "1.1.0", state: "available" },
    } as unknown as Account
    const computer: ThisComputer = {
      kiwi: { running: true },
      hooks: [
        { harness: "claude", label: "Claude Code", state: "installed" },
        { harness: "codex", label: "Codex", state: "outdated" },
      ],
      contextLine: false,
      back: null,
      pick: false,
      launcher: false,
      run: { at: "idle" },
    }
    expect(settingsBadges(account, computer, NOW)).toEqual({ computers: 1, agents: 1, about: 1 })
  })
})

describe("settings undo store", () => {
  test("records a reversible change, undoes it once, and clears", () => {
    let value = "dark"
    recordUndo(
      "Mode · Dark",
      () => {
        value = "system"
      },
      5000,
      NOW
    )
    expect(settingsUndoNow()?.label).toBe("Mode · Dark")
    const undone = undoSettings()
    expect(undone?.label).toBe("Mode · Dark")
    expect(value).toBe("system")
    expect(settingsUndoNow()).toBeNull()
    expect(undoSettings()).toBeNull()
  })

  test("replacing an undo entry drops the previous timer", async () => {
    let calls = 0
    recordUndo(
      "First",
      () => {
        calls += 1
      },
      15,
      NOW
    )
    recordUndo(
      "Second",
      () => {
        calls += 10
      },
      5000,
      NOW
    )
    await new Promise((r) => setTimeout(r, 30))
    expect(settingsUndoNow()?.label).toBe("Second")
    undoSettings()
    expect(calls).toBe(10)
  })

  test("settingsHoldId prefixes ids consistently and tracks inline section ownership", () => {
    expect(settingsHoldId("unlink-github")).toBe("settings:unlink-github")
    expect(settingsHoldId("forget-device", "dev-1")).toBe("settings:forget-device:dev-1")
    expect(holdShownInline(settingsHoldId("unlink-github"), "account")).toBe(true)
    expect(holdShownInline(settingsHoldId("unlink-github"), "appearance")).toBe(false)
    expect(holdShownInline(settingsHoldId("forget-computer", "c1"), "computers")).toBe(true)
    expect(holdShownInline(settingsHoldId("hook-remove", "claude"), "agents")).toBe(true)
    expect(holdShownInline(settingsHoldId("personality-delete", "p1"), "agents")).toBe(false)
  })
})

describe("text size slider snapping", () => {
  test("snaps pointer coordinates to the nearest stop and clamps at both ends", () => {
    const rect = { left: 100, width: 200 }
    expect(nearestStop(50, rect, 5)).toBe(0)
    expect(nearestStop(100, rect, 5)).toBe(0)
    expect(nearestStop(150, rect, 5)).toBe(1)
    expect(nearestStop(200, rect, 5)).toBe(2)
    expect(nearestStop(250, rect, 5)).toBe(3)
    expect(nearestStop(300, rect, 5)).toBe(4)
    expect(nearestStop(400, rect, 5)).toBe(4)
  })
})
