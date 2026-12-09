import { useEffect, useRef, useState } from "react"

import { harnessName } from "@kiwi/app/harness.ts"
import { forkPoint, forkSeats } from "@kiwi/core/fork.ts"
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"
import { specRoomId } from "@kiwi/core/state/rooms.ts"
import type { Turn } from "@kiwi/core/turns.ts"

import { t } from "~/i18n/i18n"
import { autofocus, cx } from "~/kit/bits"
import { HarnessLogo } from "~/kit/harness-logo"
import { Icon } from "~/kit/icons"
import { ago, clock, day } from "~/kit/time"
import { kitOf, spawnChoices } from "~/live/harness-rows"
import type { Channel, Room, Spec } from "~/model"
import { useActions, useApp, useGo } from "~/nav"
import { nickname } from "~/names"
import { ModelPick } from "~/v2/model-pick"
import { Pick } from "~/v2/pick"
import { useTrap } from "~/v2/trap"
import { wordsRaw } from "~/words"
import { plainWhy } from "~/v2/why"

const FOLDER_KEY = "kiwi:v2:folder"

function lastFolder(): string {
  try {
    return localStorage.getItem(FOLDER_KEY) ?? ""
  } catch {
    // Storage can be off: the field starts empty.
    return ""
  }
}

export function specSeats(channel: Pick<Channel, "tasks" | "lead">, spec: Pick<Spec, "tasks">): Set<string> {
  const ids = new Set(spec.tasks)
  return forkSeats(
    channel.tasks.filter((task) => ids.has(task.id)).map((task) => task.owner),
    channel.lead
  )
}

export function pointOf(channel: Pick<Channel, "tasks" | "lead" | "turns">, spec: Pick<Spec, "tasks">, at: number): Turn | null {
  return forkPoint(channel.turns ?? [], specSeats(channel, spec), at)
}

const short = (commit: string): string => commit.slice(0, 7)

export function ForkFromHere({ channel, spec, at }: { channel: Channel; spec: Spec; at?: number }) {
  const [opened, setOpened] = useState<number | null>(null)
  if (!channel.youOwn || spec.room === undefined) return null
  const now = at === undefined
  const point = pointOf(channel, spec, at ?? Number.POSITIVE_INFINITY)
  const label = now ? t("v2.fork.now") : t("v2.fork.here")
  return (
    <>
      <button
        type="button"
        className="btn is-quiet is-small fork-from"
        disabled={!point}
        title={point ? t("v2.fork.from.commit", { commit: short(point.commit!) }) : t("v2.fork.no.commit")}
        onClick={() => setOpened(at ?? Date.now())}
      >
        <Icon name="pr" size={12} />
        {label}
      </button>
      {opened !== null && point && <ForkSheet channel={channel} spec={spec} at={opened} point={point} onClose={() => setOpened(null)} />}
    </>
  )
}

interface Chosen {
  folder: string
  harness: SpawnHarness
  model?: string
  effort?: string
}

function ForkSheet({ channel, spec, at, point, onClose }: { channel: Channel; spec: Spec; at: number; point: Turn; onClose: () => void }) {
  const { app } = useApp()
  const actions = useActions()
  const go = useGo()
  const [pick, setPick] = useState<Chosen>(() => ({ folder: lastFolder(), harness: "claude" }))
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const set = (p: Partial<Chosen>) => setPick((was) => ({ ...was, ...p }))
  const box = useRef<HTMLFormElement>(null)
  useTrap(box)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [busy, onClose])
  const kit = kitOf(app.harnesses, pick.harness)
  const model = pick.model ?? kit?.model ?? kit?.models[0]?.id
  const effort = pick.effort ?? kit?.effort
  const ready = !!pick.folder.trim() && !!model && !busy
  const fork = async () => {
    if (!ready || !model) return
    setBusy(true)
    setFailed(null)
    try {
      const room = await actions.forkRoom(channel.code, {
        from: specRoomId(spec.ask),
        at,
        commit: point.commit!,
        folder: pick.folder.trim(),
        harness: pick.harness,
        model,
        ...(effort ? { effort } : {}),
      })
      onClose()
      go({ to: "where", where: { kind: "room", room } })
    } catch (err) {
      setFailed(plainWhy(err))
      setBusy(false)
    }
  }
  return (
    <div className="v2-scrim is-center" onPointerDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <form
        ref={box}
        className="v2-new"
        role="dialog"
        aria-modal="true"
        aria-label={t("v2.fork.title", { room: spec.room ?? "" })}
        onSubmit={(e) => {
          e.preventDefault()
          void fork()
        }}
      >
        <header className="v2-new-head">
          <h1>{t("v2.fork.title", { room: spec.room ?? "" })}</h1>
          <button type="button" className="v2-glyph-btn" aria-label={t("v2.new.close")} title={t("v2.new.close")} disabled={busy} onClick={onClose}>
            <Icon name="close" size={15} />
          </button>
        </header>
        <p className="v2-new-note fork-point">{t("v2.fork.point", { when: `${day(at)} ${clock(at)}`, commit: short(point.commit!), who: nickname(channel, point.seat), ago: ago(point.at) })}</p>
        <label className="v2-new-field">
          <span>{t("v2.new.folder")}</span>
          <input ref={autofocus} autoComplete="off" spellCheck={false} placeholder="~/code/my-app" value={pick.folder} onChange={(e) => set({ folder: e.target.value })} />
          <small>{t("v2.fork.folder.note")}</small>
        </label>
        <div className="v2-new-field">
          <span>{t("v2.fork.agent")}</span>
          <Pick
            label={t("v2.fork.agent")}
            className="is-field"
            value={pick.harness}
            options={spawnChoices(app.harnesses).map(({ id, installed }) => ({
              id,
              label: harnessName(id),
              icon: <HarnessLogo harness={id} size={14} />,
              disabled: !installed,
              ...(installed ? {} : { note: t("v2.agents.missing", { harness: harnessName(id) }) }),
            }))}
            onChange={(id) => set({ harness: id as SpawnHarness, model: undefined, effort: undefined })}
          />
          <ModelPick
            kit={kit}
            who={t("v2.fork.agent")}
            chosen={{ ...(pick.model ? { model: pick.model } : {}), ...(pick.effort ? { effort: pick.effort } : {}) }}
            onChange={(c) => set({ model: c.model, effort: c.effort })}
          />
          <small>{t("v2.fork.agent.note")}</small>
        </div>
        {failed && <p className="v2-new-failed">{failed}</p>}
        <footer className="v2-new-foot is-end">
          <button type="submit" className="v2-new-go" disabled={!ready}>
            {busy ? t("v2.fork.making") : t("v2.fork.go")}
          </button>
        </footer>
      </form>
    </div>
  )
}

