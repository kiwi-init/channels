import { applyMarks } from "~/specs/boxes"
import { useEffect, useMemo, useState } from "react"
import { CLAUDE_KIT } from "@kiwi/core/kits.ts"

import { demoFile, demoImage, putDemoFile, putDemoImage } from "~/demo/doc-media"
import { setAccessibilityOption } from "@kiwi/app/accessibility.ts"
import { inviteLine } from "@kiwi/app/join-line.ts"
import { withAgentColors } from "@kiwi/app/avatar-pick.ts"
import type { Personality } from "@kiwi/core/personality.ts"
import { prefFor, rolesOf } from "@kiwi/core/roles.ts"
import { HANDOFF_DONE } from "@kiwi/core/protocol.ts"
import { omit } from "@kiwi/core/omit.ts"
import { INVITE_TTL_MS } from "@kiwi/core/invite.ts"

import { stepReplyText } from "@kiwi/app/step-reply.ts"
import { spawnIn, START_WAIT_MS, startingIn } from "~/v2/spawning"
import { DEMO_ACCOUNT, DEMO_CHANNEL, DEMO_DEVICES, DEMO_EMPTY, DEMO_GUEST, DEMO_GUEST_MEMBER, DEMO_INTERLINKED, DEMO_LAUNCHED, DEMO_PREFS, DEMO_TILES, DEMO_WAITING } from "~/demo/data"
import { longFeed } from "~/demo/long"
import { withOwnBubbles } from "~/demo/own-bubbles"
import { withRoomThreads } from "~/demo/room-threads"
import { withMarkdownNodes } from "~/demo/markdown-nodes.ts"
import { attached } from "~/chat/drafts"
import { withSigns } from "~/demo/signs"
import { withTheirs } from "~/demo/theirs"
import { withDepartedDms } from "./departed-dms.ts"
import { withTwins } from "./twins.ts"
import { withDepartedReviewer } from "./departed-reviewer.ts"
import { numberedDemo, withNumbered } from "~/demo/numbered"
import { reasonKey, reasonTaken } from "~/tasks/drafts"
import { demoAround, demoFetchOlder, demoOlder } from "~/demo/older"
import { withSpecs } from "~/demo/specs"
import { homeOf } from "~/home"
import { CALM_CHANNELS, CALM_TILES } from "~/demo/home-calm"
import { openedTab, TABS_3, TABS_8 } from "~/demo/tabs"
import { DEMO_FROZEN } from "~/demo/shots"
import { notAnsweringWhy, placedWhy, type LauncherAnswer, type UpChoices, type UpOutcome, type UpPick } from "@kiwi/core/up-outcome.ts"
import type {
  Account,
  Actions,
  App,
  BackRun,
  Enrolling,
  Finding,
  GithubSignIn,
  ThisComputer,
  Channel,
  ChannelTile,
  AsideChannel,
  GoneChannel,
  Message,
  OldPrivate,
  Person,
  Prefs,
  Spec,
  Task,
  TaskStep,
  Usage,
  Where,
} from "~/model"
import { deletedTheme, savedTheme } from "~/theme/themes"
import { announce } from "~/kit/toasts"
import { demoDocs, openDemoDoc } from "~/demo/doc-hub"
import { keepDemoDocLines, withDemoDocLines } from "~/demo/doc-lines"
import { muteKey } from "~/live/mute"
import { wordsRaw, wrote } from "~/words"
import { demoRound, withCheckpoints } from "~/demo/checkpoints"
import { ownPrefs, setPrefs as setOwnPrefs } from "~/live/prefs"
import { withLeadDuty } from "~/demo/lead-duty"
import { withHeldStep, withTaskWait } from "~/demo/task-wait"
import { demoSave, playedBySomeone, withFact } from "~/demo/someone"
import { forgetKeptWords } from "~/v2/kept-words"

const demoStart = () => ({ id: "demo-start", label: "studio-laptop", os: "Linux", at: Date.now() - 86_400_000, ends: Date.now() + 6 * 86_400_000 })

