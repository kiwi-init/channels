import "~/i18n/en/v2"
import "~/i18n/en/specs"
import "~/styles/specs.css"

import { useCallback, useState, type CSSProperties } from "react"

import { composing } from "~/chat/send-keys"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { Failed, failure, type Failure } from "~/kit/failed"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"
import { mod } from "~/kit/keys"
import { ago } from "~/kit/time"
import { Title } from "~/kit/title"
import type { Channel, Spec } from "~/model"
import { useActions, useGo } from "~/nav"
import { SpecMark } from "~/specs/card"
import { SPEC_TEMPLATE, stageLine } from "~/specs/read"
import { boardDecisions, boardNeeds, boardTasks, boardTitle } from "~/v2/board"
import { BoardDecisions, BoardDone, BoardNeeds, BoardOpen } from "~/v2/board-lists"
import { specGroupsOf } from "~/v2/parts"
import {
  approving,
  holdSpecAction,
  holdSpecBatch,
  judging,
  specQuickKind,
  undoSpecAction,
  undoSpecBatch,
  useNewSpecRequest,
  useSpecHold,
  useSpecHolds,
  useSpecSaving,
  useSpecPulse,
  type SpecHoldKind,
} from "~/v2/spec-holds"

const HELD_WORDS: Record<SpecHoldKind, () => string> = {
  approve: () => t("v2.specs.held.approve"),
  accept: () => t("v2.specs.held.accept"),
  back: () => t("v2.specs.held.back"),
  cancel: () => t("v2.specs.held.cancel"),
  delete: () => t("v2.specs.held.delete"),
}

function previewSpec(spec: Spec, kind: SpecHoldKind | null): Spec {
  if (kind === "approve") return { ...spec, stage: spec.stage === "draft" ? "queued" : spec.stage, changed: undefined }
  if (kind === "accept") return { ...spec, stage: "accepted" }
  if (kind === "cancel" || kind === "delete") return { ...spec, stage: "dropped" }
  return spec
}

function SpecLine({ channel, spec, needs }: { channel: Channel; spec: Spec; needs?: boolean }) {
  const actions = useActions()
  const go = useGo()
  const line = stageLine(channel, spec)
  const active = useSpecHold(channel.code, spec)
  const saving = useSpecSaving()
  const quick = !active && !saving(channel.code, spec) ? specQuickKind(spec) : null
  const shown = previewSpec(spec, active?.meta.kind ?? null)
  const pop = useSpecPulse(active?.meta.kind ?? spec.stage)
  const removing = active?.meta.kind === "cancel" || active?.meta.kind === "delete"
  const runQuick = () => {
    if (!quick) return
    if (quick === "approve") {
      holdSpecAction({ kind: "approve", code: channel.code, ask: spec.ask, born: spec.born, label: t("v2.specs.held.approve") }, approving(actions, channel.code, spec))
    } else {
      holdSpecAction({ kind: "accept", code: channel.code, ask: spec.ask, born: spec.born, label: t("v2.specs.held.accept") }, judging(actions, channel.code, spec, "accepted"))
    }
  }
  return (
    <li className={cx("v2-spec-line-item", active && "is-held", active?.meta.kind === "accept" && "is-done-hold", removing && "is-removing")}>
      {active && <span className="v2-spec-fill" style={{ animationDuration: `${active.held.ms}ms` } as CSSProperties} aria-hidden="true" />}
      <button type="button" className="v2-spec-line" onClick={() => go({ to: "spec", ask: spec.ask })}>
        <span className={cx("v2-spec-mark-wrap", pop && "is-pop")}>
          <SpecMark spec={shown} channel={channel} />
        </span>
        <span className="v2-spec-line-text">
          <span className="v2-spec-line-title">
            <Title value={boardTitle(spec.ask, spec.text)} bare />
          </span>
          <span className={cx("v2-spec-line-meta", needs && !active && "is-needs")}>
            {active ? (
              <span className={cx("v2-spec-line-word", active.meta.kind === "accept" && "tone-live")}>{HELD_WORDS[active.meta.kind]()}</span>
            ) : (
              <>
                <span className="v2-spec-line-word">{line.word}</span>
                {[quick ? null : line.line, ago(spec.result?.at ?? spec.at)].filter(Boolean).map((part) => ` · ${part}`)}
              </>
            )}
          </span>
        </span>
      </button>
      {active ? (
        <button type="button" className="v2-spec-undo" onClick={() => undoSpecAction(channel.code, spec)}>
          {t("v2.agents.undo")}
        </button>
      ) : (
        quick && (
          <button type="button" className="v2-spec-act" onClick={runQuick}>
            {quick === "approve" ? t("specs.mirror.approve") : t("specs.result.accept")}
          </button>
        )
      )}
    </li>
  )
}

function batchLabel(specs: readonly Spec[]): string {
  const kinds = specs.map(specQuickKind)
  const approves = kinds.filter((k) => k === "approve").length
  const accepts = kinds.filter((k) => k === "accept").length
  if (approves === specs.length) return t("v2.specs.approve.all", { count: specs.length })
  if (accepts === specs.length) return t("v2.specs.accept.all", { count: specs.length })
  return t("v2.specs.clear.all", { count: specs.length })
}

