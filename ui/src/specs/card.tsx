import "~/i18n/en/specs"
import "~/i18n/en/v2"
import "~/styles/specs.css"

import type { CSSProperties } from "react"

import type { Key } from "~/i18n/en"
import { t } from "~/i18n/i18n"
import { Avatar, cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"
import { ago } from "~/kit/time"
import type { Channel, Spec, SpecAsk } from "~/model"
import { useAct } from "~/nav"
import { nickname, Shown } from "~/names"
import { Title } from "~/kit/title"
import { Inline } from "~/specs/inline"
import { boxesOf, faceOf, stageLine, tasksOf, workersOf } from "~/specs/read"
import { personGo } from "~/person-go"
import { approving, holdSpecAction, judging, undoSpecAction, useSpecHold, useSpecSaving } from "~/v2/spec-holds"

export function SpecMark({ spec, channel }: { spec: Spec; channel?: Pick<Channel, "tasks"> }) {
  const tasks = channel ? tasksOf(channel, spec).filter((task) => !task.cancelled) : []
  const boxes = boxesOf(spec)
  const share = tasks.length ? tasks.filter((task) => task.status === "done").length / tasks.length : boxes.length ? boxes.filter((b) => b.done).length / boxes.length : 0
  return <span className={cx("spec-mark", `is-${spec.changed ? "changed" : spec.stage}`)} aria-hidden="true" style={{ "--done": share } as CSSProperties} />
}

export function SpecCard({ channel, spec }: { channel: Channel; spec: Spec }) {
  const { go } = useAct()
  const line = stageLine(channel, spec)
  const who = workersOf(channel, spec)
  const open = (part: "spec" | "inside" | "result") => go({ to: "spec", ask: spec.ask, part })
  return (
    <div className={cx("spec-card", `is-${spec.stage}`, spec.changed && "is-changed")}>
      <button type="button" className="spec-card-main" onClick={() => open(spec.stage === "delivered" ? "result" : spec.stage === "working" ? "inside" : "spec")}>
        <SpecMark spec={spec} channel={channel} />
        <span className="spec-card-kind">{t("specs.card.kind")}</span>
        <span className="spec-card-title">
          <Title value={spec.title} />
        </span>
        <span className="spec-card-faces">
          {who.slice(0, 3).map((n) => (
            <span key={n} className="spec-face">
              <Avatar person={faceOf(channel, n)} size="sm" />
              <span className="spec-face-name">{nickname(channel, n)}</span>
            </span>
          ))}
          <span className="spec-faces-all" aria-hidden="true">
            {who
              .slice(0, 3)
              .map((n) => nickname(channel, n))
              .join(", ")}
          </span>
        </span>
        <Icon name="chevron" size={12} />
        <span className="spec-card-meta">
          <span className={line.tone}>{line.word}</span>
          <span>{line.line}</span>
        </span>
      </button>
    </div>
  )
}

const NEED_VERB: Record<SpecAsk["why"], Key> = {
  approve: "specs.card.need.approve",
  changed: "specs.card.need.changed",
  result: "specs.card.need.result",
}

export function SpecNeedCard({ channel, ask, tactile = false }: { channel: Channel; ask: SpecAsk; tactile?: boolean }) {
  const { actions, go } = useAct()
  const spec = channel.specs?.find((s) => s.ask === ask.ask)
  const active = useSpecHold(channel.code, spec)
  const saving = useSpecSaving()
  const held = tactile ? active : null
  if (!spec) return null
  const by = ask.why === "result" ? (workersOf(channel, spec)[0] ?? tasksOf(channel, spec).at(-1)?.owner ?? spec.edited.by) : spec.edited.by
  const boxes = boxesOf(spec)
  const quick = !saving(channel.code, spec)
  const approve = () => {
    const run = approving(actions, channel.code, spec)
    if (tactile) holdSpecAction({ kind: "approve", code: channel.code, ask: spec.ask, born: spec.born, label: t("v2.specs.held.approve") }, run)
    else void run()
  }
  const accept = () => {
    const run = judging(actions, channel.code, spec, "accepted")
    if (tactile) holdSpecAction({ kind: "accept", code: channel.code, ask: spec.ask, born: spec.born, label: t("v2.specs.held.accept") }, run)
    else void run()
  }
  return (
    <article className="needs-card is-open spec-need" aria-label={t("specs.card.need.label", { who: nickname(channel, by), verb: t(NEED_VERB[ask.why]) })}>
      <header className="needs-head">
        <Avatar person={faceOf(channel, by)} size="sm" />
        <button type="button" className="needs-name" onClick={() => go(personGo(channel, by))}>
          {nickname(channel, by)}
        </button>
        <span className="needs-verb">{t(NEED_VERB[ask.why])}</span>
        <span className="needs-meta">
          <time className="needs-time" dateTime={new Date(ask.at).toISOString()}>
            {ago(ask.at)}
          </time>
        </span>
      </header>
      <div className="needs-body">
        <p className="spec-need-title">
          <Title value={spec.title} />
        </p>
        <p className="spec-need-words">
          {spec.words === null ? (
            <span className="dimmer">{t("specs.page.asked.by", { who: nickname(channel, spec.by), when: ago(spec.at) })}</span>
          ) : (
            <>
              “<Shown value={spec.words} />” <span className="dimmer">· {nickname(channel, spec.by)}</span>
            </>
          )}
        </p>
        {boxes.length > 0 && (
          <ul className="spec-boxes is-small">
            {boxes.map((b) => (
              <li key={b.text} className={cx(b.done && "is-done")}>
                <span className="spec-box" aria-hidden="true" />
                <span>
                  <Inline text={b.text} />
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {held ? (
        <div className="needs-foot needs-held" role="status">
          <span className="needs-held-word">{held.held.label}</span>
          <button
            type="button"
            className="btn"
            onClick={() => {
              haptic("alignment")
              undoSpecAction(channel.code, spec)
            }}
          >
            {t("v2.agents.undo")}
          </button>
          <span className="needs-drain" style={{ animationDuration: `${held.held.ms}ms` }} aria-hidden="true" />
        </div>
      ) : (
        <footer className="needs-foot">
          {ask.why === "approve" ? (
            <>
              {quick && (
                <button type="button" className="btn is-primary" onClick={approve}>
                  {t("specs.card.approve")}
                </button>
              )}
              <button type="button" className="btn" onClick={() => go({ to: "spec", ask: spec.ask, part: "spec" })}>
                {t("specs.card.read")}
              </button>
              <span className="spec-need-hint">{t("specs.card.starts.when.free")}</span>
            </>
          ) : ask.why === "changed" ? (
            <>
              <button type="button" className="btn is-primary" onClick={() => go({ to: "spec", ask: spec.ask, part: "spec" })}>
                {t("specs.card.see.changes")}
              </button>
              {quick && (
                <button type="button" className="btn" onClick={approve}>
                  {t("specs.card.approve.change")}
                </button>
              )}
            </>
          ) : (
            <>
              <button type="button" className="btn is-primary" onClick={() => go({ to: "spec", ask: spec.ask, part: "result" })}>
                {t("specs.card.open.result")}
              </button>
              {quick && (
                <button type="button" className="btn" onClick={accept}>
                  {t("specs.card.accept")}
                </button>
              )}
            </>
          )}
        </footer>
      )}
    </article>
  )
}
