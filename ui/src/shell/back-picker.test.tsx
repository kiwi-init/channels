import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import type { UpOutcome } from "@kiwi/core/up-outcome.ts"
import { notAnsweringWhy, placedWhy } from "@kiwi/core/up-outcome.ts"
import type { BackRun } from "~/model"
import {
  byChannel,
  canStartAny,
  checkedSeats,
  launcherSays,
  listedSeats,
  named,
  PickerBody,
  picksOf,
  ResultBody,
  seatKey,
  stoppedOff,
  type LauncherCtl,
  type LauncherSaid,
  type PickerLoad,
} from "~/shell/back-picker"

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

  test("an agent that stopped after this computer started is listed to start, unchecked, with when and why it stopped (#2782)", () => {
    const stopped: UpOutcome = {
      channel: "kiwi",
      handle: "hedgehog",
      folder: "/w/kiwi",
      result: "planned",
      why: "kiwi up --seat hedgehog -c kiwi",
      before: false,
      stopped: "it stopped at 14:05, after this computer started: its session's process ended",
    }
    const seats = [...SEATS, stopped]
    const off = new Set(stoppedOff(seats))
    expect([...off]).toEqual([seatKey(stopped)])
    expect(picksOf(checkedSeats(seats, off)).some((p) => p.handle === "hedgehog")).toBe(false)
    const html = body({ at: "ready", choices: { seats, tmux: true } }, off)
    expect(html.match(/type="checkbox"/g)?.length).toBe(4)
    expect(html.match(/checked=""/g)?.length).toBe(3)
    expect(html).toContain("it stopped at 14:05, after this computer started: its session&#x27;s process ended")
    expect(picksOf(checkedSeats(seats, new Set())).some((p) => p.handle === "hedgehog")).toBe(true)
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
    expect(fold).toContain("Can&#x27;t start from here (1)")
    expect(fold).toContain('reviewer<span class="back-seat-handle">@sage</span>')
    expect(fold).toContain("kiwi up doesn&#x27;t restore codex seats yet")
    expect(fold).toContain('<span class="back-seat-channel">kiwi</span>')
    expect(fold).not.toContain("checkbox")
    const running = html.slice(html.lastIndexOf("<details"), html.lastIndexOf("</details>"))
    expect(running).toContain("Already running (1)")
    expect(running).toContain('<span class="back-seat-channel">site</span>')
    expect(running).not.toContain("still running")
    expect(html.slice(0, html.indexOf("<details"))).toContain('coder-one<span class="back-seat-handle">@atlas</span>')
    expect(html.match(/<fieldset/g)?.length).toBe(1)
  })

  test("only seats that can't be restored or weren't running fold under Can't start; running ones fold apart, and a closed channel's seats go like members who left (T22415)", () => {
    const seats: UpOutcome[] = [
      { channel: "kiwi", handle: "atlas", folder: "/w/kiwi", result: "running", why: "its session is still running", before: true },
      { channel: "kiwi", handle: "dune", folder: "/w/kiwi", result: "running", why: "its session is still running", before: true },
      {
        channel: "kiwi",
        handle: "moss",
        folder: "/w/kiwi",
        result: "skipped",
        why: "it wasn't running when this computer went down; to bring it back: kiwi up --seat moss -c kiwi",
        skip: "idle",
        before: false,
      },
      { channel: "kiwi", handle: "sage", folder: "/w/kiwi", result: "skipped", why: "kiwi up doesn't restore codex seats yet", skip: "unsupported", before: true },
      { channel: "old", handle: "fern", folder: "/w/old", result: "skipped", why: "the owner closed its channel", skip: "left", before: true },
    ]
    const html = body({ at: "ready", choices: { seats, tmux: true } })
    const folds = html.split("<details").slice(1)
    expect(folds).toHaveLength(2)
    const [still = "", running = ""] = folds
    expect(still).toContain("Can&#x27;t start from here (2)")
    expect([...still.matchAll(/back-seat-name">([^<]+)/g)].map((m) => m[1])).toEqual(["moss", "sage"])
    expect(running).toContain("Already running (2)")
    expect([...running.matchAll(/back-seat-name">([^<]+)/g)].map((m) => m[1])).toEqual(["atlas", "dune"])
    expect(html).not.toContain("fern")
    expect(html).not.toContain("closed")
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

describe("Bring agents back: Claude agents only, in plain words (spec #22464)", () => {
  const claude: UpOutcome = { channel: "kiwi", handle: "atlas", folder: "/w/kiwi", result: "planned", why: "kiwi up --seat atlas -c kiwi", nickname: "builder" }
  const tool = (handle: string, harness: string, channel: string): UpOutcome => ({
    channel,
    handle,
    folder: `/w/${channel}/${handle}`,
    result: "skipped",
    why: `kiwi up doesn't restore ${harness} seats yet: start it yourself in its folder`,
    skip: "tool",
  })
  const others = [tool("sol", "codex", "kiwi"), tool("puff", "agy", "site"), tool("moon", "kimi", "site")]
  const plain: UpOutcome = { channel: "site", handle: "dune", folder: "/w/site", result: "skipped", why: "it was joined from a plain terminal, not an agent's session", skip: "unsupported" }

  test("Claude seats keep their rows; Codex, agy and Kimi seats are one line that opens to their names, channels and folders", () => {
    const html = body({ at: "ready", choices: { seats: [claude, ...others, plain], tmux: true } })
    expect(html.match(/type="checkbox"/g)?.length).toBe(1)
    expect(html).toContain('builder<span class="back-seat-handle">@atlas</span>')
    const folds = html.split("<details").slice(1)
    const line = folds.filter((f) => f.includes("on other tools"))
    expect(line).toHaveLength(1)
    expect(line[0]).toContain("3 agents on other tools: start these yourself")
    expect([...line[0]!.matchAll(/back-seat-name">([^<]+)/g)].map((m) => m[1])).toEqual(["sol", "puff", "moon"])
    expect([...line[0]!.matchAll(/back-seat-path">([^<]+)/g)].map((m) => m[1])).toEqual(["/w/kiwi/sol", "/w/site/puff", "/w/site/moon"])
    expect([...line[0]!.matchAll(/back-seat-channel">([^<]+)/g)].map((m) => m[1])).toEqual(["kiwi", "site", "site"])
    expect(line[0]).not.toContain("doesn&#x27;t restore")
    const still = folds.find((f) => f.includes("Can&#x27;t start from here"))
    expect(still).toContain("Can&#x27;t start from here (1)")
    expect(still).toContain('back-seat-name">dune<')
    expect(still).not.toMatch(/sol|puff|moon/)
    expect(html).not.toContain("Nothing here can start")
  })

  test("one agent on another tool reads in the singular", () => {
    expect(body({ at: "ready", choices: { seats: [claude, others[0]!], tmux: true } })).toContain("1 agent on another tool: start it yourself")
  })

  test("with nothing startable and nothing to set up, the list says so in one line", () => {
    const html = body({ at: "ready", choices: { seats: [...others, plain], tmux: true } })
    expect(html).toContain("Nothing here can start from this computer")
    expect(html).not.toContain("<fieldset")
    const withLauncher = renderToStaticMarkup(
      <PickerBody
        load={{ at: "ready", choices: { seats: [...others, { ...plain, handle: "quill", skip: "launch", launch: "needs-launcher", vars: ["ANTHROPIC_AUTH_TOKEN"] }], tmux: true } }}
        off={new Set()}
        onToggle={() => {}}
        onRetry={() => {}}
        onCopy={() => {}}
        launcher={{ said: new Map(), onSave: () => {} }}
      />
    )
    expect(withLauncher).not.toContain("Nothing here can start")
  })

  test("the Start button shows only when something can start or be set up", () => {
    const needs: UpOutcome = { ...plain, handle: "quill", skip: "launch", launch: "needs-launcher", vars: ["ANTHROPIC_AUTH_TOKEN"] }
    expect(canStartAny([...others, plain], true)).toBe(false)
    expect(canStartAny([...others, needs], true)).toBe(true)
    expect(canStartAny([...others, needs], false)).toBe(false)
    expect(canStartAny([claude, ...others], false)).toBe(true)
    expect(canStartAny([{ ...claude, skip: "left" }], true)).toBe(false)
  })
})

describe("Bring them back launcher and place (spec #21470)", () => {
  const quill: UpOutcome = {
    channel: "kiwi",
    handle: "quill",
    folder: "/w/kiwi",
    result: "skipped",
    why: "its launcher set ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, which kiwi up can't restore: set the command you start it with (kiwi up --set-launcher)",
    skip: "launch",
    launch: "needs-launcher",
    vars: ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"],
    nickname: "writer",
  }
  const odd: UpOutcome = { ...quill, handle: "odd", nickname: "odd", launch: "not-replayable", why: "it was started with --foo, which kiwi up doesn't replay: start it yourself in its folder" }
  const fresh: UpOutcome = { channel: "kiwi", handle: "atlas", folder: "/w/kiwi", result: "planned", why: "kiwi up --seat atlas -c kiwi", launch: "unrecorded" }
  const kept: UpOutcome = { channel: "kiwi", handle: "win", folder: "/w/kiwi", result: "planned", why: "kiwi up --seat win -c kiwi", launch: "replayable" }
  const seats = [fresh, kept, quill, odd]
  const ctl = (said: [string, LauncherSaid][] = []): LauncherCtl => ({ said: new Map(said), onSave: () => {} })
  const render = (launcher: LauncherCtl | null) =>
    renderToStaticMarkup(<PickerBody load={{ at: "ready", choices: { seats, tmux: true } }} off={new Set()} onToggle={() => {}} onRetry={() => {}} onCopy={() => {}} launcher={launcher} />)

  test("a seat whose launcher set variables kiwi up can't restore is asked for its command in the open, not folded away; one that can't be replayed stays in the fold", () => {
    const html = render(ctl())
    const needs = html.slice(html.indexOf('<section class="back-needs"'), html.indexOf("</section>"))
    expect(needs).toContain("Needs the command you start it with (1)")
    expect(needs).toContain("writer")
    expect(needs).toContain("writer starts through its own command. Type it once (for example claude-glm).")
    expect(needs).not.toMatch(/ANTHROPIC|_TOKEN|_URL/)
    expect(needs).toContain('aria-label="The command you start writer with"')
    expect(needs).toContain('type="submit"')
    const fold = html.slice(html.indexOf("<details"), html.indexOf("</details>"))
    expect(fold).toContain("Can&#x27;t start from here (1)")
    expect(fold).toContain("doesn&#x27;t replay")
    expect(fold).not.toContain("writer")
  })

  test("a seat with no launch record says so on its row and offers a launcher; a replayable one shows nothing extra", () => {
    const html = render(ctl())
    const atlas = html.slice(html.indexOf("@atlas") >= 0 ? html.indexOf("@atlas") : html.indexOf(">atlas<"), html.indexOf(">win<"))
    expect(atlas).toContain("Its launch wasn&#x27;t recorded: it starts as plain claude.")
    expect(atlas).toContain("Set launcher")
    const win = html.slice(html.indexOf(">win<"), html.indexOf('<section class="back-needs"'))
    expect(win).not.toContain("Set launcher")
  })

  test("an app that can't set a launcher keeps every row that can't start in the fold, with no form", () => {
    const html = render(null)
    expect(html).not.toContain("back-needs")
    expect(html).not.toContain("Set launcher")
    expect(html).toContain("Can&#x27;t start from here (2)")
  })

  test("after saving, the row says which kind of command it found, and refuses in kiwi up's words", () => {
    expect(launcherSays({ at: "kept", launcher: "claude-work --fast", found: "executable" })).toEqual({ text: "Saved: kiwi up starts it with claude-work --fast.", bad: false })
    expect(launcherSays({ at: "kept", launcher: "glm", found: "alias" })?.text).toBe("Saved, but glm is an alias: it runs only when the agent starts in its own pane.")
    expect(launcherSays({ at: "kept", launcher: "cw", found: "function" })?.text).toContain("cw is a shell function")
    expect(launcherSays({ at: "kept", launcher: "cw", found: "function" })?.bad).toBe(true)
    expect(launcherSays({ at: "refused", why: "nope isn't a command" })).toEqual({ text: "Not saved: nope isn&apos;t a command".replace("&apos;", "'"), bad: true })
    expect(launcherSays({ at: "saving" })).toBeNull()
    const html = render(ctl([[seatKey(quill), { at: "kept", launcher: "claude-work", found: "executable" }]]))
    expect(html).toContain('role="status"')
    expect(html).toContain("Saved: kiwi up starts it with claude-work.")
  })

  test("a result row names its place, and the hand-start command comes without it", () => {
    const html = renderToStaticMarkup(
      <ResultBody
        run={{
          at: "done",
          outcomes: [
            { channel: "kiwi", handle: "atlas", folder: "/w", result: "restored", why: placedWhy("it resumed its session and answered", "kiwi:2"), place: "kiwi:2" },
            { channel: "kiwi", handle: "win", folder: "/w", result: "failed", why: placedWhy(notAnsweringWhy("API Error: 401", "cd /w && claude --resume s1"), "kiwi:3"), place: "kiwi:3" },
          ],
        }}
        sent={[]}
        seats={[]}
        onCopy={() => {}}
      />
    )
    expect(html).toContain('<span class="back-seat-place">in kiwi:2</span>')
    expect(html).toContain('<span class="back-seat-place">in kiwi:3</span>')
    expect(html).toContain("<code>cd /w &amp;&amp; claude --resume s1</code>")
    expect(html).not.toContain("answered, in kiwi:2")
  })
})
