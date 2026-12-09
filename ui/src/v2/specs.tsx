import { useState } from "react"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { HarnessLogo } from "~/kit/harness-logo"
import type { Channel, Spec } from "~/model"
import { useGo, useNav } from "~/nav"
import { Title } from "~/kit/title"
import { specGroupsOf, specHarnesses } from "~/v2/parts"

const STAGE_WORDS: Record<Spec["stage"], () => string> = {
  draft: () => t("v2.specs.stage.draft"),
  queued: () => t("v2.specs.stage.queued"),
  working: () => t("v2.specs.stage.working"),
  delivered: () => t("v2.specs.stage.delivered"),
  accepted: () => t("v2.specs.stage.accepted"),
  dropped: () => t("v2.specs.stage.dropped"),
}

function SpecRow({ channel, spec, needs, onPick }: { channel: Channel; spec: Spec; needs?: boolean; onPick?: (() => void) | undefined }) {
  const go = useGo()
  const nav = useNav()
  const marks = specHarnesses(channel, spec)
  const here = nav.tab === "specs" && nav.spec === spec.ask
  return (
    <button
      type="button"
      className={cx("v2-rail-row", here && "is-current")}
      onClick={() => {
        onPick?.()
        go({ to: "spec", ask: spec.ask })
      }}
    >
      <span className={cx("v2-dot", needs ? "is-needs" : spec.stage === "working" ? "is-working" : spec.stage === "accepted" || spec.stage === "dropped" ? "is-done" : "is-todo")} />
      <span className="v2-rail-text">
        <span className="v2-rail-name">
          <Title value={spec.title} />
        </span>
        <span className={cx("v2-rail-meta", needs && "is-needs")}>
          {[spec.stage === "queued" && spec.planner ? t("v2.specs.stage.planning") : STAGE_WORDS[spec.stage](), spec.room ? `#${spec.room}` : null].filter(Boolean).join(" · ")}
        </span>
      </span>
      {marks.length > 0 && (
        <span className="v2-spec-marks">
          {marks.map((h) => (
            <HarnessLogo key={h} harness={h} size={14} />
          ))}
        </span>
      )}
    </button>
  )
}

function Group({ channel, title, specs, needs, onPick }: { channel: Channel; title: string; specs: Spec[]; needs?: boolean; onPick?: (() => void) | undefined }) {
  if (!specs.length) return null
  return (
    <>
      <p className={cx("v2-spec-group", needs && "is-needs")}>{title}</p>
      <div className="v2-rail-list">
        {specs.map((s) => (
          <SpecRow key={s.ask} channel={channel} spec={s} needs={needs} onPick={onPick} />
        ))}
      </div>
    </>
  )
}

export function SpecsSection({ channel, onPick }: { channel: Channel; onPick?: () => void }) {
  const [showResolved, setShowResolved] = useState(false)
  const groups = specGroupsOf(channel)
  const open = groups.needs.length + groups.working.length + groups.next.length
  if (!open && !groups.resolved.length) return null
  return (
    <section className="v2-rail-section v2-specs">
      <div className="v2-rail-head">
        <h2>{t("v2.specs")}</h2>
        {open > 0 && <span className={cx("v2-rail-count", "num", groups.needs.length > 0 && "is-needs")}>{open}</span>}
      </div>
      <Group channel={channel} title={t("v2.specs.needs")} specs={groups.needs} needs onPick={onPick} />
      <Group channel={channel} title={t("v2.specs.working")} specs={groups.working} onPick={onPick} />
      <Group channel={channel} title={t("v2.specs.next")} specs={groups.next} onPick={onPick} />
      {groups.resolved.length > 0 && (
        <>
          <button type="button" className="v2-rail-more" aria-expanded={showResolved} onClick={() => setShowResolved((was) => !was)}>
            <span>{t("v2.specs.resolved", { count: groups.resolved.length })}</span>
            <Icon name={showResolved ? "down" : "chevron"} size={11} />
          </button>
          {showResolved && (
            <div className="v2-rail-list">
              {groups.resolved.map((s) => (
                <SpecRow key={s.ask} channel={channel} spec={s} onPick={onPick} />
              ))}
            </div>
          )}
        </>
      )}
    </section>
  )
}
