import "~/i18n/en/github-later"
import "~/i18n/en/shell-later"
import "~/styles/back-picker.css"

import { useCallback, useEffect, useRef, useState } from "react"

import { readNotAnswering, unplacedWhy, type LauncherKind, type UpChoices, type UpOutcome, type UpPick, type UpResult } from "@kiwi/core/up-outcome.ts"
import type { Key } from "~/i18n/en"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { Modal } from "~/kit/modal"
import { copyText } from "~/kit/toasts"
import type { BackRun } from "~/model"
import { useActions, useApp, useGo, useToast } from "~/nav"
import { backToast } from "~/shell/back-card"

export type PickerLoad = { at: "loading" } | { at: "failed"; why: string } | { at: "ready"; choices: UpChoices }

export const seatKey = (s: UpPick): string => `${s.channel}/${s.handle}`

export function byChannel(seats: readonly UpOutcome[]): [string, UpOutcome[]][] {
  const groups = new Map<string, UpOutcome[]>()
  for (const s of seats) groups.set(s.channel, [...(groups.get(s.channel) ?? []), s])
  return [...groups]
}

export function checkedSeats(seats: readonly UpOutcome[], off: ReadonlySet<string>): UpOutcome[] {
  return seats.filter((s) => s.result === "planned" && !off.has(seatKey(s)))
}

export const picksOf = (seats: readonly UpOutcome[]): UpPick[] => seats.map((s) => ({ channel: s.channel, handle: s.handle }))

export const stoppedOff = (seats: readonly UpOutcome[]): string[] => seats.filter((s) => s.result === "planned" && !!s.stopped).map(seatKey)

export const listedSeats = (seats: readonly UpOutcome[]): UpOutcome[] => seats.filter((s) => s.skip !== "left")

export const canStartAny = (seats: readonly UpOutcome[], launcher: boolean): boolean => listedSeats(seats).some((s) => s.result === "planned" || (launcher && needsLauncher(s)))

function SeatName({ seat }: { seat: UpOutcome }) {
  return (
    <span className="back-seat-name">
      {seat.nickname ?? seat.handle}
      {seat.nickname && seat.nickname !== seat.handle && <span className="back-seat-handle">@{seat.handle}</span>}
    </span>
  )
}

export type LauncherSaid = { at: "saving" } | { at: "kept"; launcher: string; found: LauncherKind } | { at: "refused"; why: string }

export type LauncherCtl = { said: ReadonlyMap<string, LauncherSaid>; onSave: (seat: UpPick, words: string) => void }

const KEPT: Record<LauncherKind, Key> = {
  executable: "shell.back.launch.kept.executable",
  function: "shell.back.launch.kept.function",
  alias: "shell.back.launch.kept.alias",
  builtin: "shell.back.launch.kept.builtin",
}

export function launcherSays(said: LauncherSaid): { text: string; bad: boolean } | null {
  switch (said.at) {
    case "saving":
      return null
    case "kept":
      return { text: t(KEPT[said.found], { launcher: said.launcher, name: said.launcher.split(" ")[0] ?? said.launcher }), bad: said.found !== "executable" }
    case "refused":
      return { text: t("shell.back.launch.refused", { why: said.why }), bad: true }
  }
}

const needsLauncher = (s: UpOutcome): boolean => s.skip === "launch" && s.launch === "needs-launcher"

const LAUNCH_NOTE: Partial<Record<NonNullable<UpOutcome["launch"]>, Key>> = {
  unrecorded: "shell.back.launch.unrecorded",
  unchecked: "shell.back.launch.unchecked",
}

function LauncherForm({ seat, ctl, open }: { seat: UpOutcome; ctl: LauncherCtl; open: boolean }) {
  const [shown, setShown] = useState(open)
  const [words, setWords] = useState("")
  const said = ctl.said.get(seatKey(seat))
  const say = said ? launcherSays(said) : null
  const saving = said?.at === "saving"
  return (
    <div className="back-launcher">
      {shown ? (
        <form
          className="back-launcher-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (words.trim() && !saving) ctl.onSave({ channel: seat.channel, handle: seat.handle }, words.trim())
          }}
        >
          <input
            className="input is-mono"
            aria-label={t("shell.back.launch.label", { name: seat.nickname ?? seat.handle })}
            placeholder={t("shell.back.launch.placeholder")}
            value={words}
            onChange={(e) => setWords(e.target.value)}
          />
          <button type="submit" className="btn" disabled={!words.trim() || saving}>
            {saving ? t("shell.back.launch.saving") : t("shell.back.launch.save")}
          </button>
        </form>
      ) : (
        <button type="button" className="btn is-quiet is-small" onClick={() => setShown(true)}>
          {t("shell.back.launch.set")}
        </button>
      )}
      {say && (
        <p className={cx("back-hint", say.bad && "is-error")} role="status">
          {say.text}
        </p>
      )}
    </div>
  )
}

