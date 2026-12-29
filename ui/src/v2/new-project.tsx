import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react"

import { harnessName } from "@kiwi/app/harness.ts"
import { isSpawnHarness, type SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import { composing } from "~/chat/send-keys"
import { t } from "~/i18n/i18n"
import { autofocus, cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { HarnessLogo } from "~/kit/harness-logo"
import { Icon } from "~/kit/icons"
import { CommandBox, useJoinCommand } from "~/modals/add-agent"
import { kitOf, spawnChoices } from "~/live/harness-rows"
import type { Actions, Channel } from "~/model"
import { useActions, useApp, useGo } from "~/nav"
import { FolderPick, folderName, noteFolder, usableFolder } from "~/v2/folder-pick"
import { useNow } from "~/kit/time"
import { tally } from "~/v2/lead-state"
import { ModelPick, settled } from "~/v2/model-pick"
import { Pick } from "~/v2/pick"
import { firstAsks, holdFirstAsk, mark, starts } from "~/v2/first-ask"
import { useTrap } from "~/v2/trap"
import { plainWhy } from "~/v2/why"

const FOLDER_KEY = "kiwi:v2:folder"
const PICK_KEY = "kiwi:v2:coordinator"
const JOIN_WAIT_MS = 3 * 60_000

const waitLeft = (since: number | undefined): number => (since === undefined ? JOIN_WAIT_MS : JOIN_WAIT_MS - (Date.now() - since))

export const nameFromFolder = (folder: string): string => (usableFolder(folder) ? folderName(folder.trim()).slice(0, 40) : "")

const word = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined)

export function readPick(folder: string | null, saved: string | null): Pick {
  let said: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(saved ?? "null")
    if (parsed && typeof parsed === "object") said = parsed as Record<string, unknown>
  } catch {
    // A pick saved by another version that doesn't parse starts from the defaults.
  }
  const harness = isSpawnHarness(said["harness"]) ? said["harness"] : "claude"
  const model = word(said["model"])
  const effort = word(said["effort"])
  const where: Where = said["where"] === "invite" ? "invite" : "here"
  return { folder: folder ?? "", where, harness, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
}

function lastPick(): Pick {
  try {
    return readPick(localStorage.getItem(FOLDER_KEY), localStorage.getItem(PICK_KEY))
  } catch {
    // Storage can be off: the fields start empty, on Claude Code.
    return readPick(null, null)
  }
}

function keepPick(pick: Pick): void {
  if (pick.where === "here") noteFolder(pick.folder)
  try {
    if (pick.folder.trim()) localStorage.setItem(FOLDER_KEY, pick.folder.trim())
    localStorage.setItem(PICK_KEY, JSON.stringify({ where: pick.where, harness: pick.harness, ...(pick.model ? { model: pick.model } : {}), ...(pick.effort ? { effort: pick.effort } : {}) }))
  } catch {
    // Storage can be off: next time the fields start empty, nothing else changes.
  }
}

/** Where the orchestrator runs: started here by spawn, or invited from anywhere with a join command. */
type Where = "here" | "invite"

interface Pick {
  folder: string
  where: Where
  harness: SpawnHarness
  model?: string
  effort?: string
}

function usePick(): [Pick, (p: Partial<Pick>) => void] {
  const [pick, setPick] = useState<Pick>(lastPick)
  return [pick, (p) => setPick((was) => ({ ...was, ...p }))]
}

export async function startOn(actions: { startCoordinator: Actions["startCoordinator"] }, code: string, pick: Pick, kit: ReturnType<typeof kitOf>): Promise<void> {
  keepPick(pick)
  mark(code, { kind: "starting", at: Date.now() })
  try {
    const log = await actions.startCoordinator(code, {
      folder: pick.folder.trim(),
      harness: pick.harness,
      ...settled(kit, pick),
    })
    const was = starts.get().get(code)
    if (log && was?.kind === "starting") mark(code, { ...was, log })
  } catch (err) {
    mark(code, { kind: "failed", why: plainWhy(err) })
  }
}

/** A pick can go ahead: an invited orchestrator needs no folder here, a local one does. */
export const pickReady = (pick: Pick): boolean => pick.where === "invite" || usableFolder(pick.folder)

function WherePick({ pick, set }: { pick: Pick; set: (p: Partial<Pick>) => void }) {
  return (
    <div className="v2-new-field">
      <span>{t("v2.new.where")}</span>
      <Pick
        chips
        label={t("v2.new.where")}
        className="is-field"
        value={pick.where}
        options={[
          { id: "here", label: t("v2.new.where.here") },
          { id: "invite", label: t("v2.new.where.invite") },
        ]}
        onChange={(id) => set({ where: id === "invite" ? "invite" : "here" })}
      />
      <small>{pick.where === "invite" ? t("v2.new.where.invite.note") : t("v2.new.where.here.note")}</small>
    </div>
  )
}

function InviteLead({ code }: { code: string }) {
  const { line, failed, copy, retry } = useJoinCommand(code, t("v2.agents.coordinator"), "lead")
  return (
    <div className="v2-new-field">
      <span>{t("v2.new.invite.command")}</span>
      <CommandBox line={line} failed={failed} copy={copy} retry={retry} />
      <small>{t("v2.new.invite.hint")}</small>
    </div>
  )
}

export function whoWords(pick: Pick, kit: ReturnType<typeof kitOf>): string {
  const start = settled(kit, pick)
  const model = kit?.models.find((m) => m.id === start.model)?.label ?? start.model
  const effort = kit?.efforts.find((e) => e.id === start.effort)?.label ?? start.effort
  return [harnessName(pick.harness), model, effort].filter(Boolean).join(" · ")
}

function CoordinatorFields({ pick, set }: { pick: Pick; set: (p: Partial<Pick>) => void }) {
  const { app } = useApp()
  const kit = kitOf(app.harnesses, pick.harness)
  const installed = spawnChoices(app.harnesses).some((c) => c.id === pick.harness && c.installed)
  const [open, setOpen] = useState(!installed)
  const id = useId()
  if (pick.where === "invite") return <WherePick pick={pick} set={set} />
  return (
    <>
      <WherePick pick={pick} set={set} />
      <FolderPick label={t("v2.new.folder")} note="" value={pick.folder} onChange={(folder) => set({ folder })} />
      {!open ? (
        <div className="v2-new-field">
          <span id={`${id}-label`}>{t("v2.new.coordinator")}</span>
          <button
            id={id}
            type="button"
            className="v2-folder-pick v2-new-who"
            aria-labelledby={`${id}-label ${id}`}
            onClick={() => {
              haptic("alignment")
              setOpen(true)
            }}
          >
            <HarnessLogo harness={pick.harness} size={14} />
            <span className="v2-new-who-text">{whoWords(pick, kit)}</span>
            <span className="v2-folder-change">{t("v2.new.folder.change")}</span>
          </button>
        </div>
      ) : (
        <div className="v2-new-field v2-new-unfold">
          <span>{t("v2.new.coordinator")}</span>
          <Pick
            chips
            label={t("v2.new.coordinator")}
            className="is-field"
            value={pick.harness}
            options={spawnChoices(app.harnesses).map(({ id, installed }) => ({
              id,
              label: harnessName(id),
              icon: <HarnessLogo harness={id} size={14} />,
              disabled: !installed,
              ...(installed ? {} : { note: t("v2.agents.missing", { harness: harnessName(id) }) }),
            }))}
            onChange={(id) => set({ harness: id as SpawnHarness, model: undefined, effort: undefined })}
          />
          {(kit?.models.length ?? 0) > 0 && (
            <ModelPick
              kit={kit}
              who={t("v2.agents.coordinator")}
              chosen={{ ...(pick.model ? { model: pick.model } : {}), ...(pick.effort ? { effort: pick.effort } : {}) }}
              onChange={(c) => set({ model: c.model, effort: c.effort })}
            />
          )}
        </div>
      )}
    </>
  )
}

export function NewProjectSheet() {
  const { app } = useApp()
  const go = useGo()
  const actions = useActions()
  const [name, setName] = useState("")
  const [typed, setTyped] = useState(false)
  const [filled, setFilled] = useState("")
  const [pick, setPick] = usePick()
  const set = (p: Partial<Pick>) => {
    setPick(p)
    if (p.folder === undefined || typed) return
    const auto = nameFromFolder(p.folder)
    setName(auto)
    setFilled(auto)
  }
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const close = () => !busy && go({ to: "dialog", dialog: null })
  const box = useRef<HTMLDivElement>(null)
  useTrap(box)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy && !e.defaultPrevented) go({ to: "dialog", dialog: null })
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [busy, go])
  const title = name.trim()
  const ready = !!title && pickReady(pick) && !busy
  const create = async () => {
    if (!ready) return
    setFailed(null)
    setBusy(true)
    try {
      const code = await actions.newChannel(title)
      go({ to: "channel", code })
      // Nothing starts on its own: a local orchestrator starts only when that was the pick,
      // an invited one waits for whoever runs the join command the channel then shows.
      if (pick.where === "here") void startOn(actions, code, pick, kitOf(app.harnesses, pick.harness))
      else keepPick(pick)
    } catch (err) {
      setBusy(false)
      setFailed(plainWhy(err))
    }
  }
  return (
    <div className="v2-scrim is-center" onPointerDown={(e) => e.target === e.currentTarget && !name.trim() && close()}>
      <div ref={box} className="v2-new" role="dialog" aria-modal="true" aria-label={t("v2.new.channel")}>
        <form
          className="v2-new-form"
          onSubmit={(e) => {
            e.preventDefault()
            void create()
          }}
        >
          <div className="v2-new-head">
            <h1>{t("v2.new.channel")}</h1>
            <button type="button" className="v2-glyph-btn" aria-label={t("v2.new.close")} title={t("v2.new.close")} onClick={close}>
              <Icon name="close" size={15} />
            </button>
          </div>
          <label className="v2-new-field">
            <span>{t("v2.new.name")}</span>
            <input
              ref={autofocus}
              key={filled}
              className={cx(!typed && name && "is-auto")}
              autoComplete="off"
              spellCheck={false}
              maxLength={40}
              placeholder={t("v2.new.name.placeholder")}
              value={name}
              onChange={(e) => {
                setTyped(!!e.target.value)
                setName(e.target.value)
              }}
            />
          </label>
          <CoordinatorFields pick={pick} set={set} />
          {failed && <p className="v2-new-failed">{failed}</p>}
          <footer className="v2-new-foot">
            <button type="button" className="v2-new-quiet" disabled={busy} onClick={() => go({ to: "dialog", dialog: "join" })}>
              {t("v2.new.join.instead")}
            </button>
            <button type="submit" className="v2-new-go" disabled={!ready}>
              {busy ? t("v2.new.making") : t("v2.new.create")}
            </button>
          </footer>
        </form>
      </div>
    </div>
  )
}

