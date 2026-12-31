import "~/i18n/en/shell-view"
import "~/i18n/en/shell-later"
import "~/i18n/en/specs"
import "~/styles/panes.css"
import { Suspense, useCallback, useMemo, type ReactNode } from "react"

import { Body } from "~/chat/body"
import { useNames, useTaskIds } from "~/chat/conversation"
import { later } from "~/kit/later"
import { openMessage } from "~/live/open-message"
import type { Actions, Channel, CheckpointAgent, PullRequest, Task } from "~/model"
import { useAct, useApp } from "~/nav"
import { clock, useNow } from "~/kit/time"
import { useSightMemo } from "~/live/sight"
import { lanesOf } from "~/now"
import { inert, pieces, seal, useLookup, type Lookup, type Seal } from "~/panes/engine"
import type { View } from "~/panes/place"
import { statusOf } from "~/shell/status-of"
import { viewImage as openImage } from "~/chat/image-view"
import { wordsPlain, wrote } from "~/words"
import { t, wordsVersion } from "~/i18n/i18n"
import { TASK_TICK_MS } from "~/tasks/tick"

const NeedsYou = later(() => import("~/needs/needs").then((m) => m.NeedsYou))
const SpecsView = later(() => import("~/specs/view").then((m) => m.SpecsView))

type BoardView = Extract<View, { kind: "agents" } | { kind: "github" }>

export interface Maker {
  seal: Seal
  act: (label: string, run: () => void) => string
  field: (id: string, render: () => ReactNode) => string
  fields: ReadonlyMap<string, () => ReactNode>
}

export const newTag = (): string => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("")

export function maker(tag = newTag()): Maker {
  const s = seal()
  const fields = new Map<string, () => ReactNode>()
  return {
    seal: s,
    act: (label, run) => `[${inert(label).replace(/[[\]\\]/g, "\\$&")}](${s.key(run)})`,
    field: (id, render) => {
      const name = `${tag}-${id}`
      fields.set(name, render)
      return ["```kiwi-field", name, "```"].join("\n")
    },
    fields,
  }
}

const NO_FIELDS: ReadonlyMap<string, () => ReactNode> = new Map()

export const join = (parts: readonly string[]): string => parts.filter(Boolean).join("\n\n")
const section = (title: string, lines: readonly string[], gap = "\n"): string => (lines.length ? `## ${title}\n\n${lines.join(gap)}` : "")
export const steps = (task: Task): string => {
  const all = task.steps?.filter((s) => s.state !== "skipped") ?? []
  return all.length ? ` · ${all.filter((s) => s.state === "done").length}/${all.length}` : ""
}
export const link = (label: string, url: string): string => `[${inert(label).replace(/[[\]\\]/g, "\\$&")}](<${url}>)`
export const main = (act: string): string => (act ? `**${act}**` : "")
export const card = (parts: readonly string[]): string =>
  join(parts)
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n")
export const taskRow = (channel: Channel, task: Task, more = ""): string => `- ${link(wordsPlain(task.title, channel.nicknames), `kiwi-task:${task.id}`)}${more}`
export const prTail = (pr: PullRequest): string => `${pr.state === "draft" || pr.state === "closed" ? ` · ${pr.state}` : ""}${pr.checks === "none" || pr.state === "merged" ? "" : ` · ${pr.checks}`}`
const prRow = (pr: PullRequest): string => `- ${link(`#${pr.number} ${pr.title}`, `kiwi-pr:${pr.repo}/${pr.number}`)}${prTail(pr)}`

function owedWords(agent: Extract<CheckpointAgent, { state: "pending" }>): string {
  return [...agent.tasks.map((id) => `T${id}`), ...(agent.lead ? [t("panes.page.checkpoints.channel")] : [])].join(", ")
}

function checkpointWord(agent: CheckpointAgent | undefined): string {
  if (!agent) return ""
  if (agent.state === "saved") return ` · ${t("panes.page.checkpoints.saved")}`
  if (agent.state === "unreachable") return ` · ${t("panes.page.checkpoints.unreachable")}`
  return ` · ${t("panes.page.checkpoints.waiting", { items: owedWords(agent) })}`
}

function checkpointLines(channel: Channel, actions: Actions, m: Maker): string {
  const round = channel.checkpoints
  const can = channel.youOwn || !!channel.youTrusted
  const running = channel.people.filter((p) => p.kind === "agent" && p.reach === "running").map((p) => p.name)
  const ask = can ? main(m.act(t("panes.page.checkpoints.ask"), () => actions.askCheckpoints(channel.code, running))) : ""
  if (!round) return ask
  const count = (state: CheckpointAgent["state"]): number => round.agents.filter((a) => a.state === state).length
  const parts = [
    count("saved") ? t("panes.page.checkpoints.saved.count", { count: count("saved") }) : "",
    count("pending") ? t("panes.page.checkpoints.waiting.count", { count: count("pending") }) : "",
    count("unreachable") ? t("panes.page.checkpoints.unreachable.count", { count: count("unreachable") }) : "",
  ].filter(Boolean)
  const head = t(round.daily ? "panes.page.checkpoints.daily" : "panes.page.checkpoints.asked", { time: clock(round.at) })
  return join([ask, parts.length ? `${head}: ${parts.join(" · ")}` : head])
}

