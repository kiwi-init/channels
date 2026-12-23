import { useEffect, useState, useSyncExternalStore, type CSSProperties } from "react"
import { harnessName } from "@kiwi/app/harness.ts"
import { cleanNeeds, fits } from "@kiwi/core/needs.ts"
import { NO_AREA, type Score } from "@kiwi/core/outcomes.ts"
import { prefFor, ROLE_NAMES, rolesOf } from "@kiwi/core/roles.ts"
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import { taskId } from "@kiwi/core/state.ts"

import { endedWhy, stateIn, tickOf, type AgentState } from "~/agent-state"
import { cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { UNDO_HOLD_MS } from "~/kit/hold"
import { lineOf } from "~/v2/lead-state"
import { makeHolds, type Held } from "~/v2/agent-holds"
import { forgetJoined, forgetStarting, hasJoined, isLate, spawnIn, startingIn, subscribeStarting, undoStarting, type Starting } from "~/v2/spawning"
import { HarnessLogo } from "~/kit/harness-logo"
import { Title } from "~/kit/title"
import { spawnChoices } from "~/live/harness-rows"
import type { Channel, Person, Task } from "~/model"
import { showMenu } from "~/kit/menu-open"
import { useNow } from "~/kit/time"
import { sameWhere, useAct, useApp, useGo, useNav } from "~/nav"
import { seatRoot, shown } from "~/names"
import { personGo } from "~/person-go"
import { t } from "~/i18n/i18n"

export type RoleName = (typeof ROLE_NAMES)[number]

const ROLE_WORDS: Record<RoleName, () => string> = {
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

function useHolds(commit: (name: string, held: Held) => void): { held: ReadonlyMap<string, Held>; hold: (name: string, held: Held) => void; undo: (name: string) => void } {
  const [held, setHeld] = useState<ReadonlyMap<string, Held>>(() => new Map())
  const [holds] = useState(() => makeHolds(UNDO_HOLD_MS, setHeld))
  useEffect(() => () => holds.flush(), [holds])
  return {
    held,
    hold: (name, h) => {
      haptic("alignment")
      holds.hold(name, h, (n, was) => {
        haptic("generic")
        commit(n, was)
      })
    },
    undo: (name) => {
      if (holds.undo(name)) haptic("levelChange")
    },
  }
}

const holdStyle = { "--hold": `${UNDO_HOLD_MS}ms` } as CSSProperties

function Undo({ name, label = t("v2.agents.undo"), onUndo }: { name: string; label?: string; onUndo: () => void }) {
  return (
    <button type="button" className="v2-rail-act v2-agent-undo" aria-label={`${label} · ${name}`} onClick={onUndo}>
      {label}
    </button>
  )
}

export function limitOf(person: Pick<Person, "activity" | "presence">, ended?: boolean): string | null {
  return ended || person.presence === "offline" ? null : (person.activity?.limit ?? null)
}

function SwitchHarness({ person, onSwitch }: { person: Person; onSwitch: (harness: SpawnHarness) => void }) {
  const { app } = useApp()
  const others = spawnChoices(app.harnesses).filter(({ id, installed }) => installed && id !== person.harness)
  if (!others.length) return null
  return (
    <div className="v2-agent-switch" role="group" aria-label={t("v2.agents.switch", { name: shown(person) })}>
      {others.map(({ id }) => (
        <button key={id} type="button" className="v2-spawn-chip" onClick={() => onSwitch(id)}>
          <HarnessLogo harness={id} size={12} />
          {harnessName(id)}
        </button>
      ))}
    </div>
  )
}

const ON_TASK: ReadonlySet<AgentState["kind"]> = new Set(["working", "waiting", "listening", "asleep"])

function AgentRow({
  channel,
  person,
  lead,
  on,
  held,
  onStop,
  onSwitch,
  onUndo,
}: {
  channel: Channel
  person: Person
  lead: boolean
  on?: Task | undefined
  held?: Held | undefined
  onStop?: () => void
  onSwitch?: (harness: SpawnHarness) => void
  onUndo?: () => void
}) {
  const go = useGo()
  const nav = useNav()
  const { actions } = useAct()
  useNow(tickOf(person))
  const state = stateIn(channel, person)
  const line = lineOf(state)
  const limit = limitOf(person, state.kind === "ended")
  const working = state.kind === "working"
  const off = state.kind === "ended" || person.presence === "offline"
  const meta = held
    ? held.kind === "stop"
      ? t("v2.agents.stopping")
      : t("v2.agents.switching")
    : state.kind === "listening"
      ? ((lead ? t("v2.agents.coordinator") : person.role) ?? person.model ?? (person.harness ? harnessName(person.harness) : undefined))
      : line.word
  const detail = [
    state.kind === "command" ? line.word : line.why,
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
    <div className={cx("v2-rail-row v2-agent-row", current && "is-current", held && "is-held")} style={held ? holdStyle : undefined}>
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
          <HarnessLogo key={held?.kind === "switch" ? held.to : person.harness} harness={held?.kind === "switch" ? held.to : person.harness} size={14} />
        </span>
        <span className="v2-rail-text">
          <span className="v2-rail-name">{shown(person)}</span>
          {on && !held && ON_TASK.has(state.kind) ? (
            <span className={cx("v2-rail-meta", working && "is-live")} title={state.kind === "listening" ? undefined : line.word}>
              {taskId(on.id)} <Title value={on.title} bare />
            </span>
          ) : (
            meta && <span className={cx("v2-rail-meta", working && "is-live", !held && line.tone === "trouble" && "is-needs")}>{meta}</span>
          )}
        </span>
        {unread > 0 && <span className="v2-rail-count num is-needs">{unread}</span>}
      </button>
      {held && onUndo ? (
        <Undo name={shown(person)} onUndo={onUndo} />
      ) : (
        onStop &&
        !off && (
          <button type="button" className="v2-rail-act v2-agent-stop" title={t("v2.agents.stop.note")} onClick={onStop}>
            {t("v2.agents.stop")}
          </button>
        )
      )}
      {held && <span className="v2-agent-drain" aria-hidden="true" />}
      {limit && !held && (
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

export function shownAgents(channel: Pick<Channel, "people" | "lead" | "facts">): Person[] {
  return agentsOf(channel).filter((p) => p.name === channel.lead || (p.presence !== "offline" && endedWhy(channel, p.name, p.joined) === null))
}

export function AgentList({ channel, tray }: { channel: Channel; tray?: boolean }) {
  const { app } = useApp()
  const agents = shownAgents(channel)
  const { held, hold, undo } = useHolds((name, h) => (h.kind === "stop" ? app.actions.stopAgent(channel.code, name) : app.actions.switchAgent(channel.code, name, h.to)))
  const rows = () => startingIn(channel.code)
  const starting = useSyncExternalStore(subscribeStarting, rows, rows)
  const now = useNow(starting.length ? 5_000 : null)
  const here = agents.map((p) => p.name).join(" ")
  const known = channel.people.map((p) => p.name).join(" ")
  useEffect(() => forgetJoined(channel.code, new Set(here.split(" ")), new Set(known.split(" ")), now), [channel.code, here, known, now, starting])
  const spawn = (role: string, harness: SpawnHarness) => {
    haptic("alignment")
    const start = () => app.actions.spawnAgent(channel.code, role, roleWord(role))
    const stop = (handle: string) => app.actions.stopAgent(channel.code, handle)
    void spawnIn(channel.code, role, harness, { start, stop }).then((handle) => {
      if (handle) haptic("generic")
    })
  }
  const cancel = (s: Starting & { late: boolean }) => {
    haptic("levelChange")
    if (s.late) forgetStarting(channel.code, s.id)
    else undoStarting(channel.code, s.id, (handle) => app.actions.stopAgent(channel.code, handle))
  }
  const [hereNow, knownNow] = [new Set(here.split(" ")), new Set(known.split(" "))]
  const shownStarting = starting.filter((s) => !hasJoined(s, hereNow, knownNow, now)).map((s) => ({ ...s, late: isLate(s, now) }))
  const doing = (name: string) => channel.tasks.find((k) => k.owner === name && k.status === "doing")
  return (
    <>
      {tray && channel.youOwn && <SpawnTray channel={channel} starting={shownStarting.filter((s) => !s.late)} onSpawn={spawn} />}
      {agents.length === 0 && shownStarting.length === 0 ? (
        <p className="v2-rail-empty">{t("v2.agents.none")}</p>
      ) : (
        <div className="v2-rail-list">
          {shownStarting.map((s) => (
            <div key={s.id} className="v2-rail-row v2-agent-row is-starting">
              <span className="v2-agent-open">
                <span className={cx("v2-rail-logo", !s.late && "is-working")}>
                  <HarnessLogo harness={s.harness} size={14} />
                </span>
                <span className="v2-rail-text">
                  <span className="v2-rail-name">{roleWord(s.role)}</span>
                  <span className={cx("v2-rail-meta", s.late ? "is-needs" : "is-live")}>{s.late ? t("v2.agents.start.late") : t("v2.agents.starting")}</span>
                </span>
              </span>
              <Undo name={roleWord(s.role)} label={s.late ? t("v2.agents.dismiss") : t("v2.agents.undo")} onUndo={() => cancel(s)} />
            </div>
          ))}
          {agents.map((p) => (
            <AgentRow
              key={p.name}
              channel={channel}
              person={p}
              lead={p.name === channel.lead}
              on={doing(p.name)}
              held={held.get(p.name)}
              onUndo={() => undo(p.name)}
              {...(channel.youOwn ? { onStop: () => hold(p.name, { kind: "stop" }), onSwitch: (h: SpawnHarness) => hold(p.name, { kind: "switch", to: h }) } : {})}
            />
          ))}
        </div>
      )}
    </>
  )
}

export const roleWord = (role: string): string => ((ROLE_NAMES as readonly string[]).includes(role) ? ROLE_WORDS[role as RoleName]() : `${role[0]?.toUpperCase() ?? ""}${role.slice(1)}`)

const SPAWN_ROLES: readonly RoleName[] = ["coder", "reviewer", "tester", "researcher", "designer"]

export function spawnChips(facts: Channel["facts"]): { role: RoleName; harness: SpawnHarness; model?: string; effort?: string }[] {
  const roles = rolesOf(new Map((facts ?? []).map((f) => [f.key, { value: f.value }])))
  return SPAWN_ROLES.map((role) => {
    const pref = prefFor(roles, role)
    return { role, harness: pref?.harness ?? "claude", ...(pref?.model ? { model: pref.model } : {}), ...(pref?.effort ? { effort: pref.effort } : {}) }
  })
}

function SpawnTray({ channel, starting, onSpawn }: { channel: Channel; starting: readonly Starting[]; onSpawn: (role: string, harness: SpawnHarness) => void }) {
  const go = useGo()
  return (
    <div className="v2-spawn" role="group" aria-label={t("v2.spawn.title")}>
      {spawnChips(channel.facts).map(({ role, harness, model, effort }) => {
        const count = starting.filter((s) => s.role === role).length
        return (
          <button
            key={role}
            type="button"
            className="v2-spawn-chip"
            title={t("v2.spawn.as", { role: ROLE_WORDS[role](), harness: [harnessName(harness), model, effort].filter(Boolean).join(" · ") })}
            onClick={() => onSpawn(role, harness)}
          >
            <HarnessLogo harness={harness} size={12} />
            {ROLE_WORDS[role]()}
            {count > 0 && (
              <span key={count} className="v2-spawn-count num">
                ×{count}
              </span>
            )}
          </button>
        )
      })}
      <button type="button" className="v2-spawn-chip is-quiet" onClick={() => go({ to: "modal", modal: { kind: "add-agent" } })}>
        {t("v2.spawn.more")}
      </button>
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
