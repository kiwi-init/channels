import { useState, type CSSProperties } from "react"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { HarnessLogo } from "~/kit/harness-logo"
import { Icon } from "~/kit/icons"
import { Title } from "~/kit/title"
import type { Channel, Spec } from "~/model"
import { useActions, useGo, useNav } from "~/nav"
import { specGroupsOf, specHarnesses } from "~/v2/parts"
import { holdSpecAction, requestNewSpec, specQuickKind, undoSpecAction, useSpecHold, type SpecHoldKind } from "~/v2/spec-holds"

const STAGE_WORDS: Record<Spec["stage"], () => string> = {
  draft: () => t("v2.specs.stage.draft"),
  queued: () => t("v2.specs.stage.queued"),
  working: () => t("v2.specs.stage.working"),
  delivered: () => t("v2.specs.stage.delivered"),
  accepted: () => t("v2.specs.stage.accepted"),
  dropped: () => t("v2.specs.stage.dropped"),
}

const HELD_WORDS: Record<SpecHoldKind, () => string> = {
  approve: () => t("v2.specs.held.approve"),
  accept: () => t("v2.specs.held.accept"),
  back: () => t("v2.specs.held.back"),
  cancel: () => t("v2.specs.held.cancel"),
  delete: () => t("v2.specs.held.delete"),
}

function dotClass(spec: Spec, needs: boolean | undefined, kind: SpecHoldKind | null): string {
  if (kind === "accept") return "is-done"
  if (kind === "approve" || kind === "back") return "is-todo"
  if (kind === "cancel" || kind === "delete") return "is-todo"
  if (needs) return "is-needs"
  if (spec.stage === "working") return "is-working"
  if (spec.stage === "accepted" || spec.stage === "dropped") return "is-done"
  return "is-todo"
}

function SpecRow({ channel, spec, needs, onPick }: { channel: Channel; spec: Spec; needs?: boolean; onPick?: (() => void) | undefined }) {
  const actions = useActions()
  const go = useGo()
  const nav = useNav()
  const marks = specHarnesses(channel, spec)
  const here = nav.tab === "specs" && nav.spec === spec.ask
  const active = useSpecHold(channel.code, spec.ask)
  const quick = !active ? specQuickKind(spec) : null
  const removing = active?.meta.kind === "cancel" || active?.meta.kind === "delete"
  const runQuick = () => {
    if (!quick) return
    if (quick === "approve") {
      holdSpecAction({ kind: "approve", code: channel.code, ask: spec.ask, label: t("v2.specs.held.approve") }, () => actions.approveSpec(channel.code, spec.ask, spec.v))
    } else {
      holdSpecAction({ kind: "accept", code: channel.code, ask: spec.ask, label: t("v2.specs.held.accept") }, () => actions.judgeSpec(channel.code, spec.ask, "accepted"))
    }
  }
  return (
    <div className={cx("v2-spec-rail-item", here && "is-current", active && "is-held", active?.meta.kind === "accept" && "is-done-hold", removing && "is-removing")}>
      {active && <span className="v2-spec-fill" style={{ animationDuration: `${active.held.ms}ms` } as CSSProperties} aria-hidden="true" />}
      <button
        type="button"
        className={cx("v2-rail-row", here && "is-current")}
        onClick={() => {
          onPick?.()
          go({ to: "spec", ask: spec.ask })
        }}
      >
        <span className={cx("v2-dot", dotClass(spec, needs, active?.meta.kind ?? null))} />
        <span className="v2-rail-text">
          <span className="v2-rail-name">
            <Title value={spec.title} />
          </span>
          {active ? (
            <span className="v2-rail-meta">{HELD_WORDS[active.meta.kind]()}</span>
          ) : (
            spec.stage !== "working" && (
              <span className={cx("v2-rail-meta", needs && "is-needs")}>{spec.stage === "queued" && spec.planner ? t("v2.specs.stage.planning") : STAGE_WORDS[spec.stage]()}</span>
            )
          )}
        </span>
        {!active && !quick && marks.length > 0 && (
          <span className="v2-spec-marks">
            {marks.map((h) => (
              <HarnessLogo key={h} harness={h} size={14} />
            ))}
          </span>
        )}
      </button>
      {active ? (
        <button type="button" className="v2-spec-undo is-rail" onClick={() => undoSpecAction(channel.code, spec.ask)}>
          {t("v2.agents.undo")}
        </button>
      ) : (
        quick && (
          <button type="button" className="v2-spec-rail-act" onClick={runQuick}>
            {quick === "approve" ? t("specs.mirror.approve") : t("specs.result.accept")}
          </button>
        )
      )}
    </div>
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
  const go = useGo()
  const [showResolved, setShowResolved] = useState(false)
  const groups = specGroupsOf(channel)
  const open = groups.needs.length + groups.working.length + groups.next.length
  if (!open && !groups.resolved.length) return null
  return (
    <section className="v2-rail-section v2-specs">
      <div className="v2-rail-head">
        <h2>
          <button
            type="button"
            className="v2-rail-head-link"
            onClick={() => {
              onPick?.()
              go({ to: "spec", ask: null })
            }}
          >
            {t("v2.specs")}
          </button>
        </h2>
        {open > 0 && <span className={cx("v2-rail-count", "num", groups.needs.length > 0 && "is-needs")}>{open}</span>}
        <button
          type="button"
          className="v2-rail-act is-icon"
          aria-label={t("specs.view.new")}
          title={t("specs.view.new")}
          onClick={() => {
            haptic("alignment")
            requestNewSpec()
            onPick?.()
            go({ to: "spec", ask: null })
          }}
        >
          <Icon name="plus" size={12} />
        </button>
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