function LaunchNote({ seat, ctl }: { seat: UpOutcome; ctl: LauncherCtl | null }) {
  const note = seat.launch ? LAUNCH_NOTE[seat.launch] : undefined
  const said = ctl?.said.get(seatKey(seat))
  if (!note && !said) return null
  return (
    <div className="back-seat-note">
      {note && <span className="back-hint">{t(note)}</span>}
      {ctl && <LauncherForm seat={seat} ctl={ctl} open={false} />}
    </div>
  )
}

function NeedsRow({ seat, ctl }: { seat: UpOutcome; ctl: LauncherCtl }) {
  return (
    <div className="back-seat is-still is-needs">
      <SeatName seat={seat} />
      <span className="back-seat-channel">{seat.channel}</span>
      <span className="back-seat-why">{t("shell.back.launch.own", { name: seat.nickname ?? seat.handle })}</span>
      <LauncherForm seat={seat} ctl={ctl} open />
    </div>
  )
}

function SeatRow({ seat, off, onToggle }: { seat: UpOutcome; off: ReadonlySet<string>; onToggle: (key: string, on: boolean) => void }) {
  const key = seatKey(seat)
  const on = !off.has(key)
  return (
    <label className={cx("back-seat", on && "is-on")} title={seat.folder}>
      <input type="checkbox" checked={on} onChange={(e) => onToggle(key, e.target.checked)} />
      <SeatName seat={seat} />
      <span className="back-seat-folder">{seat.folder}</span>
      {seat.stopped && <span className="back-seat-why">{seat.stopped}</span>}
    </label>
  )
}

type Detail = "why" | "folder" | null

function StillRow({ seat, detail }: { seat: UpOutcome; detail: Detail }) {
  return (
    <div className="back-seat is-still">
      <SeatName seat={seat} />
      <span className="back-seat-channel">{seat.channel}</span>
      {detail === "why" && <span className="back-seat-why">{seat.why}</span>}
      {detail === "folder" && <span className="back-seat-why back-seat-path">{seat.folder}</span>}
    </div>
  )
}

function Fold({ title, seats, detail }: { title: string; seats: readonly UpOutcome[]; detail: Detail }) {
  if (!seats.length) return null
  return (
    <details className="back-still">
      <summary>
        <Icon name="chevron" size={12} />
        {title}
      </summary>
      {seats.map((seat) => (
        <StillRow key={seatKey(seat)} seat={seat} detail={detail} />
      ))}
    </details>
  )
}

type Tone = "live" | "wait" | "bad" | "quiet"

const RESULT: Record<UpResult, { key: Key; tone: Tone }> = {
  restored: { key: "shell.back.result.back", tone: "live" },
  running: { key: "shell.back.pick.running", tone: "live" },
  waiting: { key: "shell.back.result.waiting", tone: "wait" },
  failed: { key: "shell.back.result.failed", tone: "bad" },
  skipped: { key: "shell.back.result.skipped", tone: "quiet" },
  printed: { key: "shell.back.result.printed", tone: "quiet" },
  planned: { key: "shell.back.result.planned", tone: "quiet" },
}

function CopyLine({ line, onCopy }: { line: string; onCopy: (line: string) => void }) {
  return (
    <div className="codebox">
      <code>{line}</code>
      <button type="button" className="icon-btn" aria-label={t("shell.back.pick.copy")} title={t("shell.back.pick.copy")} onClick={() => onCopy(line)}>
        <Icon name="copy" />
      </button>
    </div>
  )
}

function ResultRow({ seat, onCopy }: { seat: UpOutcome; onCopy: (line: string) => void }) {
  const why = unplacedWhy(seat.why, seat.place)
  const silent = seat.result === "failed" ? readNotAnswering(why) : null
  const says = silent ? { key: "shell.back.result.silent" as const, tone: "bad" as const } : RESULT[seat.result]
  const detail = silent ? silent.line : seat.result === "waiting" ? t("shell.back.result.watching") : why
  return (
    <div className="back-seat is-result" data-result={silent ? "silent" : seat.result}>
      <SeatName seat={seat} />
      <span className="back-seat-channel">{seat.channel}</span>
      <span className="back-seat-why">
        <span className={cx("back-seat-state", `tone-${says.tone}`)}>{t(says.key)}</span>
        {seat.result === "printed" ? null : <span className="back-seat-detail">{detail}</span>}
        {seat.place && <span className="back-seat-place">{t("shell.back.result.place", { place: seat.place })}</span>}
      </span>
      {seat.result === "printed" && <CopyLine line={seat.why} onCopy={onCopy} />}
      {silent && (
        <div className="back-by-hand">
          <span className="back-hint">{t("shell.back.result.by.hand")}</span>
          <CopyLine line={silent.byHand} onCopy={onCopy} />
        </div>
      )}
    </div>
  )
}

