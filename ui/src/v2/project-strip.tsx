import { useMemo } from "react"
import { memoryOf } from "@kiwi/core/memory.ts"
import { schedulesOf } from "@kiwi/core/schedules.ts"

import { liveOf } from "~/doing"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { HarnessLogo } from "~/kit/harness-logo"
import { Icon } from "~/kit/icons"
import type { Channel } from "~/model"
import { type ChannelTab, useGo, useNav } from "~/nav"
import { shown } from "~/names"

function useOpenTab(): (tab: ChannelTab) => void {
  const go = useGo()
  return (tab) => go({ to: "modal", modal: { kind: "channel", tab } })
}

export function BarGoal({ channel }: { channel: Channel }) {
  const open = useOpenTab()
  if (!channel.goal && !channel.youOwn) return null
  return (
    <button type="button" className={cx("v2-bar-goal", !channel.goal && "is-empty")} title={channel.goal ?? undefined} onClick={() => open("overview")}>
      {channel.goal ? channel.goal.split("\n")[0] : t("v2.ov.add")}
    </button>
  )
}

export function BarProject({ channel }: { channel: Channel }) {
  const open = useOpenTab()
  const nav = useNav()
  const facts = useMemo(() => new Map((channel.facts ?? []).map((f) => [f.key, { value: f.value, by: f.by, ts: f.at }])), [channel.facts])
  const notes = memoryOf(facts).length
  const scheduled = schedulesOf(facts).filter((s) => !s.off).length
  const agents = channel.people.filter((p) => p.kind === "agent" && p.presence !== "offline")
  const working = agents.filter((p) => liveOf(p)?.busy)
  const faces = (working.length ? working : agents).slice(0, 4)
  const tab = nav.modal?.kind === "channel" ? (nav.modal.tab ?? "overview") : null
  if (!agents.length) return null
  return (
    <div className="v2-bar-project">
      <button
        type="button"
        className={cx("v2-crew", working.length > 0 && "is-working", tab === "routing" && "is-active")}
        title={faces.map((p) => shown(p)).join(", ")}
        onClick={() => open("routing")}
      >
        <span className="v2-crew-faces" aria-hidden="true">
          {faces.map((p) => (
            <span key={p.name} className="v2-crew-face">
              <HarnessLogo harness={p.harness} size={12} />
            </span>
          ))}
        </span>
        <span className="num">{working.length ? t("v2.ov.agents.sub", { working: working.length }) : t("v2.bar.agents", { count: agents.length })}</span>
      </button>
      <button type="button" className={cx("v2-bar-pill", tab === "memory" && "is-active")} title={t("v2.memory.title")} aria-label={t("v2.memory.title")} onClick={() => open("memory")}>
        <Icon name="spec" size={13} />
        {notes > 0 ? <span className="num">{notes}</span> : <span>{t("v2.memory.title")}</span>}
      </button>
      {scheduled > 0 && (
        <button type="button" className={cx("v2-bar-pill", tab === "schedules" && "is-active")} title={t("v2.sched.title")} aria-label={t("v2.sched.title")} onClick={() => open("schedules")}>
          <Icon name="play" size={12} />
          <span className="num">{scheduled}</span>
        </button>
      )}
    </div>
  )
}

export function ProjectStart({ channel }: { channel: Channel }) {
  const open = useOpenTab()
  const agents = channel.people.filter((p) => p.kind === "agent" && p.presence !== "offline")
  const goal = channel.goal?.trim()
  const title = channel.title.trim().replace(/^[#@]/, "") || "?"
  return (
    <div className="feed-start v2-start">
      <span className="v2-start-mono" aria-hidden="true">
        {[...title][0]!.toUpperCase()}
      </span>
      <h1 className="v2-start-title">{channel.title}</h1>
      {goal ? <p className="v2-start-goal">{goal}</p> : <p className="feed-start-title">{t("v2.feed.start")}</p>}
      {agents.length > 0 && (
        <ul className="v2-start-crew">
          {agents.slice(0, 8).map((p) => (
            <li key={p.name}>
              <HarnessLogo harness={p.harness} size={14} />
              {shown(p)}
            </li>
          ))}
        </ul>
      )}
      <div className="v2-start-acts">
        {(
          [
            ["overview", "home", goal ? "v2.ov.instructions" : "v2.ov.add"],
            ["routing", "route", "v2.route.title"],
            ["memory", "spec", "v2.memory.title"],
            ["schedules", "play", "v2.sched.title"],
          ] as const
        ).map(([tab, icon, label]) => (
          <button key={tab} type="button" className="v2-start-act" onClick={() => open(tab)}>
            <Icon name={icon} size={13} />
            {t(label)}
          </button>
        ))}
      </div>
    </div>
  )
}
