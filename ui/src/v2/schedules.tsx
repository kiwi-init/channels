import { useMemo, useState } from "react"
import { isScheduleName, nextRun, RAN_FACT, readWhen, SCHEDULE_FACT, SCHEDULE_PROMPT_MAX, scheduleNameOf, schedulesOf, scheduleText, type Day, type Schedule, type When } from "@kiwi/core/schedules.ts"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"
import { memberOf, type Channel } from "~/model"
import { setsSchedules } from "@kiwi/core/schedule-trust.ts"
import { useApp } from "~/nav"
import { useNow } from "~/kit/time"

import { radioKeys } from "./radio-keys"

const DAY_ORDER: Day[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
const WEEKDAYS: Day[] = ["mon", "tue", "wed", "thu", "fri"]
type Repeat = "daily" | "weekdays" | "weekends" | "days" | "hourly"
const REPEATS: readonly Repeat[] = ["daily", "weekdays", "weekends", "days", "hourly"]

const localZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"

const dayName = (d: Day): string => new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(new Date(Date.UTC(2026, 11, 13 + ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].indexOf(d), 12)))

function repeatOf(w: When): Repeat {
  if (w.kind === "hourly") return "hourly"
  if (w.days.length === 7) return "daily"
  if (w.days.join(",") === WEEKDAYS.join(",")) return "weekdays"
  if (w.days.join(",") === "sun,sat") return "weekends"
  return "days"
}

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

const stamp = (at: number): string => new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(at))

export function SchedulesPage({ channel }: { channel: Channel }) {
  const { app } = useApp()
  const facts = useMemo(() => new Map((channel.facts ?? []).map((f) => [f.key, { value: f.value, by: f.by }])), [channel.facts])
  const all = useMemo(() => schedulesOf(facts), [facts])
  const setBy = (name: string): { by: string; runs: boolean } => {
    const by = facts.get(`${SCHEDULE_FACT}${name}`)?.by ?? ""
    return { by, runs: setsSchedules(by, memberOf(channel, by), channel.lead ?? null) }
  }
  const [editing, setEditing] = useState<string | "new" | null>(null)
  const can = channel.youOwn || !!channel.youTrusted
  const save = (s: Schedule, was?: string) => {
    haptic("generic")
    if (was && was !== s.name) app.actions.clearFact(channel.code, `${SCHEDULE_FACT}${was}`)
    app.actions.setFact(channel.code, `${SCHEDULE_FACT}${s.name}`, scheduleText(s))
    setEditing(null)
  }
  const remove = (name: string) => {
    haptic("levelChange")
    app.actions.clearFact(channel.code, `${SCHEDULE_FACT}${name}`)
    if (facts.has(`${RAN_FACT}${name}`)) app.actions.clearFact(channel.code, `${RAN_FACT}${name}`)
    setEditing(null)
  }
  const now = useNow(60_000)
  return (
    <div className="v2-sched">
      {can && editing !== "new" && (
        <button type="button" className="v2-sched-new" onClick={() => setEditing("new")}>
          <Icon name="plus" size={12} />
          <span>{t("v2.sched.new")}</span>
        </button>
      )}
      {editing === "new" && <ScheduleForm taken={all.map((s) => s.name)} onCancel={() => setEditing(null)} onSave={(s) => save(s)} />}
      {all.length === 0 && editing !== "new" ? (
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
              <li key={s.name}>
                <ScheduleForm
                  initial={s}
                  taken={all.map((x) => x.name).filter((n) => n !== s.name)}
                  onCancel={() => setEditing(null)}
                  onSave={(next) => save(next, s.name)}
                  onRemove={() => remove(s.name)}
                />
              </li>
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
                      onClick={() => save(s.off ? { name: s.name, when: s.when, prompt: s.prompt } : { ...s, off: true })}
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
                  {can && (
                    <button type="button" className="v2-rail-act" onClick={() => setEditing(s.name)}>
                      {t("v2.sched.edit")}
                    </button>
                  )}
                </div>
              </li>
            )
          )}
        </ul>
      )}
    </div>
  )
}

