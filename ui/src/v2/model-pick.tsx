import { useState } from "react"
import { isWord } from "@kiwi/core/agent-start.ts"
import type { Choice, Kit } from "@kiwi/core/kits.ts"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { Pick } from "~/v2/pick"

export interface Chosen {
  model?: string
  effort?: string
}

function listed(choices: Choice[], value: string): Choice[] {
  return !value || choices.some((c) => c.id === value) ? choices : [{ id: value, label: t("v2.agents.unlisted", { value }) }, ...choices]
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
        if (e.key === "Enter") commit()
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
  const model = chosen.model ?? kit.model ?? kit.models[0]?.id ?? ""
  const effort = chosen.effort ?? kit.effort ?? ""
  return (
    <div className={cx("v2-model-pick", className)}>
      <Pick label={t("v2.agents.model", { role: who })} value={model} options={listed(kit.models, model)} onChange={(id) => onChange({ ...chosen, model: id })} />
      {kit.efforts.length > 0 && <Pick label={t("v2.agents.effort", { role: who })} value={effort} options={listed(kit.efforts, effort)} onChange={(id) => onChange({ ...chosen, effort: id })} />}
    </div>
  )
}
