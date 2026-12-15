import { type CSSProperties, type PointerEvent as ReactPointerEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { harnessName } from "@kiwi/app/harness.ts"
import {
  AREA_FACT,
  areasText,
  isRoleName,
  priorityOf,
  readAreas,
  readRoutingText,
  routingChanges,
  routingText,
  readRoute,
  ROLE_FACT,
  ROLE_NAMES,
  roleModels,
  rolePrefText,
  rolesOf,
  ROUTE_FACT,
  routeText,
  withModels,
  type RoleModel,
  type RolePref,
} from "@kiwi/core/roles.ts"
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import { liveOf } from "~/doing"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { holdStill } from "~/kit/hold-still"
import { UNDO_HOLD_MS } from "~/kit/hold"
import { HarnessLogo } from "~/kit/harness-logo"
import { Icon } from "~/kit/icons"
import { kitOf, spawnChoices } from "~/live/harness-rows"
import type { Channel, Person } from "~/model"
import { shown } from "~/names"
import { useApp } from "~/nav"
import { agentsOf, endedWhy, Gate, NeedsField, Rewires, roleWord, ScoreLine } from "~/v2/agents"
import { ModelPick } from "~/v2/model-pick"
import { Pick, type PickOption } from "~/v2/pick"
import { customRoles, loadIn, makeUndo, moved, nextFor, slotAt, type Undoable } from "~/v2/route-undo"

type RoleName = string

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

function RoutingGraph({ channel, view }: { channel: Channel; view: "board" | "cards" }) {
  const { app } = useApp()
  const facts = useMemo(() => new Map((channel.facts ?? []).map((f) => [f.key, { value: f.value }])), [channel.facts])
  const roles = useMemo(() => rolesOf(facts), [facts])
  const routeOf = (role: RoleName): string[] => readRoute(facts.get(`${ROUTE_FACT}${role}`)?.value ?? "")
  const areasOf = (role: RoleName): string[] => readAreas(facts.get(`${AREA_FACT}${role}`)?.value ?? "")
  const lead = channel.people.find((p) => p.name === channel.lead)
  const invited = agentsOf(channel).filter((p) => p.name !== channel.lead && !endedWhy(channel, p.name))
  const base = roles.get("default")?.harness ?? FALLBACK
  const harnessOf = (role: RoleName): { id: SpawnHarness; own: boolean } => {
    const pref = roles.get(role)
    return pref ? { id: pref.harness, own: true } : { id: role === "default" ? FALLBACK : base, own: false }
  }
  const harnessesOf = (role: RoleName): SpawnHarness[] => {
    const pref = roles.get(role)
    return pref ? [...new Set(roleModels(pref).map((m) => m.harness))] : [harnessOf(role).id]
  }
  const roleNames: RoleName[] = [...ROLE_NAMES, ...customRoles(facts.keys())]
  const used = new Set(roleNames.flatMap(harnessesOf))
  const [more, setMore] = useState(false)
  const choices = spawnChoices(app.harnesses)
  const harnesses = choices.filter((c) => more || c.installed || used.has(c.id))
  const hidden = choices.length - harnesses.length
  const targets: Target[] = [...invited.map((person) => ({ kind: "agent" as const, person })), ...harnesses.map((c) => ({ kind: "harness" as const, id: c.id, installed: c.installed }))]

  const [picked, setPicked] = useState<RoleName>("default")
  const [drag, setDrag] = useState<{ role: RoleName; x: number; y: number; over: string | null } | null>(null)
  const board = useRef<HTMLDivElement>(null)
  const [points, setPoints] = useState<Points>(new Map())
  const shape = `${targets.map(targetId).join(",")}|${lead?.name ?? ""}|${roleNames.join(",")}`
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
  for (const role of roleNames) {
    cables.push({ key: `feed:${role}`, from: "lead", to: `in:${role}`, role, kind: "feed" })
    routeOf(role).forEach((name, i) => {
      if (invited.some((p) => p.name === name)) cables.push({ key: `${role}:a:${name}`, from: `out:${role}`, to: `t:a:${name}`, role, kind: "agent", order: i + 1 })
    })
    const own = harnessOf(role).own
    for (const id of harnessesOf(role)) cables.push({ key: `${role}:h:${id}`, from: `out:${role}`, to: `t:h:${id}`, role, kind: own ? "harness" : "inherited" })
  }

  const [undoShown, setUndoShown] = useState<Undoable | null>(null)
  const [undo] = useState(() => makeUndo(UNDO_HOLD_MS, setUndoShown))
  useEffect(() => () => undo.drop(), [undo])
  const write = (key: string, text: string | null, label: string) => {
    const was = facts.get(key)?.value ?? null
    if (text === was) return
    undo.note(key, was, label)
    if (text === null) app.actions.clearFact(channel.code, key)
    else app.actions.setFact(channel.code, key, text)
  }
  const takeBack = () => {
    const entry = undo.undo()
    if (!entry) return
    haptic("levelChange")
    if (entry.was === null) app.actions.clearFact(channel.code, entry.key)
    else app.actions.setFact(channel.code, entry.key, entry.was)
  }
  const savePref = (role: RoleName, next: RolePref | null) => {
    const was = roles.get(role)
    const text = next ? rolePrefText(next) : null
    if (was && text === rolePrefText(was)) return
    write(`${ROLE_FACT}${role}`, text, `${roleWord(role)} · ${next ? prefName(next) : role === "default" ? harnessName(FALLBACK) : t("v2.agents.same")}`)
  }
  const saveAreas = (role: RoleName, areas: readonly string[]) =>
    write(`${AREA_FACT}${role}`, areasText(areas) || null, `${roleWord(role)} · ${areas.length ? areas.join(", ") : t("v2.route.areas.any")}`)
  const saveRoute = (role: RoleName, names: readonly string[]) => {
    const shownNames = names.flatMap((n) => invited.filter((p) => p.name === n).map(shown))
    write(`${ROUTE_FACT}${role}`, routeText(names) || null, `${roleWord(role)} · ${shownNames.length ? shownNames.join(", ") : t("v2.route.ondemand")}`)
  }
  const addRole = (name: string) => {
    haptic("generic")
    savePref(name, { harness: harnessOf(name).id })
    setPicked(name)
  }
  const removeRole = (name: string) => {
    haptic("levelChange")
    if (facts.has(`${ROUTE_FACT}${name}`)) app.actions.clearFact(channel.code, `${ROUTE_FACT}${name}`)
    if (facts.has(`${AREA_FACT}${name}`)) app.actions.clearFact(channel.code, `${AREA_FACT}${name}`)
    write(`${ROLE_FACT}${name}`, null, t("v2.route.role.removed", { role: roleWord(name) }))
    setPicked("default")
  }
  const linked = (role: RoleName, target: Target): boolean => {
    if (target.kind === "agent") return routeOf(role).includes(target.person.name)
    const pref = roles.get(role)
    return !!pref && roleModels(pref).some((m) => m.harness === target.id)
  }
  const connect = (role: RoleName, target: Target) => {
    if (target.kind === "agent") return saveRoute(role, [...routeOf(role), target.person.name])
    const was = roles.get(role)
    if (!was) return savePref(role, { harness: target.id })
    if (linked(role, target)) return
    const models = roleModels(was)
    savePref(role, withModels([...models, { harness: target.id, ...(priorityOf(models.at(-1)!) !== 1 ? { priority: priorityOf(models.at(-1)!) } : {}) }], was.needs))
  }
  const disconnect = (role: RoleName, target: Target) => {
    if (target.kind === "agent")
      return saveRoute(
        role,
        routeOf(role).filter((n) => n !== target.person.name)
      )
    const was = roles.get(role)
    savePref(
      role,
      was
        ? withModels(
            roleModels(was).filter((m) => m.harness !== target.id),
            was.needs
          )
        : null
    )
  }
  const toggle = (role: RoleName, target: Target) => {
    if (linked(role, target)) {
      haptic("levelChange")
      disconnect(role, target)
    } else {
      haptic("generic")
      connect(role, target)
    }
  }

  const at = (e: { clientX: number; clientY: number }) => {
    const box = board.current!.getBoundingClientRect()
    return { x: e.clientX - box.left, y: e.clientY - box.top }
  }
  const overTarget = (e: { clientX: number; clientY: number }): string | null => {
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-target]")
    return el?.dataset["target"] ?? null
  }
  const grab = (role: RoleName) => (e: ReactPointerEvent) => {
    holdStill(e)
    setPicked(role)
    setDrag({ role, ...at(e), over: null })
  }
  const move = (e: ReactPointerEvent) => {
    if (!drag) return
    const over = overTarget(e)
    if (over && over !== drag.over) haptic("alignment")
    setDrag({ ...drag, ...at(e), over })
  }
  const drop = (e: ReactPointerEvent) => {
    if (!drag) return
    const id = overTarget(e)
    const target = targets.find((x) => targetId(x) === id)
    if (target && !linked(drag.role, target)) {
      haptic("generic")
      connect(drag.role, target)
    }
    setDrag(null)
  }

  // Drag runs outside React: the pointer and the spring live in a ref and a
  // rAF loop moves the ghost by transform. React only hears about the start,
  // a change of target, and the drop.
  const [card, setCard] = useState<{ id: string; from: RoleName | null; over: RoleName | null } | null>(null)
  const hand = useRef<HTMLDivElement>(null)
  const ghost = useRef<HTMLDivElement>(null)
  const live = useRef<{
    id: string
    from: RoleName | null
    x0: number
    y0: number
    px: number
    py: number
    gx: number
    gy: number
    vx: number
    vy: number
    s: number
    vs: number
    rot: number
    moved: boolean
    over: RoleName | null
    pull: number
    frame: number
    last: number
  } | null>(null)
  const spots = useRef<{ role: RoleName; x: number; y: number; w: number; h: number }[]>([])
  const MAGNET = 72
  const magnet = (x: number, y: number): { over: RoleName | null; pull: number } => {
    let best: { over: RoleName | null; pull: number; d: number } = { over: null, pull: 0, d: Infinity }
    for (const r of spots.current) {
      const d = Math.hypot(Math.max(r.x - x, 0, x - (r.x + r.w)), Math.max(r.y - y, 0, y - (r.y + r.h)))
      if (d < MAGNET && d < best.d) best = { over: r.role, pull: 1 - d / MAGNET, d }
    }
    return { over: best.over, pull: best.pull }
  }
  const still = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
  const step = (now: number) => {
    const g = live.current
    if (!g) return
    const dt = Math.min(2, (now - (g.last || now - 16.7)) / 16.7)
    g.last = now
    const r = g.over ? spots.current.find((x) => x.role === g.over) : undefined
    const k = r ? 0.45 + 0.5 * g.pull : 0
    const tx = r ? g.px + (r.x + r.w / 2 - g.px) * k : g.px
    const ty = r ? g.py + (r.y + r.h / 2 - g.py) * k : g.py
    const ts = r ? 0.72 : 1.04
    if (still) {
      g.gx = tx
      g.gy = ty
      g.s = ts
    } else {
      const damp = Math.pow(0.62, dt)
      g.vx = (g.vx + (tx - g.gx) * 0.24 * dt) * damp
      g.vy = (g.vy + (ty - g.gy) * 0.24 * dt) * damp
      g.vs = (g.vs + (ts - g.s) * 0.2 * dt) * Math.pow(0.6, dt)
      g.gx += g.vx * dt
      g.gy += g.vy * dt
      g.s += g.vs * dt
    }
    const tilt = r || still ? 0 : Math.max(-14, Math.min(14, g.vx * 1.1))
    g.rot += (tilt - g.rot) * Math.min(1, 0.3 * dt)
    const el = ghost.current
    if (el) el.style.transform = `translate3d(${g.gx.toFixed(1)}px, ${g.gy.toFixed(1)}px, 0) translate(-50%, -50%) rotate(${g.rot.toFixed(2)}deg) scale(${g.s.toFixed(3)})`
    g.frame = requestAnimationFrame(step)
  }
  useEffect(() => () => cancelAnimationFrame(live.current?.frame ?? 0), [])
  const grabCard = (id: string, from: RoleName | null) => (e: ReactPointerEvent) => {
    if (e.button !== 0) return
    holdStill(e)
    const box = hand.current!.getBoundingClientRect()
    spots.current = [...hand.current!.querySelectorAll<HTMLElement>("[data-spot]")].map((el) => {
      const r = el.getBoundingClientRect()
      return { role: el.dataset["spot"]!, x: r.left - box.left, y: r.top - box.top, w: r.width, h: r.height }
    })
    const x = e.clientX - box.left
    const y = e.clientY - box.top
    live.current = { id, from, x0: x, y0: y, px: x, py: y, gx: x, gy: y, vx: 0, vy: 0, s: 1, vs: 0, rot: 0, moved: false, over: null, pull: 0, frame: 0, last: 0 }
  }
  const moveCard = (e: ReactPointerEvent) => {
    const g = live.current
    if (!g) return
    const box = hand.current!.getBoundingClientRect()
    g.px = e.clientX - box.left
    g.py = e.clientY - box.top
    if (!g.moved) {
      if (Math.hypot(g.px - g.x0, g.py - g.y0) <= 6) return
      g.moved = true
      haptic("alignment")
      setCard({ id: g.id, from: g.from, over: null })
      g.frame = requestAnimationFrame(step)
    }
    const { over, pull } = magnet(g.px, g.py)
    g.pull = pull
    if (over !== g.over) {
      g.over = over
      if (over) haptic("alignment")
      setCard({ id: g.id, from: g.from, over })
    }
  }
  const endCard = () => {
    const g = live.current
    live.current = null
    if (g) cancelAnimationFrame(g.frame)
    setCard(null)
    return g
  }
  const [landed, setLanded] = useState<string | null>(null)
  const [flipped, setFlipped] = useState<RoleName | null>(null)
  const modelLine = (role: RoleName): string => {
    const pref = roles.get(role)
    return pref ? prefName(pref) : role === "default" ? harnessName(harnessOf(role).id) : t("v2.route.inherits", { harness: harnessName(harnessOf(role).id) })
  }
  const dropCard = () => {
    const card = endCard()
    if (!card) return
    const target = targets.find((x) => targetId(x) === card.id)
    if (!target) return
    if (!card.moved) {
      if (card.from) {
        setPicked(card.from)
        return setFlipped(card.from)
      }
      return toggle(picked, target)
    }
    const spot = card.over
    if (spot === card.from) return
    if (card.from) {
      haptic("levelChange")
      disconnect(card.from, target)
    }
    if (spot && !linked(spot, target)) {
      haptic("generic")
      connect(spot, target)
      setPicked(spot)
      setLanded(`${spot}:${card.id}`)
    }
  }
  const held = card ? targets.find((x) => targetId(x) === card.id) : undefined
  const fan = (i: number, n: number): CSSProperties => {
    const o = i - (n - 1) / 2
    const tilt = Math.min(3, 20 / Math.max(n, 1))
    return { "--n": Math.max(n, 2), "--tilt": `${(o * tilt).toFixed(2)}deg`, "--drop": `${((o * o * tilt) / 3).toFixed(1)}px`, zIndex: i + 1 } as CSSProperties
  }
  const cardMeta = (target: Target): string => {
    if (target.kind === "harness") return target.installed ? t("v2.route.ondemand") : t("v2.agents.missing", { harness: targetName(target) })
    const state = agentState(target.person)
    return [STATE_WORDS[state](), target.person.harness ? harnessName(target.person.harness) : undefined].filter(Boolean).join(" · ")
  }
  const dealt = (role: RoleName): Target[] => targets.filter((x) => (x.kind === "agent" ? linked(role, x) : harnessOf(role).own && linked(role, x)))

  const start = drag ? points.get(`out:${drag.role}`) : undefined
  const end = drag ? ((drag.over ? points.get(`t:${drag.over}`) : undefined) ?? drag) : undefined
  const focus = drag?.role ?? picked

  const editor = (role: RoleName) => (
    <RoleEditor
      key={`${channel.code}:${role}`}
      channel={channel}
      role={role}
      route={routeOf(role)}
      areas={areasOf(role)}
      onAreas={(areas) => saveAreas(role, areas)}
      invited={invited}
      pref={roles.get(role) ?? null}
      base={harnessOf(role).id}
      load={loadIn(channel)}
      {...((ROLE_NAMES as readonly string[]).includes(role) ? {} : { onRemove: () => removeRole(role) })}
      onPref={(next) => savePref(role, next)}
      onRoute={(names) => saveRoute(role, names)}
    />
  )

  return (
    <div className="v2-route">
      <Rewires channel={channel} />
      {view === "cards" ? (
        <div className={cx("v2-hand", card && "is-dragging")} ref={hand} onPointerMove={moveCard} onPointerUp={dropCard} onPointerCancel={endCard}>
          <p className="v2-hand-hint">{t("v2.hand.hint", { role: roleWord(picked) })}</p>
          <div className="v2-hand-table">
            {roleNames.map((role) => {
              const cards = dealt(role)
              const lift = held && card?.over === role
              return (
                <div
                  key={role}
                  data-spot={role}
                  className={cx("v2-hand-spot", role === picked && "is-picked", flipped === role && "is-flipped", lift && "is-over", held && linked(role, held) && "is-has")}
                >
                  <button
                    type="button"
                    className="v2-hand-spot-head"
                    aria-expanded={flipped === role}
                    title={t("v2.hand.flip", { role: roleWord(role) })}
                    onClick={() => {
                      setPicked(role)
                      setFlipped((was) => (was === role ? null : role))
                    }}
                  >
                    <span className="v2-hand-spot-text">
                      <span className="v2-hand-spot-name">{roleWord(role)}</span>
                      <span className="v2-hand-spot-meta">{lift && held ? t("v2.hand.release", { name: targetName(held) }) : modelLine(role)}</span>
                    </span>
                    <Icon name={flipped === role ? "up" : "gear"} size={12} />
                  </button>
                  <div className="v2-hand-dealt">
                    {cards.map((target) => {
                      const id = targetId(target)
                      return (
                        <button
                          key={id}
                          type="button"
                          className={cx("v2-hand-chip", landed === `${role}:${id}` && "is-landed", card?.id === id && card.from === role && "is-lifted")}
                          aria-label={t("v2.route.disconnect", { role: roleWord(role), target: targetName(target) })}
                          title={t("v2.hand.chip", { name: targetName(target) })}
                          onPointerDown={grabCard(id, role)}
                          onClick={(e) => {
                            if (e.detail === 0) toggle(role, target)
                          }}
                        >
                          <HarnessLogo harness={target.kind === "agent" ? target.person.harness : target.id} size={12} />
                          <span>{targetName(target)}</span>
                        </button>
                      )
                    })}
                    {cards.length === 0 && <span className="v2-hand-empty">{t("v2.hand.empty")}</span>}
                  </div>
                </div>
              )
            })}
            <div className="v2-hand-spot is-add">
              <AddRole taken={roleNames} onAdd={addRole} />
            </div>
          </div>
          {flipped && (
            <div className="v2-hand-back">
              {editor(flipped)}
              <button type="button" className="v2-rail-act v2-hand-done" onClick={() => setFlipped(null)}>
                {t("v2.hand.done")}
              </button>
            </div>
          )}
          <div className="v2-hand-fan" role="group" aria-label={t("v2.hand.yours")}>
            {targets.map((target, i) => {
              const id = targetId(target)
              const on = linked(picked, target)
              const state = target.kind === "agent" ? agentState(target.person) : null
              const where = roleNames.filter((r) => (target.kind === "agent" ? linked(r, target) : harnessOf(r).own && linked(r, target))).map(roleWord)
              return (
                <button
                  key={id}
                  type="button"
                  className={cx("v2-hand-card", on && "is-on", state === "off" && "is-off", target.kind === "harness" && "is-spawn", card?.id === id && !card.from && "is-lifted")}
                  style={fan(i, targets.length)}
                  aria-pressed={on}
                  aria-label={t(on ? "v2.route.disconnect" : "v2.route.connect", { role: roleWord(picked), target: targetName(target) })}
                  onPointerDown={grabCard(id, null)}
                  onClick={(e) => {
                    if (e.detail === 0) toggle(picked, target)
                  }}
                >
                  <HarnessLogo harness={target.kind === "agent" ? target.person.harness : target.id} size={22} />
                  <span className="v2-hand-card-name">{targetName(target)}</span>
                  <span className={cx("v2-hand-card-meta", state === "busy" && "is-live")}>{cardMeta(target)}</span>
                  <span className="v2-hand-card-where">{where.length ? where.join(", ") : t("v2.hand.none")}</span>
                </button>
              )
            })}
          </div>
          {(hidden > 0 || more) && (
            <button type="button" className="v2-rail-more v2-hand-more" aria-expanded={more} onClick={() => setMore((was) => !was)}>
              <span>{more ? t("v2.route.fewer") : t("v2.route.more", { count: hidden })}</span>
              <Icon name={more ? "down" : "chevron"} size={11} />
            </button>
          )}
          {held && card && (
            <div ref={ghost} className={cx("v2-hand-ghost", card.over && "is-snapped")} aria-hidden="true">
              <HarnessLogo harness={held.kind === "agent" ? held.person.harness : held.id} size={22} />
              <span className="v2-hand-card-name">{targetName(held)}</span>
              <span className="v2-hand-card-meta">{card.over ? roleWord(card.over) : card.from ? t("v2.hand.off", { role: roleWord(card.from) }) : cardMeta(held)}</span>
            </div>
          )}
        </div>
      ) : (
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
            {drag && start && end && (
              <g className={cx("v2-cable is-drag is-lit", drag.over && "is-snapped")}>
                <path d={curve(start, end)} />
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
            {roleNames.map((role) => {
              const pref = roles.get(role)
              const h = harnessOf(role)
              const sent = routeOf(role).flatMap((n) => invited.filter((p) => p.name === n).map(shown))
              const extra = pref ? roleModels(pref).length - 1 : 0
              const meta = pref
                ? extra > 0
                  ? t("v2.route.models.more", { first: harnessName(pref.harness), count: extra })
                  : [harnessName(pref.harness), pref.model, pref.effort].filter(Boolean).join(" · ")
                : role === "default"
                  ? harnessName(h.id)
                  : t("v2.route.inherits", { harness: harnessName(h.id) })
              return (
                <div key={role} className={cx("v2-route-node is-role", role === picked && "is-picked", drag?.role === role && "is-held")}>
                  <span className="v2-route-port is-in" data-port={`in:${role}`} />
                  <button type="button" className="v2-route-hit" aria-pressed={role === picked} onClick={() => setPicked(role)}>
                    <span className="v2-route-text">
                      <span className="v2-route-name">{roleWord(role)}</span>
                      <span className="v2-route-meta">{sent.length > 0 ? t("v2.route.then.short", { agents: sent.join(", "), harness: harnessName(h.id) }) : meta}</span>
                      {areasOf(role).length > 0 && <span className="v2-route-areas">{areasOf(role).join(" · ")}</span>}
                    </span>
                  </button>
                  <span className="v2-route-port is-out is-grab" data-port={`out:${role}`} role="presentation" title={t("v2.route.drag", { role: roleWord(role) })} onPointerDown={grab(role)} />
                </div>
              )
            })}
            <AddRole taken={roleNames} onAdd={addRole} />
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
                    aria-label={t(on ? "v2.route.disconnect" : "v2.route.connect", { role: roleWord(focus), target: name })}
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
      )}
      {view === "board" && editor(picked)}
      {undoShown && (
        <div key={undoShown.label} className="v2-route-undo" role="status" style={{ "--hold": `${UNDO_HOLD_MS}ms` } as CSSProperties}>
          <span className="v2-grow">{undoShown.label}</span>
          <button type="button" className="v2-rail-act" onClick={takeBack}>
            {t("v2.agents.undo")}
          </button>
          <span className="v2-agent-drain" aria-hidden="true" />
        </div>
      )}
    </div>
  )
}

function RoleEditor({
  channel,
  role,
  route,
  areas,
  onAreas,
  invited,
  pref,
  base,
  load,
  onRemove,
  onPref,
  onRoute,
}: {
  channel: Channel
  role: RoleName
  route: readonly string[]
  areas: readonly string[]
  onAreas: (areas: string[]) => void
  invited: readonly Person[]
  pref: RolePref | null
  base: SpawnHarness
  load: (m: RoleModel) => number
  onRemove?: () => void
  onPref: (next: RolePref | null) => void
  onRoute: (names: string[]) => void
}) {
  const { app } = useApp()
  const who = roleWord(role)
  const people = route.flatMap((name) => invited.filter((p) => p.name === name))
  const next = nextFor(
    people.map((p) => p.name),
    invited.map((p) => ({ name: p.name, free: agentState(p) === "free" })),
    pref,
    base,
    load
  )
  const nextWords =
    next.kind === "agent"
      ? t("v2.route.next.agent", { name: shown(invited.find((p) => p.name === next.name) ?? { name: next.name }) })
      : next.kind === "full"
        ? t("v2.route.next.full")
        : t("v2.route.next.spawn", { model: [harnessName(next.model.harness), next.model.model, next.model.effort].filter(Boolean).join(" · ") })
  const list = useRef<HTMLOListElement>(null)
  const [hold, setHold] = useState<{ from: number; to: number; y0: number; dy: number; mids: number[]; row: number } | null>(null)
  const grabRow = (i: number) => (e: ReactPointerEvent) => {
    const rows = [...(list.current?.children ?? [])].map((li) => li.getBoundingClientRect())
    if (!rows[i]) return
    holdStill(e)
    haptic("alignment")
    setHold({ from: i, to: i, y0: e.clientY, dy: 0, mids: rows.filter((_, j) => j !== i).map((r) => r.top + r.height / 2), row: rows[i].height + 4 })
  }
  const dragRow = (e: ReactPointerEvent) => {
    if (!hold) return
    const to = slotAt(e.clientY, hold.mids)
    if (to !== hold.to) haptic("alignment")
    setHold({ ...hold, to, dy: e.clientY - hold.y0 })
  }
  const dropRow = () => {
    if (!hold) return
    setHold(null)
    if (hold.to === hold.from) return
    haptic("generic")
    onRoute(moved(people, hold.from, hold.to).map((p) => p.name))
  }
  const shift = (j: number): number => {
    if (!hold || j === hold.from) return 0
    if (hold.from < hold.to && j > hold.from && j <= hold.to) return -hold.row
    if (hold.to < hold.from && j >= hold.to && j < hold.from) return hold.row
    return 0
  }
  return (
    <section className="v2-route-edit" aria-label={who}>
      <div className="v2-route-edit-head">
        <h3 className="v2-route-edit-title">{who}</h3>
        {onRemove && (
          <button type="button" className="v2-rail-act" onClick={onRemove}>
            {t("v2.route.remove.role", { role: who })}
          </button>
        )}
      </div>
      <p key={nextWords} className="v2-route-next">
        <Icon name="route" size={12} />
        {nextWords}
      </p>
      <div className="v2-route-step is-wide">
        <h4>{t("v2.route.areas")}</h4>
        <AreasField key={areas.join(" ")} who={who} areas={areas} onChange={onAreas} />
        <p className="v2-route-empty">{areas.length ? t("v2.route.areas.on", { role: who }) : t("v2.route.areas.off")}</p>
      </div>
      <div className="v2-route-step">
        <h4>{t("v2.route.first")}</h4>
        {people.length === 0 ? (
          <p className="v2-route-empty">{t("v2.route.first.none", { role: who })}</p>
        ) : (
          <ol className={cx("v2-route-order", hold && "is-sorting")} ref={list} onPointerMove={dragRow} onPointerUp={dropRow} onPointerCancel={() => setHold(null)}>
            {people.map((p, i) => (
              <li key={p.name} className={cx(hold?.from === i && "is-held")} style={hold ? ({ transform: `translateY(${hold.from === i ? hold.dy : shift(i)}px)` } as CSSProperties) : undefined}>
                <span className="v2-route-rank num is-grab" role="presentation" title={t("v2.route.drag.order", { name: shown(p) })} onPointerDown={grabRow(i)}>
                  {i + 1}
                </span>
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
          {pref ? (
            <ModelList who={who} pref={pref} role={role} base={base} load={load} onPref={onPref} />
          ) : (
            <Pick
              chips
              label={t("v2.agents.harness", { role: who })}
              value=""
              options={harnessOptions(app.harnesses, null, { id: "", label: role === "default" ? harnessName(base) : t("v2.agents.same"), icon: <HarnessLogo harness={base} size={12} /> })}
              onChange={(id) => id && onPref({ harness: id as SpawnHarness })}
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

function harnessOptions(harnesses: Parameters<typeof spawnChoices>[0], current: SpawnHarness | null, first?: PickOption): PickOption[] {
  return [
    ...(first ? [first] : []),
    ...spawnChoices(harnesses).map(({ id, installed }) => ({
      id,
      label: harnessName(id),
      icon: <HarnessLogo harness={id} size={12} />,
      disabled: !installed && current !== id,
      ...(installed ? {} : { note: t("v2.agents.missing", { harness: harnessName(id) }) }),
    })),
  ]
}

const modelName = (m: RoleModel): string => [harnessName(m.harness), m.model].filter(Boolean).join(" · ")

const prefName = (pref: RolePref): string => {
  const more = roleModels(pref).length - 1
  return more > 0 ? t("v2.route.models.more", { first: harnessName(pref.harness), count: more }) : [harnessName(pref.harness), pref.model, pref.effort].filter(Boolean).join(" · ")
}

const kept = (m: RoleModel): Pick<RoleModel, "priority" | "max"> => ({ ...(m.priority ? { priority: m.priority } : {}), ...(m.max ? { max: m.max } : {}) })

function ModelList({
  who,
  pref,
  role,
  base,
  load,
  onPref,
}: {
  who: string
  pref: RolePref
  role: RoleName
  base: SpawnHarness
  load: (m: RoleModel) => number
  onPref: (next: RolePref | null) => void
}) {
  const { app } = useApp()
  const models = roleModels(pref)
  const save = (next: RoleModel[]) =>
    onPref(
      withModels(
        [...next].sort((a, b) => priorityOf(a) - priorityOf(b)),
        pref.needs
      )
    )
  const put = (i: number, m: RoleModel) => save(models.map((x, j) => (j === i ? m : x)))
  const drop = (i: number) => save(models.filter((_, j) => j !== i))
  const inherit = models.length === 1 ? { id: "", label: role === "default" ? harnessName(base) : t("v2.agents.same"), icon: <HarnessLogo harness={base} size={12} /> } : undefined
  return (
    <div className="v2-route-models">
      <ol className="v2-route-order">
        {models.map((m, i) => (
          <li key={`${i}:${m.harness}:${m.model ?? ""}`} className="v2-route-model">
            <PriorityField who={modelName(m)} value={priorityOf(m)} onChange={(priority) => put(i, { ...m, priority })} />
            <div className="v2-route-model-fields">
              <Pick
                chips
                label={t("v2.agents.harness", { role: who })}
                value={m.harness}
                options={harnessOptions(app.harnesses, m.harness, inherit)}
                onChange={(id) => (id ? put(i, { harness: id as SpawnHarness, ...kept(m) }) : onPref(null))}
              />
              <ModelPick
                kit={kitOf(app.harnesses, m.harness)}
                who={who}
                chosen={{ ...(m.model ? { model: m.model } : {}), ...(m.effort ? { effort: m.effort } : {}) }}
                onChange={(c) => put(i, { harness: m.harness, ...(c.model ? { model: c.model } : {}), ...(c.effort ? { effort: c.effort } : {}), ...kept(m) })}
              />
              <CapField
                who={modelName(m)}
                value={m.max ?? null}
                running={load(m)}
                onChange={(max) =>
                  put(i, {
                    harness: m.harness,
                    ...(m.model ? { model: m.model } : {}),
                    ...(m.effort ? { effort: m.effort } : {}),
                    ...(m.priority ? { priority: m.priority } : {}),
                    ...(max === null ? {} : { max }),
                  })
                }
              />
            </div>
            {models.length > 1 && (
              <button
                type="button"
                className="v2-glyph-btn"
                aria-label={t("v2.route.remove.model", { model: modelName(m) })}
                title={t("v2.route.remove.model", { model: modelName(m) })}
                onClick={() => drop(i)}
              >
                <Icon name="close" size={12} />
              </button>
            )}
          </li>
        ))}
      </ol>
      <button
        type="button"
        className="v2-rail-more"
        onClick={() => save([...models, { harness: models.at(-1)!.harness, ...(priorityOf(models.at(-1)!) !== 1 ? { priority: priorityOf(models.at(-1)!) } : {}) }])}
      >
        <span>{t("v2.route.add.model")}</span>
        <Icon name="plus" size={11} />
      </button>
      <p className="v2-route-empty">{models.length > 1 ? `${t("v2.route.balance")} ${t("v2.route.failover")}` : t("v2.route.cap.note")}</p>
    </div>
  )
}

function PriorityField({ who, value, onChange }: { who: string; value: number; onChange: (priority: number) => void }) {
  const [text, setText] = useState(String(value))
  const commit = () => {
    const n = Math.round(Number(text))
    if (!Number.isFinite(n) || n < 1 || n > 99) return setText(String(value))
    if (n !== value) onChange(n)
  }
  const step = (by: number) => {
    const n = Math.min(99, Math.max(1, value + by))
    if (n === value) return
    haptic(n === 1 ? "levelChange" : "alignment")
    setText(String(n))
    onChange(n)
  }
  return (
    <span className="v2-route-stepper">
      <button type="button" className="v2-glyph-btn" aria-label={t("v2.route.priority.up", { model: who })} disabled={value <= 1} onClick={() => step(-1)}>
        <Icon name="minus" size={11} />
      </button>
      <input
        className="v2-route-priority num"
        type="number"
        min={1}
        max={99}
        inputMode="numeric"
        aria-label={t("v2.route.priority", { model: who })}
        title={t("v2.route.priority", { model: who })}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit()
        }}
      />
      <button type="button" className="v2-glyph-btn" aria-label={t("v2.route.priority.down", { model: who })} disabled={value >= 99} onClick={() => step(1)}>
        <Icon name="plus" size={11} />
      </button>
    </span>
  )
}

function CapField({ who, value, running, onChange }: { who: string; value: number | null; running: number; onChange: (max: number | null) => void }) {
  const [text, setText] = useState(value === null ? "" : String(value))
  const commit = () => {
    if (!text.trim()) return value === null ? undefined : onChange(null)
    const n = Math.round(Number(text))
    if (!Number.isFinite(n) || n < 1 || n > 99) return setText(value === null ? "" : String(value))
    if (n !== value) onChange(n)
  }
  const full = value !== null && running >= value
  return (
    <label className={cx("v2-route-cap", full && "is-full")} title={t("v2.route.cap", { model: who })}>
      <span>{t("v2.route.cap.short")}</span>
      <input
        className="v2-route-priority num"
        type="number"
        min={1}
        max={99}
        inputMode="numeric"
        placeholder="∞"
        aria-label={t("v2.route.cap", { model: who })}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit()
        }}
      />
      {running > 0 && <span className="v2-route-meta num">{t("v2.route.running", { count: running })}</span>}
    </label>
  )
}

function AddRole({ taken, onAdd }: { taken: readonly string[]; onAdd: (name: string) => void }) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState("")
  const name = text.trim().toLowerCase().replace(/\s+/g, "-")
  const bad = name.length > 0 && (!isRoleName(name) || taken.includes(name))
  const add = () => {
    if (!name || bad) return
    onAdd(name)
    setText("")
    setOpen(false)
  }
  if (!open)
    return (
      <button type="button" className="v2-rail-more" onClick={() => setOpen(true)}>
        <span>{t("v2.route.add.role")}</span>
        <Icon name="plus" size={11} />
      </button>
    )
  return (
    <form
      className="v2-route-add"
      onSubmit={(e) => {
        e.preventDefault()
        add()
      }}
    >
      <input
        className="v2-route-add-input"
        autoFocus
        maxLength={32}
        placeholder={t("v2.route.role.placeholder")}
        aria-label={t("v2.route.role.name")}
        aria-invalid={bad}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation()
            setOpen(false)
          }
        }}
        onBlur={() => !text && setOpen(false)}
      />
      {bad && <p className="v2-route-empty">{taken.includes(name) ? t("v2.route.role.taken") : t("v2.route.role.bad")}</p>}
    </form>
  )
}

function AreasField({ who, areas, onChange }: { who: string; areas: readonly string[]; onChange: (areas: string[]) => void }) {
  const [text, setText] = useState(areas.join(" "))
  const commit = () => {
    const next = readAreas(text)
    if (next.join(" ") !== areas.join(" ")) onChange(next)
  }
  return (
    <input
      className="v2-role-pick v2-model-field v2-route-areas-field"
      aria-label={t("v2.route.areas.label", { role: who })}
      placeholder={t("v2.route.areas.placeholder")}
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

export function RoutingPage({ channel }: { channel: Channel }) {
  const [mode, setMode] = useState<"cards" | "board" | "text">("cards")
  return (
    <div className="v2-route-page">
      <div className="v2-route-modes" role="tablist" aria-label={t("v2.route.modes")}>
        {(["cards", "board", "text"] as const).map((m) => (
          <button key={m} type="button" role="tab" aria-selected={mode === m} className={cx("v2-route-mode", mode === m && "is-on")} onClick={() => setMode(m)}>
            <Icon name={m === "cards" ? "people" : m === "board" ? "route" : "edit"} size={12} />
            <span>{t(m === "cards" ? "v2.route.mode.cards" : m === "board" ? "v2.route.mode.board" : "v2.route.mode.text")}</span>
          </button>
        ))}
      </div>
      {mode === "text" ? <RoutingText channel={channel} onDone={() => setMode("cards")} /> : <RoutingGraph key={mode} channel={channel} view={mode} />}
    </div>
  )
}

function RoutingText({ channel, onDone }: { channel: Channel; onDone: () => void }) {
  const { app } = useApp()
  const facts = useMemo(() => new Map((channel.facts ?? []).map((f) => [f.key, { value: f.value }])), [channel.facts])
  const saved = useMemo(() => routingText(facts), [facts])
  const [text, setText] = useState(saved || t("v2.route.text.sample"))
  const read = readRoutingText(text)
  const changes = routingChanges(facts, read.facts)
  const count = changes.set.length + changes.clear.length
  const apply = () => {
    if (read.errors.length || !count) return
    haptic("generic")
    for (const [key, value] of changes.set) app.actions.setFact(channel.code, key, value)
    for (const key of changes.clear) app.actions.clearFact(channel.code, key)
    onDone()
  }
  const lines = text.split("\n").length
  const bad = new Set(read.errors.map((e) => e.line))
  return (
    <div className="v2-route-text">
      <div className="v2-route-code">
        <ol className="v2-route-gutter num" aria-hidden="true">
          {Array.from({ length: lines }, (_, i) => (
            <li key={i} className={cx(bad.has(i + 1) && "is-bad")}>
              {i + 1}
            </li>
          ))}
        </ol>
        <textarea
          className="v2-route-editor"
          spellCheck={false}
          autoComplete="off"
          rows={Math.max(10, lines + 2)}
          aria-label={t("v2.route.text.label")}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </div>
      {read.errors.length > 0 ? (
        <ul className="v2-route-errors" role="alert">
          {read.errors.map((e) => (
            <li key={e.line}>
              <span className="num">{t("v2.route.text.line", { n: e.line })}</span> {e.why}
            </li>
          ))}
        </ul>
      ) : (
        <p className="v2-route-empty">{t("v2.route.text.help")}</p>
      )}
      <div className="v2-route-acts">
        <span className="v2-route-count">{count ? t("v2.route.text.changes", { count }) : t("v2.route.text.same")}</span>
        <button type="button" className="v2-rail-act" onClick={() => setText(saved)} disabled={text === saved}>
          {t("v2.route.text.reset")}
        </button>
        <button type="button" className="v2-route-apply" disabled={!!read.errors.length || !count} onClick={apply}>
          {t("v2.route.text.apply")}
        </button>
      </div>
    </div>
  )
}
