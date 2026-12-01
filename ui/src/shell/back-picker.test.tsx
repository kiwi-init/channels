import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import type { UpOutcome } from "@kiwi/core/up-outcome.ts"
import { notAnsweringWhy } from "@kiwi/core/up-outcome.ts"
import type { BackRun } from "~/model"
import { byChannel, checkedSeats, listedSeats, named, PickerBody, picksOf, ResultBody, seatKey, type PickerLoad } from "~/shell/back-picker"

const SEATS: UpOutcome[] = [
  { channel: "kiwi", handle: "atlas", folder: "/w/kiwi", result: "planned", why: "kiwi up --seat atlas -c kiwi", before: true },
  { channel: "site", handle: "scout", folder: "/w/site", result: "planned", why: "kiwi up --seat scout -c site", before: true },
  { channel: "kiwi", handle: "win", folder: "/w/kiwi", result: "planned", why: "kiwi up --seat win -c kiwi", before: true },
  { channel: "kiwi", handle: "lead", folder: "/w/kiwi", result: "running", why: "its session is still running", before: true },
  { channel: "kiwi", handle: "sage", folder: "/w/kiwi", result: "skipped", why: "kiwi up doesn't restore codex seats yet", skip: "unsupported", before: true },
]

const body = (load: PickerLoad, off: ReadonlySet<string> = new Set()) => renderToStaticMarkup(<PickerBody load={load} off={off} onToggle={() => {}} onRetry={() => {}} onCopy={() => {}} />)

describe("Bring them back picker (spec #18549)", () => {
  test("groups seats by channel in the order the plan lists them", () => {
    expect(byChannel(SEATS).map(([channel, list]) => [channel, list.map((s) => s.handle)])).toEqual([
      ["kiwi", ["atlas", "win", "lead", "sage"]],
      ["site", ["scout"]],
    ])
  })

  test("every startable agent is checked by default, and only startable ones are", () => {
    expect(picksOf(checkedSeats(SEATS, new Set()))).toEqual([
      { channel: "kiwi", handle: "atlas" },
      { channel: "site", handle: "scout" },
      { channel: "kiwi", handle: "win" },
    ])
    const html = body({ at: "ready", choices: { seats: SEATS, tmux: true } })
    expect(html.match(/type="checkbox"/g)?.length).toBe(3)
    expect(html.match(/checked=""/g)?.length).toBe(3)
    expect(html).toContain("<legend>kiwi</legend>")
    expect(html).toContain("<legend>site</legend>")
    expect(html).toContain("Already running")
    expect(html).toContain("Can&#x27;t start from here")
  })

  test("unchecking an agent leaves it out of what starts", () => {
    const off = new Set([seatKey({ channel: "kiwi", handle: "win" })])
    expect(picksOf(checkedSeats(SEATS, off))).toEqual([
      { channel: "kiwi", handle: "atlas" },
      { channel: "site", handle: "scout" },
    ])
    expect(body({ at: "ready", choices: { seats: SEATS, tmux: true } }, off).match(/checked=""/g)?.length).toBe(2)
  })

  test("a plan that failed shows its error and a retry, never an empty list", () => {
    const html = body({ at: "failed", why: "kiwi up didn't say which agents this computer has" })
    expect(html).toContain('role="alert"')
    expect(html).toContain("Couldn&#x27;t read this computer&#x27;s agents: kiwi up didn&#x27;t say which agents this computer has")
    expect(html).toContain("Try again")
    expect(html).not.toContain("No agents to bring back")
    expect(html).not.toContain("checkbox")
  })

  test("without tmux it says so first, and shows a command to copy for each checked agent", () => {
    const off = new Set([seatKey({ channel: "site", handle: "scout" })])
    const html = body({ at: "ready", choices: { seats: SEATS, tmux: false } }, off)
    expect(html.indexOf("tmux isn&#x27;t installed")).toBeGreaterThan(-1)
    expect(html.indexOf("tmux isn&#x27;t installed")).toBeLessThan(html.indexOf("<fieldset"))
    expect([...html.matchAll(/<code>([^<]+)<\/code>/g)].map((m) => m[1])).toEqual(["kiwi up --seat atlas -c kiwi", "kiwi up --seat win -c kiwi"])
  })

  test("the list leaves out members who left or were removed, folds the rows that can't start under one line with each reason in words, and names every row by nickname, handle and channel (spec #21470)", () => {
    const seats: UpOutcome[] = [
      { channel: "kiwi", handle: "atlas", folder: "/w/kiwi", result: "planned", why: "kiwi up --seat atlas -c kiwi", nickname: "coder-one" },
      { channel: "kiwi", handle: "gone", folder: "/w/kiwi", result: "skipped", why: "it left the channel or was removed", skip: "left" },
      { channel: "kiwi", handle: "sage", folder: "/w/kiwi", result: "skipped", why: "kiwi up doesn't restore codex seats yet", skip: "unsupported", nickname: "reviewer" },
      { channel: "site", handle: "lead", folder: "/w/site", result: "running", why: "its session is still running", nickname: "lead" },
    ]
    expect(listedSeats(seats).map((s) => s.handle)).toEqual(["atlas", "sage", "lead"])
    const html = body({ at: "ready", choices: { seats, tmux: true } })
    expect(html).not.toContain("gone")
    expect(html).not.toContain("left the channel")
    expect(html).not.toContain('title="kiwi up doesn')
    const fold = html.slice(html.indexOf("<details"), html.indexOf("</details>"))
    expect(html.indexOf("<details")).toBeGreaterThan(html.indexOf("</fieldset>"))
    expect(fold).toContain("Can&#x27;t start from here (2)")
    expect(fold).toContain('reviewer<span class="back-seat-handle">@sage</span>')
    expect(fold).toContain("kiwi up doesn&#x27;t restore codex seats yet")
    expect(fold).toContain('<span class="back-seat-channel">kiwi</span>')
    expect(fold).toContain('<span class="back-seat-channel">site</span>')
    expect(fold).toContain("Already running")
    expect(fold).not.toContain("@lead")
    expect(fold).not.toContain("checkbox")
    expect(html.slice(0, html.indexOf("<details"))).toContain('coder-one<span class="back-seat-handle">@atlas</span>')
    expect(html.match(/<fieldset/g)?.length).toBe(1)
  })

  test("a list where every agent left says there are none, and one where none can start shows only the fold", () => {
    const gone: UpOutcome = { channel: "kiwi", handle: "gone", folder: "/w", result: "skipped", why: "it left the channel or was removed", skip: "left" }
    expect(body({ at: "ready", choices: { seats: [gone], tmux: true } })).toContain("No agents to bring back")
    const html = body({ at: "ready", choices: { seats: [gone, { ...gone, handle: "sage", skip: "unsupported", why: "it records no harness to start" }], tmux: true } })
    expect(html).not.toContain("<fieldset")
    expect(html).toContain("Can&#x27;t start from here (1)")
  })

  test("with tmux there are no commands to copy", () => {
    expect(body({ at: "ready", choices: { seats: SEATS, tmux: true } })).not.toContain("<code>")
  })
})