function ScheduleForm({ initial, taken, onCancel, onSave, onRemove }: { initial?: Schedule; taken: readonly string[]; onCancel: () => void; onSave: (s: Schedule) => void; onRemove?: () => void }) {
  const [name, setName] = useState(initial?.name ?? "")
  const [prompt, setPrompt] = useState(initial?.prompt ?? "")
  const [repeat, setRepeat] = useState<Repeat>(initial ? repeatOf(initial.when) : "weekdays")
  const [days, setDays] = useState<Day[]>(initial?.when.kind === "daily" ? initial.when.days : [])
  const [time, setTime] = useState(initial?.when.kind === "daily" ? initial.when.at : "09:00")
  const [minute, setMinute] = useState(initial?.when.kind === "hourly" ? initial.when.minute : 0)
  const [tz] = useState(initial?.when.tz ?? localZone())
  const [sure, setSure] = useState(false)
  const slug = scheduleNameOf(name)
  const nameWhy = !name.trim() ? null : !isScheduleName(slug) ? t("v2.sched.name.bad") : taken.includes(slug) ? t("v2.sched.name.taken") : null
  const dayWord = repeat === "days" ? DAY_ORDER.filter((d) => days.includes(d)).join(",") : repeat
  const when = repeat === "days" && !days.length ? null : repeat === "hourly" ? readWhen(`hourly :${String(minute).padStart(2, "0")} tz=${tz}`) : readWhen(`${dayWord} ${time} tz=${tz}`)
  const ready = !!slug && !nameWhy && !!prompt.trim() && !!when && (repeat !== "days" || days.length > 0)
  const now = useNow(60_000)
  const next = when ? nextRun(when, now) : null
  return (
    <form
      className="v2-sched-card is-form"
      onSubmit={(e) => {
        e.preventDefault()
        if (ready) onSave({ name: slug, when: when!, prompt: prompt.trim(), ...(initial?.off ? { off: true as const } : {}) })
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return
        e.preventDefault()
        e.stopPropagation()
        onCancel()
      }}
    >
      <label className="v2-sched-field">
        <span>{t("v2.sched.name")}</span>
        <input className="v2-sched-input is-mono" autoFocus={!initial} placeholder={t("v2.sched.name.placeholder")} aria-invalid={!!nameWhy} value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      {nameWhy && <p className="v2-sched-why">{nameWhy}</p>}
      <label className="v2-sched-field">
        <span>{t("v2.sched.prompt")}</span>
        <textarea className="v2-sched-input" rows={3} maxLength={SCHEDULE_PROMPT_MAX} placeholder={t("v2.sched.prompt.placeholder")} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      </label>
      <div className="v2-sched-field">
        <span>{t("v2.sched.repeat")}</span>
        <div className="v2-sched-chips" role="radiogroup" aria-label={t("v2.sched.repeat")} onKeyDown={radioKeys(REPEATS, repeat, setRepeat)}>
          {REPEATS.map((r) => (
            <button
              key={r}
              type="button"
              role="radio"
              aria-checked={repeat === r}
              tabIndex={repeat === r ? 0 : -1}
              className={cx("v2-sched-chip", repeat === r && "is-on")}
              onClick={() => setRepeat(r)}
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
              onClick={() => setDays(days.includes(d) ? days.filter((x) => x !== d) : [...days, d])}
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
            min={0}
            max={59}
            value={minute}
            onChange={(e) => setMinute(Math.min(59, Math.max(0, Math.round(Number(e.target.value) || 0))))}
          />
        ) : (
          <input className="v2-sched-input is-short num" type="time" value={time} onChange={(e) => setTime(e.target.value)} />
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
        <button type="button" className="v2-rail-act" onClick={onCancel}>
          {t("v2.sched.cancel")}
        </button>
        <button type="submit" className="v2-sched-save" disabled={!ready}>
          {t(initial ? "v2.sched.save" : "v2.sched.create")}
        </button>
      </div>
    </form>
  )
}
