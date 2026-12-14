import { afterEach, describe, expect, test } from "bun:test"

import type { Account, Computer, Device, LaunchedAgent, ThisComputer } from "~/model"
import { flushHeld, heldNow, settleHeld, undoHeld } from "~/v2/held"
import { nearestStop } from "~/v2/settings-controls"
import {
  changeUndoable,
  DAY_MS,
  dueDevices,
  forgettingDevices,
  holdDeletePersonality,
  holdForgetComputer,
  holdForgetDevice,
  holdRemoveHooks,
  holdShownInline,
  holdUnlink,
  keptAgents,
  outdatedHooks,
  SETTINGS_CHANGE,
  settingsBadges,
  settingsHoldId,
} from "~/v2/settings-state"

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
  for (const h of heldNow()) undoHeld(h.id)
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
    expect(due.rows).toEqual(["air", "iphone", "build-box"])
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

describe("a settings change stays applied, and Undo puts it back", () => {
  test("Undo reverts the change once, and the entry goes", () => {
    let value = "dark"
    changeUndoable("Mode · Dark", () => {
      value = "system"
    })
    expect(heldNow().map((h) => [h.id, h.label])).toEqual([[SETTINGS_CHANGE, "Mode · Dark"]])
    expect(undoHeld(SETTINGS_CHANGE)?.label).toBe("Mode · Dark")
    expect(value).toBe("system")
    expect(heldNow()).toEqual([])
    expect(undoHeld(SETTINGS_CHANGE)).toBeNull()
  })

  test("a newer change replaces the older one, which stays applied", () => {
    const reverted: string[] = []
    changeUndoable("First", () => reverted.push("first"))
    changeUndoable("Second", () => reverted.push("second"))
    expect(heldNow().map((h) => h.label)).toEqual(["Second"])
    undoHeld(SETTINGS_CHANGE)
    expect(reverted).toEqual(["second"])
  })

  test("closing settings settles the change without reverting it", () => {
    const reverted: string[] = []
    changeUndoable("Font · Mono", () => reverted.push("font"))
    settleHeld(SETTINGS_CHANGE)
    expect(heldNow()).toEqual([])
    expect(reverted).toEqual([])
  })

  test("settingsHoldId prefixes ids consistently and tracks inline section ownership", () => {
    expect(settingsHoldId("unlink-github")).toBe("settings:unlink-github")
    expect(settingsHoldId("forget-device", "dev-1")).toBe("settings:forget-device:dev-1")
    expect(holdShownInline(settingsHoldId("unlink-github"), "account")).toBe(true)
    expect(holdShownInline(settingsHoldId("unlink-github"), "appearance")).toBe(false)
    expect(holdShownInline(settingsHoldId("forget-computer", "c1"), "computers")).toBe(true)
    expect(holdShownInline(settingsHoldId("hook-remove", "claude"), "agents")).toBe(true)
    expect(holdShownInline(settingsHoldId("personality-delete", "p1"), "agents")).toBe(false)
    expect(holdShownInline(SETTINGS_CHANGE, "appearance")).toBe(false)
  })
})

const agent = (name: string, code: string, from: string): LaunchedAgent => ({ name, code, pk: `pk-${name}`, from })

const recorder = () => {
  const calls: unknown[][] = []
  const actions = {
    forgetDevice: (...a: unknown[]) => calls.push(["forgetDevice", ...a]),
    forgetComputer: (...a: unknown[]) => calls.push(["forgetComputer", ...a]),
    unlinkGithub: () => calls.push(["unlinkGithub"]),
    deletePersonality: (...a: unknown[]) => calls.push(["deletePersonality", ...a]),
  }
  return { calls, actions }
}

