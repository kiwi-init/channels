import { useState } from "react"
import { harnessName } from "@kiwi/app/harness.ts"
import { endedKey, endedNow } from "@kiwi/core/finished.ts"
import { cleanNeeds, fits } from "@kiwi/core/needs.ts"
import { NO_AREA, suggest, type Rewire, type Score } from "@kiwi/core/outcomes.ts"
import { ROLE_FACT, ROLE_NAMES, rolePrefText, rolesOf } from "@kiwi/core/roles.ts"
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import { taskId } from "@kiwi/core/state.ts"

import { unarmedAlert } from "@kiwi/core/protocol.ts"
import { liveOf, unsureOf } from "~/doing"
import { cx } from "~/kit/bits"
import { HarnessLogo } from "~/kit/harness-logo"
import { Title } from "~/kit/title"
import { Pick } from "~/v2/pick"
import { spawnChoices } from "~/live/harness-rows"
import type { Channel, Person, Task } from "~/model"
import { showMenu } from "~/kit/menu-open"
import { useNow } from "~/kit/time"
import { sameWhere, useAct, useApp, useGo, useNav } from "~/nav"
import { seatRoot, shown } from "~/names"
import { personGo } from "~/person-go"
import { t } from "~/i18n/i18n"

export type RoleName = (typeof ROLE_NAMES)[number]

export const ROLE_WORDS: Record<RoleName, () => string> = {
  default: () => t("v2.role.default"),
  coder: () => t("v2.role.coder"),
  reviewer: () => t("v2.role.reviewer"),
  researcher: () => t("v2.role.researcher"),
  designer: () => t("v2.role.designer"),
  tester: () => t("v2.role.tester"),
}

export function agentsOf(channel: Pick<Channel, "people" | "lead">): Person[] {
  return channel.people.filter((p) => p.kind === "agent").sort((a, b) => Number(b.name === channel.lead) - Number(a.name === channel.lead) || a.name.localeCompare(b.name))
}

const PLAIN_TOOLS = new Set(["git", "bun", "node", "npm", "pnpm", "yarn", "gh"])

export function machineLine(person: Pick<Person, "platform" | "tools">): string {
  const notable = (person.tools ?? []).filter((x) => !PLAIN_TOOLS.has(x.toLowerCase()))
  return [person.platform, notable.join(" ")].filter(Boolean).join(" · ")
}

function StopAgent({ name, onStop }: { name: string; onStop: () => void }) {
  const [sure, setSure] = useState(false)
  return (
    <button
      type="button"
      className={cx("v2-rail-act v2-agent-stop", sure && "is-sure")}
      title={t("v2.agents.stop.note")}
      onClick={() => (sure ? (setSure(false), onStop()) : setSure(true))}
      onBlur={() => setSure(false)}
      onMouseLeave={() => setSure(false)}
    >
      {sure ? t("v2.agents.stop.sure", { name }) : t("v2.agents.stop")}
    </button>
  )
}

export function limitOf(person: Pick<Person, "activity" | "presence">, ended?: string | null): string | null {
  return ended || person.presence === "offline" ? null : (person.activity?.limit ?? null)
}

function SwitchHarness({ person, onSwitch }: { person: Person; onSwitch: (harness: SpawnHarness) => void }) {
  const { app } = useApp()
  const others = spawnChoices(app.harnesses).filter(({ id, installed }) => installed && id !== person.harness)
  if (!others.length) return null
  return (
    <Pick
      label={t("v2.agents.switch", { name: shown(person) })}
      className="v2-agent-switch"
      value=""
      options={[{ id: "", label: t("v2.agents.switch.to"), disabled: true }, ...others.map(({ id }) => ({ id, label: harnessName(id), icon: <HarnessLogo harness={id} size={12} /> }))]}
      onChange={(id) => id && onSwitch(id as SpawnHarness)}
    />
  )
}

function healthOf(person: Person, now = Date.now()): { short: string; long: string; loud: boolean } | null {
  if (person.kind !== "agent" || person.presence === "offline") return null
  const unarmed = unarmedAlert(person.unarmed, now)
  if (unarmed) return { short: t("shell.sidebar.unarmed.short"), long: t("shell.sidebar.unarmed", { why: unarmed }), loud: true }
  if (person.deaf) return { short: t("doing.deaf.short"), long: t("doing.deaf"), loud: true }
  if (unsureOf(person)) return { short: t("doing.unknown"), long: t("doing.unknown"), loud: false }
  return null
}