const KICKOFF_RE = /^@([A-Za-z0-9][A-Za-z0-9_.-]{0,31})\b/

export function seatsIn(channel: Pick<Channel, "messages" | "you">, room: string): Set<string> {
  const out = new Set<string>()
  const here = channel.messages.filter((m) => m.where.kind === "room" && m.where.room === room)
  const named = here[0] ? KICKOFF_RE.exec(wordsRaw(here[0].text))?.[1] : undefined
  if (named) out.add(named)
  for (const m of here) if (m.from !== channel.you) out.add(m.from)
  return out
}

function TurnList({ channel, turns, empty }: { channel: Channel; turns: readonly Turn[]; empty: string }) {
  if (!turns.length) return <p className="inside-none">{empty}</p>
  return (
    <ol className="story fork-turns">
      {turns.map((turn) => (
        <li key={turn.seq} className="fork-turn">
          <time className="story-time">{clock(turn.at)}</time>
          <span className={cx("fork-turn-ok", turn.ok === false && "is-bad")} aria-hidden="true" />
          <span className="story-text">
            <span className="story-who">{nickname(channel, turn.seat)}</span>
            {turn.commit && <code className="fork-commit">{short(turn.commit)}</code>}
            {turn.model && <span className="fork-model">{turn.model}</span>}
          </span>
        </li>
      ))}
    </ol>
  )
}

function Compare({ channel, spec, fork }: { channel: Channel; spec: Spec; fork: Room & { forkedFrom: { room: string; at: number } } }) {
  const theirs = seatsIn(channel, fork.id)
  const ours = specSeats(channel, spec)
  const after = (channel.turns ?? []).filter((turn) => turn.at > fork.forkedFrom.at)
  const original = after.filter((turn) => (!ours.size || ours.has(turn.seat)) && !theirs.has(turn.seat))
  const forked = after.filter((turn) => theirs.has(turn.seat))
  return (
    <div className="fork-compare">
      <section aria-label={`#${spec.room ?? ""}`}>
        <h3 className="inside-h">
          <span className="inside-h-name">#{spec.room}</span>
          <span className="num">{t("v2.fork.turns", { count: original.length })}</span>
        </h3>
        <TurnList channel={channel} turns={original} empty={t("v2.fork.none.since")} />
      </section>
      <section aria-label={`#${fork.name}`}>
        <h3 className="inside-h">
          <span className="inside-h-name">#{fork.name}</span>
          <span className="num">{t("v2.fork.turns", { count: forked.length })}</span>
        </h3>
        <TurnList channel={channel} turns={forked} empty={t("v2.fork.none.yet")} />
      </section>
    </div>
  )
}

export function Forks({ channel, spec }: { channel: Channel; spec: Spec }) {
  const go = useGo()
  const [shown, setShown] = useState<string | null>(null)
  if (spec.room === undefined) return null
  const from = specRoomId(spec.ask)
  const forks = channel.rooms.filter((r): r is Room & { forkedFrom: { room: string; at: number } } => r.forkedFrom?.room === from).sort((a, b) => a.forkedFrom.at - b.forkedFrom.at)
  if (!forks.length && !channel.youOwn) return null
  return (
    <section className="inside-forks" aria-label={t("v2.fork.forks")}>
      <h2 className="inside-h">
        <span className="inside-h-name">{t("v2.fork.forks")}</span>
        {forks.length > 0 && <span className="num">{forks.length}</span>}
        {!spec.result && <ForkFromHere channel={channel} spec={spec} />}
      </h2>
      {forks.length ? (
        <ul className="fork-list">
          {forks.map((f) => (
            <li key={f.id}>
              <div className="fork-row">
                <button type="button" className="fork-name" onClick={() => go({ to: "where", where: { kind: "room", room: f.id } })}>
                  #{f.name}
                </button>
                <span className="fork-meta num">{t("v2.fork.forked.at", { when: `${day(f.forkedFrom.at)} ${clock(f.forkedFrom.at)}` })}</span>
                <button type="button" className="btn is-quiet is-small" aria-expanded={shown === f.id} onClick={() => setShown(shown === f.id ? null : f.id)}>
                  {shown === f.id ? t("v2.fork.hide") : t("v2.fork.compare")}
                </button>
              </div>
              {shown === f.id && <Compare channel={channel} spec={spec} fork={f} />}
            </li>
          ))}
        </ul>
      ) : (
        <p className="inside-none">{t("v2.fork.none")}</p>
      )}
    </section>
  )
}
