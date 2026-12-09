import { useState } from "react"

import { harnessName } from "@kiwi/app/harness.ts"
import { readRolePref, ROLE_FACT, ROLE_NAMES, rolePrefText } from "@kiwi/core/roles.ts"
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import { cx } from "~/kit/bits"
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
  const runs = [lead ? (shown(person) === t("v2.agents.coordinator") ? undefined : t("v2.agents.coordinator")) : person.role, person.harness ? harnessName(person.harness) : undefined, person.model]
    .filter(Boolean)
    .join(" · ")
  return (
    <div className="v2-menu-row is-static">
      <span className={cx("v2-indicator", person.presence === "online" ? (person.activity ? "is-working" : "is-done") : "is-todo")} />
      <span className="v2-agent-name">{shown(person)}</span>
      {runs && <span className="v2-agent-runs">{runs}</span>}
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

export function AgentsMenu({ channel }: { channel: Channel }) {
  const { app } = useApp()
  const agents = agentsOf(channel)
  const leadOnly = !!channel.mainLeadOnly
  return (
    <div className="v2-popup v2-agents-menu">
      <div className="v2-menu-scroll">
        <p className="v2-menu-head">{t("v2.agents")}</p>
        {agents.length === 0 ? <p className="v2-menu-note">{t("v2.agents.none")}</p> : agents.map((p) => <AgentRow key={p.name} person={p} lead={p.name === channel.lead} />)}
        <hr className="v2-divider" />
        <p className="v2-menu-head">{t("v2.agents.roles")}</p>
        <p className="v2-menu-note">{t("v2.agents.roles.note")}</p>
        {ROLE_NAMES.map((role) => (
          <RoleRow key={role} channel={channel} role={role} />
        ))}
        <hr className="v2-divider" />
        <button
          type="button"
          className="v2-menu-row is-tall"
          role="switch"
          aria-checked={leadOnly}
          disabled={!channel.youOwn}
          title={channel.youOwn ? undefined : t("v2.agents.owner.only")}
          onClick={() => app.actions.setMainLeadOnly(channel.code, !leadOnly)}
        >
          <span className="v2-menu-text">
            <span className="v2-menu-title">{t("v2.agents.main.lead")}</span>
            <span className="v2-menu-desc">{t(leadOnly ? "v2.agents.main.lead.on" : "v2.agents.main.lead.off")}</span>
          </span>
          <span className={cx("v2-switch", leadOnly && "is-on")} />
        </button>
      </div>
    </div>
  )
}