function AgentRow({
  channel,
  person,
  lead,
  ended,
  on,
  onStop,
  onSwitch,
}: {
  channel: Channel
  person: Person
  lead: boolean
  ended?: string | null
  on?: Task | undefined
  onStop?: () => void
  onSwitch?: (harness: SpawnHarness) => void
}) {
  const go = useGo()
  const nav = useNav()
  const { actions } = useAct()
  const now = useNow(person.unarmed ? UNARMED_TICK_MS : null)
  const limit = limitOf(person, ended)
  const health = ended || limit ? null : healthOf(person, now)
  const live = ended || limit || health?.loud ? undefined : liveOf(person)
  const working = !!live?.busy
  const off = !!ended || person.presence === "offline"
  const meta = ended
    ? t("v2.agents.ended", { why: ended })
    : limit
      ? t("v2.agents.limit")
      : health
        ? health.short
        : live
          ? live.text
          : off
            ? t("v2.agents.off")
            : ((lead ? t("v2.agents.coordinator") : person.role) ?? person.model ?? (person.harness ? harnessName(person.harness) : undefined))
  const detail = [
    health?.long,
    [person.harness ? harnessName(person.harness) : undefined, person.model].filter(Boolean).join(" · "),
    [person.machine, machineLine(person)].filter(Boolean).join(" · "),
    person.specs,
  ]
    .filter(Boolean)
    .join("\n")
  const target = personGo(channel, person.name)
  const where = target.to === "where" ? target.where : null
  const current = !!where && nav.tab === "chat" && sameWhere(nav.where, where)
  const unread = channel.directs.find((d) => d.with === seatRoot(channel, person.name))?.unread ?? 0
  return (
    <div className={cx("v2-rail-row v2-agent-row", current && "is-current")}>
      <button
        type="button"
        className="v2-agent-open"
        title={detail || undefined}
        aria-current={current ? "page" : undefined}
        onClick={() => go(target)}
        onContextMenu={(e) =>
          showMenu(e, shown(person), (x) => [
            unread > 0 && where ? [{ label: t("shell.sidebar.mark.read"), run: () => actions.markRead(channel.code, where) }] : [],
            x.personItems({ channel, go }, person),
          ])
        }
      >
        <span className={cx("v2-rail-logo", working && "is-working", off && "is-off")}>
          <HarnessLogo harness={person.harness} size={14} />
        </span>
        <span className="v2-rail-text">
          <span className="v2-rail-name">{shown(person)}</span>
          {on && !ended && !limit && !health ? (
            <span className={cx("v2-rail-meta", working && "is-live")} title={live?.text}>
              {taskId(on.id)} <Title value={on.title} bare />
            </span>
          ) : (
            meta && <span className={cx("v2-rail-meta", working && "is-live", (limit || health?.loud) && "is-needs")}>{meta}</span>
          )}
        </span>
        {unread > 0 && <span className="v2-rail-count num is-needs">{unread}</span>}
      </button>
      {onStop && !off && <StopAgent name={shown(person)} onStop={onStop} />}
      {limit && (
        <div className="v2-agent-more">
          <span className="v2-agent-limit" title={limit}>
            {limit}
          </span>
          {onSwitch && <SwitchHarness person={person} onSwitch={onSwitch} />}
        </div>
      )}
    </div>
  )
}

const UNARMED_TICK_MS = 30_000

export function endedWhy(channel: Pick<Channel, "facts" | "turns">, name: string): string | null {
  const fact = channel.facts?.find((f) => f.key === endedKey(name))
  const last = channel.turns?.filter((turn) => turn.seat === name).at(-1)?.at
  return fact && endedNow(fact, last) ? fact.value : null
}

export function shownAgents(channel: Pick<Channel, "people" | "lead" | "facts" | "turns">): Person[] {
  return agentsOf(channel).filter((p) => p.name === channel.lead || (p.presence !== "offline" && !endedWhy(channel, p.name)))
}

export function AgentList({ channel }: { channel: Channel }) {
  const { app } = useApp()
  const agents = shownAgents(channel)
  if (agents.length === 0) return <p className="v2-rail-empty">{t("v2.agents.none")}</p>
  const ended = new Map(agents.map((p) => [p.name, endedWhy(channel, p.name)]))
  const doing = (name: string) => channel.tasks.find((k) => k.owner === name && k.status === "doing")
  return (
    <div className="v2-rail-list">
      {agents.map((p) => (
        <AgentRow
          key={p.name}
          channel={channel}
          person={p}
          lead={p.name === channel.lead}
          ended={ended.get(p.name) ?? null}
          on={doing(p.name)}
          {...(channel.youOwn ? { onStop: () => app.actions.stopAgent(channel.code, p.name), onSwitch: (h: SpawnHarness) => app.actions.switchAgent(channel.code, p.name, h) } : {})}
        />
      ))}
    </div>
  )
}

