import { type PointerEvent as ReactPointerEvent, useLayoutEffect, useMemo, useRef, useState } from "react"
import { harnessName } from "@kiwi/app/harness.ts"
import { readRoute, ROLE_FACT, ROLE_NAMES, rolePrefText, rolesOf, ROUTE_FACT, routeText, type RolePref } from "@kiwi/core/roles.ts"
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import { liveOf } from "~/doing"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { HarnessLogo } from "~/kit/harness-logo"
import { Icon } from "~/kit/icons"
import { kitOf, spawnChoices } from "~/live/harness-rows"
import type { Channel, Person } from "~/model"
import { shown } from "~/names"
import { useApp } from "~/nav"
import { agentsOf, endedWhy, Gate, NeedsField, Rewires, ROLE_WORDS, ScoreLine, type RoleName } from "~/v2/agents"
import { ModelPick } from "~/v2/model-pick"
import { Pick } from "~/v2/pick"

type Target = { kind: "agent"; person: Person } | { kind: "harness"; id: SpawnHarness; installed: boolean }

interface Cable {
  key: string
  from: string
  to: string
  role?: RoleName
  kind: "feed" | "agent" | "harness" | "inherited"
  order?: number
}

type Points = Map<string, { x: number; y: number }>

const FALLBACK: SpawnHarness = "claude"

const STATE_WORDS = { off: () => t("v2.route.off"), busy: () => t("v2.route.busy"), free: () => t("v2.route.free") } as const

const targetId = (target: Target): string => (target.kind === "agent" ? `a:${target.person.name}` : `h:${target.id}`)

const targetName = (target: Target): string => (target.kind === "agent" ? shown(target.person) : harnessName(target.id))

function curve(a: { x: number; y: number }, b: { x: number; y: number }): string {
  const mid = Math.max(24, (b.x - a.x) / 2)
  return `M ${a.x} ${a.y} C ${a.x + mid} ${a.y}, ${b.x - mid} ${b.y}, ${b.x} ${b.y}`
}

function measure(board: HTMLElement): Points {
  const box = board.getBoundingClientRect()
  const points: Points = new Map()
  for (const el of board.querySelectorAll<HTMLElement>("[data-port]")) {
    const r = el.getBoundingClientRect()
    points.set(el.dataset["port"]!, { x: r.left + r.width / 2 - box.left, y: r.top + r.height / 2 - box.top })
  }
  return points
}

function agentState(person: Person): "off" | "busy" | "free" {
  if (person.presence === "offline") return "off"
  return liveOf(person)?.busy ? "busy" : "free"
}

