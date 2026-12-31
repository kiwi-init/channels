import "~/i18n/en/v2"
import { type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { harnessName } from "@kiwi/app/harness.ts"
import {
  AREA_FACT,
  areasOfRoles,
  BRIEF_FACT,
  briefsOfRoles,
  isRoleName,
  readBrief,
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

import { endedWhy, isDown, stateIn } from "~/agent-state"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { composing } from "~/chat/send-keys"
import { haptic } from "~/kit/haptic"
import { holdStill } from "~/kit/hold-still"
import { motionOk } from "~/kit/motion"
import { UNDO_HOLD_MS } from "~/kit/hold"
import { useStillHere } from "~/kit/still-here"
import { HarnessLogo } from "~/kit/harness-logo"
import { Icon } from "~/kit/icons"
import { spawnChoices } from "~/live/harness-rows"
import type { Channel, Person } from "~/model"
import { shown } from "~/names"
import { useApp } from "~/nav"
import { agentsOf, roleWord } from "~/v2/agents"
import { lineOf } from "~/v2/lead-state"
import { rankMove } from "~/v2/arrows"
import type { Chosen } from "~/v2/model-pick"
import { RoleTune } from "~/v2/role-tune"
import { customRoles, makeUndo, stillOurs, type Undoable } from "~/v2/route-undo"
import { NEW_ROLE, type NewRole, newRoles, type Part, saveRole, theirs } from "~/v2/role-draft"
import { factNow, factSeen } from "~/v2/unsaved-sections"
import { DraftMoved } from "~/v2/draft-moved"
import { areasFrom, freeName, isSentence, nameFrom, roleSlug, suggestedRoles } from "~/v2/role-words"

type RoleName = string

type Target = { kind: "agent"; person: Person } | { kind: "harness"; id: SpawnHarness; installed: boolean }

type Group = "agent" | "harness"

const FALLBACK: SpawnHarness = "claude"

const MAGNET = 72

const SUGGEST_DAYS = 14

const ROLE_KEYS = [ROLE_FACT, ROUTE_FACT, AREA_FACT, BRIEF_FACT] as const

const skipsKey = (code: string) => `kiwi.v2.role-skips.${code}`

function readSkips(code: string): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(skipsKey(code)) ?? "[]")
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []
  } catch {
    return []
  }
}

const targetId = (target: Target): string => (target.kind === "agent" ? `a:${target.person.name}` : `h:${target.id}`)

const targetName = (target: Target): string => (target.kind === "agent" ? shown(target.person) : harnessName(target.id))

const groupOf = (target: Target): Group => (target.kind === "agent" ? "agent" : "harness")

function routeWord(channel: Channel, person: Person): string {
  const state = stateIn(channel, person)
  if (state.kind === "working") return t("v2.route.busy")
  const { tone, word } = lineOf(state)
  return tone === "off" || tone === "trouble" || state.kind === "starting" ? word : t("v2.route.free")
}

const chosenOf = (m: RoleModel): Chosen => ({ ...(m.model ? { model: m.model } : {}), ...(m.effort ? { effort: m.effort } : {}) })

