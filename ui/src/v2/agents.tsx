import "~/i18n/en/v2"
import "~/i18n/en/shell-view"
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react"
import { harnessName } from "@kiwi/app/harness.ts"
import { cleanNeeds, fits } from "@kiwi/core/needs.ts"
import { NO_AREA, type Score } from "@kiwi/core/outcomes.ts"
import { prefFor, ROLE_NAMES, rolesOf } from "@kiwi/core/roles.ts"
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import type { AgentDoing } from "@kiwi/core/agent-session.ts"

import { endedWhy, stateIn, tickOf } from "~/agent-state"
import { cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { UNDO_HOLD_MS } from "~/kit/hold"
import { lineOf, tally } from "~/v2/lead-state"
import { AgentPeek, usePeek } from "~/v2/agent-peek"
import { busySince, nowLine } from "~/v2/now-line"
import { useDoingNow } from "~/live/doing-now"
import { makeHolds, type Held } from "~/v2/agent-holds"
import { Spin } from "~/v2/spin"
import { forgetJoined, forgetStarting, hasJoined, isLate, spawnIn, startingIn, subscribeStarting, undoStarting, type Starting } from "~/v2/spawning"
import { HarnessLogo } from "~/kit/harness-logo"
import { spawnChoices } from "~/live/harness-rows"
import type { Channel, Person } from "~/model"
import { showMenu } from "~/kit/menu-open"
import { ago, useElapsedNow, useNow } from "~/kit/time"
import { sameWhere, useAct, useApp, useGo, useNav, useGoToType } from "~/nav"
import { seatRoot, shown } from "~/names"
import { GENERAL, setStartCard } from "~/v2/first-ask"
import { agentGo } from "~/v2/lead-place"
import { wantsLead } from "~/v2/parts"
import { PlaceTray } from "~/v2/remote-place"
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

const AGE_TICK_MS = 30_000

function AgentRow({
  channel,
  person,
  doing,
  held,
  onStop,
  onSwitch,
  onUndo,
}: {
  channel: Channel
  person: Person
  doing?: AgentDoing | undefined
  held?: Held | undefined
  onStop?: () => void
  onSwitch?: (harness: SpawnHarness) => void
  onUndo?: () => void
}) {
  const go = useGo()
  const goToType = useGoToType()
  const nav = useNav()
  const { actions } = useAct()
  const state = stateIn(channel, person)
  const line = lineOf(state)
  const busy = doing ? doing.working : state.kind === "working"
  const now = useElapsedNow(busySince(person, doing), busy, tickOf(person) ?? AGE_TICK_MS)
  const doingNow = nowLine(state, person, doing, now)
  const limit = limitOf(person, state.kind === "ended")
  const working = doingNow.busy
  const off = state.kind === "ended" || person.presence === "offline"
  const change = held && (held.kind === "stop" ? t("v2.agents.stopping") : t("v2.agents.switching"))
  const facts = [line.why, person.harness ? harnessName(person.harness) : undefined, person.model, person.machine].filter((f): f is string => !!f)
  const row = useRef<HTMLDivElement>(null)
  const peek = usePeek(row)
  const target = agentGo(channel, person.name)
  const where = target.to === "where" ? target.where : null
  const current = !!where && nav.tab === "chat" && sameWhere(nav.where, where)
  const unread = channel.directs.find((d) => d.with === seatRoot(channel, person.name))?.unread ?? 0
  return (
    <div ref={row} className={cx("v2-rail-row v2-agent-row", current && "is-current", held && "is-held")} style={held ? holdStyle : undefined}>
      <button
        type="button"
        className="v2-agent-open"
        aria-description={facts.join(", ") || undefined}
        {...peek.on}
        aria-current={current ? "page" : undefined}
        onClick={() => goToType(channel.code, target)}
        onContextMenu={(e) =>
          showMenu(e, shown(person), (x) => [
            unread > 0 ? [{ label: t("shell.sidebar.mark.read"), run: () => actions.markRead(channel.code, { kind: "dm", with: seatRoot(channel, person.name) }) }] : [],
            x.personItems({ channel, go }, person),
          ])
        }
      >
        <span className={cx("v2-rail-logo", working && "is-working", off && "is-off")}>
          <HarnessLogo key={held?.kind === "switch" ? held.to : person.harness} harness={held?.kind === "switch" ? held.to : person.harness} size={14} />
        </span>
        <span className="v2-rail-text">
          <span className="v2-agent-head">
            <span className="v2-rail-name">{shown(person)}</span>
            {!held && doingNow.at && <span className="v2-agent-age num">{working ? tally(now - doingNow.at) : ago(doingNow.at, now)}</span>}
          </span>
          <span className={cx("v2-rail-meta v2-agent-now", working && "is-live", !held && doingNow.trouble && "is-needs")}>
            {working && !held && <Spin />}
            {change ?? doingNow.text}
          </span>
        </span>
        {unread > 0 && <span className="v2-rail-count num is-needs">{unread}</span>}
      </button>
      {peek.box && !held && <AgentPeek code={channel.code} agent={person.name} hosted={!!doing} line={doingNow} facts={facts} box={peek.box} />}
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

export function AgentList({ channel, tray, canSpawn = true, onPick = (then) => then() }: { channel: Channel; tray?: boolean; canSpawn?: boolean; onPick?: (then: () => void) => void }) {
  const { app } = useApp()
  const agents = shownAgents(channel)
  const doing = useDoingNow(channel.code)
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
  return (
    <>
      {tray && channel.youOwn && <SpawnTray channel={channel} starting={shownStarting.filter((s) => !s.late)} canSpawn={canSpawn} onSpawn={spawn} onPick={onPick} />}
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
              doing={doing?.get(p.name)}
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

function SpawnTray({
  channel,
  starting,
  canSpawn,
  onSpawn,
  onPick,
}: {
  channel: Channel
  starting: readonly Starting[]
  canSpawn: boolean
  onSpawn: (role: string, harness: SpawnHarness) => void
  onPick: (then: () => void) => void
}) {
  const go = useGo()
  const startLead = () => {
    haptic("alignment")
    setStartCard(channel.code, "form")
    onPick(() => go({ to: "where", where: GENERAL }))
  }
  return (
    <div className="v2-spawn" role="group" aria-label={t("v2.spawn.title")}>
      {wantsLead(channel) && (
        <button type="button" className="v2-spawn-chip v2-spawn-lead" onClick={startLead}>
          {t("v2.new.start")}
        </button>
      )}
      {(canSpawn ? spawnChips(channel.facts) : []).map(({ role, harness, model, effort }) => {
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
      {canSpawn && <PlaceTray code={channel.code} />}
      <button type="button" className="v2-spawn-chip is-quiet" onClick={() => onPick(() => go({ to: "modal", modal: { kind: "add-agent" } }))}>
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