function QueuedAsk({ code, text, onUndo }: { code: string; text: string; onUndo?: () => void }) {
  return (
    <div className="v2-first-ask">
      <p className="v2-first-text">{text}</p>
      <p className="v2-first-meta">
        <span>{t("v2.new.first.queued")}</span>
        <button
          type="button"
          className="v2-pulse-act"
          onClick={() => {
            haptic("alignment")
            holdFirstAsk(code, null)
            onUndo?.()
          }}
        >
          {t("v2.decide.undo")}
        </button>
      </p>
    </div>
  )
}

function useStart(channel: Channel) {
  const now = useSyncExternalStore(starts.subscribe, starts.get, starts.get).get(channel.code)
  const since = channel.starting
  const waiting = now?.kind === "starting" || (since !== undefined && now?.kind !== "failed")
  const log = now?.kind === "starting" ? now.log : undefined
  useEffect(() => {
    if (!waiting) return
    const left = waitLeft(since)
    const late = window.setTimeout(() => mark(channel.code, { kind: "failed", why: log ? t("v2.new.start.late.log", { log }) : t("v2.new.start.late") }), Math.max(0, left))
    return () => window.clearTimeout(late)
  }, [waiting, since, channel.code, log])
  return { waiting, at: now?.kind === "starting" ? now.at : since, why: now?.kind === "failed" ? now.why : undefined }
}

