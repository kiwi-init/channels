import "~/i18n/en/v2"
import { useMemo, useRef, useState } from "react"
import {
  isScheduleName,
  nextRun,
  RAN_FACT,
  SCHEDULE_FACT,
  SCHEDULE_PROMPT_MAX,
  scheduleFacts,
  scheduleNameOf,
  schedulesOf,
  scheduleText,
  type Day,
  type Schedule,
  type When,
} from "@kiwi/core/schedules.ts"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"
import { announce } from "~/kit/toasts"
import type { Channel } from "~/model"
import { setsSchedules } from "@kiwi/core/schedule-trust.ts"
import { useApp } from "~/nav"
import { composing } from "~/chat/send-keys"
import { DraftMoved } from "~/v2/draft-moved"
import {
  DAY_ORDER,
  draftFrom,
  localZone,
  NEW_SCHEDULE,
  type Repeat,
  removeRenamed,
  type Renaming,
  repeatOf,
  type ScheduleDraft,
  scheduleDrafts,
  scheduleMoved,
  settled,
  unsavedSchedule,
  whenOf,
} from "~/v2/schedule-drafts"
import { scheduleNow, scheduleSeen, unsavedSchedules } from "~/v2/unsaved-sections"
import { dateFormat, useNow, weekdayName } from "~/kit/time"

import { radioKeys } from "./radio-keys"

const REPEATS: readonly Repeat[] = ["daily", "weekdays", "weekends", "days", "hourly"]

const dayName = (d: Day): string => weekdayName(["sun", "mon", "tue", "wed", "thu", "fri", "sat"].indexOf(d))

function whenWords(w: When): string {
  if (w.kind === "hourly") return t("v2.sched.when.hourly", { minute: String(w.minute).padStart(2, "0") })
  const r = repeatOf(w)
  const days =
    r === "days"
      ? DAY_ORDER.filter((d) => w.days.includes(d))
          .map(dayName)
          .join(", ")
      : t(`v2.sched.repeat.${r}`)
  return t("v2.sched.when.at", { days, time: w.at })
}

const stamp = (at: number): string => dateFormat({ weekday: "short", hour: "2-digit", minute: "2-digit" }).format(at)

