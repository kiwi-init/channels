import "~/i18n/en/v2"
import { type ReactNode, useMemo, useRef, useState } from "react"
import { memoryOf, summaryOf } from "@kiwi/core/memory.ts"
import { roleModels, rolesOf } from "@kiwi/core/roles.ts"
import { nextRun, schedulesOf } from "@kiwi/core/schedules.ts"
import { harnessName } from "@kiwi/app/harness.ts"

import { stateIn } from "~/agent-state"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { HarnessLogo } from "~/kit/harness-logo"
import { Icon, type IconName } from "~/kit/icons"
import { dateFormat, useNow } from "~/kit/time"
import type { Channel } from "~/model"
import { shown } from "~/names"
import { type ChannelTab, useApp } from "~/nav"
import { shownAgents } from "~/v2/agents"
import { composing } from "~/chat/send-keys"
import { useStillHere } from "~/kit/still-here"
import { DraftMoved } from "~/v2/draft-moved"
import { drafts, movedOn, saveDraft, typedOver, unsaved, wordsIn } from "~/v2/kept-words"
import { GOAL } from "~/v2/unsaved-sections"

const stamp = (at: number): string => dateFormat({ weekday: "short", hour: "2-digit", minute: "2-digit" }).format(at)

export function Overview({ channel, onOpen }: { channel: Channel; onOpen: (tab: ChannelTab) => void }) {
  const now = useNow(60_000)
  const facts = useMemo(() => new Map((channel.facts ?? []).map((f) => [f.key, { value: f.value, by: f.by, ts: f.at }])), [channel.facts])
  const notes = useMemo(() => memoryOf(facts), [facts])
  const schedules = useMemo(() => schedulesOf(facts).filter((s) => !s.off), [facts])
  const roles = useMemo(() => rolesOf(facts), [facts])
  const agents = shownAgents(channel)
  const working = agents.flatMap((person) => {
    const state = stateIn(channel, person)
    return state.kind === "working" ? [{ person, text: state.text }] : []
  })
  const harnesses = [...new Set([...agents.map((p) => p.harness), ...[...roles.values()].flatMap((r) => roleModels(r).map((m) => m.harness))].flatMap((h) => (h ? [h] : [])))]
  const open = (channel.tasks ?? []).filter((x) => x.status !== "done")
  const next = schedules
    .map((s) => ({ s, run: nextRun(s.when, now) }))
    .filter((x) => x.run)
    .sort((a, b) => a.run!.due - b.run!.due)[0]
  return (
    <div className="v2-ov">
      <Instructions channel={channel} />
      <div className="v2-ov-grid">
        <Tile icon="agent" title={t("v2.ov.agents")} big={String(agents.length)} sub={t("v2.ov.agents.sub", { working: working.length })} onOpen={() => onOpen("routing")}>
          <div className="v2-ov-faces">
            {harnesses.length ? (
              harnesses.slice(0, 5).map((h) => (
                <span key={h} className="v2-ov-chip" title={harnessName(h)}>
                  <HarnessLogo harness={h} size={12} />
                  {harnessName(h)}
                </span>
              ))
            ) : (
              <span className="v2-ov-quiet">{t("v2.ov.routing.none")}</span>
            )}
          </div>
          <span className="v2-ov-quiet">{t("v2.ov.roles", { count: roles.size })}</span>
        </Tile>
        <Tile icon="spec" title={t("v2.memory.title")} big={String(notes.length)} sub={t("v2.ov.memory.sub")} onOpen={() => onOpen("memory")}>
          {notes.length ? (
            <ul className="v2-ov-list">
              {notes.slice(0, 3).map((n) => (
                <li key={n.topic}>
                  <span className="v2-ov-key">{n.topic}</span>
                  <span className="v2-ov-quiet">{summaryOf(n.text)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <span className="v2-ov-quiet">{t("v2.ov.memory.none")}</span>
          )}
        </Tile>
        <Tile
          icon="play"
          title={t("v2.sched.title")}
          big={String(schedules.length)}
          sub={next ? t("v2.ov.sched.next", { name: next.s.name, at: stamp(next.run!.due) }) : t("v2.ov.sched.none")}
          onOpen={() => onOpen("schedules")}
        >
          {schedules.length > 0 && (
            <ul className="v2-ov-list">
              {schedules.slice(0, 3).map((s) => (
                <li key={s.name}>
                  <span className="v2-ov-key">{s.name}</span>
                  <span className="v2-ov-quiet">{s.prompt}</span>
                </li>
              ))}
            </ul>
          )}
        </Tile>
        <Tile icon="check" title={t("v2.ov.tasks")} big={String(open.length)} sub={t("v2.ov.tasks.sub", { done: (channel.tasks ?? []).length - open.length })} onOpen={() => onOpen("tasks")}>
          {working.length > 0 && (
            <ul className="v2-ov-list">
              {working.slice(0, 3).map(({ person: p, text }) => (
                <li key={p.name}>
                  <HarnessLogo harness={p.harness} size={12} />
                  <span className="v2-ov-key is-name">{shown(p)}</span>
                  <span className="v2-ov-quiet">{text}</span>
                </li>
              ))}
            </ul>
          )}
        </Tile>
      </div>
    </div>
  )
}

function Tile({ icon, title, big, sub, onOpen, children }: { icon: IconName; title: string; big: string; sub: string; onOpen: () => void; children?: ReactNode }) {
  return (
    <button type="button" className="v2-ov-tile" onClick={onOpen}>
      <span className="v2-ov-head">
        <span className="v2-ov-icon">
          <Icon name={icon} size={13} />
        </span>
        <span className="v2-ov-title">{title}</span>
        <Icon name="chevron" size={11} />
      </span>
      <span className="v2-ov-big num">{big}</span>
      <span className="v2-ov-sub">{sub}</span>
      <span className="v2-ov-body">{children}</span>
    </button>
  )
}

function Instructions({ channel }: { channel: Channel }) {
  const { app } = useApp()
  const { code } = channel
  const saved = channel.goal ?? ""
  const can = channel.youOwn
  const raw = drafts.useIn(code).get(GOAL)
  const waiting = can ? unsaved(raw, saved) : undefined
  const draft = wordsIn(raw, saved)
  const moved = waiting ? movedOn(waiting, saved) : null
  const [open, setOpen] = useState(!!waiting)
  const busy = !!raw?.saving
  const editing = open && can
  const here = useStillHere()
  const box = useRef<HTMLTextAreaElement>(null)
  const stop = () => {
    drafts.drop(code, GOAL)
    setOpen(false)
  }
  const save = async () => {
    if (busy) return
    if (!waiting) return channel.loading || channel.behind ? undefined : stop()
    const ok = await saveDraft(code, GOAL, waiting, (text) => app.actions.setGoal(code, text))
    if (here.current && ok) setOpen(false)
  }
  return (
    <section className={cx("v2-ov-instr", editing && "is-editing")}>
      <div className="v2-ov-instr-head">
        <span className="v2-ov-title">{t("v2.ov.instructions")}</span>
        <span className="v2-ov-quiet">{t(waiting && !editing ? "v2.kept.unsaved" : "v2.ov.instructions.sub")}</span>
        {can && !editing && (
          <button type="button" className="v2-rail-act" onClick={() => setOpen(true)}>
            {t(channel.goal ? "v2.ov.edit" : "v2.ov.add")}
          </button>
        )}
      </div>
      {editing ? (
        <form
          className="v2-ov-instr-form"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          {moved && (
            <DraftMoved
              how={saved.trim() ? "changed" : "gone"}
              now={saved}
              onDrop={() => {
                drafts.drop(code, GOAL)
                box.current?.focus()
              }}
            />
          )}
          <textarea
            ref={box}
            readOnly={busy}
            className="v2-ov-text"
            autoFocus
            rows={Math.min(14, Math.max(5, draft.split("\n").length + 1))}
            aria-label={t("v2.ov.instructions")}
            placeholder={t("v2.ov.instructions.placeholder")}
            value={draft}
            onChange={(e) => {
              const next = typedOver(raw, saved, e.target.value)
              if (next) drafts.keep(code, GOAL, next)
              else drafts.drop(code, GOAL)
            }}
            onKeyDown={(e) => {
              if (composing(e)) return
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                e.currentTarget.form?.requestSubmit()
              }
              if (e.key === "Escape") {
                e.stopPropagation()
                setOpen(false)
              }
            }}
          />
          <div className="v2-ov-acts">
            <button type="button" className="v2-rail-act" onClick={stop}>
              {t("v2.memory.cancel")}
            </button>
            <button type="submit" className="v2-mem-save" disabled={!waiting || busy}>
              {t(moved ? "v2.kept.save.mine" : "v2.memory.save")}
            </button>
          </div>
        </form>
      ) : channel.goal ? (
        <p className="v2-ov-goal">{channel.goal}</p>
      ) : (
        <p className="v2-ov-quiet">{t("v2.ov.instructions.none")}</p>
      )}
    </section>
  )
}