function agentsPage(channel: Channel, actions: Actions, m: Maker): string {
  const lanes = lanesOf(channel).map((lane) =>
    join([
      `## @${lane.person.name} · ${statusOf(lane.person, channel)}${checkpointWord(channel.checkpoints?.agents.find((a) => a.name === lane.person.name))}`,
      [...lane.current.map((x) => taskRow(channel, x, steps(x))), ...lane.next.map((x) => taskRow(channel, x, ` · ${t("panes.page.next").toLowerCase()}`)), ...lane.watching.map(prRow)].join("\n"),
    ])
  )
  return join([`# ${t("shell.channel.agents")}`, lanes.length ? checkpointLines(channel, actions, m) : "", ...lanes, lanes.length ? "" : t("panes.page.empty")])
}

function githubPage(channel: Channel): string {
  const prs = (channel.prs ?? []).filter((p) => p.state === "open" || p.state === "draft").map(prRow)
  const merged = (channel.prs ?? []).filter((p) => p.state === "merged").map(prRow)
  const issues = (channel.issues ?? []).filter((i) => i.state === "open").map((i) => `- ${link(`#${i.number} ${i.title}`, `kiwi-issue:${i.repo}/${i.number}`)}${i.task ? ` · T${i.task}` : ""}`)
  return join([
    `# ${t("shell.channel.github")}`,
    section(t("panes.page.prs"), prs),
    section(t("panes.page.issues"), issues),
    section(t("panes.page.done"), merged),
    prs.length + issues.length + merged.length ? "" : t("panes.page.empty"),
  ])
}

function boardText(channel: Channel, view: BoardView, actions: Actions): { md: string; seal: Seal } {
  const m = maker()
  const md = view.kind === "agents" ? agentsPage(channel, actions, m) : githubPage(channel)
  return { md, seal: m.seal }
}

export function PageText({ channel, md, seal, fields = NO_FIELDS, look }: { channel: Channel; md: string; seal: Seal; fields?: ReadonlyMap<string, () => ReactNode>; look?: Partial<Lookup> }) {
  const names = useNames(channel)
  const tasks = useTaskIds(channel)
  const { go } = useAct()
  const text = useMemo(() => wrote(md), [md])
  const find = useLookup(channel)
  const draw = useMemo(() => pieces({ ...find, ...look }, undefined, seal.owns, (name) => fields.get(name)?.()), [find, seal, fields, look])
  const code = channel.code
  const specs = channel.specs
  const onPage = useCallback(
    (url: string) => {
      if (url.startsWith("kiwi-do:")) return seal.run(url)
      const gh = /^kiwi-(pr|issue):(.+)\/(\d+)$/.exec(url)
      if (gh) return go({ to: "panel", panel: { kind: gh[1] === "pr" ? "pr" : "issue", repo: gh[2]!, number: Number(gh[3]) } })
      const to = url.slice("kiwi-page:".length)
      const spec = /^spec:(\d+)(?::(spec|inside|result))?$/.exec(to)
      if (spec) return go({ to: "spec", ask: Number(spec[1]), part: spec[2] === "inside" || spec[2] === "result" ? spec[2] : "spec" })
      if (to === "specs") return go({ to: "spec", ask: null })
      if (to === "agents" || to === "github" || to === "needs") return go({ to: "tab", tab: to })
    },
    [seal, go]
  )
  const onMessage = useCallback((seq: number) => (specs?.some((s) => s.ask === seq) ? go({ to: "spec", ask: seq, part: "spec" }) : openMessage(code, seq)), [specs, go, code])
  return <Body text={text} seq={Number.MAX_SAFE_INTEGER} names={names} tasks={tasks} onImage={openImage} onMessage={onMessage} onPage={onPage} draw={draw} />
}

export function PageFrame({ kind, children, more }: { kind: string; children: ReactNode; more?: ReactNode }) {
  return (
    <div className={`page is-${kind}`}>
      <article className="page-text">{children}</article>
      {more}
    </div>
  )
}

export function Page({ channel, view }: { channel: Channel; view: View }) {
  if (view.kind === "needs")
    return (
      <Suspense fallback={null}>
        <NeedsYou channel={channel} />
      </Suspense>
    )
  if (view.kind === "specs" || view.kind === "spec")
    return (
      <Suspense fallback={null}>
        <SpecsView channel={channel} />
      </Suspense>
    )
  return <Board channel={channel} view={view} />
}

function Board({ channel, view }: { channel: Channel; view: BoardView }) {
  const { app } = useApp()
  const tick = useNow(TASK_TICK_MS)
  const built = useSightMemo(channel, (seen) => boardText(seen, view, app.actions), [view, app.actions, tick, wordsVersion()])
  return (
    <PageFrame kind={view.kind}>
      <PageText channel={channel} md={built.md} seal={built.seal} />
    </PageFrame>
  )
}
