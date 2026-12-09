import { useState } from "react"
import { harnessName } from "@kiwi/app/harness.ts"
import { suggest, type Rewire, type Score } from "@kiwi/core/outcomes.ts"
import { readRolePref, ROLE_FACT, ROLE_NAMES, rolePrefText, rolesOf, type RolePref } from "@kiwi/core/roles.ts"
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import { liveOf } from "~/doing"
import { cx } from "~/kit/bits"
import { HarnessLogo } from "~/kit/harness-logo"
import { Pick } from "~/v2/pick"
import { kitOf, spawnChoices } from "~/live/harness-rows"
import { ModelPick } from "~/v2/model-pick"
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

function StopAgent({ name, onStop }: { name: string; onStop: () => void }) {
  const [sure, setSure] = useState(false)
  return (
    <button
      type="button"
      className={cx("v2-rail-act v2-agent-stop", sure && "is-sure")}
      title={t("v2.agents.stop.note")}
      onClick={() => (sure ? (setSure(false), onStop()) : setSure(true))}
      onBlur={() => setSure(false)}
      onMouseLeave={() => setSure(false)}
    >
      {sure ? t("v2.agents.stop.sure", { name }) : t("v2.agents.stop")}
    </button>
  )
}

function AgentRow({ person, lead, onStop }: { person: Person; lead: boolean; onStop?: () => void }) {
  const live = liveOf(person)
  const working = !!live?.busy
  const meta = live
    ? live.text
    : [lead ? (shown(person) === t("v2.agents.coordinator") ? undefined : t("v2.agents.coordinator")) : person.role, person.harness ? harnessName(person.harness) : undefined, person.model]
        .filter(Boolean)
        .join(" · ")
  const detail = [person.harness ? harnessName(person.harness) : undefined, person.model].filter(Boolean).join(" · ")
  return (
    <div className="v2-rail-row is-static v2-agent-row" title={detail || undefined}>
      <span className={cx("v2-rail-logo", working && "is-working", person.presence === "offline" && "is-off")}>
        <HarnessLogo harness={person.harness} size={14} />
      </span>
      <span className="v2-rail-text">
        <span className="v2-rail-name">{shown(person)}</span>
        {meta && <span className={cx("v2-rail-meta", working && "is-live")}>{meta}</span>}
      </span>
      {onStop && <StopAgent name={shown(person)} onStop={onStop} />}
    </div>
  )
}

export function AgentList({ channel }: { channel: Channel }) {
  const { app } = useApp()
  const agents = agentsOf(channel)
  if (agents.length === 0) return <p className="v2-rail-empty">{t("v2.agents.none")}</p>
  return (
    <div className="v2-rail-list">
      {agents.map((p) => (
        <AgentRow key={p.name} person={p} lead={p.name === channel.lead} {...(channel.youOwn ? { onStop: () => app.actions.stopAgent(channel.code, p.name) } : {})} />
      ))}
    </div>
  )
}

function RoleRow({ channel, role }: { channel: Channel; role: RoleName }) {
  const { app } = useApp()
  const key = `${ROLE_FACT}${role}`
  const pref = readRolePref(channel.facts?.find((f) => f.key === key)?.value ?? "")
  const who = ROLE_WORDS[role]()
  const save = (next: RolePref | null) => {
    if (!next) return pref && app.actions.clearFact(channel.code, key)
    const text = rolePrefText(next)
    if (!pref || text !== rolePrefText(pref)) app.actions.setFact(channel.code, key, text)
  }
  return (
    <div className="v2-role-row">
      <span className="v2-role-name">{who}</span>
      <Pick
        label={t("v2.agents.harness", { role: who })}
        value={pref?.harness ?? ""}
        options={[
          { id: "", label: role === "default" ? "Claude Code" : t("v2.agents.same"), ...(role === "default" ? { icon: <HarnessLogo harness="claude" size={12} /> } : {}) },
          ...spawnChoices(app.harnesses).map(({ id, installed }) => ({
            id,
            label: harnessName(id),
            icon: <HarnessLogo harness={id} size={12} />,
            disabled: !installed && pref?.harness !== id,
            ...(installed ? {} : { note: t("v2.agents.missing", { harness: harnessName(id) }) }),
          })),
        ]}
        onChange={(id) => save(id ? { harness: id as SpawnHarness } : null)}
      />
      {pref && (
        <ModelPick
          kit={kitOf(app.harnesses, pref.harness)}
          who={who}
          chosen={{ ...(pref.model ? { model: pref.model } : {}), ...(pref.effort ? { effort: pref.effort } : {}) }}
          onChange={(c) => save({ harness: pref.harness, ...(c.model ? { model: c.model } : {}), ...(c.effort ? { effort: c.effort } : {}) })}
        />
      )}
      <ScoreLine scores={channel.scores ?? []} harness={pref?.harness ?? (role === "default" ? "claude" : null)} />
    </div>
  )
}

const pct = (n: number): number => Math.round(n * 100)

export function scoreLine(scores: readonly Score[], harness: string): string {
  return scores
    .filter((s) => s.harness === harness && s.firstPass !== null)
    .sort((a, b) => b.reviewed - a.reviewed)
    .slice(0, 3)
    .map((s) => `${s.area} ${pct(s.firstPass ?? 0)}%`)
    .join(" · ")
}

function ScoreLine({ scores, harness }: { scores: readonly Score[]; harness: string | null }) {
  const line = harness ? scoreLine(scores, harness) : ""
  if (!line) return null
  return (
    <p className="v2-role-score" title={t("v2.rewire.score.note")}>
      {line}
    </p>
  )
}

function Rewires({ channel }: { channel: Channel }) {
  const { app } = useApp()
  const roles = rolesOf(new Map((channel.facts ?? []).map((f) => [f.key, { value: f.value }])))
  const found = suggest(channel.scores ?? [], roles).filter((r): r is Rewire & { role: RoleName } => (ROLE_NAMES as readonly string[]).includes(r.role))
  if (!found.length || !channel.youOwn) return null
  return (
    <div className="v2-rewires">
      {found.map((r) => (
        <div key={r.role} className="v2-rewire">
          <p>
            {t("v2.rewire.why", {
              to: harnessName(r.to as SpawnHarness),
              better: pct(r.better),
              area: r.area,
              from: harnessName(r.from as SpawnHarness),
              worse: pct(r.worse),
            })}
          </p>
          <button
            type="button"
            className="v2-new-go"
            onClick={() => {
              const was = roles.get(r.role)
              app.actions.setFact(channel.code, `${ROLE_FACT}${r.role}`, rolePrefText({ harness: r.to as SpawnHarness, ...(was && was.harness === r.to ? was : {}) }))
            }}
          >
            {t("v2.rewire.apply", { role: ROLE_WORDS[r.role](), to: harnessName(r.to as SpawnHarness) })}
          </button>
        </div>
      ))}
    </div>
  )
}

export function RoutingPanel({ channel }: { channel: Channel }) {
  const { app } = useApp()
  const leadOnly = !!channel.mainLeadOnly
  return (
    <div className="v2-routing">
      <p className="v2-rail-empty">{t("v2.agents.roles.note")}</p>
      <Rewires channel={channel} />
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
