import { useEffect, useEffectEvent, useId, useRef, useState, useSyncExternalStore } from "react"

import { harnessName } from "@kiwi/app/harness.ts"
import { isSpawnHarness, type SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import { composing } from "~/chat/send-keys"
import { t } from "~/i18n/i18n"
import { autofocus, cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { relayName } from "~/kit/host-of"
import { HarnessLogo } from "~/kit/harness-logo"
import { Icon } from "~/kit/icons"
import { useStillHere } from "~/kit/still-here"
import { announce } from "~/kit/toasts"
import { CommandBox, useJoinCommand } from "~/modals/add-agent"
import { kitOf, spawnChoices } from "~/live/harness-rows"
import type { Actions, App, Channel } from "~/model"
import { useActions, useApp, useGo } from "~/nav"
import { FolderPick, folderName, noteFolder, usableFolder } from "~/v2/folder-pick"
import { notePlace } from "~/live/remote-places"
import { harnessesOn, lookAt, RemoteFolder, subscribeLooks, useOthers } from "~/v2/remote-folder"
import { useNow } from "~/kit/time"
import { tally } from "~/v2/lead-state"
import { ModelPick, settled } from "~/v2/model-pick"
import { Pick } from "~/v2/pick"
import { firstAsks, holdFirstAsk, mark, setStartCard, starts, useStartCard, type StartCardState } from "~/v2/first-ask"
import { scrimDismiss, useEscape } from "~/v2/dismiss"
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
  const on = word(said["on"])
  const where: Where = said["where"] === "invite" ? "invite" : said["where"] === "there" && on ? "there" : "here"
  return { folder: (where === "there" ? word(said["folder"]) : folder) ?? "", where, ...(where === "there" ? { on } : {}), harness, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
}

function lastPick(): Pick {
  try {
    return readPick(localStorage.getItem(FOLDER_KEY), localStorage.getItem(PICK_KEY))
  } catch {
    // Storage can be off: the fields start empty, on Claude Code.
    return readPick(null, null)
  }
}

function lastFolder(): string {
  try {
    return localStorage.getItem(FOLDER_KEY) ?? ""
  } catch {
    // Storage can be off: the folder field starts empty.
    return ""
  }
}

function keepPick(pick: Pick): void {
  if (pick.where === "here") noteFolder(pick.folder)
  try {
    if (pick.where !== "there" && pick.folder.trim()) localStorage.setItem(FOLDER_KEY, pick.folder.trim())
    localStorage.setItem(
      PICK_KEY,
      JSON.stringify({
        where: pick.where,
        ...(pick.where === "there" ? { on: pick.on, folder: pick.folder.trim() } : {}),
        harness: pick.harness,
        ...(pick.model ? { model: pick.model } : {}),
        ...(pick.effort ? { effort: pick.effort } : {}),
      })
    )
  } catch {
    // Storage can be off: next time the fields start empty, nothing else changes.
  }
}

/** Where the orchestrator runs: started here or on another of your computers, or invited from anywhere with a join command. */
type Where = "here" | "there" | "invite"

interface Pick {
  folder: string
  where: Where
  on?: string
  harness: SpawnHarness
  model?: string
  effort?: string
}

function usePick(): [Pick, (p: Partial<Pick>) => void] {
  const [kept, setPick] = useState<Pick>(lastPick)
  const others = useOthers()
  const known = (p: Pick): Pick => (p.where === "there" && !others.some((c) => c.id === p.on) ? { ...p, where: "here", on: undefined, folder: lastFolder() } : p)
  return [known(kept), (p) => setPick((was) => ({ ...known(was), ...p }))]
}

export async function startOn(actions: { startCoordinator: Actions["startCoordinator"] }, code: string, pick: Pick, kit: ReturnType<typeof kitOf>): Promise<void> {
  keepPick(pick)
  const on = pick.where === "there" ? pick.on : undefined
  notePlace(code, { folder: pick.folder.trim(), ...(on ? { on } : {}) })
  mark(code, { kind: "starting", at: Date.now(), ...(on ? { on } : {}) })
  try {
    const log = await actions.startCoordinator(code, {
      folder: pick.folder.trim(),
      harness: pick.harness,
      ...(on ? { on } : {}),
      ...settled(kit, pick),
    })
    const was = starts.get().get(code)
    if (log && was?.kind === "starting") mark(code, { ...was, log })
  } catch (err) {
    mark(code, { kind: "failed", why: plainWhy(err) })
  }
}

/** A pick can go ahead: an invited orchestrator needs no folder here, a local one does. */
export function pickReady(pick: Pick): boolean {
  if (pick.where === "invite") return true
  if (!usableFolder(pick.folder)) return false
  if (pick.where === "here") return true
  const look = lookAt(pick.on)
  return look?.at === "here" && look.look.on
}

function useKits(pick: Pick): App["harnesses"] {
  const { app } = useApp()
  const look = useSyncExternalStore(
    subscribeLooks,
    () => lookAt(pick.on),
    () => lookAt(pick.on)
  )
  return pick.where === "there" ? harnessesOn(look) : app.harnesses
}

function WherePick({ pick, set }: { pick: Pick; set: (p: Partial<Pick>) => void }) {
  const others = useOthers()
  const choose = (id: string) => {
    if (id === "invite") return set({ where: "invite", on: undefined })
    if (id === "here") return set({ where: "here", on: undefined, folder: lastFolder() })
    const saved = lastPick()
    set({ where: "there", on: id, folder: saved.on === id ? saved.folder : "", model: undefined, effort: undefined })
  }
  const note =
    pick.where === "invite"
      ? t("v2.new.where.invite.note")
      : pick.where === "there"
        ? t("v2.new.where.there.note", { device: others.find((c) => c.id === pick.on)?.label ?? "" })
        : t("v2.new.where.here.note")
  return (
    <div className="v2-new-field">
      <span>{t("v2.new.where")}</span>
      <Pick
        chips
        label={t("v2.new.where")}
        className="is-field"
        value={pick.where === "there" && pick.on ? pick.on : pick.where}
        options={[{ id: "here", label: t("v2.new.where.here") }, ...others, { id: "invite", label: t("v2.new.where.invite") }]}
        onChange={choose}
      />
      <small>{note}</small>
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
  const harnesses = useKits(pick)
  const others = useOthers()
  const kit = kitOf(harnesses, pick.harness)
  const installed = spawnChoices(harnesses).some((c) => c.id === pick.harness && c.installed)
  const [opened, setOpen] = useState(!installed)
  const open = opened || !installed
  const id = useId()
  if (pick.where === "invite") return <WherePick pick={pick} set={set} />
  return (
    <>
      <WherePick pick={pick} set={set} />
      {pick.where === "there" && pick.on ? (
        <RemoteFolder key={pick.on} on={pick.on} device={others.find((c) => c.id === pick.on)?.label ?? ""} value={pick.folder} onChange={(folder) => set({ folder })} />
      ) : (
        <FolderPick label={t("v2.new.folder")} note="" value={pick.folder} onChange={(folder) => set({ folder })} />
      )}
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
            options={spawnChoices(harnesses).map(({ id, installed }) => ({
              id,
              label: harnessName(id),
              icon: <HarnessLogo harness={id} size={14} />,
              disabled: !installed,
              ...(installed ? {} : { note: t(pick.where === "there" ? "v2.agents.missing.there" : "v2.agents.missing", { harness: harnessName(id) }) }),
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

interface Half {
  at: "waiting" | "missing" | "made"
  code: string
  relay: string
}

export function halfMade(app: { channels: App["channels"]; unmade?: App["unmade"] }, title: string, seen: Half | null): Half | null {
  if (!title) return null
  const waiting = app.unmade?.find((c) => c.here && c.unanswered && c.title === title)
  if (waiting) return { at: "waiting", code: waiting.code, relay: relayName(waiting.relay) }
  if (!seen) return null
  if (app.channels.some((c) => c.code === seen.code && c.state === "member" && c.title === title)) return { ...seen, at: "made" }
  return app.unmade?.some((c) => c.code === seen.code && c.title === title) ? { ...seen, at: "missing" } : null
}

function halfWords({ at, relay }: Half, name: string, asked: boolean): string {
  if (at === "made") return t("v2.new.half.made", { name })
  if (at === "missing") return t("v2.new.half.missing", { name, relay })
  return asked ? t("v2.new.half.still", { relay }) : t("v2.new.half.waiting", { name, relay })
}

let keptName = ""

export function NewProjectSheet() {
  const go = useGo()
  const actions = useActions()
  const { app } = useApp()
  const [name, setName] = useState(() => keptName)
  const [typed, setTyped] = useState(() => !!keptName)
  const [filled, setFilled] = useState("")
  const [pick, setPick] = usePick()
  const set = (p: Partial<Pick>) => {
    setPick(p)
    if (p.folder === undefined || typed) return
    const auto = nameFromFolder(p.folder)
    setName(auto)
    setFilled(auto)
  }
  const [busy, setBusy] = useState<"making" | "finishing" | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [seen, setSeen] = useState<Half | null>(null)
  const [asked, setAsked] = useState<string | null>(null)
  const here = useStillHere()
  const close = () => !busy && go({ to: "dialog", dialog: null })
  const box = useRef<HTMLDivElement>(null)
  useTrap(box)
  useEscape(true, close, { modal: true })
  const title = name.trim()
  const kits = useKits(pick)
  const ready = !!title && pickReady(pick) && !busy
  const half = halfMade(app, title, seen)
  if (half?.at === "waiting" && half.code !== seen?.code) setSeen(half)
  const enter = (code: string) => {
    if (keptName === name) keptName = ""
    if (here.current) go({ to: "channel", code })
    else announce(t("v2.new.made", { name: title }))
    if (pick.where !== "invite") void startOn(actions, code, pick, kitOf(kits, pick.harness))
    else keepPick(pick)
  }
  const create = async () => {
    if (!ready) return
    setFailed(null)
    setAsked(null)
    setBusy("making")
    try {
      enter(await actions.newChannel(title))
    } catch (err) {
      if (!here.current) return announce(t("v2.new.not.made", { name: title, why: plainWhy(err) }), "error")
      setBusy(null)
      setFailed(plainWhy(err))
    }
  }
  const finish = async (code: string) => {
    if (!ready) return
    setFailed(null)
    setBusy("finishing")
    await actions.finishCreating()
    setAsked(code)
    setBusy(null)
  }
  const opens = ready && half?.at === "made" && asked === half.code ? half.code : null
  const enterNow = useEffectEvent(enter)
  useEffect(() => {
    if (opens) enterNow(opens)
  }, [opens])
  const offered = half && half.at !== "missing" ? half : null
  const submit = () => {
    if (!offered) return void create()
    if (offered.at === "waiting") return void finish(offered.code)
    if (ready) enter(offered.code)
  }
  const goLabel = () => {
    if (busy) return t(busy === "making" ? "v2.new.making" : "v2.new.half.finishing")
    if (!offered) return t("v2.new.create")
    return t(offered.at === "made" ? "v2.new.half.open" : "v2.new.half.finish")
  }
  return (
    <div className="v2-scrim is-center" onPointerDown={(e) => scrimDismiss(e, close, !name.trim())}>
      <div ref={box} className="v2-new" role="dialog" aria-modal="true" aria-label={t("v2.new.channel")}>
        <form
          className="v2-new-form"
          onSubmit={(e) => {
            e.preventDefault()
            submit()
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
                keptName = e.target.value
                setTyped(!!e.target.value)
                setName(e.target.value)
              }}
            />
          </label>
          <CoordinatorFields pick={pick} set={set} />
          {failed && <p className="v2-new-failed">{failed}</p>}
          {half && (
            <p className="v2-new-note" role="status">
              {halfWords(half, title, asked === half.code)}
            </p>
          )}
          <footer className="v2-new-foot">
            {offered ? (
              <button type="button" className="v2-new-quiet" disabled={!ready} onClick={() => void create()}>
                {t("v2.new.half.second")}
              </button>
            ) : (
              <button type="button" className="v2-new-quiet" disabled={!!busy} onClick={() => go({ to: "dialog", dialog: "join" })}>
                {t("v2.new.join.instead")}
              </button>
            )}
            <button type="submit" className="v2-new-go" disabled={!ready}>
              {goLabel()}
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
  const on = now?.kind === "starting" ? now.on : undefined
  useEffect(() => {
    if (!waiting) return
    const left = waitLeft(since)
    const late = window.setTimeout(
      () => mark(channel.code, { kind: "failed", why: on ? t("v2.new.start.late.there") : log ? t("v2.new.start.late.log", { log }) : t("v2.new.start.late") }),
      Math.max(0, left)
    )
    return () => window.clearTimeout(late)
  }, [waiting, since, channel.code, log, on])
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
  const actions = useActions()
  const [pick, set] = usePick()
  const kits = useKits(pick)
  const asked = useSyncExternalStore(firstAsks.subscribe, firstAsks.get, firstAsks.get).get(channel.code)
  return (
    <form
      className={cx("v2-new is-inline", onClose && "v2-start-form")}
      onSubmit={(e) => {
        e.preventDefault()
        if (pick.where !== "invite" && pickReady(pick)) void startOn(actions, channel.code, pick, kitOf(kits, pick.harness))
      }}
    >
      <div className="v2-new-head">
        <h1>{t("v2.new.start.title")}</h1>
        {onClose && <CloseButton label={t("v2.new.close")} onClick={onClose} />}
      </div>
      {why !== undefined && <p className="v2-new-failed">{t("v2.new.start.failed", { why })}</p>}
      {asked && <QueuedAsk code={channel.code} text={asked} />}
      <CoordinatorFields pick={pick} set={set} />
      {pick.where === "invite" ? (
        <InviteLead code={channel.code} />
      ) : (
        <footer className="v2-new-foot is-end">
          <button type="submit" className="v2-new-go" disabled={!pickReady(pick)}>
            {t("v2.new.start")}
          </button>
        </footer>
      )}
    </form>
  )
}

function CloseButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="v2-glyph-btn" aria-label={label} title={label} onClick={onClick}>
      <Icon name="close" size={15} />
    </button>
  )
}

export function StartCard({ channel }: { channel: Channel }) {
  const actions = useActions()
  const { waiting, at, why } = useStart(channel)
  const state = useStartCard(channel.code)
  if (waiting)
    return (
      <div className="v2-deck">
        <StartingPulse channel={channel} at={at} />
      </div>
    )
  if (!channel.youOwn) return null
  const show = (next: StartCardState) => {
    haptic("alignment")
    setStartCard(channel.code, next)
  }
  if (state === "form" || why !== undefined)
    return (
      <div className="v2-deck">
        <StartForm
          channel={channel}
          why={why}
          onClose={() => {
            if (channel.starting !== undefined)
              void actions.cancelCoordinator(channel.code).catch(() => {
                // The start is already given up here; a turn-away that fails only leaves the request listed for the owner.
              })
            mark(channel.code, null)
            show("card")
          }}
        />
      </div>
    )
  if (state === "away") return null
  return (
    <div className="v2-deck">
      <section className="v2-start-card" aria-label={t("v2.channel.no.coordinator")}>
        <p>
          <strong>{t("v2.channel.no.coordinator")}</strong>
          <span>{t("v2.start.card.note")}</span>
        </p>
        <button type="button" className="v2-new-go" onClick={() => show("form")}>
          {t("v2.new.start")}
        </button>
        <CloseButton label={t("v2.start.card.away")} onClick={() => show("away")} />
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