describe("forgetting, removing and deleting wait 5 s behind Undo", () => {
  test("forgetting a device sends nothing while held, then forgets it with its runner", () => {
    const { calls, actions } = recorder()
    const air = device("air", 40)
    const runner = device("air-runner", 40, { as: "computer", app: "air" })
    const id = holdForgetDevice(actions, "Forgetting air", air, runner)
    expect(id).toBe(settingsHoldId("forget-device", "air"))
    expect(heldNow().map((h) => h.label)).toEqual(["Forgetting air"])
    expect(calls).toEqual([])
    settleHeld(id)
    expect(calls).toEqual([["forgetDevice", ["air-runner", "air"], undefined]])
  })

  test("Undo on a held device forget means it is never forgotten", () => {
    const { calls, actions } = recorder()
    const id = holdForgetDevice(actions, "Forgetting air", device("air", 40), null)
    expect(undoHeld(id)?.label).toBe("Forgetting air")
    flushHeld()
    expect(calls).toEqual([])
  })

  test("stop its agents forgets with nothing kept; keep them hands over each agent's channel, key and runner", () => {
    const { calls, actions } = recorder()
    const ran = [agent("scout", "kiwi", "air-runner"), agent("tern", "landing", "air")]
    settleHeld(holdForgetDevice(actions, "Forgetting air", device("air", 40), null))
    settleHeld(holdForgetDevice(actions, "Forgetting air", device("air", 40), null, ran))
    expect(calls).toEqual([
      ["forgetDevice", ["air"], undefined],
      [
        "forgetDevice",
        ["air"],
        [
          { code: "kiwi", pk: "pk-scout", from: "air-runner" },
          { code: "landing", pk: "pk-tern", from: "air" },
        ],
      ],
    ])
    expect(keptAgents(ran).every((k) => !("name" in k))).toBe(true)
  })

  test("forgetting a computer goes once the hold runs out, and Undo stops it", async () => {
    const { calls, actions } = recorder()
    const phone = { id: "iphone", label: "iPhone", os: "iphone" } as Computer
    undoHeld(holdForgetComputer(actions, "Forgetting iPhone", phone))
    const box = { id: "box", label: "Box", os: "linux" } as Computer
    holdForgetComputer(actions, "Forgetting Box", box)
    expect(calls).toEqual([])
    flushHeld()
    expect(calls).toEqual([["forgetComputer", "box"]])
  })

  test("unlinking GitHub waits, then unlinks once; Undo keeps the link", () => {
    const { calls, actions } = recorder()
    undoHeld(holdUnlink(actions, "Unlinking @jow"))
    expect(calls).toEqual([])
    settleHeld(holdUnlink(actions, "Unlinking @jow"))
    expect(calls).toEqual([["unlinkGithub"]])
  })

  test("removing hooks waits, and Undo leaves them installed", () => {
    const removed: string[] = []
    const id = holdRemoveHooks("claude", "Removing hooks", () => removed.push("claude"))
    expect(heldNow().map((h) => h.id)).toEqual([settingsHoldId("hook-remove", "claude")])
    undoHeld(id)
    flushHeld()
    expect(removed).toEqual([])
    settleHeld(holdRemoveHooks("codex", "Removing hooks", () => removed.push("codex")))
    expect(removed).toEqual(["codex"])
  })

  test("deleting two personalities in a row deletes both by id, so neither comes back", () => {
    const { calls, actions } = recorder()
    holdDeletePersonality(actions, "Deleted A", "a")
    holdDeletePersonality(actions, "Deleted B", "b")
    expect(heldNow().map((h) => h.label)).toEqual(["Deleted A", "Deleted B"])
    flushHeld()
    expect(calls).toEqual([
      ["deletePersonality", "a"],
      ["deletePersonality", "b"],
    ])
  })

  test("Undo on one personality delete keeps it and still deletes the other", () => {
    const { calls, actions } = recorder()
    const a = holdDeletePersonality(actions, "Deleted A", "a")
    holdDeletePersonality(actions, "Deleted B", "b")
    undoHeld(a)
    flushHeld()
    expect(calls).toEqual([["deletePersonality", "b"]])
  })
})

describe("a device whose Forget is held is not offered for renewal", () => {
  test("Renew all and the badge skip it, runner included", () => {
    const devices: Device[] = [device("air", 3), device("air-runner", 3, { as: "computer", app: "air" }), device("box", 2), device("mini", 1)]
    const held = [{ id: settingsHoldId("forget-device", "air"), label: "Forgetting air", until: NOW, ms: 5000 }]
    expect(forgettingDevices(held)).toEqual(new Set(["air"]))
    expect(dueDevices(devices, NOW, forgettingDevices(held))).toEqual({ rows: ["box", "mini"], ids: ["box", "mini"] })
    const account = { computers: [], devices } as unknown as Account
    expect(settingsBadges(account, null, NOW).computers).toBe(3)
    expect(settingsBadges(account, null, NOW, held).computers).toBe(2)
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