export function RoutingGraph({ channel }: { channel: Channel }) {
  const { app } = useApp()
  const facts = useMemo(() => new Map((channel.facts ?? []).map((f) => [f.key, { value: f.value }])), [channel.facts])
  const roles = useMemo(() => rolesOf(facts), [facts])
  const routeOf = (role: RoleName): string[] => readRoute(facts.get(`${ROUTE_FACT}${role}`)?.value ?? "")
  const lead = channel.people.find((p) => p.name === channel.lead)
  const invited = agentsOf(channel).filter((p) => p.name !== channel.lead && !endedWhy(channel, p.name))
  const base = roles.get("default")?.harness ?? FALLBACK
  const harnessOf = (role: RoleName): { id: SpawnHarness; own: boolean } => {
    const pref = roles.get(role)
    return pref ? { id: pref.harness, own: true } : { id: role === "default" ? FALLBACK : base, own: false }
  }
  const used = new Set(ROLE_NAMES.map((r) => harnessOf(r).id))
  const [more, setMore] = useState(false)
  const choices = spawnChoices(app.harnesses)
  const harnesses = choices.filter((c) => more || c.installed || used.has(c.id))
  const hidden = choices.length - harnesses.length
  const targets: Target[] = [...invited.map((person) => ({ kind: "agent" as const, person })), ...harnesses.map((c) => ({ kind: "harness" as const, id: c.id, installed: c.installed }))]

  const [picked, setPicked] = useState<RoleName>("default")
  const [drag, setDrag] = useState<{ role: RoleName; x: number; y: number; over: string | null } | null>(null)
  const board = useRef<HTMLDivElement>(null)
  const [points, setPoints] = useState<Points>(new Map())
  const shape = `${targets.map(targetId).join(",")}|${lead?.name ?? ""}`
  useLayoutEffect(() => {
    const el = board.current
    if (!el) return
    const update = () => setPoints(measure(el))
    update()
    const watch = new ResizeObserver(update)
    watch.observe(el)
    return () => watch.disconnect()
  }, [shape])

  const cables: Cable[] = []
  for (const role of ROLE_NAMES) {
    cables.push({ key: `feed:${role}`, from: "lead", to: `in:${role}`, role, kind: "feed" })
    routeOf(role).forEach((name, i) => {
      if (invited.some((p) => p.name === name)) cables.push({ key: `${role}:a:${name}`, from: `out:${role}`, to: `t:a:${name}`, role, kind: "agent", order: i + 1 })
    })
    const h = harnessOf(role)
    cables.push({ key: `${role}:h`, from: `out:${role}`, to: `t:h:${h.id}`, role, kind: h.own ? "harness" : "inherited" })
  }

  const savePref = (role: RoleName, next: RolePref | null) => {
    const key = `${ROLE_FACT}${role}`
    const was = roles.get(role)
    if (!next) return was && app.actions.clearFact(channel.code, key)
    const text = rolePrefText(next)
    if (!was || text !== rolePrefText(was)) app.actions.setFact(channel.code, key, text)
  }
  const saveRoute = (role: RoleName, names: readonly string[]) => {
    const key = `${ROUTE_FACT}${role}`
    const text = routeText(names)
    if (text) app.actions.setFact(channel.code, key, text)
    else if (facts.has(key)) app.actions.clearFact(channel.code, key)
  }
  const linked = (role: RoleName, target: Target): boolean => (target.kind === "agent" ? routeOf(role).includes(target.person.name) : roles.get(role)?.harness === target.id)
  const connect = (role: RoleName, target: Target) => {
    if (target.kind === "agent") return saveRoute(role, [...routeOf(role), target.person.name])
    const was = roles.get(role)
    if (was?.harness === target.id) return
    savePref(role, { harness: target.id, ...(was?.needs ? { needs: was.needs } : {}) })
  }
  const disconnect = (role: RoleName, target: Target) => {
    if (target.kind === "agent")
      return saveRoute(
        role,
        routeOf(role).filter((n) => n !== target.person.name)
      )
    savePref(role, null)
  }
  const toggle = (role: RoleName, target: Target) => (linked(role, target) ? disconnect(role, target) : connect(role, target))

  const at = (e: { clientX: number; clientY: number }) => {
    const box = board.current!.getBoundingClientRect()
    return { x: e.clientX - box.left, y: e.clientY - box.top }
  }
  const overTarget = (e: { clientX: number; clientY: number }): string | null => {
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-target]")
    return el?.dataset["target"] ?? null
  }
  const grab = (role: RoleName) => (e: ReactPointerEvent) => {
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    setPicked(role)
    setDrag({ role, ...at(e), over: null })
  }
  const move = (e: ReactPointerEvent) => drag && setDrag({ ...drag, ...at(e), over: overTarget(e) })
  const drop = (e: ReactPointerEvent) => {
    if (!drag) return
    const id = overTarget(e)
    const target = targets.find((x) => targetId(x) === id)
    if (target) connect(drag.role, target)
    setDrag(null)
  }

  const start = drag ? points.get(`out:${drag.role}`) : undefined
  const focus = drag?.role ?? picked

  return (
    <div className="v2-route">
      <Rewires channel={channel} />
      <div className="v2-route-board" ref={board} onPointerMove={move} onPointerUp={drop} onPointerCancel={() => setDrag(null)}>
        <svg className="v2-route-cables" aria-hidden="true">
          {cables.map((c) => {
            const a = points.get(c.from)
            const b = points.get(c.to)
            if (!a || !b) return null
            const lit = c.role === focus
            return (
              <g key={c.key} className={cx("v2-cable", `is-${c.kind}`, lit && "is-lit")}>
                <path d={curve(a, b)} />
                {c.order !== undefined && lit && (
                  <text x={b.x - 14} y={b.y - 6} className="num">
                    {c.order}
                  </text>
                )}
              </g>
            )
          })}
          {drag && start && (
            <g className="v2-cable is-drag is-lit">
              <path d={curve(start, drag)} />
            </g>
          )}
        </svg>

        <div className="v2-route-col is-lead">
          <h3 className="v2-route-head">{t("v2.agents.coordinator")}</h3>
          <div className="v2-route-node is-lead">
            <HarnessLogo harness={lead?.harness} size={16} />
            <span className="v2-route-text">
              <span className="v2-route-name">{lead ? shown(lead) : t("v2.channel.no.coordinator")}</span>
              {lead?.model && <span className="v2-route-meta">{lead.model}</span>}
            </span>
            <span className="v2-route-port" data-port="lead" />
          </div>
        </div>

        <div className="v2-route-col">
          <h3 className="v2-route-head">{t("v2.route.roles")}</h3>
          {ROLE_NAMES.map((role) => {
            const pref = roles.get(role)
            const h = harnessOf(role)
            const sent = routeOf(role).flatMap((n) => invited.filter((p) => p.name === n).map(shown))
            const meta = pref
              ? [harnessName(pref.harness), pref.model, pref.effort].filter(Boolean).join(" · ")
              : role === "default"
                ? harnessName(h.id)
                : t("v2.route.inherits", { harness: harnessName(h.id) })
            return (
              <div key={role} className={cx("v2-route-node is-role", role === picked && "is-picked", drag?.role === role && "is-held")}>
                <span className="v2-route-port is-in" data-port={`in:${role}`} />
                <button type="button" className="v2-route-hit" aria-pressed={role === picked} onClick={() => setPicked(role)}>
                  <span className="v2-route-text">
                    <span className="v2-route-name">{ROLE_WORDS[role]()}</span>
                    <span className="v2-route-meta">{sent.length > 0 ? t("v2.route.then.short", { agents: sent.join(", "), harness: harnessName(h.id) }) : meta}</span>
                  </span>
                </button>
                <span className="v2-route-port is-out is-grab" data-port={`out:${role}`} role="presentation" title={t("v2.route.drag", { role: ROLE_WORDS[role]() })} onPointerDown={grab(role)} />
              </div>
            )
          })}
        </div>

        <div className="v2-route-col is-targets">
          <h3 className="v2-route-head">{t("v2.route.invited")}</h3>
          {invited.length === 0 && <p className="v2-route-empty">{t("v2.route.invited.none")}</p>}
          {targets.map((target, i) => {
            const id = targetId(target)
            const on = linked(focus, target)
            const name = targetName(target)
            const state = target.kind === "agent" ? agentState(target.person) : null
            const first = target.kind === "harness" && targets[i - 1]?.kind !== "harness"
            return (
              <div key={id} className="v2-route-slot">
                {first && <h3 className="v2-route-head is-gap">{t("v2.route.ondemand")}</h3>}
                <button
                  type="button"
                  data-target={id}
                  className={cx("v2-route-node is-target", on && "is-on", drag?.over === id && "is-over", target.kind === "harness" && !target.installed && "is-missing")}
                  aria-pressed={on}
                  aria-label={t(on ? "v2.route.disconnect" : "v2.route.connect", { role: ROLE_WORDS[focus](), target: name })}
                  onClick={() => toggle(focus, target)}
                >
                  <span className="v2-route-port is-in" data-port={`t:${id}`} />
                  <HarnessLogo harness={target.kind === "agent" ? target.person.harness : target.id} size={16} />
                  <span className="v2-route-text">
                    <span className="v2-route-name">{name}</span>
                    <span className={cx("v2-route-meta", state === "busy" && "is-live")}>
                      {target.kind === "agent"
                        ? [STATE_WORDS[state ?? "free"](), target.person.harness ? harnessName(target.person.harness) : undefined].filter(Boolean).join(" · ")
                        : target.installed
                          ? t("v2.route.spawn")
                          : t("v2.agents.missing", { harness: name })}
                    </span>
                  </span>
                </button>
              </div>
            )
          })}
          {(hidden > 0 || more) && (
            <button type="button" className="v2-rail-more" aria-expanded={more} onClick={() => setMore((was) => !was)}>
              <span>{more ? t("v2.route.fewer") : t("v2.route.more", { count: hidden })}</span>
              <Icon name={more ? "down" : "chevron"} size={11} />
            </button>
          )}
        </div>
      </div>
      <RoleEditor
        key={`${channel.code}:${picked}`}
        channel={channel}
        role={picked}
        route={routeOf(picked)}
        invited={invited}
        pref={roles.get(picked) ?? null}
        base={harnessOf(picked).id}
        onPref={(next) => savePref(picked, next)}
        onRoute={(names) => saveRoute(picked, names)}
      />
    </div>
  )
}

