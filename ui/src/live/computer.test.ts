import { describe, expect, jest, mock, test } from "bun:test"

import type { HookRow, KnownHarness } from "@kiwi/core/harnesses.ts"
import type { UpOutcome, UpPick, UpReport } from "@kiwi/core/up-outcome.ts"
import type { KiwiBridge } from "@kiwi/secrets/secrets.ts"

const calls: string[] = []
let presses = 0
let answer: "normal" | "none" | "no tmux" | "throws" = "normal"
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
  upPlan: async () =>
    presses
      ? [{ channel: "kiwi", handle: "atlas", folder: "/w", result: "running" as const, why: "its session is still running", before: true }]
      : [
          { channel: "kiwi", handle: "atlas", folder: "/w", result: "planned" as const, why: "kiwi up --seat atlas -c kiwi", before: true },
          { channel: "kiwi", handle: "sage", folder: "/w", result: "skipped" as const, why: "kiwi up doesn't restore codex seats yet", skip: "unsupported" as const, before: true },
          { channel: "kiwi", handle: "nova", folder: "/w", result: "skipped" as const, why: "its membership couldn't be checked: offline", skip: "unverified" as const, before: true },
          { channel: "kiwi", handle: "old", folder: "/w", result: "skipped" as const, why: "it wasn't running when this computer went down", skip: "idle" as const, before: false },
          { channel: "kiwi", handle: "win", folder: "/w", result: "running" as const, why: "its session is still running", before: true },
        ],
  bringBack: async () => {
    presses++
    if (answer === "none") return null
    if (answer === "throws") throw new Error("kiwi up exited 1")
    if (answer === "no tmux")
      return [
        { channel: "kiwi", handle: "atlas", folder: "/w", result: "printed" as const, why: "kiwi up --seat atlas -c kiwi" },
        { channel: "kiwi", handle: "nova", folder: "/w", result: "printed" as const, why: "kiwi up --seat nova -c kiwi" },
      ]
    return [
      {
        channel: "kiwi",
        handle: "atlas",
        folder: "/w",
        result: presses === 1 ? ("restored" as const) : ("running" as const),
        why: presses === 1 ? "it resumed its session" : "its session is still running",
      },
      { channel: "kiwi", handle: "sage", folder: "/w", result: "skipped" as const, why: "kiwi up doesn't restore codex seats yet: start it yourself in its folder" },
      { channel: "kiwi", handle: "nova", folder: "/w", result: "failed" as const, why: "Claude Code didn't start a session within 60s" },
    ]
  },
}
const picked: { channel: string; handle: string }[][] = []
let choices: { seats: { channel: string; handle: string; folder: string; result: "planned"; why: string }[]; tmux: boolean } | null = {
  seats: [{ channel: "kiwi", handle: "atlas", folder: "/w", result: "planned", why: "kiwi up --seat atlas -c kiwi" }],
  tmux: true,
}
let sentBack: ((picks: UpPick[]) => UpOutcome[]) | null = null
let reports: UpReport[] = []
const asked: string[][] = []
const launched: [UpPick, string][] = []
const picker = {
  upChoices: async () => choices,
  bringBackOnly: async (picks: UpPick[]): Promise<UpOutcome[]> => (
    picked.push(picks),
    sentBack ? sentBack(picks) : picks.map((p) => ({ ...p, folder: "/w", result: "restored" as const, why: "it resumed its session" }))
  ),
  upReports: async (ids: string[]) => (asked.push(ids), reports),
  setLauncher: async (seat: UpPick, words: string) => (launched.push([seat, words]), { ok: true as const, launcher: words, kind: "executable" as const }),
}
let bridged = false
let older = false
mock.module("@kiwi/secrets/secrets.ts", () => ({ bridge: () => (bridged ? (older ? fake : Object.assign(Object.create(fake), picker)) : null) }))
const {
  backChoices,
  bringPickedBack,
  canPickBack,
  backPrompt,
  bringAgentsBack,
  checkComputer,
  computerAsking,
  loadUpPlan,
  upPlanNow,
  computerNow,
  computerSettings,
  loadComputer,
  loadKiwi,
  setContextLine,
  setHooks,
  settleReports,
  setSeatLauncher,
  canSetLauncher,
} = await import("~/live/computer")
const { backCard } = await import("~/shell/back-card")
const { backRow } = await import("~/settings/back-row")
const { acts } = await import("~/settings/sheet")
const { dismissBack } = await import("~/shell/back-dismissed")
const { t } = await import("~/i18n/i18n")
const { SOON_MS } = await import("~/live/paced")