export function named(outcomes: readonly UpOutcome[], seats: readonly UpOutcome[]): UpOutcome[] {
  const nicknames = new Map(seats.flatMap((s) => (s.nickname ? [[seatKey(s), s.nickname] as const] : [])))
  return outcomes.map((o) => {
    const nickname = o.nickname ?? nicknames.get(seatKey(o))
    return nickname ? { ...o, nickname } : o
  })
}

export function ResultBody({ run, sent, seats, onCopy }: { run: BackRun; sent: readonly UpPick[]; seats: readonly UpOutcome[]; onCopy: (line: string) => void }) {
  if (run.at === "no.answer")
    return (
      <p className="back-hint is-error" role="alert">
        {t("shell.updates.back.no.answer")}
      </p>
    )
  if (run.at === "done" && !run.outcomes.length) return <p className="back-hint">{t("shell.updates.back.nothing")}</p>
  const rows = run.at === "done" ? named(run.outcomes, seats) : null
  const starting = seats.filter((s) => sent.some((p) => seatKey(p) === seatKey(s)))
  return (
    <div className="back-results" aria-live="polite">
      {rows
        ? rows.map((seat) => <ResultRow key={seatKey(seat)} seat={seat} onCopy={onCopy} />)
        : starting.map((seat) => (
            <div key={seatKey(seat)} className="back-seat is-result" data-result="starting">
              <SeatName seat={seat} />
              <span className="back-seat-channel">{seat.channel}</span>
              <span className="back-seat-why">
                <span className="back-seat-state tone-wait">{t("shell.back.result.starting")}</span>
              </span>
            </div>
          ))}
    </div>
  )
}

export function PickerBody({
  load,
  off,
  onToggle,
  onRetry,
  onCopy,
  launcher = null,
}: {
  load: PickerLoad
  off: ReadonlySet<string>
  onToggle: (key: string, on: boolean) => void
  onRetry: () => void
  onCopy: (line: string) => void
  launcher?: LauncherCtl | null
}) {
  if (load.at === "loading") return <p className="back-hint">{t("shell.back.pick.loading")}</p>
  if (load.at === "failed")
    return (
      <div className="back-failed" role="alert">
        <p className="back-hint is-error">{t("shell.back.pick.failed", { why: load.why })}</p>
        <button type="button" className="btn is-small" onClick={onRetry}>
          {t("shell.back.pick.retry")}
        </button>
      </div>
    )
  const { tmux } = load.choices
  const seats = listedSeats(load.choices.seats)
  if (!seats.length) return <p className="back-hint">{t("shell.back.pick.empty")}</p>
  const startable = seats.filter((s) => s.result === "planned")
  const needs = launcher ? seats.filter(needsLauncher) : []
  const running = seats.filter((s) => s.result === "running")
  const tools = seats.filter((s) => s.skip === "tool")
  const still = seats.filter((s) => s.result !== "planned" && s.result !== "running" && s.skip !== "tool" && !needs.includes(s))
  const lines = tmux ? [] : checkedSeats(seats, off)
  return (
    <div className="back-pick">
      {!tmux && (
        <p className="back-no-tmux" role="note">
          {t("shell.back.pick.no.tmux")}
        </p>
      )}
      {!startable.length && !needs.length && (
        <p className="back-hint" role="note">
          {t("shell.back.pick.nothing")}
        </p>
      )}
      {byChannel(startable).map(([channel, list]) => (
        <fieldset key={channel} className="back-group">
          <legend>{channel}</legend>
          {list.map((seat) => (
            <div key={seatKey(seat)} className="back-seat-wrap">
              <SeatRow seat={seat} off={off} onToggle={onToggle} />
              <LaunchNote seat={seat} ctl={launcher} />
            </div>
          ))}
        </fieldset>
      ))}
      {launcher && needs.length > 0 && (
        <section className="back-needs" aria-label={t("shell.back.launch.needs", { count: needs.length })}>
          <h3 className="back-needs-title">{t("shell.back.launch.needs", { count: needs.length })}</h3>
          {needs.map((seat) => (
            <NeedsRow key={seatKey(seat)} seat={seat} ctl={launcher} />
          ))}
        </section>
      )}
      <Fold title={t("shell.back.pick.still", { count: still.length })} seats={still} detail="why" />
      <Fold title={t("shell.back.pick.tools", { count: tools.length })} seats={tools} detail="folder" />
      <Fold title={t("shell.back.pick.running.fold", { count: running.length })} seats={running} detail={null} />
      {lines.length > 0 && (
        <div className="back-lines">
          {lines.map((s) => (
            <CopyLine key={seatKey(s)} line={s.why} onCopy={onCopy} />
          ))}
        </div>
      )}
    </div>
  )
}