function RoleEditor({
  channel,
  role,
  route,
  invited,
  pref,
  base,
  onPref,
  onRoute,
}: {
  channel: Channel
  role: RoleName
  route: readonly string[]
  invited: readonly Person[]
  pref: RolePref | null
  base: SpawnHarness
  onPref: (next: RolePref | null) => void
  onRoute: (names: string[]) => void
}) {
  const { app } = useApp()
  const who = ROLE_WORDS[role]()
  const people = route.flatMap((name) => invited.filter((p) => p.name === name))
  return (
    <section className="v2-route-edit" aria-label={who}>
      <h3 className="v2-route-edit-title">{who}</h3>
      <div className="v2-route-step">
        <h4>{t("v2.route.first")}</h4>
        {people.length === 0 ? (
          <p className="v2-route-empty">{t("v2.route.first.none", { role: who })}</p>
        ) : (
          <ol className="v2-route-order">
            {people.map((p, i) => (
              <li key={p.name}>
                <span className="v2-route-rank num">{i + 1}</span>
                <HarnessLogo harness={p.harness} size={14} />
                <span className="v2-grow">{shown(p)}</span>
                {i > 0 && (
                  <button
                    type="button"
                    className="v2-glyph-btn"
                    aria-label={t("v2.route.earlier", { name: shown(p) })}
                    title={t("v2.route.earlier", { name: shown(p) })}
                    onClick={() => onRoute([...people.slice(0, i - 1).map((x) => x.name), p.name, people[i - 1]!.name, ...people.slice(i + 1).map((x) => x.name)])}
                  >
                    <Icon name="up" size={12} />
                  </button>
                )}
                <button
                  type="button"
                  className="v2-glyph-btn"
                  aria-label={t("v2.route.disconnect", { role: who, target: shown(p) })}
                  title={t("v2.route.disconnect", { role: who, target: shown(p) })}
                  onClick={() => onRoute(people.filter((x) => x.name !== p.name).map((x) => x.name))}
                >
                  <Icon name="close" size={12} />
                </button>
              </li>
            ))}
          </ol>
        )}
      </div>
      <div className="v2-route-step">
        <h4>{t("v2.route.then")}</h4>
        <div className="v2-route-fields">
          <Pick
            label={t("v2.agents.harness", { role: who })}
            value={pref?.harness ?? ""}
            options={[
              { id: "", label: role === "default" ? harnessName(base) : t("v2.agents.same"), icon: <HarnessLogo harness={base} size={12} /> },
              ...spawnChoices(app.harnesses).map(({ id, installed }) => ({
                id,
                label: harnessName(id),
                icon: <HarnessLogo harness={id} size={12} />,
                disabled: !installed && pref?.harness !== id,
                ...(installed ? {} : { note: t("v2.agents.missing", { harness: harnessName(id) }) }),
              })),
            ]}
            onChange={(id) => onPref(id ? { harness: id as SpawnHarness, ...(pref?.needs ? { needs: pref.needs } : {}) } : null)}
          />
          {pref && (
            <ModelPick
              kit={kitOf(app.harnesses, pref.harness)}
              who={who}
              chosen={{ ...(pref.model ? { model: pref.model } : {}), ...(pref.effort ? { effort: pref.effort } : {}) }}
              onChange={(c) => onPref({ harness: pref.harness, ...(c.model ? { model: c.model } : {}), ...(c.effort ? { effort: c.effort } : {}), ...(pref.needs ? { needs: pref.needs } : {}) })}
            />
          )}
          {pref && <NeedsField key={(pref.needs ?? []).join(",")} who={who} needs={pref.needs ?? []} onChange={(needs) => onPref({ ...pref, needs })} />}
        </div>
        {pref?.needs?.length ? <Gate needs={pref.needs} agents={agentsOf(channel)} /> : null}
        <ScoreLine scores={channel.scores ?? []} harness={pref?.harness ?? base} />
      </div>
    </section>
  )
}