const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}
const soon = async () => {
  jest.advanceTimersByTime(SOON_MS)
  await settle()
}
const toasts: [string, string][] = []
const card = () =>
  backCard(
    { down: [{ channel: "kiwi", handle: "atlas", folder: "/w", result: "planned", why: "kiwi up --seat atlas -c kiwi", before: true }], apart: [] },
    bringAgentsBack,
    (text, tone) => void toasts.push([text, tone])
  )
const settingsRow = () => {
  const run = computerNow()?.run
  if (!run) throw new Error("no computer")
  return backRow(run, acts(), () => {})
}

describe("Settings > Agents shows this computer", () => {
  test("without the desktop bridge (web) there's no computer, so no Bring my agents back, and the call refuses", async () => {
    await loadComputer()
    expect(computerNow()).toBeNull()
    await expect(bringAgentsBack()).rejects.toThrow("this needs the Channels desktop app")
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
      back: null,
      pick: true,
      launcher: true,
      run: { at: "idle" },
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

  test("after a restart, Home's prompt counts the seats from before it that kiwi up would start, and lists unsupported and unverified ones apart", async () => {
    await loadUpPlan()
    const prompt = backPrompt(upPlanNow())
    expect(prompt?.down.map((s) => s.handle)).toEqual(["atlas"])
    expect(prompt?.apart.map((s) => [s.handle, s.skip])).toEqual([
      ["sage", "unsupported"],
      ["nova", "unverified"],
    ])
  })

  test("dismissing the agents-down card keeps what Settings needs to bring them back (#18120)", () => {
    const back = computerNow()?.back
    if (!back) throw new Error("no agents down")
    dismissBack(back.down)
    expect(computerNow()?.back?.down.map((s) => s.handle)).toEqual(["atlas"])
    expect(settingsRow()).toContain(t("settings.agents.back.run"))
  })

  test("Bring my agents back hands back each seat's outcome from kiwi up, and a second press finds the seat already running", async () => {
    const first = await bringAgentsBack()
    expect(first.at === "done" && first.outcomes.map((o) => [o.handle, o.result])).toEqual([
      ["atlas", "restored"],
      ["sage", "skipped"],
      ["nova", "failed"],
    ])
    const second = await bringAgentsBack()
    expect(second.at === "done" && second.outcomes[0]).toEqual({ channel: "kiwi", handle: "atlas", folder: "/w", result: "running", why: "its session is still running" })
    expect(presses).toBe(2)
    expect(backPrompt(upPlanNow())).toBeNull()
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

describe("the restart card's Bring them back says only what happened, and Settings shows the same run (#11413)", () => {
  test("a partial failure from the card names it, and Settings then shows each seat's reason without a second launch", async () => {
    answer = "normal"
    await card().onAct()
    const before = presses
    expect(toasts.at(-1)).toEqual(["1 back, 2 not: Settings > Agents shows why", "error"])
    const shown = settingsRow()
    expect(shown).toContain("1 back\\, 2 not back")
    expect(shown).toContain("nova · kiwi")
    expect(shown).toContain("start a session within 60s")
    expect(shown).toContain("restore codex seats yet")
    expect(presses).toBe(before)
  })

  test("when kiwi up gives no answer, the card says so, not that the agents are back", async () => {
    answer = "none"
    await card().onAct()
    expect(toasts.at(-1)).toEqual(["kiwi up didn't answer: run it in a terminal to see why", "error"])
    expect(computerNow()?.run).toEqual({ at: "no.answer" })
    expect(settingsRow()).toContain("kiwi up")
  })

  test("when kiwi up fails outright, the card says it didn't answer", async () => {
    answer = "throws"
    await card().onAct()
    expect(toasts.at(-1)).toEqual(["kiwi up didn't answer: run it in a terminal to see why", "error"])
    expect(computerNow()?.run).toEqual({ at: "no.answer" })
  })

  test("without tmux, printed commands count as not back, and Settings lists the lines to run", async () => {
    answer = "no tmux"
    await card().onAct()
    expect(toasts.at(-1)).toEqual(["0 back, 2 not: Settings > Agents shows why", "error"])
    expect(settingsRow()).toContain("`kiwi up --seat nova -c kiwi`")
  })

  test("only when every seat is back or already running does the card say they're back", async () => {
    answer = "normal"
    fake.bringBack = async () => (presses++, [{ channel: "kiwi", handle: "atlas", folder: "/w", result: "restored" as const, why: "it resumed its session" }])
    await card().onAct()
    expect(toasts.at(-1)).toEqual(["Your agents are back", "info"])
    expect(settingsRow()).toContain("1 back\\, 0 not back")
  })
})

describe("the Bring them back picker's calls (spec #18549)", () => {
  test("an app with the picker's calls offers it; an older app keeps the one button", async () => {
    expect(canPickBack()).toBe(true)
    await loadComputer()
    expect(computerNow()?.pick).toBe(true)
    older = true
    expect(canPickBack()).toBe(false)
    await loadComputer()
    expect(computerNow()?.pick).toBe(false)
    older = false
  })

  test("an empty selection sends nothing, and a selection sends exactly the checked seats", async () => {
    picked.length = 0
    const before = presses
    await bringPickedBack([])
    expect(picked).toEqual([])
    expect(presses).toBe(before)
    const run = await bringPickedBack([{ channel: "kiwi", handle: "atlas" }])
    expect(picked).toEqual([[{ channel: "kiwi", handle: "atlas" }]])
    expect(run).toEqual({ at: "done", outcomes: [{ channel: "kiwi", handle: "atlas", folder: "/w", result: "restored", why: "it resumed its session" }] })
    expect(presses).toBe(before)
  })

  test("a seat with no answer yet is followed by its report until it answers, and Settings shows the change; a settled seat is never asked about (#21470)", async () => {
    const waitingId = "b".repeat(16)
    const silentId = "c".repeat(16)
    sentBack = (picks) => [
      { channel: "kiwi", handle: "atlas", folder: "/w", result: "restored", why: "it resumed its session and answered" },
      ...picks.slice(1).map((p, i): UpOutcome => ({ ...p, folder: "/w", result: "waiting", why: "started, no answer yet", report: i ? silentId : waitingId })),
    ]
    asked.length = 0
    reports = [
      { report: waitingId, result: "waiting", why: "started, no answer yet" },
      { report: silentId, result: "waiting", why: "started, no answer yet" },
    ]
    const flush = async () => {
      for (let i = 0; i < 5; i++) {
        jest.advanceTimersByTime(0)
        await Promise.resolve()
      }
    }
    jest.useFakeTimers()
    try {
      const run = await bringPickedBack([
        { channel: "kiwi", handle: "atlas" },
        { channel: "kiwi", handle: "win" },
        { channel: "site", handle: "scout" },
      ])
      expect(run.at === "done" ? run.outcomes.map((o) => o.result) : run.at).toEqual(["restored", "waiting", "waiting"])
      expect(asked).toEqual([])
      jest.advanceTimersByTime(2_000)
      await flush()
      expect(asked).toEqual([[waitingId, silentId]])
      expect(computerNow()?.run).toEqual(run)
      reports = [
        { report: waitingId, result: "restored", why: "it resumed its session and answered" },
        { report: silentId, result: "waiting", why: "started, no answer yet" },
      ]
      jest.advanceTimersByTime(2_000)
      await flush()
      const later = computerNow()?.run
      expect(later?.at === "done" ? later.outcomes.map((o) => `${o.handle} ${o.result}`) : later).toEqual(["atlas restored", "win restored", "scout waiting"])
      const row = settingsRow()
      expect(row).toContain("win · kiwi")
      expect(row).toContain("Back: it resumed its session and answered")
      reports = [{ report: silentId, result: "failed", why: "started, but it is not answering: API Error: 401; to start it by hand: cd /w && claude --resume s1" }]
      jest.advanceTimersByTime(2_000)
      await flush()
      expect(asked.at(-1)).toEqual([silentId])
      const last = computerNow()?.run
      expect(last?.at === "done" ? last.outcomes.map((o) => o.result) : last).toEqual(["restored", "restored", "failed"])
      const calls = asked.length
      jest.advanceTimersByTime(10_000)
      await flush()
      expect(asked.length).toBe(calls)
    } finally {
      jest.useRealTimers()
      sentBack = null
    }
  })

  test("a seat that answers hours later still turns Back: following slows down, every 2 s, then 15 s, then a minute, and stops only when the report settles (#21470)", async () => {
    const id = "a1".repeat(8)
    sentBack = (picks) => picks.map((p): UpOutcome => ({ ...p, folder: "/w", result: "waiting", why: "started, no answer yet", report: id }))
    asked.length = 0
    reports = [{ report: id, result: "waiting", why: "started, no answer yet" }]
    const pass = async (ms: number, times: number) => {
      for (let n = 0; n < times; n++) {
        jest.advanceTimersByTime(ms)
        for (let i = 0; i < 5; i++) await Promise.resolve()
      }
    }
    jest.useFakeTimers()
    try {
      await bringPickedBack([{ channel: "kiwi", handle: "atlas" }])
      await pass(2_000, 30)
      expect(asked.length).toBe(30)
      await pass(2_000, 1)
      expect(asked.length).toBe(30)
      await pass(13_000, 1)
      expect(asked.length).toBe(31)
      await pass(15_000, 55)
      expect(asked.length).toBe(86)
      await pass(15_000, 1)
      expect(asked.length).toBe(86)
      await pass(45_000, 1)
      expect(asked.length).toBe(87)
      await pass(60_000, 179)
      expect(asked.length).toBe(266)
      const still = computerNow()?.run
      expect(still?.at === "done" ? still.outcomes[0]?.result : still).toBe("waiting")
      reports = [{ report: id, result: "restored", why: "it resumed its session and answered" }]
      await pass(60_000, 1)
      const back = computerNow()?.run
      expect(back?.at === "done" ? back.outcomes[0]?.result : back).toBe("restored")
      await pass(60_000, 5)
      expect(asked.length).toBe(267)
    } finally {
      jest.useRealTimers()
      sentBack = null
    }
  })

  test("a newer bring-back stops following the older one's reports", async () => {
    sentBack = (picks) => picks.map((p): UpOutcome => ({ ...p, folder: "/w", result: "waiting", why: "started, no answer yet", report: "d".repeat(16) }))
    asked.length = 0
    reports = [{ report: "d".repeat(16), result: "waiting", why: "started, no answer yet" }]
    jest.useFakeTimers()
    try {
      await bringPickedBack([{ channel: "kiwi", handle: "atlas" }])
      sentBack = null
      await bringPickedBack([{ channel: "kiwi", handle: "atlas" }])
      jest.advanceTimersByTime(6_000)
      for (let i = 0; i < 5; i++) await Promise.resolve()
      expect(asked).toEqual([])
    } finally {
      jest.useRealTimers()
      sentBack = null
    }
  })

  test("setting a launcher hands kiwi up exactly the seat and the words, and an older app can't (#21470)", async () => {
    launched.length = 0
    expect(canSetLauncher()).toBe(true)
    expect(await setSeatLauncher({ channel: "kiwi", handle: "quill" }, "claude-work")).toEqual({ ok: true, launcher: "claude-work", kind: "executable" })
    expect(launched).toEqual([[{ channel: "kiwi", handle: "quill" }, "claude-work"]])
    older = true
    expect(canSetLauncher()).toBe(false)
    older = false
  })

  test("a settled report brings its place and the variables it couldn't restore to the row", () => {
    const row: UpOutcome = { channel: "kiwi", handle: "win", folder: "/w", result: "waiting", why: "started, no answer yet", report: "9".repeat(16) }
    expect(settleReports([row], [{ report: "9".repeat(16), result: "restored", why: "it answered", place: "kiwi:3", vars: ["FOO"] }])[0]).toEqual({
      ...row,
      result: "restored",
      why: "it answered",
      place: "kiwi:3",
      vars: ["FOO"],
    })
  })

  test("a report only changes a waiting row with its own id", () => {
    const rows: UpOutcome[] = [
      { channel: "kiwi", handle: "atlas", folder: "/w", result: "restored", why: "ok", report: "e".repeat(16) },
      { channel: "kiwi", handle: "win", folder: "/w", result: "waiting", why: "started, no answer yet", report: "f".repeat(16) },
    ]
    const got = settleReports(rows, [
      { report: "e".repeat(16), result: "failed", why: "late" },
      { report: "a".repeat(16), result: "restored", why: "someone else's" },
    ])
    expect(got).toEqual(rows)
    expect(settleReports(rows, [{ report: "f".repeat(16), result: "restored", why: "answered" }])[1]).toEqual({ ...rows[1], result: "restored", why: "answered" })
  })

  test("a plan that doesn't answer is an error, not an empty list", async () => {
    expect((await backChoices()).seats.map((s) => s.handle)).toEqual(["atlas"])
    choices = null
    await expect(backChoices()).rejects.toThrow("kiwi up didn't say which agents this computer has")
  })
})