function Batch({ channel, specs }: { channel: Channel; specs: Spec[] }) {
  const actions = useActions()
  const holds = useSpecHolds(channel.code)
  const saving = useSpecSaving()
  const pending = specs.filter((s) => !holds.has(s.born) && !saving(channel.code, s) && specQuickKind(s) !== null)
  const batches = specs.flatMap((s) => holds.get(s.born)?.meta.batch ?? [])
  const batch = batches.length ? Math.max(...batches) : null
  const inBatch = batch === null ? 0 : batches.filter((b) => b === batch).length
  const runBatch = () => {
    holdSpecBatch(
      pending.map((s) => {
        const kind = specQuickKind(s)!
        return kind === "approve"
          ? {
              meta: { kind: "approve" as const, code: channel.code, ask: s.ask, born: s.born, label: t("v2.specs.held.approve") },
              commit: approving(actions, channel.code, s),
            }
          : {
              meta: { kind: "accept" as const, code: channel.code, ask: s.ask, born: s.born, label: t("v2.specs.held.accept") },
              commit: judging(actions, channel.code, s, "accepted"),
            }
      })
    )
  }
  if (batch !== null && inBatch >= 2)
    return (
      <button type="button" className="v2-specs-batch" onClick={() => undoSpecBatch(channel.code, batch)}>
        {t("v2.specs.undo.all")}
      </button>
    )
  if (pending.length < 2) return null
  return (
    <button type="button" className="v2-specs-batch" onClick={runBatch}>
      {batchLabel(pending)}
    </button>
  )
}

function InlineNewSpec({ channel, onClose }: { channel: Channel; onClose: () => void }) {
  const actions = useActions()
  const go = useGo()
  const [words, setWords] = useState("")
  const [title, setTitle] = useState("")
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<Failure | null>(null)
  const submit = async () => {
    if (!words.trim() || busy) return
    setBusy(true)
    setFailed(null)
    const name = title.trim() || words.trim().split("\n")[0]!.slice(0, 80)
    let ask: number
    try {
      ask = await actions.newSpec(channel.code, words, SPEC_TEMPLATE(name))
    } catch (err) {
      // Keeps what was typed and shows why it failed so the person can retry.
      setFailed(failure(t("specs.new.failed"), err))
      setBusy(false)
      return
    }
    haptic("generic")
    setBusy(false)
    onClose()
    go({ to: "spec", ask, part: "spec" })
  }
  return (
    <form
      className="v2-spec-compose"
      aria-label={t("specs.new.title")}
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
      onKeyDown={(e) => {
        if (composing(e)) return
        if (e.key === "Escape" && !busy) {
          e.preventDefault()
          onClose()
        } else if (e.key === "Enter" && mod(e) && words.trim() && !busy) {
          e.preventDefault()
          void submit()
        }
      }}
    >
      <textarea
        autoFocus
        className="v2-spec-compose-words"
        rows={3}
        value={words}
        placeholder={t("specs.new.want.placeholder")}
        aria-label={t("specs.new.want")}
        onChange={(e) => setWords(e.target.value)}
      />
      <input
        className="v2-spec-compose-title"
        value={title}
        placeholder={`${t("specs.new.name")} · ${t("specs.new.name.placeholder")}`}
        aria-label={t("specs.new.name")}
        onChange={(e) => setTitle(e.target.value)}
      />
      {failed && <Failed failure={failed} />}
      <div className="v2-spec-compose-foot">
        <button type="button" className="btn is-quiet is-small" disabled={busy} onClick={onClose}>
          {t("specs.new.cancel")}
        </button>
        <button type="submit" className="btn is-primary is-small" disabled={!words.trim() || busy}>
          {t("specs.new.post")}
        </button>
      </div>
    </form>
  )
}

export function SpecsPage({ channel }: { channel: Channel }) {
  const [making, setMaking] = useState(false)
  const openComposer = useCallback(() => setMaking(true), [])
  useNewSpecRequest(openComposer)
  const groups = specGroupsOf(channel)
  const line = (specs: Spec[], needs?: boolean) => specs.map((s) => <SpecLine key={s.ask} channel={channel} spec={s} needs={needs} />)
  const specs = groups.needs.length + groups.working.length + groups.next.length + groups.resolved.length
  const any = specs + boardTasks(channel).length + boardNeeds(channel).length + boardDecisions(channel).length > 0 || !!channel.partial
  return (
    <div className="v2-specs-page">
      <header className="v2-specs-top">
        <h1>{t("v2.board")}</h1>
        {!making && (
          <button
            type="button"
            className="v2-specs-new"
            onClick={() => {
              haptic("alignment")
              setMaking(true)
            }}
          >
            <Icon name="plus" size={13} />
            {t("specs.view.new")}
          </button>
        )}
      </header>
      {making && <InlineNewSpec channel={channel} onClose={() => setMaking(false)} />}
      {any ? (
        <>
          <BoardNeeds channel={channel} specs={line(groups.needs, true)} action={<Batch channel={channel} specs={groups.needs} />} />
          <BoardOpen channel={channel} specs={line([...groups.working, ...groups.next])} />
          <BoardDecisions channel={channel} />
          <BoardDone specs={line(groups.resolved)} />
        </>
      ) : (
        !making && <p className="v2-specs-none">{t("v2.board.empty")}</p>
      )}
    </div>
  )
}