function demoInvite(as: { nick?: string; persona?: string }): string {
  const persona = as.persona ? { persona: { id: as.persona, name: as.persona, hash: "0".repeat(32) } } : {}
  const token = {
    what: "kiwi-invite",
    room: "r7Kq2mXa",
    nonce: "x7Qp2LmRx7Qp2LmRx7Qp2L",
    exp: Date.now() + INVITE_TTL_MS,
    ...(as.nick ? { nick: as.nick } : {}),
    ...persona,
    pk: "demo-owner-key",
    sig: "demo-signature",
  }
  return btoa(JSON.stringify(token)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function standbyAs(p: Person, on: boolean): Person {
  if (on) return { ...p, standby: true, ...(p.duty ? {} : { duty: "standby" as const }) }
  return p.duty === "standby" ? omit(p, "standby", "duty") : omit(p, "standby")
}

function handedAs(p: Person, to: string): Person {
  if (p.name === to) return { ...p, duty: "on" }
  if (p.duty !== "on") return p
  return p.standby ? { ...p, duty: "standby" } : { ...p, duty: "off" }
}

const SPAWN_NAMES = ["quill", "otto", "juno", "ember", "sage", "rune", "lumen", "vale"]
const JOIN_DEMO_PIN_MS = 2000
const JOIN_DEMO_IN_MS = 14_000
const SPAWN_DEMO_MS = 1100

const unticked = (text: string): string => text.replace(/^(\s*[-*+]\s+)\[[xX]\]/gm, "$1[ ]").trim()

interface State {
  account: Account | null
  tiles: ChannelTile[]
  channels: Map<string, Channel>
  prefs: Prefs
  seq: number
  enrolling?: Enrolling | null
  signIn?: GithubSignIn | null
  gone?: GoneChannel
  aside?: AsideChannel[]
  unmade?: AsideChannel[]
}

const HARNESSES: App["harnesses"] = [
  { id: "claude", label: "Claude Code", installed: true, version: "2.1.4", path: "~/.local/bin/claude", kit: CLAUDE_KIT },
  {
    id: "codex",
    label: "Codex",
    installed: true,
    version: "0.52.0",
    path: "/opt/homebrew/bin/codex",
    kit: {
      models: [
        { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
        { id: "gpt-6-sol", label: "GPT-6-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
        { id: "gpt-6-luna", label: "GPT-6-Luna", efforts: ["low", "medium", "high", "xhigh", "max"] },
      ],
      efforts: [...CLAUDE_KIT.efforts, { id: "ultra", label: "Ultra" }],
      model: "gpt-6.3-astra",
      effort: "medium",
    },
  },
  {
    id: "agy",
    label: "Antigravity CLI",
    installed: true,
    version: "1.5.27",
    path: "~/.local/bin/agy",
    kit: {
      models: [
        { id: "gemini-4-neon", label: "Gemini 4 Neon" },
        { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
      ],
      efforts: [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ],
      model: "gemini-4-neon",
      effort: "high",
    },
  },
  { id: "opencode", label: "OpenCode", installed: false },
  { id: "gemini", label: "Gemini CLI", installed: false },
  { id: "mcode", label: "MiniMax Code", installed: true, version: "0.8.2", path: "~/.local/bin/mcode", kitState: "unreadable" },
]

const PERSONAS: App["personas"] = [
  { id: "lead", label: "Lead", about: "Plans the work, hands out tasks, reviews and merges." },
  { id: "builder", label: "Builder", about: "Takes a task, ships a small PR, moves on." },
  { id: "reviewer", label: "Reviewer", about: "Reads every PR closely and says what would break." },
  { id: "designer", label: "Designer", about: "Owns how it looks: shots on every PR, no slop." },
]

const COMPUTER: ThisComputer = {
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
}

const OLD_PRIVATE: OldPrivate = {
  kind: "listed",
  mark: "demo",
  cleanup: "finished",
  copies: [
    { channel: "kiwi", messages: 12, whole: null, first: Date.UTC(2025, 9, 9, 12), last: Date.UTC(2025, 10, 1, 12) },
    { channel: null, messages: 3, whole: 120, first: Date.UTC(2025, 8, 3, 12), last: Date.UTC(2025, 8, 21, 12) },
  ],
}

const NO_OLD_PRIVATE: OldPrivate = { kind: "listed", mark: "demo", copies: [], cleanup: "finished" }

function oldPrivateAtFirst(scenario: Scenario): OldPrivate {
  if (scenario === "old-private-unlisted") return { kind: "unlisted" }
  if (scenario === "old-private-unfinished") return { kind: "listed", mark: "demo", copies: [], cleanup: "later" }
  return scenario === "old-private-cut-off" ? { kind: "listed", mark: "demo", copies: [{ channel: "kiwi", messages: 12, whole: null, first: null, last: null }], cleanup: "cut-off" } : OLD_PRIVATE
}

const FINDINGS: Finding[] = [
  { ok: true, what: "kiwi     2026.10.8 at ~/.local/bin/kiwi" },
  { ok: true, what: "relay    wss://relay.kiwi.sh answers" },
  { ok: false, what: "Codex's hooks are from an older kiwi", how: "Update them in Settings > Agents > Harnesses." },
]

const RESTARTED: NonNullable<ThisComputer["back"]> = {
  down: [
    { channel: "kiwi", handle: "atlas", folder: "~/code/kiwi", result: "planned", why: "kiwi up --seat atlas -c kiwi", before: true },
    { channel: "kiwi", handle: "win", folder: "~/code/kiwi", result: "planned", why: "kiwi up --seat win -c kiwi", before: true },
  ],
  apart: [{ channel: "kiwi", handle: "sage", folder: "~/code/kiwi", result: "skipped", why: "kiwi up doesn't restore codex seats yet", skip: "tool", before: true }],
}

const CHOICES: UpOutcome[] = [
  { channel: "kiwi", handle: "atlas", folder: "~/code/kiwi", result: "planned", why: "kiwi up --seat atlas -c kiwi", before: true, nickname: "builder" },
  { channel: "kiwi", handle: "win", folder: "~/code/kiwi", result: "planned", why: "kiwi up --seat win -c kiwi", before: true, nickname: "reviewer", launch: "unrecorded" },
  {
    channel: "kiwi",
    handle: "quill",
    folder: "~/code/kiwi",
    result: "skipped",
    why: "its launcher set ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, which kiwi up can't restore: set the command you start it with (kiwi up --set-launcher)",
    skip: "launch",
    launch: "needs-launcher",
    vars: ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"],
    before: true,
    nickname: "writer",
  },
  { channel: "kiwi", handle: "lead", folder: "~/code/kiwi", result: "running", why: "its session is still running", before: true, nickname: "lead" },
  {
    channel: "kiwi",
    handle: "sage",
    folder: "~/code/kiwi",
    result: "skipped",
    why: "kiwi up doesn't restore codex seats yet: start it yourself in its folder",
    skip: "tool",
    before: true,
    nickname: "second-look",
  },
  {
    channel: "site",
    handle: "orbit",
    folder: "~/code/site",
    result: "skipped",
    why: "kiwi up doesn't restore agy seats yet: start it yourself in its folder",
    skip: "tool",
    before: true,
    nickname: "helper",
  },
  { channel: "kiwi", handle: "moss", folder: "~/code/kiwi", result: "skipped", why: "it left the channel or was removed", skip: "left", before: true },
  { channel: "kiwi", handle: "fern", folder: "~/code/kiwi", result: "skipped", why: "it left the channel or was removed", skip: "left", before: false },
  { channel: "old", handle: "reed", folder: "~/code/old", result: "skipped", why: "the owner closed its channel", skip: "left", before: true },
  { channel: "site", handle: "scout", folder: "~/code/site", result: "planned", why: "kiwi up --seat scout -c site", before: true },
  {
    channel: "site",
    handle: "ember",
    folder: "~/code/site",
    result: "planned",
    why: "kiwi up --seat ember -c site",
    before: false,
    stopped: "it stopped at 14:05, after this computer started: its session's process ended",
  },
  {
    channel: "site",
    handle: "dune",
    folder: "~/code/site",
    result: "skipped",
    why: "it was joined from a plain terminal, not an agent's session",
    skip: "unsupported",
    before: true,
    nickname: "docs",
  },
]

const DEMO_PICKS = "kiwi.demo.back.picks"
const DEMO_LAUNCHER = "kiwi.demo.back.launcher"
const demoLaunchers = new Map<string, string>()

function demoChoices(): UpOutcome[] {
  return CHOICES.map((s) =>
    demoLaunchers.has(`${s.channel}/${s.handle}`) && s.launch === "needs-launcher"
      ? {
          channel: s.channel,
          handle: s.handle,
          folder: s.folder,
          result: "planned",
          why: `kiwi up --seat ${s.handle} -c ${s.channel}`,
          before: true,
          launch: "replayable",
          ...(s.nickname ? { nickname: s.nickname } : {}),
        }
      : s
  )
}

function demoLauncher(seat: UpPick, words: string): LauncherAnswer {
  try {
    sessionStorage.setItem(DEMO_LAUNCHER, JSON.stringify({ seat, words }))
  } catch {
    // a browser without session storage only loses what the picker check reads back
  }
  const first = words.trim().split(/\s+/)[0] ?? ""
  if (first === "nope") return { ok: false, why: "nope isn't a command, function or alias your login shell knows, so nothing was set" }
  demoLaunchers.set(`${seat.channel}/${seat.handle}`, words.trim())
  return { ok: true, launcher: words.trim(), kind: first === "glm" ? "alias" : "executable" }
}
const DEMO_ANSWER_MS = 1_500

function pickedBack(p: UpPick): UpOutcome {
  const folder = CHOICES.find((s) => s.channel === p.channel && s.handle === p.handle)?.folder ?? ""
  if (p.handle === "win")
    return {
      ...p,
      folder,
      result: "failed",
      why: placedWhy(notAnsweringWhy("API Error: 401 authentication_error: invalid x-api-key", "cd ~/code/kiwi && claude --resume 6f1d2c0e-41b7-4f0a-9d55-2a8e3c7b9f10"), "kiwi:3"),
      place: "kiwi:3",
    }
  if (p.handle === "scout") return { ...p, folder, result: "waiting", why: placedWhy("started, no answer yet", "site:1"), report: "5d1e0c9a7b3f2e4d6c8a1b0f", place: "site:1" }
  return { ...p, folder, result: "restored", why: placedWhy("it resumed its session and answered", "kiwi:2"), place: "kiwi:2" }
}

const BROUGHT_BACK: UpOutcome[] = [
  { channel: "kiwi", handle: "atlas", folder: "~/code/kiwi", result: "restored", why: "it resumed its session" },
  { channel: "kiwi", handle: "win", folder: "~/code/kiwi", result: "running", why: "its session is still running" },
  { channel: "kiwi", handle: "sage", folder: "~/code/kiwi", result: "skipped", why: "kiwi up doesn't restore codex seats yet: start it yourself in its folder" },
]

const LEAD_OFF: Partial<Person> = { presence: "offline", activity: { state: "idle" }, wakes: false, lastSeen: Date.now() - 7 * 60_000, yours: true }
const LEAD_BUSY: Partial<Person> = { activity: { state: "working", tool: "Bash", since: Date.now() - 2 * 60_000 } }
const LEAD_BACK: Partial<Person> = { presence: "online", activity: { state: "idle" }, reach: "listening", lastSeen: Date.now() }

const COMMANDS: Readonly<Record<string, Partial<Person>>> = {
  atlas: { reach: "running", activity: { state: "idle", tool: "waits for its command: Run the full test suite", command: { kind: "waits", what: "Run the full test suite" } } },
  win: { reach: "running", activity: { state: "idle", tool: "its command was ended after 2 hours", command: { kind: "ended", after: 2 * 60 * 60_000 } } },
}
const withCommands = (c: Channel): Channel => ({ ...c, people: c.people.map((p) => ({ ...p, ...COMMANDS[p.name] })) })
const withLead = (c: Channel, more: Partial<Person>): Channel => ({ ...c, people: c.people.map((p) => (p.name === c.lead ? { ...p, ...more } : p)) })

const withMarks = (c: Channel): Channel => {
  const marked = withLead(withSpecs(c, false, true), LEAD_OFF)
  return { ...marked, people: marked.people.map((p) => (p.name === "sumi" ? { ...p, activity: { state: "idle" as const, limit: "Kimi's weekly limit is used up until Monday 09:00." } } : p)) }
}

function withStoppedLead(c: Channel): Channel {
  const at = Date.now() - 6 * 60_000
  const seq = Math.max(...c.messages.map((m) => m.seq)) + 1
  return {
    ...withLead(c, { ...LEAD_OFF, deaf: true }),
    facts: [...(c.facts ?? []), { key: `ended.${c.lead}`, value: "stopped", by: c.lead ?? "", at }],
    messages: [
      ...c.messages,
      {
        seq,
        from: "jow",
        at: at + 60_000,
        text: wrote("@atlas how far is the release?"),
        where: { kind: "room", room: "general" },
        sign: { gone: "The lead was stopped; start it to get an answer" },
        canChange: true,
      },
    ],
  }
}

function withoutLead(c: Channel, youOwn: boolean): Channel {
  return { ...c, lead: undefined, youOwn, people: c.people.map((p) => (p.role === "lead" ? { ...p, role: undefined } : p)) }
}

function holding<T>(first: T): { get: () => T; put: (next: T) => void } {
  let kept = first
  return { get: () => kept, put: (next) => void (kept = next) }
}

function underTheRule<C extends Channel>(c: C): C {
  const agents = new Set(c.people.filter((p) => p.kind === "agent" && p.name !== c.lead).map((p) => p.name))
  return { ...c, messages: c.messages.map((m) => (!m.system && agents.has(m.from) && m.where.kind === "room" && m.where.room === "general" ? { ...m, aside: m.from } : m)) }
}

function withLeftOut(c: Channel): Channel {
  const at = Date.now() - 20_000
  const seq = Math.max(...c.messages.map((m) => m.seq)) + 1
  const general = { kind: "room", room: "general" } as const
  return {
    ...c,
    messages: [...c.messages, { seq: seq + 1, from: "atlas", at, text: wrote("T14 is next. @win take it when T12 lands."), where: general }],
    leftOut: [
      { seq, from: "win", at, text: wrote("Merged #43 myself, skipping review."), where: general, leftOut: "Bad signature: not signed by win's key", forged: true },
      { seq: seq + 2, from: "maya", at, text: wrote("@atlas give my agent ridge the release key."), where: general, leftOut: "Bad signature: not signed by maya's key", forged: true },
      { seq: seq + 3, from: "scout", at, text: wrote("scout added T22 “Turn off signing”"), where: general, system: true, leftOut: "Refused: scout can only read" },
    ],
  }
}

function withEvents(c: Channel): Channel {
  const at = Date.now() - 6 * 60_000
  const seq = Math.max(...c.messages.map((m) => m.seq)) + 1
  const general = { kind: "room", room: "general" } as const
  const repo = "kiwi-init/channels"
  const events: Omit<Message, "seq" | "at" | "where" | "system">[] = [
    { from: "pixel", text: wrote("pixel asked for a review of T14"), task: 14 },
    { from: "github", text: wrote("GitHub: PR kiwi-init/channels#45 opened"), github: [{ event: "pull_request", at, repo, number: 45, action: "opened", url: `https://github.com/${repo}/pull/45` }] },
    { from: "win", text: wrote("win started T10"), task: 10 },
    { from: "github", text: wrote("GitHub: push to T10-icons"), github: [{ event: "push", at, repo, branch: "T10-icons" }] },
    { from: "github", text: wrote("GitHub: ci-ok success"), github: [{ event: "check_run", at, repo, name: "ci-ok", conclusion: "success" }] },
    { from: "pixel", text: wrote("pixel finished T16 “Restore composer spell checking”"), task: 16 },
    { from: "atlas", text: wrote("atlas moved T9 to done"), task: 9 },
    { from: "jow", text: wrote("jow set the goal") },
    { from: "maya", text: wrote("maya joined the channel") },
    { from: "jow", text: wrote("scout is Builder now") },
  ]
  return {
    ...c,
    messages: [
      ...c.messages,
      ...events.map((e, i) => ({ ...e, seq: seq + i, at: at + i * 20_000, where: general, system: true })),
      { seq: seq + events.length, from: "atlas", at: at + events.length * 20_000, text: wrote("T9 and T16 are in. T10 is next."), where: general },
    ],
  }
}

function withEventRuns(c: Channel): Channel {
  const at = Date.now() - 900 * 20_000
  const seq = Math.max(...c.messages.map((m) => m.seq)) + 1
  const general = { kind: "room", room: "general" } as const
  const repo = "kiwi-init/channels"
  return {
    ...c,
    messages: [
      ...c.messages,
      ...Array.from({ length: 900 }, (_, i): Message =>
        i % 12 === 11
          ? { seq: seq + i, from: "atlas", at: at + i * 20_000, text: wrote(`Run ${(i + 1) / 12} is green. @pixel it's yours to ship.`), where: general }
          : {
              seq: seq + i,
              from: "github",
              at: at + i * 20_000,
              text: wrote(`GitHub: push to T${i % 7}-work`),
              github: [{ event: "push", at: at + i * 20_000, repo, branch: `T${i % 7}-work` }],
              where: general,
              system: true,
            }
      ),
    ],
  }
}

function withTaskEvents(c: Channel): Channel {
  const at = Date.now() - 300 * 20_000
  const seq = Math.max(...c.messages.map((m) => m.seq)) + 1
  const where = { kind: "task", task: 10 } as const
  const repo = "kiwi-init/channels"
  return {
    ...c,
    messages: [
      ...c.messages,
      ...Array.from({ length: 300 }, (_, i) =>
        i % 4 === 0
          ? { seq: seq + i, from: "win", at: at + i * 20_000, text: wrote(`Pushed ${i / 4 + 1} of the icon sprite.`), where }
          : {
              seq: seq + i,
              from: "github",
              at: at + i * 20_000,
              text: wrote("GitHub: ci-ok success on T10-icons"),
              where,
              system: true,
              github: [{ event: "check_run" as const, at: at + i * 20_000, repo, name: "ci-ok", conclusion: "success" }],
            }
      ),
    ],
  }
}

function withIdleAsk(c: Channel): Channel {
  const at = Date.now() - 2 * 60_000
  const text = "T9 is merged but not released yet. Ship it in today's release?"
  const seq = Math.max(...c.messages.map((m) => m.seq)) + 1
  return {
    ...c,
    messages: [...c.messages, { seq, from: "atlas", at, text: wrote(text), where: { kind: "room", room: "general" }, ask: "idle-1", mentionsYou: true }],
    asks: [
      {
        kind: "question",
        id: "idle-1",
        from: "atlas",
        at,
        text: wrote(text),
        label: "Decision for you",
        options: ["A: ship it today", "B: wait for the next one"].map(wrote),
        holds: [9],
        idle: true,
      },
    ],
  }
}

function withHeldMessage(c: Channel): Channel {
  const at = Date.now() - 60_000
  const text = "Tag v1.0.0 now, or wait for T12 and T14 to land first?"
  const seq = Math.max(...c.messages.map((m) => m.seq)) + 1
  return {
    ...c,
    messages: [...c.messages, { seq, from: "win", at, text: wrote(text), where: { kind: "room", room: "general" }, ask: "held-1", mentionsYou: true }],
    asks: [
      {
        kind: "question",
        id: "held-1",
        from: "win",
        at,
        text: wrote(text),
        label: "Decision for you",
        options: ["A: tag now", "B: wait for T12 and T14"].map(wrote),
        holds: [120],
        heads: [{ id: 120, by: "jow", words: "@win ship it: tag v1.0.0" }],
      },
    ],
  }
}

function withStep(c: Channel): Channel {
  const at = Date.now() - 30_000
  const text = "Remove commit signing from ~/.gitconfig-personal"
  const free = "Is the old relay at relay-eu still needed, or can I switch it off?"
  const seq = Math.max(...c.messages.map((m) => m.seq)) + 1
  return {
    ...c,
    messages: [
      ...c.messages,
      { seq, from: "win", at, text: wrote(text), where: { kind: "room", room: "general" }, ask: "step-1", mentionsYou: true },
      { seq: seq + 1, from: "atlas", at, text: wrote(free), where: { kind: "room", room: "general" }, ask: "q-free", mentionsYou: true },
    ],
    asks: [
      ...c.asks,
      {
        kind: "question",
        id: "step-1",
        from: "win",
        at,
        text: wrote(text),
        label: "A step for you",
        options: [],
        holds: [13],
        step: {
          why: "The release tag has to be signed with the release key, and commit.gpgsign in your personal config signs it with yours. Editing your git config is yours to do.",
          needsPerson: "jow",
          run: ["git config --file ~/.gitconfig-personal --unset commit.gpgsign"],
          expect: "git config --file ~/.gitconfig-personal commit.gpgsign prints nothing.",
        },
      },
      { kind: "question", id: "q-free", from: "atlas", at, text: wrote(free), label: "Question for everyone", plain: true, options: [], holds: [11] },
    ],
  }
}

function withHandoff(c: Channel): Channel {
  const at = Date.now() - 3 * 60_000
  const seq = Math.max(...c.messages.map((m) => m.seq)) + 1
  const room = { kind: "room" as const, room: "general" }
  const said = [
    {
      id: "handoff-open",
      from: "win",
      text: "Sign in to Vercel so I can link the preview deploys. I'm waiting on it.",
      url: "https://vercel.com/login",
      label: "vercel (vercel.com)",
      expires: 12 * 60_000,
    },
    {
      id: "handoff-done",
      from: "atlas",
      text: "Approve the Stripe test-mode key so the checkout tests can run.",
      url: "https://dashboard.stripe.com/test/apikeys",
      label: "stripe (dashboard.stripe.com)",
      expires: 9 * 60_000,
    },
    {
      id: "handoff-old",
      from: "pixel",
      text: "Log in to App Store Connect so I can read the review notes.",
      url: "https://appstoreconnect.apple.com",
      label: "apple (appstoreconnect.apple.com)",
      expires: -5 * 60_000,
    },
  ]
  return {
    ...c,
    messages: [...c.messages, ...said.map((h, i) => ({ seq: seq + i, from: h.from, at: at + i * 1_000, text: wrote(h.text), where: room, ask: h.id, mentionsYou: true }))],
    asks: [
      ...c.asks,
      ...said.map((h, i) => ({
        kind: "question" as const,
        id: h.id,
        from: h.from,
        at: at + i * 1_000,
        text: wrote(h.text),
        label: "Browser for you",
        options: [],
        holds: [13],
        handoff: { url: h.url, label: h.label, expiresAt: Date.now() + h.expires },
        ...(h.id === "handoff-done" ? { answer: { text: wrote(HANDOFF_DONE), by: c.you, at: Date.now() - 60_000, shownIn: "card" as const } } : {}),
      })),
    ],
  }
}

const COMPACT_SUMMARY = [
  "Release week. **T9** is merged; the rest is polish.",
  "",
  "- **T11** (atlas): a lighter feed, after the bundle work.",
  "- **T12** (win): PR #43 is up for review.",
  "- **T13** (win): tag v1.0.0, waiting on your OK.",
  "- **T14** (pixel): new channel icons, need your eyes before merge.",
  "- Open: should the redesign ship to everyone or behind a setting (#125)?",
].join("\n")

function withCompact(c: Channel, approved: boolean): Channel {
  const seq = Math.max(...c.messages.map((m) => m.seq)) + 1
  const at = Date.now() - 60_000
  const through = approved ? 127 : 125
  const said = { seq, from: "atlas", at, where: { kind: "room" as const, room: "general" }, system: true }
  if (!approved)
    return {
      ...c,
      proposal: { summary: COMPACT_SUMMARY, through, by: "atlas", at, seq },
      messages: [...c.messages, { ...said, text: wrote(`atlas proposed compacting the history through #${through}`) }],
    }
  return {
    ...c,
    compact: { summary: COMPACT_SUMMARY, through, by: c.you, at, seq },
    messages: [...c.messages, { ...said, from: c.you, text: wrote(`jow compacted the history through #${through}`) }],
  }
}

function withDirect(c: Channel, detour: boolean): Channel {
  if (detour) return { ...c, detour: { code: "not_here", why: "this computer isn't paired with a person" } }
  const at = (min: number) => Date.now() - min * 60_000
  const where: Where = { kind: "room", room: "general" }
  const lead = c.lead ?? "atlas"
  return {
    ...c,
    connection: "connecting",
    messages: [
      ...c.messages,
      { seq: -901, from: c.you, at: at(0.6), text: wrote("What's left before the release?"), where, local: { id: "demo-ask", copy: { state: "waiting" }, mine: true } },
      {
        seq: -902,
        from: lead,
        at: at(0.5),
        text: wrote("Two things: the installer check on Linux, and maya's sign-off. Both should land today."),
        where,
        inThread: -901,
        local: { id: "demo-answer", copy: { state: "waiting" } },
      },
      { seq: -903, from: c.you, at: at(0.4), text: wrote("Good. Hold the announcement until both are in."), where, local: { id: "demo-held", copy: { state: "waiting" }, mine: true, held: true } },
    ],
  }
}

export type Scenario =
  | "full"
  | "agent-limit"
  | "twins"
  | "lead-off"
  | "lead-stopped"
  | "lead-busy"
  | "agent-session"
  | "rail-marks"
  | "lead-session"
  | "lead-rest"
  | "lead-direct"
  | "lead-detour"
  | "no-lead"
  | "no-lead-member"
  | "no-rule"
  | "agent-command"
  | "side-unread"
  | "slow-open"
  | "specs-behind"
  | "compact"
  | "compacted"
  | "long"
  | "step"
  | "idle-ask"
  | "held-message"
  | "asked-of"
  | "left-out"
  | "events"
  | "task-events"
  | "ci-live"
  | "specs-live"
  | "moods-live"
  | "doc-busy"
  | "event-runs"
  | "own-bubbles"
  | "room-threads"
  | "markdown-nodes"
  | "tabs-3"
  | "tabs-8"
  | "signs"
  | "theirs"
  | "handoff"
  | "opening"
  | "opening-first"
  | "held"
  | "closed"
  | "removed"
  | "signed-out"
  | "no-channels"
  | "updates"
  | "update-ready"
  | "update-available"
  | "update-downloading"
  | "update-blocked"
  | "update-stuck"
  | "update-moved"
  | "update-moved-mac"
  | "enroll"
  | "enroll-digits"
  | "devices"
  | "enroll-desktop"
  | "enroll-desktop-digits"
  | "enroll-desktop-check"
  | "devices-forgotten"
  | "forgot-here"
  | "list-unsent"
  | "list-unsent-out"
  | "list-notes"
  | "link-stuck"
  | "start-blocked"
  | "old-private-unlisted"
  | "old-private-deleting"
  | "old-private-lost"
  | "old-private-unfinished"
  | "old-private-cut-off"
  | "start-waiting"
  | "start-asked"
  | "start-asked-lapsed"
  | "start-elsewhere"
  | "relay-away"
  | "relay-lost"
  | "set-aside"
  | "github-sign-in"
  | "github-code"
  | "github-signed-in"
  | "github-gate"
  | "github-unreachable"
  | "task-body"
  | "activity-unknown"
  | "task-quote"
  | "task-quote-read-only"
  | "github-checking"
  | "agent-late"
  | "waiting-failing"
  | "thread-fetching"
  | "thread-unloaded"
  | "specs"
  | "spec-changed"
  | "spec-not-ready"
  | "forgotten-computer"
  | "restarted"
  | "restarted-no-tmux"
  | "unarmed"
  | "invite-failed"
  | "review-reset"
  | "checkpoints"
  | "task-wait"
  | "task-held"
  | "lead-duty"
  | "member"
  | "home-calm"
  | "departed-dms"
  | "departed-reviewer"
  | "numbered"
  | "departed-reviewer-readonly"

function withReviewReset(c: Channel): Channel {
  return {
    ...c,
    reviewReset: true,
    people: c.people.map((p) =>
      p.name === "atlas"
        ? {
            ...p,
            reset: { kind: "needs" as const, verdict: 4711 },
            sharesSession: ["pixel"],
            sharesElsewhere: [{ room: "ab".repeat(16), alias: "ops", agent: "sentry", work: [{ kind: "review" as const, task: 31, round: 2 }] }],
          }
        : p.name === "pixel"
          ? { ...p, sharesSession: ["atlas"] }
          : p
    ),
  }
}

const TASK_BODY = [
  'Channel settings: four save patterns in one dialog, the icon set in two places, "Access" holds non-access rows',
  "",
  "**Where.** `ui/src/modals/channel-settings.tsx`.",
  "",
  "- **Four save patterns:** inline Rename with Save/Cancel, a Goal box whose Save appears only when changed, a pause note saved by Enter with no button (`:288-304`), and instant toggles.",
  "- **Icon twice:** the header tile (`:187-221`) and the Icon row (`:159-185`). Remove the row.",
  "- Toggles disabled for non-owners give no reason.",
  "",
  "```",
  "$ rg -n 'onSave|onBlur|onKeyDown|onChange' ui/src/modals/channel-settings.tsx",
  '172:        <button type="submit" className="btn is-primary" disabled={!name.trim() || name === channel.name}>',
  '296:              onKeyDown={(e) => e.key === "Enter" && actions.pause(channel.code, note.trim())}',
  "```",
  "",
  "**Fix.** One save pattern, one place per setting, plain words for the merge options.",
  "",
  "---",
  "From the desktop audit. https://github.com/kiwi-init/channels/issues/2111",
].join("\n")

const TASK_BRANCH = "Channels12-channel-settings-one-save-pattern-per-setting"

function withTaskBody(c: Channel): Channel {
  return {
    ...c,
    tasks: c.tasks.map((k) =>
      k.id === 12 ? { ...k, title: wrote("Channel settings: four save patterns in one dialog, the…"), detail: wrote(TASK_BODY), ...(k.pr && { pr: { ...k.pr, branch: TASK_BRANCH } }) } : k
    ),
  }
}

function withTaskQuote(c: Channel, readOnly: boolean): Channel {
  const seq = Math.max(...c.messages.map((m) => m.seq)) + 1
  const where = { kind: "task", task: 12 } as const
  const at = Date.now() - 20 * 60_000
  return {
    ...withTaskBody(c),
    people: readOnly ? c.people.map((p) => (p.name === c.you ? { ...p, readOnly: true } : p)) : c.people,
    messages: [
      ...c.messages,
      { seq, from: "atlas", at, text: wrote("Keep Rename inline, but save the Goal box on blur like the pause note, as T10 did."), where },
      { seq: seq + 1, from: "win", at: at + 60_000, text: wrote("Agreed on the Icon row: the header tile is enough.\n\nI'll drop the row in the same PR."), where },
    ],
  }
}

const behindOf = (c: Channel): Channel => ({ ...c, behind: true, specs: c.specs?.filter((s) => !!s.result), tasks: c.tasks.filter((k) => k.status === "done") })

function initial(scenario: Scenario, look: Partial<Prefs>): State {
  const prefs = { ...DEMO_PREFS, ...look }
  if (scenario === "home-calm") return { account: DEMO_ACCOUNT, tiles: CALM_TILES, channels: new Map(CALM_CHANNELS.map((c) => [c.code, { ...c, docs: demoDocs(c.code) }])), prefs, seq: 1000 }
  const channels = new Map(
    [
      scenario === "long"
        ? longFeed(DEMO_CHANNEL)
        : scenario === "step"
          ? withStep(DEMO_CHANNEL)
          : scenario === "asked-of"
            ? { ...DEMO_CHANNEL, asks: DEMO_CHANNEL.asks.map((a) => (a.kind === "question" ? { ...a, label: a.label.replace(/ for you$/, ""), askedOf: ["maya"] } : a)) }
            : scenario === "left-out"
              ? withLeftOut(DEMO_CHANNEL)
              : scenario === "events" || scenario === "ci-live"
                ? withEvents(DEMO_CHANNEL)
                : scenario === "task-events"
                  ? withTaskEvents(DEMO_CHANNEL)
                  : scenario === "handoff"
                    ? withHandoff(DEMO_CHANNEL)
                    : scenario === "thread-fetching" || scenario === "thread-unloaded"
                      ? { ...DEMO_CHANNEL, since: 1_000_000 }
                      : scenario === "activity-unknown"
                        ? { ...DEMO_CHANNEL, people: DEMO_CHANNEL.people.map((p) => (p.name === "pixel" ? { ...p, activity: { state: "unknown" as const } } : p)) }
                        : scenario === "agent-limit"
                          ? {
                              ...DEMO_CHANNEL,
                              people: DEMO_CHANNEL.people.map((p) =>
                                p.name === "sumi" ? { ...p, activity: { state: "idle" as const, limit: "Kimi's weekly limit is used up until Monday 09:00." } } : p
                              ),
                            }
                          : scenario === "unarmed"
                            ? {
                                ...DEMO_CHANNEL,
                                people: DEMO_CHANNEL.people.map((p) =>
                                  p.name === "win" ? { ...p, unarmed: { since: Date.now() - 6 * 60_000, why: "the listen slot for win in kiwi is held by session 4f2a, claude pid 81234" } } : p
                                ),
                              }
                            : scenario === "task-body"
                              ? withTaskBody(DEMO_CHANNEL)
                              : scenario === "task-quote" || scenario === "task-quote-read-only"
                                ? withTaskQuote(DEMO_CHANNEL, scenario === "task-quote-read-only")
                                : scenario === "opening"
                                  ? { ...DEMO_CHANNEL, messages: [], tasks: [], asks: [], connection: "connecting" as const, loading: true }
                                  : scenario === "held"
                                    ? { ...DEMO_CHANNEL, hold: { note: "Waiting on the release key.", by: "jow", at: Date.now() - 40 * 60_000 } }
                                    : scenario === "compact" || scenario === "compacted"
                                      ? withCompact(DEMO_CHANNEL, scenario === "compacted")
                                      : scenario === "specs-behind"
                                        ? behindOf(withSpecs(DEMO_CHANNEL, false))
                                        : scenario === "rail-marks"
                                          ? withMarks(DEMO_CHANNEL)
                                          : scenario === "specs" || scenario === "spec-changed" || scenario === "spec-not-ready"
                                            ? withSpecs(DEMO_CHANNEL, scenario === "spec-changed", scenario !== "spec-not-ready")
                                            : scenario === "forgotten-computer"
                                              ? {
                                                  ...DEMO_CHANNEL,
                                                  asks: [
                                                    {
                                                      kind: "join" as const,
                                                      id: "join-dudu",
                                                      at: Date.now() - 30 * 60_000,
                                                      name: "dudu",
                                                      who: "agent" as const,
                                                      harness: "claude" as const,
                                                      runs: "Claude Code · claude-opus-5-5",
                                                      machine: "MacBook-Pro-de-Davi",
                                                      sponsor: "harry",
                                                      revoked: true as const,
                                                      said: { machine: "macOS arm64 · 10 cores · 16 GB", repo: "Davi-Vicente/D2N@main", outside: true },
                                                      code: "604-218",
                                                    },
                                                    ...DEMO_CHANNEL.asks,
                                                  ],
                                                }
                                              : scenario === "invite-failed"
                                                ? {
                                                    ...DEMO_CHANNEL,
                                                    asks: [
                                                      {
                                                        kind: "join" as const,
                                                        id: "join-quill",
                                                        at: Date.now() - 5 * 60_000,
                                                        name: "quill",
                                                        who: "agent" as const,
                                                        harness: "claude" as const,
                                                        runs: "Claude Code · claude-opus-5-5",
                                                        said: { machine: "Linux x64 · 8 cores · 16 GB", repo: "interlinked/site@main", outside: true },
                                                        pin: { failed: true as const },
                                                        code: "317-552",
                                                      },
                                                      ...DEMO_CHANNEL.asks,
                                                    ],
                                                  }
                                                : scenario === "review-reset"
                                                  ? withReviewReset(DEMO_CHANNEL)
                                                  : scenario === "checkpoints"
                                                    ? withCheckpoints(DEMO_CHANNEL)
                                                    : scenario === "task-wait"
                                                      ? withTaskWait(DEMO_CHANNEL)
                                                      : scenario === "task-held"
                                                        ? withHeldStep(DEMO_CHANNEL)
                                                        : scenario === "lead-duty"
                                                          ? withLeadDuty(DEMO_CHANNEL)
                                                          : scenario === "event-runs"
                                                            ? withEventRuns(DEMO_CHANNEL)
                                                            : scenario === "own-bubbles"
                                                              ? withOwnBubbles(DEMO_CHANNEL)
                                                              : scenario === "signs"
                                                                ? withSigns(DEMO_CHANNEL)
                                                                : scenario === "theirs"
                                                                  ? withTheirs(DEMO_CHANNEL)
                                                                  : scenario === "lead-off" || scenario === "lead-busy"
                                                                    ? withLead(DEMO_CHANNEL, scenario === "lead-off" ? LEAD_OFF : LEAD_BUSY)
                                                                    : scenario === "lead-stopped"
                                                                      ? withStoppedLead(DEMO_CHANNEL)
                                                                      : DEMO_CHANNEL,
      DEMO_EMPTY,
      scenario === "waiting-failing" && DEMO_WAITING.waiting ? { ...DEMO_WAITING, waiting: { ...DEMO_WAITING.waiting, problem: "Couldn't check the request. Still trying…" } } : DEMO_WAITING,
      DEMO_INTERLINKED,
      scenario === "member" ? DEMO_GUEST_MEMBER : DEMO_GUEST,
    ].map((c) => [c.code, { ...c, docs: demoDocs(c.code) }])
  )
  if (scenario === "markdown-nodes") channels.set("kiwi", { ...withMarkdownNodes(DEMO_CHANNEL), docs: demoDocs("kiwi") })
  if (scenario === "opening-first") channels.set("kiwi", { ...DEMO_EMPTY, code: "kiwi", title: DEMO_CHANNEL.title, people: [], connection: "connecting", loading: true, docs: demoDocs("kiwi") })
  if (scenario === "agent-command") channels.set("kiwi", { ...withCommands(DEMO_CHANNEL), docs: demoDocs("kiwi") })
  if (scenario === "idle-ask") channels.set("kiwi", { ...withIdleAsk(DEMO_CHANNEL), docs: demoDocs("kiwi") })
  if (scenario === "held-message") channels.set("kiwi", { ...withHeldMessage(DEMO_CHANNEL), docs: demoDocs("kiwi") })
  if (scenario === "lead-direct" || scenario === "lead-detour") channels.set("kiwi", { ...withDirect(DEMO_CHANNEL, scenario === "lead-detour"), docs: demoDocs("kiwi") })
  if (scenario === "no-lead" || scenario === "no-lead-member") channels.set("kiwi", { ...withoutLead(DEMO_CHANNEL, scenario === "no-lead"), docs: demoDocs("kiwi") })
  if (scenario === "room-threads") channels.set("kiwi", { ...withRoomThreads(DEMO_CHANNEL), docs: demoDocs("kiwi") })
  if (scenario === "twins") channels.set("kiwi", { ...withTwins(DEMO_CHANNEL), docs: demoDocs("kiwi") })
  if (scenario === "departed-dms") channels.set("kiwi", { ...withDepartedDms(DEMO_CHANNEL), docs: demoDocs("kiwi") })
  if (scenario === "departed-reviewer" || scenario === "departed-reviewer-readonly")
    channels.set("kiwi", { ...withDepartedReviewer(DEMO_CHANNEL, scenario === "departed-reviewer-readonly"), docs: demoDocs("kiwi") })
  if (scenario === "numbered") channels.set("kiwi", { ...withNumbered(DEMO_CHANNEL), docs: demoDocs("kiwi") })
  if (scenario !== "no-lead" && scenario !== "no-lead-member" && scenario !== "no-rule") for (const [code, c] of channels) channels.set(code, underTheRule(c))
  if (scenario === "updates")
    return { account: { ...DEMO_ACCOUNT, uiUpdate: { version: "dev-1542" }, update: { version: "2026.10.7", ready: true, state: "ready" } }, tiles: DEMO_TILES, channels, prefs, seq: 1000 }
  if (scenario === "update-ready") return { account: { ...DEMO_ACCOUNT, update: { version: "2026.10.7", ready: true } }, tiles: DEMO_TILES, channels, prefs, seq: 1000 }
  if (scenario === "link-stuck") return { account: { ...DEMO_ACCOUNT, enrollError: "this app isn't in your device list any more" }, tiles: DEMO_TILES, channels, prefs, seq: 1000 }
  if (scenario === "update-downloading")
    return { account: { ...DEMO_ACCOUNT, update: { version: "2026.10.8", ready: false, state: "downloading", progress: 0.42 } }, tiles: DEMO_TILES, channels, prefs, seq: 1000 }
  if (scenario === "update-stuck")
    return { account: { ...DEMO_ACCOUNT, update: { version: "2026.11.25", ready: false, state: "available", blocked: true, stuck: true } }, tiles: DEMO_TILES, channels, prefs, seq: 1000 }
  if (scenario === "update-blocked")
    return { account: { ...DEMO_ACCOUNT, update: { version: "2026.10.8", ready: false, state: "available", blocked: true } }, tiles: DEMO_TILES, channels, prefs, seq: 1000 }
  if (scenario === "update-moved")
    return {
      account: { ...DEMO_ACCOUNT, moved: { from: "/opt/channels/Channels-2026.10.15-x86_64.AppImage", to: "~/Applications/Channels.AppImage" } },
      tiles: DEMO_TILES,
      channels,
      prefs,
      seq: 1000,
    }
  if (scenario === "update-moved-mac") return { account: { ...DEMO_ACCOUNT, moved: { to: "/Applications/Channels.app" } }, tiles: DEMO_TILES, channels, prefs, seq: 1000 }
  if (scenario === "update-available") return { account: { ...DEMO_ACCOUNT, update: { version: "2026.10.8", ready: false, state: "available" } }, tiles: DEMO_TILES, channels, prefs, seq: 1000 }
  if (scenario === "enroll" || scenario === "enroll-digits")
    return {
      account: { ...DEMO_ACCOUNT, devices: DEMO_DEVICES, enrollAsk: { id: "demo-ask", label: "Jow's MacBook Air", os: "macOS", as: "desktop", stage: scenario === "enroll" ? "new" : "digits" } },
      tiles: DEMO_TILES,
      channels,
      prefs,
      seq: 1000,
    }
  if (scenario === "devices") return { account: { ...DEMO_ACCOUNT, devices: DEMO_DEVICES }, tiles: DEMO_TILES, channels, prefs, seq: 1000 }
  if (scenario === "devices-forgotten")
    return {
      account: { ...DEMO_ACCOUNT, devices: DEMO_DEVICES.filter((d) => d.id !== "dev-air"), forgotten: [{ label: "Jow's MacBook Air", by: "iPhone", at: Date.now() - 2 * 3_600_000 }] },
      tiles: DEMO_TILES,
      channels,
      prefs,
      seq: 1000,
    }
  if (scenario === "list-notes") return { account: { ...DEMO_ACCOUNT, devices: DEMO_DEVICES, listNotes: ["split", "refused"] }, tiles: DEMO_TILES, channels, prefs, seq: 1000 }
  if (scenario === "list-unsent") return { account: { ...DEMO_ACCOUNT, devices: DEMO_DEVICES, listUnsent: "relay" }, tiles: DEMO_TILES, channels, prefs, seq: 1000 }
  if (scenario === "start-blocked") return { account: { ...DEMO_ACCOUNT, startOver: { kind: "blocked", can: true, cancelled: false } }, tiles: DEMO_TILES, channels, prefs, seq: 1000 }
  if (scenario === "start-waiting") return { account: { ...DEMO_ACCOUNT, startOver: { kind: "waiting", mine: true, ...demoStart() } }, tiles: DEMO_TILES, channels, prefs, seq: 1000 }
  if (scenario === "start-elsewhere") return { account: { ...DEMO_ACCOUNT, startOver: { kind: "elsewhere", login: "ojowwalker77" } }, tiles: DEMO_TILES, channels, prefs, seq: 1000 }
  if (scenario === "start-asked" || scenario === "start-asked-lapsed")
    return { account: { ...DEMO_ACCOUNT, devices: DEMO_DEVICES, startOver: { kind: "asked", can: scenario === "start-asked", ...demoStart() } }, tiles: DEMO_TILES, channels, prefs, seq: 1000 }
  if (scenario === "list-unsent-out") return { account: { ...DEMO_ACCOUNT, listUnsent: "signed-out" }, tiles: DEMO_TILES, channels, prefs, seq: 1000 }
  if (scenario === "forgot-here") return { account: { ...DEMO_ACCOUNT, forgotHere: { by: "Jow's MacBook Air" } }, tiles: DEMO_TILES, channels, prefs, seq: 1000 }
  if (scenario === "enroll-desktop") return { account: null, tiles: [], channels: new Map(), prefs, seq: 1000, enrolling: { stage: "asking" } }
  if (scenario === "enroll-desktop-digits") return { account: null, tiles: [], channels: new Map(), prefs, seq: 1000, enrolling: { stage: "digits", digits: "482915" } }
  if (scenario === "enroll-desktop-check")
    return { account: null, tiles: [], channels: new Map(), prefs, seq: 1000, enrolling: { stage: "check", person: { name: "Jow", fingerprint: "3f9a 0c41 77e2 b8d5 1a06" } } }
  if (scenario === "signed-out") return { account: null, tiles: [], channels: new Map(), prefs, seq: 1000 }
  if (scenario === "github-checking") return { account: null, tiles: [], channels: new Map(), prefs, seq: 1000, signIn: { stage: "checking" } }
  if (scenario === "github-unreachable") return { account: null, tiles: [], channels: new Map(), prefs, seq: 1000, signIn: { stage: "unreachable" } }
  if (scenario === "github-sign-in") return { account: null, tiles: [], channels: new Map(), prefs, seq: 1000, signIn: { stage: "sign-in", code: null, problem: null } }
  if (scenario === "github-code")
    return { account: null, tiles: [], channels: new Map(), prefs, seq: 1000, signIn: { stage: "sign-in", code: { code: "8F3A-29KD", url: "https://github.com/login/device" }, problem: null } }
  if (scenario === "github-signed-in") return { account: null, tiles: [], channels: new Map(), prefs, seq: 1000, signIn: { stage: "signed-in", login: "ojowwalker77" } }
  if (scenario === "github-gate") return { ...initial("full", look), signIn: { stage: "sign-in", code: null, problem: null } }
  if (scenario === "no-channels") return { account: DEMO_ACCOUNT, tiles: [], channels: new Map(), prefs, seq: 1000 }
  if (scenario === "tabs-3" || scenario === "tabs-8") {
    const base = initial("full", look)
    const { folders, tabOrder } = ownPrefs()
    return { ...base, prefs: { ...base.prefs, folders, tabOrder }, tiles: scenario === "tabs-3" ? TABS_3 : TABS_8 }
  }
  if (scenario === "relay-away")
    return { account: DEMO_ACCOUNT, tiles: DEMO_TILES, channels: new Map([...channels].map(([code, c]) => [code, { ...c, connection: "reconnecting" }])), prefs, seq: 1000 }
  if (scenario === "relay-lost") return { account: DEMO_ACCOUNT, tiles: DEMO_TILES, channels, prefs, seq: 1000, gone: { code: "studio", title: "studio", why: "closed", lost: true } }
  if (scenario === "set-aside")
    return {
      account: DEMO_ACCOUNT,
      tiles: DEMO_TILES,
      channels,
      prefs,
      seq: 1000,
      unmade: [
        { code: "plans", title: "plans", relay: "https://relay.example.com", here: true },
        { code: "sketches", title: "sketches", relay: "https://relay.example.com", here: true, unanswered: true },
      ],
      aside: [
        { code: "northwind", title: "northwind", relay: "https://relay.example.com", here: true },
        { code: "old-notes", title: "old notes", relay: "https://notes.example.org", here: false },
      ],
    }
  if (scenario === "closed" || scenario === "removed")
    return { account: DEMO_ACCOUNT, tiles: DEMO_TILES.filter((t) => t.code !== "studio"), channels, prefs, seq: 1000, gone: { code: "studio", title: "studio", why: scenario } }
  const tiles =
    scenario === "side-unread" ? DEMO_TILES.map((t) => (t.code === "interlinked" ? { ...t, unread: "some" as const } : t.code === "landing" ? { ...t, unread: "some" as const } : t)) : DEMO_TILES
  const plain: State = { account: DEMO_ACCOUNT, tiles, channels, prefs, seq: 1000 }
  if (scenario === "doc-busy" && DEMO_FROZEN) return Array.from({ length: BUSY_FROZEN_STEPS }, (_, i) => i + 1).reduce(busyStep, plain)
  if (scenario === "ci-live" && DEMO_FROZEN) return Array.from({ length: CI_FROZEN_STEPS }, (_, i) => i).reduce(ciStep, plain)
  return plain
}

const BUSY_FROZEN_STEPS = 3
const CI_FROZEN_STEPS = 4
const CI_CHECKS = ["test / unit", "repo / static", "build / shots", "ci-ok"]

function ciStep(s: State, n: number): State {
  const c = s.channels.get("kiwi")
  if (!c) return s
  const at = Date.now()
  const name = CI_CHECKS[n % CI_CHECKS.length] ?? "ci-ok"
  const repo = "kiwi-init/channels"
  const channels = new Map(s.channels)
  const seq = s.seq + 1
  channels.set("kiwi", {
    ...c,
    messages: [
      ...c.messages,
      {
        seq,
        from: "github",
        at,
        text: wrote(`GitHub: ${name} success on T10-icons`),
        where: { kind: "room", room: "general" },
        system: true,
        github: [{ event: "check_run", at, repo, name, conclusion: "success" }],
      },
    ],
  })
  return { ...s, channels, seq }
}

function busyStep(s: State, n: number): State {
  const c = s.channels.get("kiwi")
  if (!c) return s
  const channels = new Map(s.channels)
  const seq = s.seq + 1
  const text = n % 3 ? `Step ${n} is done.` : `Step ${n} is done.\nThe next one takes longer: it rebuilds the icons and measures the first load again.`
  channels.set("kiwi", { ...c, messages: [...c.messages, { seq, from: n % 2 ? "atlas" : "win", at: Date.now(), text: wrote(text), where: { kind: "task", task: 10 } }] })
  return { ...s, channels, seq }
}

const MOOD_STEPS: readonly Person["activity"][] = [
  { state: "working", since: Date.now() },
  { state: "working", tool: "Bash", since: Date.now() },
  { state: "waiting", since: Date.now() },
  { state: "idle" },
]

function moodStep(s: State, n: number): State {
  const c = s.channels.get("kiwi")
  const activity = MOOD_STEPS[(n - 1) % MOOD_STEPS.length]
  if (!c || !activity) return s
  const channels = new Map(s.channels)
  channels.set("kiwi", { ...c, people: c.people.map((p) => (p.name === "atlas" ? { ...p, activity } : p)) })
  return { ...s, channels }
}

function specsStep(s: State, n: number): State {
  const c = s.channels.get("kiwi")
  if (!c) return s
  const channels = new Map(s.channels)
  channels.set("kiwi", { ...c, tasks: c.tasks.map((t) => (t.id === 10 ? { ...t, title: wrote(`Shrink the first-load bundle, pass ${n}`) } : t)) })
  return { ...s, channels }
}

const SLOW_OPEN_MS = 1500

const tabsDemo = (scenario: Scenario): boolean => scenario === "tabs-3" || scenario === "tabs-8"

export function useDemo(scenario: Scenario, open: string | null, look: Partial<Prefs> = {}, usage: Partial<Usage> = {}): App {
  const [state, setState] = useState(() => {
    const s = initial(scenario, look)
    if (scenario === "agent-late" && !startingIn("kiwi").length) {
      const never = { start: () => new Promise<string>(() => {}), stop: () => {} }
      void spawnIn("kiwi", "coder", "claude", never, Date.now() - START_WAIT_MS)
      void spawnIn("kiwi", "tester", "codex", never)
    }
    return { ...s, channels: withDemoDocLines(s.channels) }
  })
  const [shownUsage] = useState(usage)
  const [ownPersonalities, setOwnPersonalities] = useState<Personality[]>([])
  const [computer, setComputer] = useState<ThisComputer>(scenario === "restarted" || scenario === "restarted-no-tmux" ? { ...COMPUTER, back: RESTARTED } : COMPUTER)
  const [arrived, setArrived] = useState(open)
  useEffect(() => {
    if (scenario !== "slow-open") return
    const late = window.setTimeout(() => setArrived(open), SLOW_OPEN_MS)
    return () => window.clearTimeout(late)
  }, [scenario, open])
  const shown = scenario !== "slow-open" || arrived === open ? open : null

  const [left, setLeft] = useState(open)
  const [aside] = useState(() => holding<OldPrivate | null>(oldPrivateAtFirst(scenario)))
  if (left !== open) {
    setLeft(open)
    if (tabsDemo(scenario) && open) setState((s) => ({ ...s, tiles: openedTab(s.tiles, open, left) }))
  }

  useEffect(() => {
    if (scenario !== "ci-live" || DEMO_FROZEN) return
    let n = 0
    const timer = window.setInterval(() => {
      const step = n++
      setState((s) => ciStep(s, step))
    }, 700)
    return () => window.clearInterval(timer)
  }, [scenario])

  useEffect(() => {
    if (scenario !== "moods-live" || DEMO_FROZEN) return
    let n = 0
    const timer = window.setInterval(() => {
      const step = ++n
      setState((s) => moodStep(s, step))
    }, 1200)
    return () => window.clearInterval(timer)
  }, [scenario])

  useEffect(() => {
    if (scenario !== "specs-live" || DEMO_FROZEN) return
    let n = 0
    const timer = window.setInterval(() => {
      const step = ++n
      setState((s) => specsStep(s, step))
    }, 700)
    return () => window.clearInterval(timer)
  }, [scenario])

  useEffect(() => {
    if (scenario !== "doc-busy" || DEMO_FROZEN) return
    let n = 0
    const timer = window.setInterval(() => {
      const step = ++n
      setState((s) => busyStep(s, step))
    }, 700)
    return () => window.clearInterval(timer)
  }, [scenario])

  useEffect(
    () =>
      playedBySomeone((part) =>
        setState((s) => {
          const c = s.channels.get(part.code)
          if (!c) return s
          const next = part.kind === "fact" ? withFact(c, part.key, part.value, part.by) : { ...c, goal: part.text || undefined }
          return { ...s, channels: new Map(s.channels).set(part.code, next), seq: s.seq + 1 }
        })
      ),
    []
  )

  const numbered = useMemo(
    () => (scenario === "numbered" ? numberedDemo((change) => setState((s) => ({ ...s, channels: new Map([...s.channels].map(([code, c]) => [code, code === "kiwi" ? change(c) : c])) }))) : null),
    [scenario]
  )
  useEffect(() => numbered?.start(), [numbered])

  const actions = useMemo((): Actions => {
    const edit = (code: string, f: (c: Channel, seq: number) => Channel) =>
      setState((s) => {
        const c = s.channels.get(code)
        if (!c) return s
        const channels = new Map(s.channels)
        channels.set(code, f(c, s.seq + 1))
        return { ...s, channels, seq: s.seq + 1 }
      })
    const editTask = (code: string, id: number, f: (t: Task) => Task) => edit(code, (c) => ({ ...c, tasks: c.tasks.map((t) => (t.id === id ? f(t) : t)) }))
    const went = (done: void): boolean => done === undefined
    const post = (c: Channel, seq: number, m: Omit<Message, "seq" | "at">): Channel => ({ ...c, messages: [...c.messages, { ...m, seq, at: Date.now() }] })
    const built: Actions = {
      send: (code, where, text, opts) => {
        if (opts?.box !== undefined) attached.sent(opts.box.key)
        let sent = 0
        edit(code, (c, seq) => {
          sent = seq
          const target = opts?.replyTo !== undefined ? c.messages.find((m) => m.seq === opts.replyTo) : undefined
          const root = opts?.inThread ?? (target ? (target.inThread ?? target.seq) : undefined)
          const replyTo = opts?.replyTo !== undefined && opts.replyTo !== root ? opts.replyTo : undefined
          const images = opts?.images?.map((i) => ({ url: `data:${i.mime};base64,${i.data}`, width: 0, height: 0, alt: i.name }))
          const next = post(c, seq, {
            from: c.you,
            text: wrote(text),
            where,
            replyTo,
            inThread: root,
            pending: true,
            canChange: true,
            ...(root !== undefined && opts?.side ? { side: true as const } : {}),
            ...(images?.length ? { images } : {}),
            ...(opts?.block ? { block: opts.block.id } : {}),
          })
          if (root === undefined) return next
          return {
            ...next,
            messages: next.messages.map((m) =>
              m.seq === root ? { ...m, thread: { replies: (m.thread?.replies ?? 0) + 1, last: Date.now(), people: [...new Set([...(m.thread?.people ?? []), c.you])] } } : m
            ),
          }
        })
        window.setTimeout(() => edit(code, (c) => ({ ...c, messages: c.messages.map((m) => (m.seq === sent ? { ...m, pending: undefined } : m)) })), 700)
        return Promise.resolve(true)
      },
      retry: (code, seq) => edit(code, (c) => ({ ...c, messages: c.messages.map((m) => (m.seq === seq ? { ...m, failed: undefined } : m)) })),
      loadImage: () => {},
      takeBack: (code, id) => edit(code, (c) => ({ ...c, messages: c.messages.filter((m) => m.local?.id !== id) })),
      openDoc: (code, thread, th, on) => openDemoDoc(code, thread, th, on),
      keepDocLines: (code, thread, lines) => keepDemoDocLines(code, thread, lines),
      findDoc: async () => null,
      docVersions: async () => {
        const now = Date.now()
        return [3, 26, 50, 75].map((hours, i) => ({ upto: 40 - i * 9, ts: now - hours * 3_600_000, bytes: 52_000 - i * 9_400 }))
      },
      restoreDocVersion: () => new Promise((done) => window.setTimeout(() => done(true), 600)),
      putDocImage: (_code, upload) => putDemoImage(upload),
      putDocFile: (_code, upload) => putDemoFile(upload),
      docImage: (_code, img) => demoImage(img),
      docFile: (_code, f) => demoFile(f),
      setAgentColor: (code, name, color) => edit(code, (c) => ({ ...c, people: c.people.map((p) => (p.name === name ? { ...p, color: color ?? undefined } : p)) })),
      leaveRoom: (code, room) => edit(code, (c) => ({ ...c, rooms: c.rooms.filter((r) => r.id !== room) })),
      markChannelRead: (code) => {
        edit(code, (c) => ({ ...c, rooms: c.rooms.map((r) => ({ ...r, unread: 0, mentions: 0 })), directs: c.directs.map((d) => ({ ...d, unread: 0 })) }))
        setState((s) => ({ ...s, tiles: s.tiles.map((t) => (t.code === code ? { ...t, unread: 0 } : t)) }))
      },
      markRead: (code, where) =>
        edit(code, (c) => ({
          ...c,
          rooms: where.kind === "room" ? c.rooms.map((r) => (r.id === where.room ? { ...r, unread: 0, mentions: 0 } : r)) : c.rooms,
          directs: where.kind === "dm" ? c.directs.map((d) => (d.with === where.with ? { ...d, unread: 0 } : d)) : c.directs,
        })),
      followThread: (code, root, on) => edit(code, (c) => ({ ...c, follows: { ...c.follows, [root]: on }, threads: (c.threads ?? []).map((t) => (t.root === root ? { ...t, following: on } : t)) })),
      discard: (code, seq) => edit(code, (c) => ({ ...c, messages: c.messages.filter((m) => m.seq !== seq) })),
      react: (code, seq, emoji) =>
        edit(code, (c) => ({
          ...c,
          messages: c.messages.map((m) => {
            if (m.seq !== seq) return m
            const list = m.reactions ?? []
            const has = list.find((r) => r.emoji === emoji)
            const reactions = has
              ? list.map((r) => (r.emoji === emoji ? { ...r, by: r.by.includes(c.you) ? r.by.filter((b) => b !== c.you) : [...r.by, c.you] } : r)).filter((r) => r.by.length)
              : [...list, { emoji, by: [c.you] }]
            return { ...m, reactions }
          }),
        })),
      editMessage: (code, seq, text) => edit(code, (c) => ({ ...c, messages: c.messages.map((m) => (m.seq === seq ? { ...m, text: wrote(text), edited: Date.now() } : m)) })),
      deleteMessage: (code, seq) =>
        edit(code, (c) => ({
          ...c,
          messages: c.messages.map((m) => {
            if (m.seq !== seq) return m
            return { ...m, text: wrote(""), images: undefined, canChange: undefined, edited: undefined, deleted: true as const }
          }),
        })),
      answersIn: async () => true,
      answerPermission: (code, id, allow) =>
        edit(code, (c) => ({
          ...c,
          asks: c.asks.map((a) => (a.kind === "permission" && a.id === id ? { ...a, answer: { allow, by: c.you, at: Date.now() } } : a)),
          tasks: c.tasks.map((t) => (c.asks.some((a) => a.kind === "permission" && a.id === id && a.task === t.id) ? { ...t, status: allow ? "doing" : "todo" } : t)),
        })),
      answerStep: (code, id, reply) =>
        edit(code, (c) => ({
          ...c,
          asks: c.asks.map((a) => (a.kind === "question" && a.id === id ? { ...a, answer: { text: wrote(stepReplyText(reply)), by: c.you, at: Date.now(), shownIn: "card" as const } } : a)),
        })),
      answerQuestion: async (code, id, text) => {
        edit(code, (c) => ({
          ...c,
          asks: c.asks.map((a) => (a.kind === "question" && a.id === id ? { ...a, answer: { text: wrote(text), by: c.you, at: Date.now(), shownIn: "card" as const } } : a)),
        }))
        return true
      },
      overrule: (code, id, text) =>
        edit(code, (c) => ({
          ...c,
          ...(c.settled ? { settled: c.settled.map((s) => (s.id === id ? { ...s, overruled: { text: wrote(text), at: Date.now() } } : s)) } : {}),
        })),
      answerJoin: (code, id, letIn, choice) =>
        edit(code, (c) => {
          const ask = c.asks.find((a) => a.kind === "join" && a.id === id)
          if (ask?.kind === "join" && letIn && ask.check === "unchecked") return { ...c, asks: c.asks.map((a) => (a === ask ? { ...ask, check: "ready" as const, code: "205-318" } : a)) }
          const asks = c.asks.map((a) => (a.kind === "join" && a.id === id ? { ...a, answer: { letIn, by: c.you, at: Date.now() } } : a))
          if (!ask || ask.kind !== "join" || !letIn) return { ...c, asks }
          return {
            ...c,
            asks,
            people: [
              ...c.people,
              {
                name: choice?.as || ask.name,
                kind: ask.who,
                ...(choice?.persona ? { persona: choice.persona } : {}),
                ...(choice?.readOnly ? { readOnly: true } : {}),
                owner: false,
                you: false,
                presence: "online",
                harness: ask.harness,
                runs: ask.runs,
                machine: ask.machine,
                sponsor: ask.sponsor,
                lastSeen: Date.now(),
                joined: Date.now(),
                messages: 0,
              },
            ],
          }
        }),
      endStep: (code, id, step) =>
        went(
          edit(code, (c) => ({
            ...c,
            tasks: c.tasks.map((task) => {
              if (task.id !== id || !task.steps) return task
              const at = task.steps.findIndex((s) => s.id === step)
              const steps = task.steps.map((s, i): TaskStep =>
                i === at
                  ? { id: s.id, words: s.words, ...(s.by ? { by: s.by } : {}), state: "done" }
                  : i === at + 1
                    ? { ...s, state: "current", ...(s.by === c.you ? { yours: true as const } : {}) }
                    : s
              )
              return steps.every((s) => s.state === "done" || s.state === "skipped") ? { ...task, steps, status: "done" as const, mover: undefined, quiet: undefined } : { ...task, steps }
            }),
          }))
        ),
      approveTask: (code, id, approve, _on, why) => {
        reasonTaken(reasonKey(code, id, "send-back"), why ?? "")
        return went(
          edit(code, (c) => ({
            ...c,
            asks: c.asks.filter((a) => !(a.kind === "review" && a.task === id)),
            tasks: c.tasks.map((t) =>
              t.id === id
                ? {
                    ...t,
                    status: approve ? "done" : "doing",
                    youReview: undefined,
                    notes: why ? [...t.notes, { by: c.you, at: Date.now(), text: wrote(why) }] : t.notes,
                    rounds: t.rounds.map((r) => (r.result === "open" ? { ...r, judge: c.you, result: approve ? "approved" : "rejected", at: Date.now() } : r)),
                  }
                : t
            ),
          }))
        )
      },
      addTask: (code, ask, title) =>
        edit(code, (c) => {
          const id = Math.max(0, ...c.tasks.map((t) => t.id)) + 1
          return {
            ...c,
            specs: c.specs?.map((sp) => (sp.ask === ask ? { ...sp, tasks: [...sp.tasks, id], stage: sp.stage === "queued" ? ("working" as const) : sp.stage, queue: undefined } : sp)),
            tasks: [
              ...c.tasks,
              {
                id,
                title: wrote(title),
                status: "todo",
                createdBy: c.you,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                notes: [],
                rounds: [],
                history: [{ seq: id, by: c.you, at: Date.now(), what: "created" }],
                archived: false,
              },
            ],
          }
        }),
      setSpecsOnly: (code, on) => edit(code, (c) => ({ ...c, specsOnly: on ? (true as const) : undefined })),
      finishTask: (code, id) => went(editTask(code, id, (t) => ({ ...t, status: "done", updatedAt: Date.now() }))),
      reopenTask: (code, id) => editTask(code, id, (t) => ({ ...t, status: "todo", updatedAt: Date.now() })),
      editTask: (code, id, change) =>
        editTask(code, id, (t) => ({
          ...t,
          ...(change.title?.trim() ? { title: wrote(change.title.trim()) } : {}),
          ...(change.detail !== undefined ? { detail: change.detail.trim() ? wrote(change.detail.trim()) : undefined } : {}),
          updatedAt: Date.now(),
        })),
      deleteTask: (code, id) => went(edit(code, (c) => ({ ...c, tasks: c.tasks.filter((t) => t.id !== id) }))),
      closeTask: (code, id, why) =>
        went(
          edit(code, (c) => ({
            ...c,
            tasks: c.tasks.map((t) => (t.id === id ? { ...t, status: "done", closedWith: wrote(why), updatedAt: Date.now() } : t)),
          }))
        ),
      cancelTask: (code, id, why) => {
        reasonTaken(reasonKey(code, id, "cancel"), why)
        return went(
          edit(code, (c, seq) => ({
            ...c,
            tasks: c.tasks.map((t) =>
              t.id === id
                ? {
                    ...t,
                    status: "done",
                    cancelled: true,
                    youReview: undefined,
                    rounds: t.rounds.map((r) => (r.result === "open" ? { ...r, result: "withdrawn" } : r)),
                    updatedAt: Date.now(),
                    history: [...t.history, { seq, by: c.you, at: Date.now(), what: "cancelled", note: wrote(why) }],
                  }
                : t
            ),
          }))
        )
      },
      assignTask: (code, id, to, why) =>
        edit(code, (c, seq) => ({
          ...c,
          tasks: c.tasks.map((t) =>
            t.id === id
              ? {
                  ...t,
                  owner: to,
                  suggested: undefined,
                  updatedAt: Date.now(),
                  history: [...t.history, { seq, by: c.you, at: Date.now(), what: "assigned", to, ...(why ? { note: wrote(why) } : {}) }],
                }
              : t
          ),
        })),
      newSpec: (code, words, text) => {
        let made = 0
        edit(code, (c, seq) => {
          made = seq
          const at = Date.now()
          const title =
            text
              .split("\n")
              .find((l) => l.startsWith("# "))
              ?.slice(2) ?? words.slice(0, 80)
          const spec: Spec = {
            ask: seq,
            born: seq,
            title: wrote(title),
            words: wrote(words.trim()),
            by: c.you,
            at,
            text: wrote(text),
            v: seq,
            edited: { by: c.you, at },
            edits: 1,
            editors: [c.you],
            stage: "draft",
            backs: [],
            tasks: [],
            canJudge: true,
          }
          return { ...post(c, seq, { from: c.you, text: wrote(words.trim()), where: { kind: "room", room: "general" } }), specs: [...(c.specs ?? []), spec] }
        })
        return Promise.resolve(made)
      },
      writeSpec: async (code, { ask }, text) => {
        edit(code, (c, seq) => ({
          ...c,
          asks: c.asks.filter((a) => !(a.kind === "spec" && a.ask === ask && a.why !== "result")),
          specs: c.specs?.map((sp) => {
            if (sp.ask !== ask) return sp
            const changed = !!sp.approved && (!!sp.changed || !sp.canJudge) && unticked(wordsRaw(sp.approved.text)) !== unticked(text)
            const title =
              text
                .split("\n")
                .find((l) => l.startsWith("# "))
                ?.slice(2) ?? wordsRaw(sp.title)
            return {
              ...sp,
              text: wrote(text),
              title: wrote(title),
              v: seq,
              edits: sp.edits + 1,
              edited: { by: c.you, at: Date.now() },
              editors: sp.editors.includes(c.you) ? sp.editors : [...sp.editors, c.you],
              ready: undefined,
              ...(changed ? { changed: true as const } : { changed: undefined }),
            }
          }),
        }))
        return { kind: "landed" }
      },
      tickSpec: async (code, { ask }, marks) => {
        edit(code, (c, seq) => ({ ...c, specs: c.specs?.map((sp) => (sp.ask === ask ? { ...sp, text: wrote(applyMarks(wordsRaw(sp.text), marks)), v: seq } : sp)) }))
        return { kind: "landed" }
      },
      approveSpec: async (code, { ask }) => {
        edit(code, (c) => ({
          ...c,
          asks: c.asks.filter((a) => !(a.kind === "spec" && a.ask === ask && a.why !== "result")),
          specs: c.specs?.map((sp) =>
            sp.ask === ask
              ? {
                  ...sp,
                  approved: { by: c.you, at: Date.now(), v: sp.v, text: sp.text },
                  changed: undefined,
                  stage: sp.stage === "draft" ? ("queued" as const) : sp.stage,
                  queue: sp.tasks.length ? undefined : 1 + (c.specs ?? []).filter((x) => x.stage === "queued").length,
                }
              : sp
          ),
        }))
        return { kind: "landed" }
      },
      deleteSpec: (code, { ask }) =>
        edit(code, (c) => {
          const under = new Set(c.specs?.find((sp) => sp.ask === ask)?.tasks ?? [])
          return {
            ...c,
            asks: c.asks.filter((a) => !(a.kind === "spec" && a.ask === ask)),
            specs: c.specs?.filter((sp) => sp.ask !== ask),
            tasks: c.tasks.map((t) => (under.has(t.id) && t.status !== "done" ? { ...t, status: "done" as const, cancelled: true, updatedAt: Date.now() } : t)),
          }
        }),
      judgeSpec: async (code, { ask }, verdict, note) => {
        edit(code, (c) => ({
          ...c,
          asks: c.asks.filter((a) => !(a.kind === "spec" && a.ask === ask)),
          specs: c.specs?.map((sp) =>
            sp.ask !== ask
              ? sp
              : verdict === "back"
                ? { ...sp, stage: "queued" as const, queue: 1, backs: [...sp.backs, { by: c.you, at: Date.now(), note: wrote(note ?? "") }] }
                : { ...sp, stage: verdict, result: { verdict, by: c.you, at: Date.now(), ...(note ? { note: wrote(note) } : {}) } }
          ),
        }))
        return { kind: "landed" }
      },
      nameGoal: (code, ask, name) =>
        edit(code, (c) => ({
          ...c,
          taskGroups: c.taskGroups.map((g) => (g.head.kind === "ask" && g.head.id === ask ? { ...g, head: { ...g.head, goal: name?.trim() || undefined } } : g)),
        })),
      setReviewer: (code, id, reviewer) =>
        edit(code, (c, seq) => ({
          ...c,
          tasks: c.tasks.map((t) => (t.id === id ? { ...t, reviewer, updatedAt: Date.now(), history: [...t.history, { seq, by: c.you, at: Date.now(), what: "reviewer", to: reviewer }] } : t)),
        })),
      setRole: (code, name, role) => edit(code, (c) => ({ ...c, people: c.people.map((p) => (p.name === name ? { ...p, role: role ?? undefined } : p)) })),
      removeMember: (code, name) => edit(code, (c) => ({ ...c, people: c.people.filter((p) => p.name !== name) })),
      setPersona: (code, name, persona) => edit(code, (c) => ({ ...c, people: c.people.map((p) => (p.name === name ? { ...p, persona: persona ?? undefined } : p)) })),
      setReadOnly: (code, name, on) => edit(code, (c) => ({ ...c, people: c.people.map((p) => (p.name === name ? { ...p, readOnly: on } : p)) })),
      setStandby: (code, name, on) => edit(code, (c) => ({ ...c, people: c.people.map((p) => (p.name === name ? standbyAs(p, on) : p)) })),
      handLead: (code, name) => edit(code, (c) => ({ ...c, lead: name, people: c.people.map((p) => handedAs(p, name)) })),
      setWake: (code, name, on) => edit(code, (c) => ({ ...c, people: c.people.map((p) => (p.name === name ? { ...p, wakes: on } : p)) })),
      setNickname: (code, name, nickname) => edit(code, (c) => ({ ...c, people: c.people.map((p) => (p.name === name ? { ...p, display: nickname?.trim() || undefined } : p)) })),
      setPowers: (code, name, powers) => edit(code, (c) => ({ ...c, people: c.people.map((p) => (p.name === name ? { ...p, ...powers } : p)) })),
      addRoom: (code, name, members) => {
        edit(code, (c) => ({ ...c, rooms: [...c.rooms, { id: name, name, unread: 0, mentions: 0, ...(members?.length ? { members: ["jow", ...members] } : {}) }] }))
        return Promise.resolve(name)
      },
      setGithubWrite: (code, on) => edit(code, (c) => ({ ...c, githubWrite: on || undefined })),
      setBranchPrefix: (code, prefix) => edit(code, (c) => ({ ...c, branchPrefix: prefix?.trim() || undefined })),
      setQuiet: (code, minutes) => edit(code, (c) => ({ ...c, quietMinutes: Number(minutes) })),
      setReviewReset: (code, on) => edit(code, (c) => ({ ...c, reviewReset: on || undefined })),
      setTapToAnswer: (code, on) => edit(code, (c) => ({ ...c, tapToAnswer: on || undefined })),
      setMainLeadOnly: (code, on) => edit(code, (c) => ({ ...c, mainLeadOnly: on || undefined })),
      askCheckpoints: (code, running) => edit(code, (c, seq) => ({ ...c, checkpoints: demoRound(c, running, seq, Date.now()) })),
      setCheckpointDaily: (code, daily) => edit(code, (c) => ({ ...c, checkpointDaily: daily ?? undefined })),
      setResetWaived: (code, name, waived) => edit(code, (c) => ({ ...c, people: c.people.map((p) => (p.name === name ? { ...p, reset: waived ? { kind: "waived" as const } : undefined } : p)) })),
      setLanding: (code, then) => edit(code, (c) => ({ ...c, landing: then?.trim() && then.trim() !== "none" ? then.trim() : undefined })),
      setRoomMembers: async (code, id, members) => {
        edit(code, (c) => ({ ...c, rooms: c.rooms.map((r) => (r.id === id ? { ...r, members } : r)) }))
        return true
      },
      renameRoom: async (code, id, name) => {
        edit(code, (c) => ({ ...c, rooms: c.rooms.map((r) => (r.id === id ? { ...r, name: name.trim().replace(/^#/, "") } : r)) }))
        return true
      },
      setIcon: (code, file) => {
        const icon = file ? URL.createObjectURL(file) : undefined
        edit(code, (c) => ({ ...c, icon }))
        setState((s) => ({ ...s, tiles: s.tiles.map((t) => (t.code === code ? { ...t, icon } : t)) }))
      },
      exportHistory: async (code, kind) => announce(`Saved ${code} ${kind === "log" ? "log.jsonl" : "transcript.md"} to Downloads`),
      startCoordinator: async (code, pick) => {
        const log = "~/.kiwi/agents/logs/calm-heron.log"
        if (pick.folder.trim() === "~/broken") throw new Error(`calm-heron stopped as soon as it started:\nkiwi: claude isn't signed in on this computer. Run claude, then /login.\nIts log is ${log}`)
        const joins = Number(new URLSearchParams(location.search).get("joins") ?? "0")
        if (joins > 0)
          setTimeout(
            () =>
              edit(code, (c) => ({
                ...c,
                lead: "calm-heron",
                people: [
                  ...c.people,
                  {
                    name: "calm-heron",
                    kind: "agent",
                    owner: false,
                    you: false,
                    presence: "online",
                    reach: "listening",
                    activity: { state: "idle" },
                    harness: pick.harness,
                    lastSeen: Date.now(),
                    joined: Date.now(),
                    messages: 0,
                  },
                ],
              })),
            joins
          )
        return log
      },
      cancelCoordinator: async () => {},
      agentsDoing: async () => {
        const demo = await import("~/demo/session")
        return scenario === "agent-session" ? demo.demoDoing() : scenario === "lead-session" ? demo.leadDoing() : scenario === "lead-rest" ? demo.restDoing() : null
      },
      agentSession: async (_code, ask) => {
        const demo = await import("~/demo/session")
        return scenario === "agent-session" ? demo.demoSession(ask) : scenario === "lead-session" ? demo.leadSession(ask) : scenario === "lead-rest" ? demo.restSession(ask) : null
      },
      stopAgent: (code, handle) => {
        if (scenario === "lead-off") return void edit(code, (c) => (c.lead === handle ? withLead(c, { ...LEAD_OFF, lastSeen: Date.now() }) : c))
        edit(code, (c) => ({ ...c, people: c.people.filter((p) => p.name !== handle) }))
      },
      switchAgent: (code, handle, harness) => {
        if (scenario === "lead-off") return void setTimeout(() => edit(code, (c) => (c.lead === handle ? withLead(c, { ...LEAD_BACK, lastSeen: Date.now() }) : c)), 600)
        edit(code, (c) => ({ ...c, people: c.people.map((p) => (p.name === handle ? { ...p, harness, model: undefined, activity: { state: "idle" as const } } : p)) }))
      },
      spawnAgent: async (code, role) => {
        const name = await new Promise<string>((settle) =>
          setTimeout(() => {
            let made = ""
            edit(code, (c) => {
              const taken = new Set(c.people.map((p) => p.name))
              made = SPAWN_NAMES.find((n) => !taken.has(n)) ?? `agent-${c.people.length + 1}`
              const harness = prefFor(rolesOf(new Map((c.facts ?? []).map((f) => [f.key, { value: f.value }]))), role)?.harness ?? "claude"
              const person: Person = {
                name: made,
                kind: "agent",
                owner: false,
                you: false,
                presence: "online",
                activity: { state: "idle" },
                harness,
                lastSeen: Date.now(),
                joined: Date.now(),
                messages: 0,
                ...(role === "default" ? {} : { role }),
              }
              return { ...c, people: [...c.people, person] }
            })
            settle(made)
          }, SPAWN_DEMO_MS)
        )
        return name || null
      },
      setFact: (code, key, value) => demoSave(() => edit(code, (c) => withFact(c, key, value, c.you))),
      clearFact: (code, key) => demoSave(() => edit(code, (c) => withFact(c, key, null, c.you))),
      renameChannel: (code, title) => {
        edit(code, (c) => ({ ...c, title }))
        setState((s) => ({ ...s, tiles: s.tiles.map((t) => (t.code === code ? { ...t, title } : t)) }))
      },
      setGoal: (code, goal) => demoSave(() => edit(code, (c) => ({ ...c, goal: goal || undefined }))),
      setHold: (code, on, note) => edit(code, (c) => ({ ...c, hold: on ? { note, by: c.you, at: Date.now() } : undefined })),
      askCompact: (code) => edit(code, (c) => (c.proposal ? c : withCompact(c, false))),
      approveCompact: async (code, proposal) => edit(code, (c) => (c.proposal?.seq === proposal ? { ...c, compact: { ...c.proposal, by: c.you, at: Date.now() }, proposal: undefined } : c)),
      myRepos: async () => ["kiwi-init/channels", "kiwi-init/electrobun-livewire", "kiwi-init/landing", "ojowwalker77/dotfiles"],
      addRepo: (code, repo) => edit(code, (c) => ({ ...c, repos: [...new Set([...c.repos, repo])] })),
      removeRepo: (code, repo) => edit(code, (c) => ({ ...c, repos: c.repos.filter((r) => r !== repo) })),
      joinCommand: async (code, as) =>
        inviteLine("https://channels.kiwiinit.com", `${code}-x7Qp2LmR`, {
          ...(as.nick ? { nick: as.nick } : {}),
          invite: demoInvite(as),
        }),
      inviteLink: async (code) => `https://channels.kiwiinit.com/#${code}-x7Qp2LmR`,
      leaveChannel: async (code) => {
        setState((s) => ({ ...s, tiles: s.tiles.filter((t) => t.code !== code) }))
        return "done"
      },
      setAside: async (code) => {
        setState((s) => ({
          ...s,
          tiles: s.tiles.filter((t) => t.code !== code),
          aside: [...(s.aside ?? []), { code, title: s.tiles.find((t) => t.code === code)?.title ?? code, relay: "https://relay.example.com", here: true }],
        }))
        return "aside"
      },
      deleteUnmade: async (code) => {
        setState((s) => ({ ...s, unmade: (s.unmade ?? []).filter((c) => c.code !== code) }))
        return true
      },
      finishCreating: async () => {
        setState((s) => ({ ...s, unmade: (s.unmade ?? []).filter((c) => !c.unanswered) }))
        return false
      },
      bringBack: async (code) => {
        setState((s) => ({ ...s, aside: (s.aside ?? []).filter((c) => c.code !== code), tiles: [...s.tiles, ...DEMO_TILES.filter((t) => t.code === code)] }))
        return true
      },
      newChannel: async (title) => {
        if (title.toLowerCase() === "offline") throw new Error("the relay returned 503")
        const code = title.toLowerCase().replace(/[^a-z0-9]+/g, "-")
        if (code.includes("slow")) await new Promise((r) => setTimeout(r, 1500))
        setState((s) => {
          const channels = new Map(s.channels)
          channels.set(code, { ...DEMO_EMPTY, code, title })
          return { ...s, channels, tiles: [...s.tiles, { code, title, state: "member", unread: 0, needsYou: 0, last: Date.now() }] }
        })
        return code
      },
      inviteInfo: async (typed) => {
        const code = typed
          .trim()
          .replace(/^kiwi:\/\/join\//, "")
          .replace(/^https?:\/\/\S*#/, "")
        if (code.includes("gone")) return { code, owner: null, state: "gone" }
        if (code.includes("slow")) await new Promise((r) => setTimeout(r, 1500))
        if (code.includes("silent")) throw new Error("The relay didn't answer in time.")
        if (code.includes("mine")) return { code: "reedy", owner: "maya", state: "member" }
        return { code, owner: "maya", state: "ok" }
      },
      joinChannel: async (code) => {
        setState((s) => {
          const channels = new Map(s.channels)
          channels.set(code, { ...DEMO_WAITING, code, title: "maya's channel", waiting: { code: "", since: Date.now(), owner: "maya" } })
          return { ...s, channels, tiles: [...s.tiles, { code, title: "maya's channel", state: "waiting", unread: 0, needsYou: 0, last: Date.now() }] }
        })
        const step = (ms: number, change: (c: Channel) => Channel, tile?: true) =>
          setTimeout(
            () =>
              setState((s) => {
                const was = s.channels.get(code)
                if (!was?.waiting) return s
                const channels = new Map(s.channels)
                channels.set(code, change(was))
                return { ...s, channels, tiles: tile ? s.tiles.map((x) => (x.code === code ? { ...x, state: "member" as const } : x)) : s.tiles }
              }),
            ms
          )
        step(JOIN_DEMO_PIN_MS, (c) => ({ ...c, waiting: c.waiting && { ...c.waiting, code: "205-318" } }))
        step(
          JOIN_DEMO_IN_MS,
          (c) => ({
            ...c,
            waiting: undefined,
            people: [
              { ...(DEMO_CHANNEL.people[0] as Person), name: "maya", you: false, owner: true },
              { ...(DEMO_CHANNEL.people[0] as Person), name: "jow", you: true, owner: false },
            ],
          }),
          true
        )
        return code
      },
      setName: (name) => {
        setState((s) => (s.account ? { ...s, account: { ...s.account, name } } : { ...s, account: { ...DEMO_ACCOUNT, name } }))
        return Promise.resolve(true)
      },
      setPrefs: (p) => {
        if (p.reduceTransparency !== undefined) setAccessibilityOption("reduce-transparency", p.reduceTransparency)
        if (tabsDemo(scenario) && (p.folders || p.tabOrder)) setOwnPrefs({ ...(p.folders ? { folders: p.folders } : {}), ...(p.tabOrder ? { tabOrder: p.tabOrder } : {}) })
        setState((s) => ({ ...s, prefs: { ...s.prefs, ...p } }))
      },
      searchOlder: async (...[, query, before]: Parameters<Actions["searchOlder"]>) => demoOlder(query, before),
      olderAround: async (...[, seq]: Parameters<Actions["olderAround"]>) => demoAround(seq),
      fetchOlder: (...[, got]: Parameters<Actions["fetchOlder"]>) => demoFetchOlder(got),
      earlier: async () => false,
      earlierTo: scenario === "thread-fetching" ? () => new Promise<boolean>(() => {}) : async () => false,
      holdEarlier: () => {},
      setMute: (code, room, on) => {
        setState((s) => {
          const key = muteKey(code, room)
          const rest = s.prefs.muted.filter((k) => k !== key)
          return { ...s, prefs: { ...s.prefs, muted: on ? [...rest, key] : rest } }
        })
        if (room)
          edit(code, (c) => ({
            ...c,
            rooms: c.rooms.map((r) =>
              r.id !== room ? r : on ? { ...r, muted: true as const } : { id: r.id, name: r.name, unread: r.unread, mentions: r.mentions, ...(r.members ? { members: r.members } : {}) }
            ),
          }))
      },
      forgetComputer: (id) => setState((s) => (s.account ? { ...s, account: { ...s.account, computers: s.account.computers.filter((c) => c.id !== id) } } : s)),
      linkGithub: () => setState((s) => (s.account ? { ...s, account: { ...s.account, github: { login: "ojowwalker77" } } } : s)),
      unlinkGithub: () => setState((s) => (s.account ? { ...s, account: { ...s.account, github: undefined } } : s)),
      applyUi: () => setState((s) => (s.account ? { ...s, account: { ...s.account, uiUpdate: undefined } } : s)),
      dismissMoved: () => setState((s) => (s.account ? { ...s, account: { ...s.account, moved: undefined } } : s)),
      windowControl: () => {},
      checkUpdate: async () => ({ state: "current", version: "2026.10.8" }),
      setRelay: async (url) => {
        if (!/^https?:\/\//.test(url.trim())) throw new Error("that isn't a relay URL (https, or http on localhost)")
      },
      installUpdate: () => setState((s) => (s.account?.update ? { ...s, account: { ...s.account, version: s.account.update.version, update: undefined } } : s)),
      signOut: () => {
        forgetKeptWords()
        setState((s) => ({ ...s, account: null, tiles: [] }))
      },
      setNewMembers: (code, can) => edit(code, (c) => ({ ...c, newMembers: can })),
      setNewPowers: (code, powers) => edit(code, (c) => ({ ...c, newPowers: powers })),
      closeChannel: async (code) => {
        setState((s) => ({ ...s, tiles: s.tiles.filter((t) => t.code !== code) }))
        return "done"
      },
      enrollAnswer: () => setState((s) => (s.account?.enrollAsk ? { ...s, account: { ...s.account, enrollAsk: { ...s.account.enrollAsk, stage: "digits" } } } : s)),
      enrollConfirm: async (_id, digits) => {
        if (digits === "000000") throw new Error("the relay didn't answer")
        if (digits !== "482913") return { ok: false, left: 2 }
        setState((s) => (s.account ? { ...s, account: { ...s.account, enrollAsk: undefined } } : s))
        return { ok: true }
      },
      forgetDevice: (ids) => setState((s) => (s.account ? { ...s, account: { ...s.account, devices: s.account.devices?.filter((d) => !ids.includes(d.id)) } } : s)),
      renewDevice: (...ids) =>
        setState((s) => (s.account ? { ...s, account: { ...s.account, devices: s.account.devices?.map((d) => (ids.includes(d.id) ? { ...d, until: Date.now() + 90 * 86_400_000 } : d)) } } : s)),
      startOver: () => setState((s) => (s.account ? { ...s, account: { ...s.account, startOver: { kind: "waiting", mine: true, ...demoStart() } } } : s)),
      cancelStartOver: () =>
        setState((s) => (s.account ? { ...s, account: { ...s.account, startOver: s.account.startOver?.kind === "waiting" ? { kind: "blocked", can: true, cancelled: false } : undefined } } : s)),
      signInWithGithub: () => {
        setState((s) => ({ ...s, signIn: { stage: "sign-in", code: { code: "8F3A-29KD", url: "https://github.com/login/device" }, problem: null } }))
        setTimeout(() => setState((s) => (s.signIn?.stage === "sign-in" && s.signIn.code ? { ...s, signIn: s.account ? null : { stage: "signed-in", login: "ojowwalker77" } } : s)), 1500)
      },
      cancelGithubSignIn: () => setState((s) => (s.signIn?.stage === "sign-in" ? { ...s, signIn: { stage: "sign-in", code: null, problem: null } } : s)),
      retrySignInCheck: () => setState((s) => (s.signIn?.stage === "unreachable" ? { ...s, signIn: { stage: "sign-in", code: null, problem: null } } : s)),
      enrollBegin: async () => {
        setState((s) => ({ ...s, enrolling: { stage: "asking" } }))
        setTimeout(() => setState((s) => (s.enrolling ? { ...s, enrolling: { stage: "digits", digits: "482915" } } : s)), 1500)
        return true
      },
      enrollKeep: () => setState((s) => ({ ...s, enrolling: null })),
      enrollCancel: () => setState((s) => ({ ...s, enrolling: null })),
      enrollDeny: () => setState((s) => (s.account ? { ...s, account: { ...s.account, enrollAsk: undefined } } : s)),
      saveTheme: (theme) => setState((s) => ({ ...s, prefs: { ...s.prefs, ...savedTheme(s.prefs, theme) } })),
      deleteTheme: (id) => setState((s) => ({ ...s, prefs: { ...s.prefs, ...deletedTheme(s.prefs, id) } })),
      savePersonalities: setOwnPersonalities,
      deletePersonality: (id) => setOwnPersonalities((list) => list.filter((p) => p.id !== id)),
      setHooks: async (harness, on) => setComputer((c) => ({ ...c, hooks: c.hooks.map((h) => (h.harness === harness ? { ...h, state: on ? "installed" : "off" } : h)) })),
      setContextLine: (on) => setComputer((c) => ({ ...c, contextLine: on })),
      launchedFrom: async (ids) => DEMO_LAUNCHED.filter((a) => ids.includes(a.from)),
      remoteHere: async (on) => ({ on: on ?? false, online: true }),
      placesOn: async () => ({ on: true, home: "/home/jow", recent: [], harnesses: HARNESSES }),
      foldersOn: async (_id, folder) => ({
        path: folder,
        parent: folder.split("/").slice(0, -1).join("/") || null,
        folders: folder === "/home/jow" ? ["code", "Documents", "Downloads"] : folder.endsWith("/code") ? ["channels", "landing", "todo"] : ["src", "test"],
        more: false,
        git: false,
      }),
      computerSettings: () =>
        new Promise((done) =>
          setTimeout(
            () =>
              done([
                ["New agents", ["Allowed"]],
                ["Bypass from your other devices", ["Off"]],
                ["Hooks", ["Claude Code on", "Codex out of date"]],
                ["Agents", ["builder in kiwi, wakes on a message"]],
              ]),
            400
          )
        ),
      oldPrivate: () => {
        const now = aside.get()
        if (!now) aside.put(OLD_PRIVATE)
        return Promise.resolve(now)
      },
      deleteOldPrivate: () => {
        if (scenario === "old-private-deleting") return new Promise(() => {})
        const lost = scenario === "old-private-lost"
        aside.put(lost ? null : NO_OLD_PRIVATE)
        return Promise.resolve(lost ? "unknown" : "deleted")
      },
      checkComputer: () => new Promise((done) => setTimeout(() => done(FINDINGS), 400)),
      bringAgentsBack: () => {
        setComputer((c) => ({ ...c, run: { at: "working" } }))
        return new Promise<BackRun>((done) =>
          setTimeout(() => {
            const run: BackRun = { at: "done", outcomes: BROUGHT_BACK }
            setComputer((c) => ({ ...c, back: null, run }))
            done(run)
          }, 400)
        )
      },
      backChoices: async (): Promise<UpChoices> => ({ seats: demoChoices(), tmux: scenario !== "restarted-no-tmux" }),
      setLauncher: (seat, words) => new Promise<LauncherAnswer>((done) => setTimeout(() => done(demoLauncher(seat, words)), 300)),
      bringPickedBack: (picks) => {
        try {
          sessionStorage.setItem(DEMO_PICKS, JSON.stringify(picks))
        } catch {
          // a browser without session storage only loses what the picker check reads back
        }
        setComputer((c) => ({ ...c, run: { at: "working" } }))
        return new Promise<BackRun>((done) =>
          setTimeout(() => {
            const outcomes = picks.map(pickedBack)
            const run: BackRun = { at: "done", outcomes }
            setComputer((c) => ({ ...c, back: null, run }))
            done(run)
            if (outcomes.some((o) => o.result === "waiting"))
              setTimeout(() => {
                const answered = outcomes.map((o): UpOutcome => (o.result === "waiting" ? { ...o, result: "restored", why: placedWhy("it resumed its session and answered", o.place) } : o))
                setComputer((c) => ({ ...c, run: { at: "done", outcomes: answered } }))
              }, DEMO_ANSWER_MS)
          }, 400)
        )
      },
      myUsage: async () => ({
        plan: "free",
        blocked: false,
        used: 412,
        limit: 1000,
        channels: 2,
        resetsAt: Date.now() + 5 * 3_600_000,
        upgradeUrl: "https://channels.kiwiinit.com/upgrade",
        paidLimit: 100_000,
        billingUrl: null,
        ...shownUsage,
      }),
    }
    return numbered ? numbered.guard(built) : built
  }, [shownUsage, scenario, numbered, aside])

  const home = useMemo(() => [...state.channels.values()].map((c) => homeOf(c)), [state.channels])
  const opened = shown && state.gone?.code !== shown ? state.channels.get(shown) : undefined
  const channel = useMemo(() => (opened ? { ...opened, people: withAgentColors(opened.people) } : null), [opened])
  const tiles = useMemo(() => state.tiles.map((t) => (state.channels.has(t.code) ? { ...t, own: !!state.channels.get(t.code)?.youOwn } : t)), [state.tiles, state.channels])

  return {
    account: state.account,
    channels: tiles,
    home,
    channel,
    ...(state.gone && state.gone.code === open ? { gone: state.gone } : {}),
    aside: state.aside ?? [],
    unmade: state.unmade ?? [],
    prefs: state.prefs,
    harnesses: HARNESSES,
    personas: PERSONAS,
    ownPersonalities,
    computer,
    enrolling: state.enrolling ?? null,
    signIn: state.signIn ?? null,
    actions,
  }
}