describe("Bring them back results (spec #21470)", () => {
  const sent = [
    { channel: "kiwi", handle: "atlas" },
    { channel: "kiwi", handle: "win" },
    { channel: "site", handle: "scout" },
  ]
  const seats = SEATS.map((s) => (s.handle === "atlas" ? { ...s, nickname: "coder-one" } : s))
  const results = (run: BackRun) => renderToStaticMarkup(<ResultBody run={run} sent={sent} seats={seats} onCopy={() => {}} />)
  const rowOf = (html: string, handle: string) => {
    const at = html.indexOf(`@${handle}`) >= 0 ? html.indexOf(`@${handle}`) : html.indexOf(`>${handle}<`)
    const start = html.lastIndexOf('<div class="back-seat is-result"', at)
    const next = html.indexOf('<div class="back-seat is-result"', at)
    return html.slice(start, next < 0 ? undefined : next)
  }

  test("while kiwi up runs, every sent agent shows as starting, and only those", () => {
    const html = results({ at: "working" })
    expect(html.match(/data-result="starting"/g)?.length).toBe(3)
    expect(html).toContain("Starting…")
    expect(html).not.toContain("@lead")
    expect(html).toContain('coder-one<span class="back-seat-handle">@atlas</span>')
  })

  test("each row says back, started with no answer yet, or not answering with its error line and the command to start it by hand", () => {
    const html = results({
      at: "done",
      outcomes: [
        { channel: "kiwi", handle: "atlas", folder: "/w/kiwi", result: "restored", why: "it resumed its session and answered" },
        { channel: "kiwi", handle: "win", folder: "/w/kiwi", result: "failed", why: notAnsweringWhy("API Error: 401 invalid x-api-key", "cd /w/kiwi && claude --resume s1") },
        { channel: "site", handle: "scout", folder: "/w/site", result: "waiting", why: "started, no answer yet", report: "b".repeat(16) },
      ],
    })
    const atlas = rowOf(html, "atlas")
    expect(atlas).toContain('data-result="restored"')
    expect(atlas).toContain(">Back<")
    expect(atlas).toContain("it resumed its session and answered")
    expect(atlas).toContain("coder-one")
    expect(atlas).toContain(">kiwi<")
    const win = rowOf(html, "win")
    expect(win).toContain('data-result="silent"')
    expect(win).toContain("Started, but it isn&#x27;t answering")
    expect(win).toContain("API Error: 401 invalid x-api-key")
    expect(win).not.toContain("to start it by hand:")
    expect(win).toContain("To start it by hand:")
    expect(win).toContain("<code>cd /w/kiwi &amp;&amp; claude --resume s1</code>")
    const scout = rowOf(html, "scout")
    expect(scout).toContain('data-result="waiting"')
    expect(scout).toContain("Started, no answer yet")
    expect(scout).toContain("this row changes when it answers")
    expect(scout).toContain(">site<")
    expect(html).not.toContain("Didn&#x27;t start")
  })

  test("a failure that isn't a silent agent says it didn't start, with kiwi up's reason", () => {
    const html = results({ at: "done", outcomes: [{ channel: "kiwi", handle: "win", folder: "/w/kiwi", result: "failed", why: "Claude Code didn't start a session within 60s" }] })
    expect(html).toContain("Didn&#x27;t start")
    expect(html).toContain("Claude Code didn&#x27;t start a session within 60s")
    expect(html).not.toContain("<code>")
  })

  test("no answer from kiwi up is an error, not an empty list; nothing to do says so", () => {
    expect(results({ at: "no.answer" })).toContain('role="alert"')
    expect(results({ at: "done", outcomes: [] })).toContain("Nothing to bring back here")
  })

  test("result rows take the nickname from the list, since kiwi up's result carries none", () => {
    expect(named([{ channel: "kiwi", handle: "atlas", folder: "/w", result: "restored", why: "" }], seats)[0]?.nickname).toBe("coder-one")
    expect(named([{ channel: "site", handle: "scout", folder: "/w", result: "restored", why: "" }], seats)[0]?.nickname).toBeUndefined()
  })
})