export function NoCoordinator({ channel }: { channel: Channel }) {
  const { waiting, at, why } = useStart(channel)
  if (waiting) return <StartingCard channel={channel} at={at} />
  if (!channel.youOwn)
    return (
      <div className="v2-new is-inline">
        <p className="v2-new-note">{t("v2.new.none.yet")}</p>
      </div>
    )
  return <StartForm channel={channel} why={why} />
}

function StartForm({ channel, why, onClose }: { channel: Channel; why: string | undefined; onClose?: () => void }) {
  const { app } = useApp()
  const actions = useActions()
  const [pick, set] = usePick()
  const asked = useSyncExternalStore(firstAsks.subscribe, firstAsks.get, firstAsks.get).get(channel.code)
  return (
    <form
      className={cx("v2-new is-inline", onClose && "v2-start-form")}
      onSubmit={(e) => {
        e.preventDefault()
        if (pick.where === "here" && usableFolder(pick.folder)) void startOn(actions, channel.code, pick, kitOf(app.harnesses, pick.harness))
      }}
    >
      <div className="v2-new-head">
        <h1>{t("v2.new.start.title")}</h1>
        {onClose && <PutAway onClick={onClose} />}
      </div>
      {why !== undefined && <p className="v2-new-failed">{t("v2.new.start.failed", { why })}</p>}
      {asked && <QueuedAsk code={channel.code} text={asked} />}
      <CoordinatorFields pick={pick} set={set} />
      {pick.where === "invite" ? (
        <InviteLead code={channel.code} />
      ) : (
        <footer className="v2-new-foot is-end">
          <button type="submit" className="v2-new-go" disabled={!usableFolder(pick.folder)}>
            {t("v2.new.start")}
          </button>
        </footer>
      )}
    </form>
  )
}