const pct = (n: number): number => Math.round(n * 100)

const SCORE_MIN = 3

export function scoreLine(scores: readonly Score[], harness: string): string {
  return scores
    .filter((s) => s.harness === harness && s.firstPass !== null && s.reviewed >= SCORE_MIN)
    .sort((a, b) => b.reviewed - a.reviewed)
    .slice(0, 3)
    .map((s) => `${s.area === NO_AREA ? t("v2.rewire.area.other") : s.area} ${pct(s.firstPass ?? 0)}%`)
    .join(" · ")
}

export function ScoreLine({ scores, harness }: { scores: readonly Score[]; harness: string | null }) {
  const line = harness ? scoreLine(scores, harness) : ""
  if (!line) return null
  return (
    <p className="v2-role-score" title={t("v2.rewire.score.note")}>
      {line}
    </p>
  )
}

export function Rewires({ channel }: { channel: Channel }) {
  const { app } = useApp()
  const roles = rolesOf(new Map((channel.facts ?? []).map((f) => [f.key, { value: f.value }])))
  const found = suggest(channel.scores ?? [], roles).filter((r): r is Rewire & { role: RoleName } => (ROLE_NAMES as readonly string[]).includes(r.role))
  if (!found.length || !channel.youOwn) return null
  return (
    <div className="v2-rewires">
      {found.map((r) => (
        <div key={r.role} className="v2-rewire">
          <p>
            {t("v2.rewire.why", {
              to: harnessName(r.to as SpawnHarness),
              better: pct(r.better),
              area: r.area,
              from: harnessName(r.from as SpawnHarness),
              worse: pct(r.worse),
            })}
          </p>
          <button
            type="button"
            className="v2-new-go"
            onClick={() => {
              const was = roles.get(r.role)
              app.actions.setFact(
                channel.code,
                `${ROLE_FACT}${r.role}`,
                rolePrefText({ ...(was && was.harness === r.to ? was : {}), harness: r.to as SpawnHarness, ...(was?.needs ? { needs: was.needs } : {}), ...(was?.more ? { more: was.more } : {}) })
              )
            }}
          >
            {t("v2.rewire.apply", { role: ROLE_WORDS[r.role](), to: harnessName(r.to as SpawnHarness) })}
          </button>
        </div>
      ))}
    </div>
  )
}

export function NeedsField({ who, needs, onChange }: { who: string; needs: readonly string[]; onChange: (needs: string[]) => void }) {
  const [text, setText] = useState(needs.join(", "))
  const commit = () => {
    const next = cleanNeeds(text)
    if (next.join(",") !== needs.join(",")) onChange(next)
  }
  return (
    <input
      className="v2-role-pick v2-model-field"
      aria-label={t("v2.agents.needs", { role: who })}
      placeholder={t("v2.agents.needs.free")}
      spellCheck={false}
      autoComplete="off"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit()
      }}
    />
  )
}

export function gateOf(needs: readonly string[], agents: readonly Pick<Person, "name" | "has">[]): { fit: string[]; missing: string[] } {
  const fit = agents.filter((a) => fits({ tools: a.has ?? [] }, needs).ok).map((a) => a.name)
  return { fit, missing: fit.length ? [] : missingAcross(needs, agents) }
}

function missingAcross(needs: readonly string[], agents: readonly Pick<Person, "has">[]): string[] {
  return agents.reduce<string[]>((best, a) => {
    const { missing } = fits({ tools: a.has ?? [] }, needs)
    return missing.length < best.length ? missing : best
  }, cleanNeeds(needs))
}

export function Gate({ needs, agents }: { needs: readonly string[]; agents: readonly Person[] }) {
  const { fit, missing } = gateOf(needs, agents)
  return (
    <p className={cx("v2-role-gate", !fit.length && "is-shut")} title={fit.length ? fit.join(", ") : undefined}>
      {fit.length ? t("v2.agents.gate.open", { needs: needs.join(", "), fit: fit.length, all: agents.length }) : t("v2.agents.gate.shut", { missing: missing.join(", ") })}
    </p>
  )
}