export function BringBackDialog() {
  const go = useGo()
  return <BackPicker onClose={() => go({ to: "dialog", dialog: null })} />
}

function BackPicker({ onClose }: { onClose: () => void }) {
  const actions = useActions()
  const toast = useToast()
  const computer = useApp().app.computer
  const shownRun = computer?.run
  const [load, setLoad] = useState<PickerLoad>({ at: "loading" })
  const [off, setOff] = useState<ReadonlySet<string>>(new Set())
  const [sent, setSent] = useState<{ picks: UpPick[]; run: BackRun } | null>(null)
  const [said, setSaid] = useState<ReadonlyMap<string, LauncherSaid>>(new Map())
  const open = useRef(true)
  useEffect(
    () => () => {
      open.current = false
    },
    []
  )
  const fetchChoices = useCallback(
    () =>
      actions.backChoices().then(
        (choices) => {
          setOff((was) => new Set([...was, ...stoppedOff(choices.seats)]))
          setLoad({ at: "ready", choices })
        },
        (err: unknown) => setLoad({ at: "failed", why: err instanceof Error ? err.message : String(err) })
      ),
    [actions]
  )
  useEffect(() => void fetchChoices(), [fetchChoices])
  const read = () => {
    setLoad({ at: "loading" })
    void fetchChoices()
  }
  const toggle = (key: string, on: boolean) =>
    setOff((was) => {
      const next = new Set(was)
      if (on) next.delete(key)
      else next.add(key)
      return next
    })
  const ready = load.at === "ready" ? load.choices : null
  const tmux = ready?.tmux ?? true
  const picks = ready ? picksOf(checkedSeats(ready.seats, off)) : []
  const copy = (line: string) => void copyText(line, t("shell.back.pick.copied"))
  const tell = (key: string, now: LauncherSaid) => setSaid((was) => new Map(was).set(key, now))
  const saveLauncher = (seat: UpPick, words: string) => {
    const key = seatKey(seat)
    tell(key, { at: "saving" })
    actions.setLauncher(seat, words).then(
      (answer) => {
        if (!answer.ok) return tell(key, { at: "refused", why: answer.why })
        if (!answer.launcher || !answer.kind) return tell(key, { at: "refused", why: t("shell.updates.back.no.answer") })
        tell(key, { at: "kept", launcher: answer.launcher, found: answer.kind })
        void fetchChoices()
      },
      (err: unknown) => tell(key, { at: "refused", why: err instanceof Error ? err.message : String(err) })
    )
  }
  const launcher: LauncherCtl | null = computer?.launcher ? { said, onSave: saveLauncher } : null
  const startsAny = !!ready && canStartAny(ready.seats, !!launcher)
  const start = () => {
    if (!picks.length || sent || !tmux) return
    setSent({ picks, run: { at: "working" } })
    actions.bringPickedBack(picks).then(
      (run) => {
        setSent((was) => (was ? { ...was, run } : was))
        const say = open.current ? null : backToast(run)
        if (say) toast(say.text, say.tone)
      },
      () => {
        if (open.current) setSent((was) => (was ? { ...was, run: { at: "no.answer" } } : was))
        else toast(t("shell.updates.back.no.answer"), "error")
      }
    )
  }
  const run = sent ? (shownRun && shownRun.at !== "idle" ? shownRun : sent.run) : null
  return (
    <Modal onClose={onClose} stays={!tmux} label={t("shell.back.pick.title")} title={t("shell.back.pick.title")} sub={t("shell.back.pick.tmux")}>
      <div className="back-form">
        {sent && run ? (
          <ResultBody run={run} sent={sent.picks} seats={ready?.seats ?? []} onCopy={copy} />
        ) : (
          <PickerBody load={load} off={off} onToggle={toggle} onRetry={read} onCopy={copy} launcher={launcher} />
        )}
        <div className="modal-foot">
          {!sent && ready && tmux && ready.seats.some((s) => s.result === "planned") && !picks.length && <span className="back-hint">{t("shell.back.pick.none")}</span>}
          {sent ? (
            <button type="button" className="btn is-primary" onClick={onClose}>
              {t("shell.back.pick.close")}
            </button>
          ) : (
            <>
              <button type="button" className="btn is-quiet" onClick={onClose}>
                {tmux && (startsAny || !ready) ? t("kit.context.menu.cancel") : t("shell.back.pick.close")}
              </button>
              {tmux && (startsAny || !ready) && (
                <button type="button" className="btn is-primary" disabled={!picks.length} onClick={start}>
                  {t("shell.back.pick.start", { count: picks.length })}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </Modal>
  )
}