function placed<T>(list: readonly T[], item: T, at: number): T[] {
  const rest = list.filter((x) => x !== item)
  rest.splice(Math.max(0, Math.min(at, rest.length)), 0, item)
  return rest
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

interface Live {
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
  at: number
  pull: number
  frame: number
  last: number
}

export function RoutingPage({ channel }: { channel: Channel }) {
  const { app } = useApp()
  const facts = useMemo(() => new Map((channel.facts ?? []).map((f) => [f.key, { value: f.value }])), [channel.facts])
  const roles = useMemo(() => rolesOf(facts), [facts])
  const routeOf = (role: RoleName): string[] => readRoute(facts.get(`${ROUTE_FACT}${role}`)?.value ?? "")
  const invited = agentsOf(channel).filter((p) => p.name !== channel.lead && !endedWhy(channel, p.name, p.joined))
  const base = roles.get("default")?.harness ?? FALLBACK
  const inherited = (role: RoleName): SpawnHarness => (role === "default" ? FALLBACK : base)
  const modelsOf = (role: RoleName): RoleModel[] => {
    const pref = roles.get(role)
    return pref ? roleModels(pref) : []
  }
  const roleNames: RoleName[] = [...ROLE_NAMES, ...customRoles(facts.keys())]
  const briefs = useMemo(() => briefsOfRoles(facts), [facts])
  const owns = useMemo(() => areasOfRoles(facts), [facts])
  const known = useMemo(() => [...new Set(channel.tasks.flatMap((x) => x.areas ?? []))], [channel.tasks])
  const [skips, setSkips] = useState<string[]>(() => readSkips(channel.code))
  const [since] = useState(() => Date.now() - SUGGEST_DAYS * 86_400_000)
  const suggested = suggestedRoles(channel.tasks, [...owns.values()].flat(), roleNames, since).filter((x) => !skips.includes(x.area))
  const skip = (area: string) => {
    const next = [...skips, area]
    setSkips(next)
    try {
      localStorage.setItem(skipsKey(channel.code), JSON.stringify(next))
    } catch {
      // Storage off: it comes back next visit, which is all that's lost.
    }
  }
  const used = new Set(roleNames.flatMap((r) => modelsOf(r).map((m) => m.harness)))
  const [more, setMore] = useState(false)
  const choices = spawnChoices(app.harnesses)
  const harnesses = choices.filter((c) => more || c.installed || used.has(c.id))
  const hidden = choices.length - harnesses.length
  const targets: Target[] = [...invited.map((person) => ({ kind: "agent" as const, person })), ...harnesses.map((c) => ({ kind: "harness" as const, id: c.id, installed: c.installed }))]
  const byId = new Map(targets.map((x) => [targetId(x), x]))

  const [picked, setPicked] = useState<RoleName>("default")
  const [renaming, setRenaming] = useState<RoleName | null>(null)
  const [undoShown, setUndoShown] = useState<Undoable | null>(null)
  const [undo] = useState(() => makeUndo(UNDO_HOLD_MS, setUndoShown))
  useEffect(() => () => undo.drop(), [undo])
  const here = useStillHere()
  const write = (key: string, text: string | null, label: string) => {
    const was = facts.get(key)?.value ?? null
    if (text === was) return
    undo.note(key, was, label)
    if (text === null) app.actions.clearFact(channel.code, key)
    else app.actions.setFact(channel.code, key, text)
  }
  const writeMany = (changes: { key: string; text: string | null }[], label: string) => {
    const real = changes.filter((c) => (facts.get(c.key)?.value ?? null) !== c.text)
    const [first, ...rest] = real
    if (!first) return
    undo.note(
      first.key,
      facts.get(first.key)?.value ?? null,
      label,
      rest.map((c) => ({ key: c.key, was: facts.get(c.key)?.value ?? null }))
    )
    for (const c of real) {
      if (c.text === null) app.actions.clearFact(channel.code, c.key)
      else app.actions.setFact(channel.code, c.key, c.text)
    }
  }
  const takeBack = () => {
    const entry = undo.undo()
    if (!entry) return
    haptic("levelChange")
    for (const { key, was } of stillOurs(entry, (key) => factNow(channel.code, key))) {
      if (was === null) app.actions.clearFact(channel.code, key)
      else app.actions.setFact(channel.code, key, was)
    }
  }
  const saveRoute = (role: RoleName, names: readonly string[]) => {
    const words = names.flatMap((n) => invited.filter((p) => p.name === n).map(shown))
    write(`${ROUTE_FACT}${role}`, routeText(names) || null, `${roleWord(role)} · ${words.length ? words.join(", ") : t("v2.route.ondemand")}`)
  }
  const saveModels = (role: RoleName, models: readonly RoleModel[]) => {
    const was = roles.get(role)
    const next: RolePref | null = models.length
      ? withModels(
          models.map((m, i) => ({ ...m, priority: i + 1 })),
          was?.needs
        )
      : null
    const label = models.length ? models.map((m) => [harnessName(m.harness), m.model].filter(Boolean).join(" ")).join(", ") : t("v2.route.inherits", { harness: harnessName(inherited(role)) })
    write(`${ROLE_FACT}${role}`, next ? rolePrefText(next) : null, `${roleWord(role)} · ${label}`)
  }
  const dealt = (role: RoleName, target: Target): boolean => (target.kind === "agent" ? routeOf(role).includes(target.person.name) : modelsOf(role).some((m) => m.harness === target.id))
  const place = (role: RoleName, target: Target, at: number) => {
    if (target.kind === "agent") return saveRoute(role, placed(routeOf(role), target.person.name, at))
    const models = modelsOf(role)
    const mine = models.find((m) => m.harness === target.id) ?? { harness: target.id }
    saveModels(role, placed(models, mine, at))
  }
  const lift = (role: RoleName, target: Target) => {
    if (target.kind === "agent")
      return saveRoute(
        role,
        routeOf(role).filter((n) => n !== target.person.name)
      )
    saveModels(
      role,
      modelsOf(role).filter((m) => m.harness !== target.id)
    )
  }
  const toggle = (role: RoleName, target: Target) => {
    if (dealt(role, target)) {
      haptic("levelChange")
      lift(role, target)
    } else {
      haptic("generic")
      place(role, target, Infinity)
    }
  }
  const tune = (role: RoleName, harness: SpawnHarness, next: Chosen) =>
    saveModels(
      role,
      modelsOf(role).map((m) => (m.harness === harness ? { harness, ...(m.max ? { max: m.max } : {}), ...next } : m))
    )
  const roleParts = (name: string, brief: string, areas: readonly string[]): Part[] => [
    { key: `${ROLE_FACT}${name}`, text: rolePrefText({ harness: base }), once: true },
    { key: `${BRIEF_FACT}${name}`, text: readBrief(brief) || null },
    { key: `${AREA_FACT}${name}`, text: areas.join(" ") || null },
  ]
  const addRole = (name: string, brief: string, areas: readonly string[]) => {
    haptic("generic")
    writeMany(roleParts(name, brief, areas), t("v2.route.role.added", { role: roleWord(name) }))
    setPicked(name)
  }
  const saveNewRole = async (draft: NewRole, name: string, parts: readonly Part[]) => {
    haptic("generic")
    const { code } = channel
    const wrote = await saveRole(code, draft, name, parts, {
      now: (key) => factNow(code, key),
      seen: (key, text) => factSeen(code, key, text),
      put: (key, text) => (text === null ? app.actions.clearFact(code, key) : app.actions.setFact(code, key, text)),
    })
    if (!wrote || !here.current) return
    const [first, ...rest] = [...wrote].flatMap(([key, { text, was }]) => (text === was ? [] : [{ key, was, put: text }]))
    if (first) undo.note(first.key, first.was, t("v2.route.role.added", { role: roleWord(name) }), rest, first.put)
    setPicked(name)
  }
  const removeRole = (name: string) => {
    haptic("levelChange")
    writeMany(
      ROLE_KEYS.map((k) => ({ key: `${k}${name}`, text: null })),
      t("v2.route.role.removed", { role: roleWord(name) })
    )
    setPicked("default")
  }
  const renameRole = (from: string, to: string) => {
    if (from === to) return
    haptic("generic")
    writeMany(
      ROLE_KEYS.flatMap((k) => {
        const v = facts.get(`${k}${from}`)?.value
        return v === undefined
          ? []
          : [
              { key: `${k}${to}`, text: v },
              { key: `${k}${from}`, text: null },
            ]
      }),
      t("v2.route.role.renamed", { from: roleWord(from), to: roleWord(to) })
    )
    setPicked(to)
  }
  const sayBrief = (role: RoleName, text: string) => write(`${BRIEF_FACT}${role}`, readBrief(text) || null, t("v2.route.role.said", { role: roleWord(role) }))

  const [card, setCard] = useState<{ id: string; from: RoleName | null; over: RoleName | null; at: number } | null>(null)
  const hand = useRef<HTMLDivElement>(null)
  const ghost = useRef<HTMLDivElement>(null)
  const live = useRef<Live | null>(null)
  const spots = useRef<(Rect & { role: RoleName })[]>([])
  const rows = useRef<(Rect & { role: RoleName; group: Group; id: string })[]>([])
  const measure = () => {
    const el = hand.current
    if (!el) return
    const box = el.getBoundingClientRect()
    const rect = (n: HTMLElement): Rect => {
      const r = n.getBoundingClientRect()
      return { x: r.left - box.left, y: r.top - box.top, w: r.width, h: r.height }
    }
    spots.current = [...el.querySelectorAll<HTMLElement>("[data-spot]")].map((n) => ({ role: n.dataset["spot"]!, ...rect(n) }))
    rows.current = [...el.querySelectorAll<HTMLElement>("[data-row]")].map((n) => {
      const [role, group, id] = n.dataset["row"]!.split("|") as [RoleName, Group, string]
      return { role, group, id, ...rect(n) }
    })
  }
  const dragging = card !== null
  useLayoutEffect(() => {
    if (dragging) measure()
  }, [dragging, card?.over, card?.at])
  const slot = (g: Live, over: RoleName): number => {
    const target = byId.get(g.id)
    if (!target) return 0
    const group = groupOf(target)
    return rows.current.filter((r) => r.role === over && r.group === group && r.id !== g.id && r.y + r.h / 2 < g.py).length
  }
  const magnet = (x: number, y: number): { over: RoleName | null; pull: number } => {
    let best: { over: RoleName | null; pull: number; d: number } = { over: null, pull: 0, d: Infinity }
    for (const r of spots.current) {
      const d = Math.hypot(Math.max(r.x - x, 0, x - (r.x + r.w)), Math.max(r.y - y, 0, y - (r.y + r.h)))
      if (d < MAGNET && d < best.d) best = { over: r.role, pull: 1 - d / MAGNET, d }
    }
    return { over: best.over, pull: best.pull }
  }
  const still = !motionOk()
  const step = (now: number) => {
    const g = live.current
    if (!g || live.current !== g) return
    const dt = Math.min(2, (now - (g.last || now - 16.7)) / 16.7)
    g.last = now
    const r = g.over ? spots.current.find((x) => x.role === g.over) : undefined
    const tx = r ? g.px + (r.x + r.w / 2 - g.px) * 0.3 * g.pull : g.px
    const ty = g.py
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
    if (live.current !== g) return
    g.frame = requestAnimationFrame(step)
  }
  useEffect(
    () => () => {
      const g = live.current
      live.current = null
      if (g) cancelAnimationFrame(g.frame)
    },
    []
  )
  const grab = (id: string, from: RoleName | null) => (e: ReactPointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("select, button.v2-hand-x")) return
    const grip = e.currentTarget as HTMLElement | null
    holdStill(e)
    grip?.addEventListener("lostpointercapture", () => stop(), { once: true })
    measure()
    const box = hand.current!.getBoundingClientRect()
    const x = e.clientX - box.left
    const y = e.clientY - box.top
    live.current = { id, from, x0: x, y0: y, px: x, py: y, gx: x, gy: y, vx: 0, vy: 0, s: 1, vs: 0, rot: 0, moved: false, over: null, at: 0, pull: 0, frame: 0, last: 0 }
  }
  const move = (e: ReactPointerEvent) => {
    const g = live.current
    if (!g) return
    const box = hand.current!.getBoundingClientRect()
    g.px = e.clientX - box.left
    g.py = e.clientY - box.top
    if (!g.moved) {
      if (Math.hypot(g.px - g.x0, g.py - g.y0) <= 6) return
      g.moved = true
      haptic("alignment")
      setCard({ id: g.id, from: g.from, over: null, at: 0 })
      g.frame = requestAnimationFrame(step)
    }
    const { over, pull } = magnet(g.px, g.py)
    const at = over ? slot(g, over) : 0
    g.pull = pull
    if (over !== g.over || at !== g.at) {
      if (over && over !== g.over) haptic("alignment")
      g.over = over
      g.at = at
      setCard({ id: g.id, from: g.from, over, at })
    }
  }
  const stop = (): Live | null => {
    const g = live.current
    live.current = null
    if (g) cancelAnimationFrame(g.frame)
    setCard(null)
    return g
  }
  useEffect(() => {
    if (!dragging) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return
      e.preventDefault()
      e.stopImmediatePropagation()
      haptic("alignment")
      stop()
    }
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [dragging])
  const [landed, setLanded] = useState<string | null>(null)
  const drop = () => {
    const g = stop()
    if (!g) return
    const target = byId.get(g.id)
    if (!target) return
    if (!g.moved) {
      if (g.from) return setPicked(g.from)
      return toggle(picked, target)
    }
    if (g.from && g.from !== g.over) {
      haptic("levelChange")
      lift(g.from, target)
    }
    if (g.over) {
      haptic("generic")
      place(g.over, target, g.at)
      setPicked(g.over)
      setLanded(`${g.over}|${g.id}`)
    }
  }

  const [keyed, setKeyed] = useState<string | null>(null)
  useEffect(() => {
    if (!keyed) return
    const el = hand.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(keyed)}"]`)
    if (el && document.activeElement !== el) el.focus()
  }, [keyed, facts])
  const rankKeys = (role: RoleName, target: Target, row: string, at: number, count: number) => (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget) return
    const to = rankMove(e, at, count)
    if (to === null) return
    e.preventDefault()
    if (to === "lift") {
      setKeyed(null)
      toggle(role, target)
      hand.current?.querySelector<HTMLElement>(`[data-spot="${CSS.escape(role)}"] .v2-hand-spot-name`)?.focus()
      return
    }
    haptic("generic")
    place(role, target, to)
    setKeyed(row)
  }
  const held = card ? byId.get(card.id) : undefined
  const fan = (i: number, n: number): CSSProperties => {
    const o = i - (n - 1) / 2
    const tilt = Math.min(3, 20 / Math.max(n, 1))
    return { "--n": Math.max(n, 2), "--tilt": `${(o * tilt).toFixed(2)}deg`, "--drop": `${((o * o * tilt) / 3).toFixed(1)}px`, "--card-z": i + 1 } as CSSProperties
  }
  const cardMeta = (target: Target): string => {
    if (target.kind === "harness") return target.installed ? t("v2.route.ondemand") : t("v2.agents.missing", { harness: targetName(target) })
    return [routeWord(channel, target.person), target.person.harness ? harnessName(target.person.harness) : undefined].filter(Boolean).join(" · ")
  }
  const gapAt = (role: RoleName, group: Group, i: number): boolean => !!held && card?.over === role && card.at === i && groupOf(held) === group
  const gap = (role: RoleName, group: Group, i: number) => (gapAt(role, group, i) ? <div className="v2-hand-gap" aria-hidden="true" /> : null)
  const endGap = (role: RoleName, group: Group, i: number) => (gapAt(role, group, i) ? <li className="v2-hand-gap" aria-hidden="true" /> : null)

  return (
    <div className={cx("v2-hand", card && "is-dragging")} ref={hand} onPointerMove={move} onPointerUp={drop} onPointerCancel={() => stop()} onLostPointerCapture={() => stop()}>
      <p className="v2-hand-hint">{t("v2.hand.hint")}</p>
      <div className="v2-hand-table">
        {roleNames.map((role) => {
          const agents = routeOf(role).flatMap((n) => invited.filter((p) => p.name === n))
          const models = modelsOf(role)
          const custom = !(ROLE_NAMES as readonly string[]).includes(role)
          const over = !!held && card?.over === role
          return (
            <section key={role} data-spot={role} aria-label={roleWord(role)} className={cx("v2-hand-spot", role === picked && "is-picked", over && "is-over")}>
              <div className="v2-hand-spot-head">
                {renaming === role ? (
                  <RenameRole
                    name={role}
                    taken={roleNames.filter((r) => r !== role)}
                    onDone={(to) => {
                      setRenaming(null)
                      if (to) renameRole(role, to)
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className="v2-hand-spot-name"
                    aria-pressed={role === picked}
                    title={custom && role === picked ? t("v2.route.role.rename") : undefined}
                    onClick={() => (custom && role === picked ? setRenaming(role) : setPicked(role))}
                  >
                    {roleWord(role)}
                  </button>
                )}
                {over && held ? (
                  <span className="v2-hand-release">{t("v2.hand.release", { name: targetName(held) })}</span>
                ) : (
                  custom && (
                    <button
                      type="button"
                      className="v2-glyph-btn"
                      aria-label={t("v2.route.remove.role", { role: roleWord(role) })}
                      title={t("v2.route.remove.role", { role: roleWord(role) })}
                      onClick={() => removeRole(role)}
                    >
                      <Icon name="close" size={11} />
                    </button>
                  )
                )}
              </div>
              <RoleAbout brief={briefs.get(role)} areas={owns.get(role) ?? []} open={role === picked} onSay={(text) => sayBrief(role, text)} />
              <ol className="v2-hand-dealt">
                {agents.map((p, i) => {
                  const id = `a:${p.name}`
                  const target = byId.get(id)!
                  const down = isDown(stateIn(channel, p))
                  return (
                    <li key={id} className="v2-hand-slot">
                      {gap(role, "agent", i)}
                      <div
                        data-row={`${role}|agent|${id}`}
                        className={cx("v2-hand-row", landed === `${role}|${id}` && "is-landed", card?.id === id && card.from === role && "is-lifted", down && "is-off")}
                        title={t("v2.hand.drag", { name: shown(p) })}
                        tabIndex={0}
                        aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown Alt+Home Alt+End Delete"
                        onKeyDown={rankKeys(role, target, `${role}|agent|${id}`, i, agents.length)}
                        onBlur={() => setKeyed(null)}
                        onPointerDown={grab(id, role)}
                      >
                        <span className="v2-hand-rank num">{i + 1}</span>
                        <HarnessLogo harness={p.harness} size={14} />
                        <span className="v2-hand-row-name">{shown(p)}</span>
                        <span className={cx("v2-hand-row-meta", stateIn(channel, p).kind === "working" && "is-live")}>{routeWord(channel, p)}</span>
                        <button type="button" className="v2-glyph-btn v2-hand-x" aria-label={t("v2.route.disconnect", { role: roleWord(role), target: shown(p) })} onClick={() => toggle(role, target)}>
                          <Icon name="close" size={10} />
                        </button>
                      </div>
                    </li>
                  )
                })}
                {endGap(role, "agent", agents.length)}
                {models.map((m, i) => {
                  const id = `h:${m.harness}`
                  const target: Target = byId.get(id) ?? { kind: "harness", id: m.harness, installed: false }
                  const name = harnessName(m.harness)
                  return (
                    <li key={id} className="v2-hand-slot">
                      {gap(role, "harness", i)}
                      <div
                        data-row={`${role}|harness|${id}`}
                        className={cx("v2-hand-row is-spawn", landed === `${role}|${id}` && "is-landed", card?.id === id && card.from === role && "is-lifted")}
                        title={t("v2.hand.drag", { name })}
                        tabIndex={0}
                        aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown Alt+Home Alt+End Delete"
                        onKeyDown={rankKeys(role, target, `${role}|harness|${id}`, i, models.length)}
                        onBlur={() => setKeyed(null)}
                        onPointerDown={grab(id, role)}
                      >
                        <span className="v2-hand-rank num">{agents.length + i + 1}</span>
                        <HarnessLogo harness={m.harness} size={14} />
                        <span className="v2-hand-row-name">{name}</span>
                        <button type="button" className="v2-glyph-btn v2-hand-x" aria-label={t("v2.route.disconnect", { role: roleWord(role), target: name })} onClick={() => toggle(role, target)}>
                          <Icon name="close" size={10} />
                        </button>
                        <RoleTune harness={app.harnesses.find((h) => h.id === m.harness)} chosen={chosenOf(m)} who={roleWord(role)} onChange={(next) => tune(role, m.harness, next)} />
                      </div>
                    </li>
                  )
                })}
                {endGap(role, "harness", models.length)}
                {models.length === 0 && <li className="v2-hand-empty">{t("v2.hand.like", { harness: harnessName(inherited(role)) })}</li>}
              </ol>
            </section>
          )
        })}
        <div className="v2-hand-spot is-add">
          <AddRole code={channel.code} taken={roleNames} known={known} partsOf={roleParts} factOf={(key) => facts.get(key)?.value ?? null} onAdd={saveNewRole} />
        </div>
        {suggested.map((x) => (
          <section key={x.area} className="v2-hand-spot is-suggested" aria-label={t("v2.route.suggest.label", { role: roleWord(x.name) })}>
            <div className="v2-hand-spot-head">
              <span className="v2-hand-spot-name">{roleWord(x.name)}</span>
            </div>
            <p className="v2-hand-brief">{t("v2.route.suggest.why", { count: x.tasks, area: `${x.area}/` })}</p>
            <div className="v2-hand-suggest-acts">
              <button type="button" className="v2-rail-act is-keep" onClick={() => addRole(x.name, t("v2.route.suggest.brief", { area: `${x.area}/` }), [x.area])}>
                {t("v2.route.suggest.keep")}
              </button>
              <button type="button" className="v2-rail-act" onClick={() => skip(x.area)}>
                {t("v2.route.suggest.skip")}
              </button>
            </div>
          </section>
        ))}
      </div>
      <div className="v2-hand-fan" role="group" aria-label={t("v2.hand.yours")}>
        {targets.map((target, i) => {
          const id = targetId(target)
          const on = dealt(picked, target)
          const down = target.kind === "agent" && isDown(stateIn(channel, target.person))
          const where = roleNames.filter((r) => dealt(r, target)).map(roleWord)
          return (
            <button
              key={id}
              type="button"
              className={cx("v2-hand-card", on && "is-on", down && "is-off", target.kind === "harness" && "is-spawn", card?.id === id && !card.from && "is-lifted")}
              style={fan(i, targets.length)}
              aria-pressed={on}
              aria-description={t("v2.route.connect", { role: roleWord(picked), target: targetName(target) })}
              onPointerDown={grab(id, null)}
              onClick={(e) => {
                if (e.detail === 0) toggle(picked, target)
              }}
            >
              <HarnessLogo harness={target.kind === "agent" ? target.person.harness : target.id} size={22} />
              <span className="v2-hand-card-name">{targetName(target)}</span>{" "}
              <span className={cx("v2-hand-card-meta", target.kind === "agent" && stateIn(channel, target.person).kind === "working" && "is-live")}>{cardMeta(target)}</span>{" "}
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

function AddRole({
  code,
  taken,
  known,
  partsOf,
  factOf,
  onAdd,
}: {
  code: string
  taken: readonly string[]
  known: readonly string[]
  partsOf: (name: string, brief: string, areas: readonly string[]) => Part[]
  factOf: (key: string) => string | null
  onAdd: (draft: NewRole, name: string, parts: readonly Part[]) => Promise<void>
}) {
  const draft = newRoles.useIn(code).get(NEW_ROLE) ?? { text: "", named: null }
  const { text, named, begun } = draft
  const busy = !!draft.saving
  const [open, setOpen] = useState(!!text.trim())
  const [naming, setNaming] = useState(false)
  const said = text.trim()
  const wordy = isSentence(said)
  const name = begun?.name ?? freeName(named ?? nameFrom(said), taken)
  const areas = wordy ? areasFrom(said, known) : []
  const parts = partsOf(name, wordy ? said : "", areas)
  const clash = begun && !busy ? parts.filter((p) => theirs(p, factOf(p.key), begun.wrote)) : []
  const moved = clash.length > 0
  const type = (next: NewRole) => (next.text ? newRoles.keep(code, NEW_ROLE, next) : newRoles.drop(code, NEW_ROLE))
  const close = () => {
    setNaming(false)
    setOpen(false)
  }
  const drop = () => {
    newRoles.drop(code, NEW_ROLE)
    close()
  }
  const add = async () => {
    if (!name || busy) return
    setNaming(false)
    await onAdd(draft, name, parts)
    if (!newRoles.get(code, NEW_ROLE)) close()
  }
  if (!open)
    return (
      <button type="button" className="v2-rail-more" onClick={() => setOpen(true)}>
        <span>{t("v2.route.add.role")}</span>
        {said && <span>{t("v2.kept.unsaved")}</span>}
        <Icon name="plus" size={11} />
      </button>
    )
  return (
    <form
      className="v2-route-add"
      onSubmit={(e) => {
        e.preventDefault()
        void add()
      }}
    >
      {moved && (
        <DraftMoved
          how={clash.every((p) => factOf(p.key) === null) ? "gone" : "changed"}
          now={parts
            .slice(1)
            .flatMap((p) => factOf(p.key) ?? [])
            .join("\n")}
          onDrop={drop}
        />
      )}
      <textarea
        className="v2-route-add-input"
        autoFocus
        readOnly={busy}
        rows={3}
        maxLength={600}
        placeholder={t("v2.route.role.placeholder")}
        aria-label={t("v2.route.role.describe")}
        value={text}
        onChange={(e) => type({ ...draft, text: e.target.value, named: e.target.value.trim() ? named : null })}
        onKeyDown={(e) => {
          if (composing(e)) return
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault()
            void add()
          }
          if (e.key === "Escape") {
            e.stopPropagation()
            close()
          }
        }}
        onBlur={(e) => {
          if (!text && !e.currentTarget.form?.contains(e.relatedTarget as Node | null)) close()
        }}
      />
      {said && (
        <div className="v2-route-add-read">
          {naming ? (
            <RenameRole
              name={name}
              taken={taken}
              onDone={(to) => {
                setNaming(false)
                if (to) type({ ...draft, named: to })
              }}
            />
          ) : (
            <button type="button" className="v2-route-add-name" title={t("v2.route.role.rename")} disabled={!!begun} onClick={() => setNaming(true)}>
              {name ? roleWord(name) : t("v2.route.role.unnamed")}
            </button>
          )}
          {areas.length > 0 && <span className="v2-hand-areas">{areas.map((a) => `${a}/`).join("  ")}</span>}
          <button type="button" className="v2-rail-act" onClick={drop}>
            {t("v2.memory.cancel")}
          </button>
          <button type="submit" className="v2-rail-act is-keep" disabled={!name || busy}>
            {t(moved ? "v2.kept.save.mine" : "v2.route.role.add")}
          </button>
        </div>
      )}
    </form>
  )
}

function RenameRole({ name, taken, onDone }: { name: string; taken: readonly string[]; onDone: (to: string | null) => void }) {
  const [text, setText] = useState(name)
  const to = roleSlug(text)
  const bad = !isRoleName(to) || taken.includes(to)
  const done = useRef(false)
  const finish = (keep: boolean) => {
    if (done.current) return
    done.current = true
    onDone(keep && !bad ? to : null)
  }
  return (
    <input
      className="v2-hand-rename"
      autoFocus
      maxLength={32}
      aria-label={t("v2.route.role.name")}
      aria-invalid={bad}
      title={bad ? (taken.includes(to) ? t("v2.route.role.taken") : t("v2.route.role.bad")) : undefined}
      value={text}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => {
        if (composing(e)) return
        if (e.key === "Enter") {
          e.preventDefault()
          e.stopPropagation()
          finish(true)
        }
        if (e.key === "Escape") {
          e.stopPropagation()
          finish(false)
        }
      }}
      onBlur={() => finish(true)}
    />
  )
}

function RoleAbout({ brief, areas, open, onSay }: { brief: string | undefined; areas: readonly string[]; open: boolean; onSay: (text: string) => void }) {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState("")
  const start = () => {
    setText(brief ?? "")
    setEditing(true)
  }
  const done = (keep: boolean) => {
    if (!editing) return
    setEditing(false)
    if (keep && text.trim() !== (brief ?? "")) onSay(text)
  }
  return (
    <>
      {editing ? (
        <textarea
          className="v2-hand-brief-edit"
          autoFocus
          rows={3}
          maxLength={600}
          aria-label={t("v2.route.role.say")}
          placeholder={t("v2.route.role.say.hint")}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (composing(e)) return
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault()
              done(true)
            }
            if (e.key === "Escape") {
              e.stopPropagation()
              done(false)
            }
          }}
          onBlur={() => done(true)}
        />
      ) : brief ? (
        <button type="button" className="v2-hand-brief" title={t("v2.route.role.say")} onClick={start}>
          {brief}
        </button>
      ) : (
        open && (
          <button type="button" className="v2-hand-brief is-empty" onClick={start}>
            {t("v2.route.role.say")}
          </button>
        )
      )}
      {areas.length > 0 && <p className="v2-hand-areas">{areas.map((a) => `${a}/`).join("  ")}</p>}
    </>
  )
}
