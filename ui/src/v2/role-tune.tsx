import "~/i18n/en/v2"
import type { Choice } from "@kiwi/core/kits.ts"

import { t } from "~/i18n/i18n"
import type { App } from "~/model"
import { listed, retuned, startsAt, type Chosen } from "~/v2/model-pick"

function TuneSelect({ label, value, options, onPick }: { label: string; value: string; options: Choice[]; onPick: (id: string) => void }) {
  return (
    <select className="v2-hand-chip" aria-label={label} value={value} onChange={(e) => onPick(e.target.value)}>
      {listed(options, value).map((c) => (
        <option key={c.id} value={c.id}>
          {c.label}
        </option>
      ))}
    </select>
  )
}

export function RoleTune({ harness, chosen, who, onChange }: { harness: App["harnesses"][number] | undefined; chosen: Chosen; who: string; onChange: (next: Chosen) => void }) {
  const kit = harness?.kit
  if (!kit?.models.length) {
    const state = kit ? "unreadable" : harness?.kitState
    if (!state) return null
    const saved = [chosen.model, chosen.effort].filter(Boolean).join(" · ")
    return (
      <span className="v2-hand-tune">
        {saved && <span className="v2-hand-saved">{saved}</span>}
        <span className="v2-hand-untold">{state === "asking" ? t("v2.route.models.asking") : t("v2.route.models.unreadable")}</span>
      </span>
    )
  }
  const { model, effort, efforts } = startsAt(kit, chosen)
  return (
    <span className="v2-hand-tune">
      <TuneSelect label={t("v2.agents.model", { role: who })} value={model} options={kit.models} onPick={(id) => onChange(retuned(kit, chosen, id))} />
      {(efforts.length > 0 || effort) && <TuneSelect label={t("v2.agents.effort", { role: who })} value={effort} options={efforts} onPick={(id) => onChange({ ...chosen, effort: id })} />}
    </span>
  )
}
