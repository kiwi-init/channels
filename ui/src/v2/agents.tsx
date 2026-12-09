import { useState } from "react"

import { harnessName } from "@kiwi/app/harness.ts"
import { readRolePref, ROLE_FACT, ROLE_NAMES, rolePrefText } from "@kiwi/core/roles.ts"
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import { liveOf } from "~/doing"
import { cx } from "~/kit/bits"
import { HarnessLogo } from "~/kit/harness-logo"
import { spawnChoices } from "~/live/harness-rows"
import type { Channel, Person } from "~/model"
import { useApp } from "~/nav"
import { shown } from "~/names"
import { t } from "~/i18n/i18n"

type RoleName = (typeof ROLE_NAMES)[number]

const ROLE_WORDS: Record<RoleName, () => string> = {
  default: () => t("v2.role.default"),
  coder: () => t("v2.role.coder"),
  reviewer: () => t("v2.role.reviewer"),
  researcher: () => t("v2.role.researcher"),
  designer: () => t("v2.role.designer"),
  tester: () => t("v2.role.tester"),
}

export function agentsOf(channel: Pick<Channel, "people" | "lead">): Person[] {
  return channel.people.filter((p) => p.kind === "agent").sort((a, b) => Number(b.name === channel.lead) - Number(a.name === channel.lead) || a.name.localeCompare(b.name))
}

function AgentRow({ person, lead }: { person: Person; lead: boolean }) {
  const live = liveOf(person)
  const working = !!live?.busy
  const meta = live
    ? live.text
    : [lead ? (shown(person) === t("v2.agents.coordinator") ? undefined : t("v2.agents.coordinator")) : person.role, person.harness ? harnessName(person.harness) : undefined, person.model]
        .filter(Boolean)
        .join(" · ")
  const detail = [person.harness ? harnessName(person.harness) : undefined, person.model].filter(Boolean).join(" · ")
  return (
    <div className="v2-rail-row is-static" title={detail || undefined}>
      <span className={cx("v2-rail-logo", working && "is-working", person.presence === "offline" && "is-off")}>
        <HarnessLogo harness={person.harness} size={14} />
      </span>
      <span className="v2-rail-text">
        <span className="v2-rail-name">{shown(person)}</span>
        {meta && <span className={cx("v2-rail-meta", working && "is-live")}>{meta}</span>}
      </span>
    </div>
  )
}

export function AgentList({ channel }: { channel: Channel }) {
  const agents = agentsOf(channel)
  if (agents.length === 0) return <p className="v2-rail-empty">{t("v2.agents.none")}</p>
  return (
    <div className="v2-rail-list">
      {agents.map((p) => (
        <AgentRow key={p.name} person={p} lead={p.name === channel.lead} />
      ))}
    </div>
  )
}

function RoleRow({ channel, role }: { channel: Channel; role: RoleName }) {
  const { app } = useApp()
  const key = `${ROLE_FACT}${role}`
  const pref = readRolePref(channel.facts?.find((f) => f.key === key)?.value ?? "")
  const [model, setModel] = useState(pref?.model ?? "")
  const save = (harness: SpawnHarness | "", typed: string) => {
    if (!harness) return pref && app.actions.clearFact(channel.code, key)
    const next = rolePrefText({ harness, ...(typed.trim() ? { model: typed.trim() } : {}), ...(pref?.effort && pref.harness === harness ? { effort: pref.effort } : {}) })
    if (!pref || next !== rolePrefText(pref)) app.actions.setFact(channel.code, key, next)
  }
  return (
    <div className="v2-role-row">
      <span className="v2-role-name">{ROLE_WORDS[role]()}</span>
      <select
        className="v2-role-pick"
        aria-label={t("v2.agents.harness", { role: ROLE_WORDS[role]() })}
        value={pref?.harness ?? ""}
        onChange={(e) => {
          setModel("")
          save(e.target.value as SpawnHarness | "", "")
        }}
      >
        <option value="">{role === "default" ? "Claude Code" : t("v2.agents.same")}</option>
        {spawnChoices(app.harnesses).map(({ id, installed }) => (
          <option key={id} value={id} disabled={!installed && pref?.harness !== id} title={installed ? undefined : t("v2.agents.missing", { harness: harnessName(id) })}>
            {harnessName(id)}
          </option>
        ))}
      </select>
      <input
        className="v2-role-model"
        aria-label={t("v2.agents.model", { role: ROLE_WORDS[role]() })}
        placeholder={t("v2.agents.model.default")}
        value={model}
        disabled={!pref}
        spellCheck={false}
        onChange={(e) => setModel(e.target.value)}
        onBlur={() => pref && save(pref.harness, model)}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur()
        }}
      />
    </div>
  )
}

export function RoutingPanel({ channel }: { channel: Channel }) {
  const { app } = useApp()
  const leadOnly = !!channel.mainLeadOnly
  return (
    <div className="v2-routing">
      <p className="v2-rail-empty">{t("v2.agents.roles.note")}</p>
      <div className="v2-role-list">
        {ROLE_NAMES.map((role) => (
          <RoleRow key={`${channel.code}:${role}`} channel={channel} role={role} />
        ))}
      </div>
      <button
        type="button"
        className="v2-rail-row is-switch"
        role="switch"
        aria-checked={leadOnly}
        disabled={!channel.youOwn}
        title={channel.youOwn ? undefined : t("v2.agents.owner.only")}
        onClick={() => app.actions.setMainLeadOnly(channel.code, !leadOnly)}
      >
        <span className="v2-rail-text">
          <span className="v2-rail-name">{t("v2.agents.main.lead")}</span>
          <span className="v2-rail-meta">{t(leadOnly ? "v2.agents.main.lead.on" : "v2.agents.main.lead.off")}</span>
        </span>
        <span className={cx("v2-switch", leadOnly && "is-on")} />
      </button>
    </div>
  )
}
