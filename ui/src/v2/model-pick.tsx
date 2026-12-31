import "~/i18n/en/v2"
import { useRef, useState, type CSSProperties, type PointerEvent } from "react"
import { isWord } from "@kiwi/core/agent-start.ts"
import { effortsFor, type Choice, type Kit } from "@kiwi/core/kits.ts"

import { composing } from "~/chat/send-keys"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { holdStill } from "~/kit/hold-still"
import { Pick } from "~/v2/pick"

export interface Chosen {
  model?: string
  effort?: string
}

export function listed(choices: Choice[], value: string): Choice[] {
  return !value || choices.some((c) => c.id === value) ? choices : [{ id: value, label: t("v2.agents.unlisted", { value }) }, ...choices]
}

export function startsAt(kit: Kit, chosen: Chosen): { model: string; effort: string; efforts: Choice[] } {
  const model = chosen.model ?? kit.model ?? kit.models[0]?.id ?? ""
  const efforts = effortsFor(kit, model)
  const usual = efforts.find((e) => e.id === kit.effort) ?? efforts.find((e) => e.id === "medium") ?? efforts[0]
  return { model, effort: chosen.effort ?? usual?.id ?? "", efforts }
}

export function settled(kit: Kit | undefined, chosen: Chosen): Chosen {
  if (!kit?.models.length) return { ...(chosen.model ? { model: chosen.model } : {}), ...(chosen.effort ? { effort: chosen.effort } : {}) }
  const { model, effort } = startsAt(kit, chosen)
  const takesNone = kit.models.find((m) => m.id === model)?.efforts?.length === 0
  return { model, ...(effort && !takesNone ? { effort } : {}) }
}

export function retuned(kit: Kit, chosen: Chosen, model: string): Chosen {
  const { effort } = startsAt(kit, chosen)
  const own = kit.models.find((m) => m.id === model)?.efforts
  const keeps = effort && (!own || own.includes(effort))
  return settled(kit, { model, ...(keeps ? { effort } : {}) })
}

function ModelField({ chosen, who, onChange }: { chosen: Chosen; who: string; onChange: (next: Chosen) => void }) {
  const [text, setText] = useState(chosen.model ?? "")
  const model = text.trim()
  const bad = !!model && !isWord(model)
  const commit = () => {
    if (bad || model === (chosen.model ?? "")) return
    const rest: Chosen = chosen.effort ? { effort: chosen.effort } : {}
    onChange(model ? { ...rest, model } : rest)
  }
  return (
    <input
      className="v2-role-pick v2-model-field"
      aria-label={t("v2.agents.model", { role: who })}
      placeholder={t("v2.agents.model.free")}
      aria-invalid={bad || undefined}
      title={bad ? t("v2.agents.model.word") : undefined}
      spellCheck={false}
      autoComplete="off"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !composing(e)) commit()
      }}
    />
  )
}

export function ModelPick({ kit, chosen, who, onChange, className }: { kit: Kit | undefined; chosen: Chosen; who: string; onChange: (next: Chosen) => void; className?: string }) {
  if (!kit?.models.length)
    return (
      <div className={cx("v2-model-pick", className)}>
        <ModelField key={chosen.model ?? ""} chosen={chosen} who={who} onChange={onChange} />
      </div>
    )
  const { model, effort, efforts } = startsAt(kit, chosen)
  return (
    <div className={cx("v2-model-pick", className)}>
      <Pick chips label={t("v2.agents.model", { role: who })} value={model} options={listed(kit.models, model)} onChange={(id) => onChange(retuned(kit, chosen, id))} />
      {efforts.length > 1 ? (
        <EffortSlider label={t("v2.agents.effort", { role: who })} value={effort} options={efforts} onChange={(id) => onChange({ ...chosen, effort: id })} />
      ) : (
        efforts.length > 0 && <Pick label={t("v2.agents.effort", { role: who })} value={effort} options={listed(efforts, effort)} onChange={(id) => onChange({ ...chosen, effort: id })} />
      )}
    </div>
  )
}

export function stopAt(x: number, left: number, width: number, stops: number): number {
  if (stops < 2 || width <= 0) return 0
  return Math.min(stops - 1, Math.max(0, Math.round(((x - left) / width) * (stops - 1))))
}

function EffortSlider({ label, value, options, onChange }: { label: string; value: string; options: readonly Choice[]; onChange: (id: string) => void }) {
  const track = useRef<HTMLDivElement>(null)
  const held = useRef<number | null>(null)
  const [drag, setDrag] = useState<number | null>(null)
  const at = options.findIndex((o) => o.id === value)
  const shown = drag ?? at
  const last = options.length - 1
  const stop = (e: PointerEvent) => {
    const r = track.current?.getBoundingClientRect()
    return r ? stopAt(e.clientX, r.left, r.width, options.length) : Math.max(0, at)
  }
  const reach = (i: number) => {
    if (i === (held.current ?? at)) return
    haptic(i === 0 || i === last ? "levelChange" : "alignment")
    held.current = i
    setDrag(i)
  }
  const commit = (i: number) => {
    held.current = null
    setDrag(null)
    const id = options[i]?.id
    if (id === undefined || i === at) return
    haptic("generic")
    onChange(id)
  }
  const finish = () => {
    const i = held.current
    if (i === null) return
    commit(i)
  }
  const cancel = () => {
    held.current = null
    setDrag(null)
  }
  return (
    <div className="v2-effort">
      <div
        ref={track}
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={Math.max(0, shown)}
        aria-valuetext={options[shown]?.label ?? value}
        className={cx("v2-effort-track", drag !== null && "is-held")}
        style={{ "--at": shown < 0 ? 0 : shown / last } as CSSProperties}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          holdStill(e)
          const i = stop(e)
          if (i !== shown) haptic("alignment")
          held.current = i
          setDrag(i)
        }}
        onPointerMove={(e) => {
          if (held.current !== null) reach(stop(e))
        }}
        onPointerUp={finish}
        onPointerCancel={cancel}
        onLostPointerCapture={finish}
        onKeyDown={(e) => {
          const next = e.key === "ArrowRight" || e.key === "ArrowUp" ? shown + 1 : e.key === "ArrowLeft" || e.key === "ArrowDown" ? shown - 1 : e.key === "Home" ? 0 : e.key === "End" ? last : null
          if (next === null) return
          e.preventDefault()
          commit(Math.min(last, Math.max(0, next)))
        }}
      >
        <span className="v2-effort-fill" />
        {options.map((o, i) => (
          <span key={o.id} className={cx("v2-effort-stop", i <= shown && "is-on")} style={{ "--stop": i / last } as CSSProperties} />
        ))}
        <span className="v2-effort-knob-rail">
          <span className="v2-effort-knob" />
        </span>
      </div>
      <span className="v2-effort-word" aria-hidden="true">
        {options[shown]?.label ?? t("v2.agents.unlisted", { value })}
      </span>
    </div>
  )
}