export function SchedulesPage({ channel }: { channel: Channel }) {
  const { app } = useApp()
  const facts = useMemo(() => new Map((channel.facts ?? []).map((f) => [f.key, { value: f.value, by: f.by }])), [channel.facts])
  const all = useMemo(() => schedulesOf(facts), [facts])
  const setBy = (name: string): { by: string; runs: boolean } => {
    const by = facts.get(`${SCHEDULE_FACT}${name}`)?.by ?? ""
    const seat = channel.people.find((p) => p.name === by)
    return { by, runs: setsSchedules(by, seat && { kind: seat.kind, owner: seat.owner, active: true }, channel.lead ?? null) }
  }
  const { code } = channel
  const can = channel.youOwn || !!channel.youTrusted
  const kept = scheduleDrafts.useIn(code)
  const waiting = can ? unsavedSchedules(kept, all) : []
  const gone = waiting.flatMap((name) => {
    const base = kept.get(name)?.base
    return base && !all.some((s) => s.name === name) ? [base] : []
  })
  const [asked, setEditing] = useState<string | null>(() => (waiting.includes(NEW_SCHEDULE) ? NEW_SCHEDULE : (waiting[0] ?? null)))
  const editing = can ? asked : null
  const names = all.map((s) => s.name)
  const save = (s: Schedule): Promise<boolean> => {
    haptic("generic")
    return app.actions.setFact(code, `${SCHEDULE_FACT}${s.name}`, scheduleText(s))
  }
  const renamed = async (was: Schedule, name: string, how: Renaming) => {
    const end = await removeRenamed(was, scheduleNow(code, was.name), how, () => app.actions.clearFact(code, `${SCHEDULE_FACT}${was.name}`))
    if (end === "kept") announce(t("v2.sched.both", { name, was: was.name }), "error")
    if (end === "removed" && facts.has(`${RAN_FACT}${was.name}`)) void app.actions.clearFact(code, `${RAN_FACT}${was.name}`)
  }
  const remove = async (name: string) => {
    haptic("levelChange")
    setEditing(null)
    const words = kept.get(name)
    const cleared = await Promise.all(scheduleFacts(name, facts).map((key) => app.actions.clearFact(code, key)))
    if (cleared.every(Boolean) && scheduleDrafts.get(code, name) === words) scheduleDrafts.drop(code, name)
  }
  const form = (name: string, saved: Schedule | null) => (
    <ScheduleForm
      code={code}
      at={name}
      saved={saved}
      draft={kept.get(name)}
      taken={names.filter((n) => n !== name)}
      onClose={() => setEditing((now) => (now === name ? null : now))}
      onSave={save}
      onRenamed={(was, to, how) => void renamed(was, to, how)}
      {...(saved ? { onRemove: () => void remove(name) } : {})}
    />
  )
  const now = useNow(60_000)
  return (
    <div className="v2-sched">
      {can && editing !== NEW_SCHEDULE && (
        <button type="button" className="v2-sched-new" onClick={() => setEditing(NEW_SCHEDULE)}>
          <Icon name="plus" size={12} />
          <span>{t("v2.sched.new")}</span>
        </button>
      )}
      {editing === NEW_SCHEDULE && form(NEW_SCHEDULE, null)}
      {all.length === 0 && gone.length === 0 && editing !== NEW_SCHEDULE ? (
        <div className="v2-sched-empty">
          <span className="v2-sched-glyph" aria-hidden="true">
            <Icon name="play" size={16} />
          </span>
          <p className="v2-sched-empty-title">{t("v2.sched.empty")}</p>
          <p className="v2-sched-empty-sub">{t("v2.sched.empty.sub")}</p>
          <ul className="v2-sched-ideas">
            {(["triage", "digest", "deps"] as const).map((idea) => (
              <li key={idea}>{t(`v2.sched.idea.${idea}`)}</li>
            ))}
          </ul>
        </div>
      ) : (
        <ul className="v2-sched-list">
          {all.map((s) =>
            editing === s.name ? (
              <li key={s.name}>{form(s.name, s)}</li>
            ) : (
              <li key={s.name} className={cx("v2-sched-card", s.off && "is-off")}>
                <div className="v2-sched-top">
                  <span className="v2-sched-name">{s.name}</span>
                  <span className="v2-sched-when">{whenWords(s.when)}</span>
                  {can && (
                    <button
                      type="button"
                      role="switch"
                      aria-checked={!s.off}
                      aria-label={t(s.off ? "v2.sched.resume" : "v2.sched.pause", { name: s.name })}
                      title={t(s.off ? "v2.sched.resume" : "v2.sched.pause", { name: s.name })}
                      className={cx("v2-sched-switch", !s.off && "is-on")}
                      onClick={() => void save(s.off ? { name: s.name, when: s.when, prompt: s.prompt } : { ...s, off: true })}
                    >
                      <span />
                    </button>
                  )}
                </div>
                <p className="v2-sched-prompt">{s.prompt}</p>
                <div className="v2-sched-foot">
                  <span>
                    {!setBy(s.name).runs
                      ? t("v2.sched.ignored", { name: setBy(s.name).by || "?" })
                      : s.off
                        ? t("v2.sched.paused")
                        : t("v2.sched.next", { at: stamp(nextRun(s.when, now)?.due ?? now) })}
                  </span>
                  {facts.get(`${RAN_FACT}${s.name}`) && <span>{t("v2.sched.last", { run: facts.get(`${RAN_FACT}${s.name}`)!.value.replace("T", " ") })}</span>}
                  {s.when.tz !== localZone() && <span>{s.when.tz}</span>}
                  {waiting.includes(s.name) && <span>{t("v2.kept.unsaved")}</span>}
                  {can && (
                    <button type="button" className="v2-rail-act" onClick={() => setEditing(s.name)}>
                      {t("v2.sched.edit")}
                    </button>
                  )}
                </div>
              </li>
            )
          )}
          {gone.map((s) => (
            <li key={s.name} className={editing === s.name ? undefined : "v2-sched-card is-off"}>
              {editing === s.name ? (
                form(s.name, null)
              ) : (
                <>
                  <div className="v2-sched-top">
                    <span className="v2-sched-name">{s.name}</span>
                    <span className="v2-sched-when">{whenWords(s.when)}</span>
                  </div>
                  <p className="v2-sched-prompt">{kept.get(s.name)?.prompt}</p>
                  <div className="v2-sched-foot">
                    <span>{t("v2.kept.unsaved")}</span>
                    <button type="button" className="v2-rail-act" onClick={() => setEditing(s.name)}>
                      {t("v2.sched.edit")}
                    </button>
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function ScheduleForm({
  code,
  at,
  saved,
  draft: raw,
  taken,
  onClose,
  onSave,
  onRenamed,
  onRemove,
}: {
  code: string
  at: string
  saved: Schedule | null
  draft: ScheduleDraft | undefined
  taken: readonly string[]
  onClose: () => void
  onSave: (s: Schedule) => Promise<boolean>
  onRenamed: (was: Schedule, name: string, how: Renaming) => void
  onRemove?: () => void
}) {
  const [start] = useState(() => draftFrom(saved))
  const draft = raw ? settled(raw, saved) : saved ? draftFrom(saved) : start
  const { name, prompt, timing, base } = draft
  const { repeat, days, time, minute, tz } = timing
  const busy = !!raw?.saving
  const waiting = unsavedSchedule(raw, saved)
  const moved = waiting ? scheduleMoved(draft, saved) : null
  const task = useRef<HTMLTextAreaElement>(null)
  const set = (patch: Partial<ScheduleDraft>) => !busy && scheduleDrafts.keep(code, at, { ...draft, ...patch })
  const turn = (patch: Partial<ScheduleDraft["timing"]>) => set({ timing: { ...timing, ...patch } })
  const stop = () => {
    scheduleDrafts.drop(code, at)
    onClose()
  }
  const [sure, setSure] = useState(false)
  const slug = scheduleNameOf(name)
  const nameWhy = busy || !name.trim() ? null : !isScheduleName(slug) ? t("v2.sched.name.bad") : taken.includes(slug) ? t("v2.sched.name.taken") : null
  const when = whenOf(timing)
  const ready = !busy && !!slug && !nameWhy && !!prompt.trim() && !!when
  const submit = async () => {
    if (!ready || !when) return
    if (!waiting) return stop()
    const saving = {}
    scheduleDrafts.keep(code, at, { ...draft, saving })
    const off = (saved ?? base)?.off
    const sent: Schedule = { name: slug, when, prompt: prompt.trim(), ...(off ? { off } : {}) }
    const ok = await onSave(sent)
    const was = ok && saved && saved.name !== slug ? saved : null
    const seen = !was || (await scheduleSeen(code, sent))
    const left = scheduleDrafts.get(code, at)
    const mine = left?.saving === saving
    if (mine && ok) stop()
    if (mine && !ok) scheduleDrafts.keep(code, at, { name: left.name, prompt: left.prompt, timing: left.timing, base: left.base })
    if (was) onRenamed(was, slug, { mine, seen })
  }
  const now = useNow(60_000)
  const next = when ? nextRun(when, now) : null
  return (
    <form
      className="v2-sched-card is-form"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || composing(e)) return
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }}
    >
      {moved && (
        <DraftMoved
          how={moved}
          now={saved ? `${whenWords(saved.when)} · ${saved.when.tz}\n${saved.prompt}` : undefined}
          onDrop={() => {
            if (moved === "gone") return stop()
            scheduleDrafts.drop(code, at)
            task.current?.focus()
          }}
        />
      )}
      <label className="v2-sched-field">
        <span>{t("v2.sched.name")}</span>
        <input
          readOnly={busy}
          className="v2-sched-input is-mono"
          autoFocus={!saved && !base}
          placeholder={t("v2.sched.name.placeholder")}
          aria-invalid={!!nameWhy}
          value={name}
          onChange={(e) => set({ name: e.target.value })}
        />
      </label>
      {nameWhy && <p className="v2-sched-why">{nameWhy}</p>}
      <label className="v2-sched-field">
        <span>{t("v2.sched.prompt")}</span>
        <textarea
          ref={task}
          readOnly={busy}
          className="v2-sched-input"
          rows={3}
          maxLength={SCHEDULE_PROMPT_MAX}
          placeholder={t("v2.sched.prompt.placeholder")}
          value={prompt}
          onChange={(e) => set({ prompt: e.target.value })}
        />
      </label>
      <div className="v2-sched-field">
        <span>{t("v2.sched.repeat")}</span>
        <div className="v2-sched-chips" role="radiogroup" aria-label={t("v2.sched.repeat")} onKeyDown={radioKeys(REPEATS, repeat, (r) => turn({ repeat: r }))}>
          {REPEATS.map((r) => (
            <button
              key={r}
              type="button"
              role="radio"
              aria-checked={repeat === r}
              tabIndex={repeat === r ? 0 : -1}
              className={cx("v2-sched-chip", repeat === r && "is-on")}
              onClick={() => turn({ repeat: r })}
            >
              {t(`v2.sched.repeat.${r}`)}
            </button>
          ))}
        </div>
      </div>
      {repeat === "days" && (
        <div className="v2-sched-chips is-days" role="group" aria-label={t("v2.sched.repeat.days")}>
          {DAY_ORDER.map((d) => (
            <button
              key={d}
              type="button"
              aria-pressed={days.includes(d)}
              className={cx("v2-sched-chip", days.includes(d) && "is-on")}
              onClick={() => turn({ days: days.includes(d) ? days.filter((x) => x !== d) : [...days, d] })}
            >
              {dayName(d)}
            </button>
          ))}
        </div>
      )}
      <div className="v2-sched-field is-row">
        <span>{repeat === "hourly" ? t("v2.sched.minute") : t("v2.sched.time")}</span>
        {repeat === "hourly" ? (
          <input
            className="v2-sched-input is-short num"
            type="number"
            readOnly={busy}
            min={0}
            max={59}
            value={minute}
            onChange={(e) => turn({ minute: Math.min(59, Math.max(0, Math.round(Number(e.target.value) || 0))) })}
          />
        ) : (
          <input className="v2-sched-input is-short num" type="time" readOnly={busy} value={time} onChange={(e) => turn({ time: e.target.value })} />
        )}
        <span className="v2-sched-tz">{tz}</span>
      </div>
      <div className="v2-sched-acts">
        <span className="v2-sched-preview">{when && next ? t("v2.sched.preview", { when: whenWords(when), at: stamp(next.due) }) : ""}</span>
        {onRemove &&
          (sure ? (
            <button type="button" className="v2-sched-danger" onClick={onRemove}>
              {t("v2.sched.remove.sure")}
            </button>
          ) : (
            <button type="button" className="v2-rail-act" onClick={() => setSure(true)}>
              {t("v2.sched.remove")}
            </button>
          ))}
        <button type="button" className="v2-rail-act" onClick={stop}>
          {t("v2.sched.cancel")}
        </button>
        <button type="submit" className="v2-sched-save" disabled={!ready}>
          {t(moved ? "v2.kept.save.mine" : saved ? "v2.sched.save" : "v2.sched.create")}
        </button>
      </div>
    </form>
  )
}