function PutAway({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="v2-glyph-btn" aria-label={t("v2.start.card.away")} title={t("v2.start.card.away")} onClick={onClick}>
      <Icon name="close" size={15} />
    </button>
  )
}

const awayKey = (code: string): string => `kiwi:v2:start-away:${code}`

function wasAway(code: string): boolean {
  try {
    return localStorage.getItem(awayKey(code)) !== null
  } catch {
    // Storage can be off: the card shows again each time the channel opens.
    return false
  }
}

export function StartCard({ channel }: { channel: Channel }) {
  const { waiting, at, why } = useStart(channel)
  const [away, setAway] = useState(() => wasAway(channel.code))
  const [open, setOpen] = useState(false)
  if (waiting)
    return (
      <div className="v2-deck">
        <StartingPulse channel={channel} at={at} />
      </div>
    )
  if (!channel.youOwn || (away && why === undefined)) return null
  const putAway = () => {
    haptic("alignment")
    setAway(true)
    setOpen(false)
    if (why !== undefined) mark(channel.code, null)
    try {
      localStorage.setItem(awayKey(channel.code), "1")
    } catch {
      // Storage can be off: the card stays away until the channel opens again.
    }
  }
  if (open || why !== undefined)
    return (
      <div className="v2-deck">
        <StartForm channel={channel} why={why} onClose={putAway} />
      </div>
    )
  return (
    <div className="v2-deck">
      <section className="v2-start-card" aria-label={t("v2.channel.no.coordinator")}>
        <p>
          <strong>{t("v2.channel.no.coordinator")}</strong>
          <span>{t("v2.start.card.note")}</span>
        </p>
        <button
          type="button"
          className="v2-new-go"
          onClick={() => {
            haptic("alignment")
            setOpen(true)
          }}
        >
          {t("v2.new.start")}
        </button>
        <PutAway onClick={putAway} />
      </section>
    </div>
  )
}

function StartingCard({ channel, at }: { channel: Channel; at: number | undefined }) {
  const asked = useSyncExternalStore(firstAsks.subscribe, firstAsks.get).get(channel.code)
  const [text, setText] = useState("")
  const send = () => {
    const said = text.trim()
    if (!said) return
    haptic("generic")
    holdFirstAsk(channel.code, said)
    setText("")
  }
  return (
    <div className="v2-new is-inline v2-first" role="status">
      {asked ? (
        <QueuedAsk code={channel.code} text={asked} onUndo={() => setText(asked)} />
      ) : (
        <textarea
          ref={autofocus}
          className="v2-first-field"
          rows={3}
          aria-label={t("v2.message.coordinator.plain")}
          placeholder={t("v2.message.coordinator.plain")}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !composing(e)) {
              e.preventDefault()
              send()
            }
          }}
        />
      )}
      <StartingPulse channel={channel} at={at} />
    </div>
  )
}

function StartingPulse({ channel, at }: { channel: Channel; at: number | undefined }) {
  const actions = useActions()
  const now = useNow(1000)
  const [opened] = useState(Date.now)
  const from = at ?? opened
  return (
    <p className="v2-pulse is-working v2-first-pulse">
      <span className="v2-indicator is-working" aria-hidden="true" />
      <span className="v2-pulse-text">{t("v2.new.starting.for", { time: tally(now - from) })}</span>
      {channel.youOwn && (
        <button
          type="button"
          className="v2-pulse-act"
          onClick={() =>
            void actions.cancelCoordinator(channel.code).then(
              () => mark(channel.code, null),
              (err: unknown) => mark(channel.code, { kind: "failed", why: plainWhy(err) })
            )
          }
        >
          {t("v2.new.start.cancel")}
        </button>
      )}
    </p>
  )
}
