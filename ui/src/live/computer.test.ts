import { describe, expect, jest, mock, test } from "bun:test"

import type { HookRow, KnownHarness } from "@kiwi/core/harnesses.ts"
import type { KiwiBridge } from "@kiwi/secrets/secrets.ts"

const calls: string[] = []
type Status = Awaited<ReturnType<KiwiBridge["daemonStatus"]>>
const RUNNING: Status = { kind: "running", running: true, version: "2026.10.8", machinePk: "m", pairedPerson: null }
let daemon: Status = RUNNING
let refusals = 0
let line: "on" | "off" = "off"
let hooks: HookRow[] = [
  { harness: "claude", state: "installed", text: "" },
  { harness: "codex", state: "outdated", text: "" },
  { harness: "gemini", state: "absent", text: "" },
]

const fake = {
  daemonStatus: async () => {
    if (refusals-- > 0) throw new Error("the app didn't answer")
    return daemon
  },
  hooks: async () => hooks,
  setHooks: async (harness: KnownHarness, to: "on" | "off") => {
    calls.push(`${harness} ${to}`)
    hooks = hooks.map((h) => (h.harness === harness ? { ...h, state: to === "on" ? "installed" : "off" } : h))
    return hooks
  },
  contextLine: async () => line,
  setContextLine: async (to: "on" | "off") => (calls.push(`context line ${to}`), (line = to)),
  settingsOn: async (machinePk: string) =>
    machinePk === "studio"
      ? {
          ok: true as const,
          value: {
            hooks: [{ harness: "claude" as const, state: "outdated" as const, text: "" }],
            seats: [{ channel: "kiwi", agent: "builder", wake: "on" as const }],
          },
        }
      : { ok: false as const, detail: "laptop didn't answer: it's offline" },
  doctor: async () => [{ ok: false as const, what: "Codex's hooks are from an older kiwi", how: "Update them" }],
}
let bridged = false
mock.module("@kiwi/secrets/secrets.ts", () => ({ bridge: () => (bridged ? fake : null) }))
const { checkComputer, computerAsking, computerNow, computerSettings, loadComputer, loadKiwi, setContextLine, setHooks } = await import("~/live/computer")
const { SOON_MS } = await import("~/live/paced")

const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}
const soon = async () => {
  jest.advanceTimersByTime(SOON_MS)
  await settle()
}

describe("Settings > Agents shows this computer", () => {
  test("without the desktop bridge (web) there's no computer, and a check of it refuses", async () => {
    await loadComputer()
    expect(computerNow()).toBeNull()
    expect(() => checkComputer()).toThrow("this needs the Channels desktop app")
    bridged = true
  })

  test("a first load that's refused is tried again soon, and then shows the whole computer", async () => {
    jest.useFakeTimers()
    try {
      refusals = 2
      const asking = computerAsking()
      asking.load()
      await settle()
      expect(computerNow()).toBeNull()
      await soon()
      expect(computerNow()).toBeNull()
      await soon()
      expect(computerNow()?.kiwi).toEqual({ at: "running", version: "2026.10.8" })
      expect(computerNow()?.hooks.map((h) => h.harness)).toEqual(["claude", "codex"])
      asking.stop()
    } finally {
      jest.useRealTimers()
    }
  })

  test("kiwi's version, and the hooks of every harness that takes them", async () => {
    await loadComputer()
    expect(computerNow()).toEqual({
      kiwi: { at: "running", version: "2026.10.8" },
      hooks: [
        { harness: "claude", label: "Claude Code", state: "installed" },
        { harness: "codex", label: "Codex", state: "outdated" },
      ],
      contextLine: false,
    })
  })

  test("Update installs a harness's hooks and Remove takes them out", async () => {
    await setHooks("codex", true)
    await setHooks("claude", false)
    expect(calls).toEqual(["codex on", "claude off"])
    expect(computerNow()?.hooks.map((h) => h.state)).toEqual(["off", "installed"])
  })

  test("the 250k checkpoint ask stays off until it's turned on", async () => {
    await setContextLine(true)
    expect(calls.at(-1)).toBe("context line on")
    expect(computerNow()?.contextLine).toBe(true)
  })

  test("Check this computer hands back kiwi doctor's findings", async () => {
    expect(await checkComputer()).toEqual([{ ok: false, what: "Codex's hooks are from an older kiwi", how: "Update them" }])
  })

  test("a paired computer's settings read as lines, or say why it didn't answer", async () => {
    expect(await computerSettings("studio")).toEqual([
      ["Hooks", ["Claude Code out of date"]],
      ["Agents", ["builder in kiwi, wakes on a message"]],
    ])
    await expect(computerSettings("laptop")).rejects.toThrow("laptop didn't answer: it's offline")
  })

  test("with kiwi stopped, it says so", async () => {
    daemon = { kind: "stopped", running: false }
    expect(await loadComputer()).toBeNull()
    expect(computerNow()?.kiwi).toEqual({ at: "stopped" })
  })

  test("a slow kiwi is never shown as stopped: what was running stays, anything else is unknown, and it's asked again soon", async () => {
    daemon = { kind: "slow", running: true }
    expect(await loadComputer()).toBe(SOON_MS)
    expect(computerNow()?.kiwi).toEqual({ at: "unknown" })
    daemon = RUNNING
    expect(await loadKiwi()).toBeNull()
    expect(computerNow()?.kiwi).toEqual({ at: "running", version: "2026.10.8" })
    daemon = { kind: "slow", running: true }
    expect(await loadKiwi()).toBe(SOON_MS)
    expect(computerNow()?.kiwi).toEqual({ at: "running", version: "2026.10.8" })
  })

  test("a refused ask doesn't leave a stopped kiwi shown as running", async () => {
    daemon = RUNNING
    await loadKiwi()
    jest.useFakeTimers()
    try {
      daemon = { kind: "stopped", running: false }
      refusals = 2
      const asking = computerAsking()
      asking.load()
      await settle()
      await soon()
      expect(computerNow()?.kiwi).toEqual({ at: "running", version: "2026.10.8" })
      await soon()
      expect(computerNow()?.kiwi).toEqual({ at: "stopped" })
      asking.stop()
    } finally {
      jest.useRealTimers()
    }
  })

  test("an app from before contract 3.22.0 still says running or stopped", async () => {
    daemon = { running: false }
    expect(await loadKiwi()).toBeNull()
    expect(computerNow()?.kiwi).toEqual({ at: "stopped" })
    daemon = { running: true, version: "2026.10.8" }
    await loadKiwi()
    expect(computerNow()?.kiwi).toEqual({ at: "running", version: "2026.10.8" })
  })
})
