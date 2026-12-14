import { useEffect, useRef, useState, useSyncExternalStore } from "react"

import { harnessName } from "@kiwi/app/harness.ts"
import { isSpawnHarness, type SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import { t } from "~/i18n/i18n"
import { autofocus, cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { HarnessLogo } from "~/kit/harness-logo"
import { Icon } from "~/kit/icons"
import { kitOf, spawnChoices } from "~/live/harness-rows"
import { store } from "~/live/value"
import type { Actions, Channel, Where } from "~/model"
import { useActions, useApp, useGo } from "~/nav"
import { FolderPick, folderName, noteFolder, usableFolder } from "~/v2/folder-pick"
import { tally } from "~/v2/lead-state"
import { ModelPick } from "~/v2/model-pick"
import { Pick } from "~/v2/pick"
import { useTrap } from "~/v2/trap"
import { plainWhy } from "~/v2/why"

const FOLDER_KEY = "kiwi:v2:folder"
const PICK_KEY = "kiwi:v2:coordinator"
const JOIN_WAIT_MS = 3 * 60_000

const waitLeft = (since: number | undefined): number => (since === undefined ? JOIN_WAIT_MS : JOIN_WAIT_MS - (Date.now() - since))

type Starting = { kind: "starting"; at: number; log?: string } | { kind: "failed"; why: string }

const starts = store<ReadonlyMap<string, Starting>>(new Map())
const firstAsks = store<ReadonlyMap<string, string>>(new Map())
const GENERAL: Where = { kind: "room", room: "general" }

export function holdFirstAsk(code: string, text: string | null): void {
  const next = new Map(firstAsks.get())
  if (text) next.set(code, text)
  else next.delete(code)
  firstAsks.set(next)
}

export const nameFromFolder = (folder: string): string => (usableFolder(folder) ? folderName(folder.trim()).slice(0, 40) : "")

function mark(code: string, s: Starting | null): void {
  const next = new Map(starts.get())
  if (s) next.set(code, s)
  else next.delete(code)
  starts.set(next)
}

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
  return { folder: folder ?? "", harness, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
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
  noteFolder(pick.folder)
  try {
    localStorage.setItem(FOLDER_KEY, pick.folder.trim())
    localStorage.setItem(PICK_KEY, JSON.stringify({ harness: pick.harness, ...(pick.model ? { model: pick.model } : {}), ...(pick.effort ? { effort: pick.effort } : {}) }))
  } catch {
    // Storage can be off: next time the fields start empty, nothing else changes.
  }
}

interface Pick {
  folder: string
  harness: SpawnHarness
  model?: string
  effort?: string
}

function usePick(): [Pick, (p: Partial<Pick>) => void] {
  const [pick, setPick] = useState<Pick>(lastPick)
  return [pick, (p) => setPick((was) => ({ ...was, ...p }))]
}

async function startOn(actions: Actions, code: string, pick: Pick): Promise<void> {
  keepPick(pick)
  mark(code, { kind: "starting", at: Date.now() })
  try {
    const log = await actions.startCoordinator(code, {
      folder: pick.folder.trim(),
      harness: pick.harness,
      ...(pick.model ? { model: pick.model } : {}),
      ...(pick.effort ? { effort: pick.effort } : {}),
    })
    const was = starts.get().get(code)
    if (log && was?.kind === "starting") mark(code, { ...was, log })
  } catch (err) {
    mark(code, { kind: "failed", why: plainWhy(err) })
  }
}

function whoWords(pick: Pick, kit: ReturnType<typeof kitOf>): string {
  const modelId = pick.model ?? kit?.model ?? kit?.models[0]?.id
  const model = kit?.models.find((m) => m.id === modelId)?.label ?? modelId
  const effortId = pick.effort ?? kit?.effort
  const effort = (kit?.efforts.length ?? 0) > 1 ? kit?.efforts.find((e) => e.id === effortId)?.label : undefined
  return [harnessName(pick.harness), model, effort].filter(Boolean).join(" · ")
}

function CoordinatorFields({ pick, set }: { pick: Pick; set: (p: Partial<Pick>) => void }) {
  const { app } = useApp()
  const kit = kitOf(app.harnesses, pick.harness)
  const installed = spawnChoices(app.harnesses).some((c) => c.id === pick.harness && c.installed)
  const [open, setOpen] = useState(!installed)
  return (
    <>
      <FolderPick label={t("v2.new.folder")} note="" value={pick.folder} onChange={(folder) => set({ folder })} />
      {!open ? (
        <div className="v2-new-field">
          <span>{t("v2.new.coordinator")}</span>
          <button
            type="button"
            className="v2-folder-pick v2-new-who"
            aria-label={`${t("v2.new.coordinator")}: ${whoWords(pick, kit)}`}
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
          <ModelPick
            kit={kit}
            who={t("v2.agents.coordinator")}
            chosen={{ ...(pick.model ? { model: pick.model } : {}), ...(pick.effort ? { effort: pick.effort } : {}) }}
            onChange={(c) => set({ model: c.model, effort: c.effort })}
          />
        </div>
      )}
    </>
  )
}

export function NewProjectSheet() {
  const go = useGo()
  const actions = useActions()
  const [name, setName] = useState("")
  const [typed, setTyped] = useState(false)
  const [pick, setPick] = usePick()
  const set = (p: Partial<Pick>) => {
    setPick(p)
    if (p.folder !== undefined && !typed) setName(nameFromFolder(p.folder))
  }
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const close = () => !busy && go({ to: "dialog", dialog: null })
  const box = useRef<HTMLFormElement>(null)
  useTrap(box)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) go({ to: "dialog", dialog: null })
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [busy, go])
  const title = name.trim()
  const ready = !!title && usableFolder(pick.folder) && !busy
  const create = async () => {
    if (!ready) return
    setFailed(null)
    setBusy(true)
    try {
      const code = await actions.newChannel(title)
      go({ to: "channel", code })
      void startOn(actions, code, pick)
    } catch (err) {
      setBusy(false)
      setFailed(plainWhy(err))
    }
  }
  return (
    <div className="v2-scrim is-center" onPointerDown={(e) => e.target === e.currentTarget && !name.trim() && close()}>
      <form
        ref={box}
        className="v2-new"
        role="dialog"
        aria-modal="true"
        aria-label={t("v2.new.channel")}
        onSubmit={(e) => {
          e.preventDefault()
          void create()
        }}
      >
        <header className="v2-new-head">
          <h1>{t("v2.new.channel")}</h1>
          <button type="button" className="v2-glyph-btn" aria-label={t("v2.new.close")} title={t("v2.new.close")} onClick={close}>
            <Icon name="close" size={15} />
          </button>
        </header>
        <label className="v2-new-field">
          <span>{t("v2.new.name")}</span>
          <input
            ref={autofocus}
            key={typed ? "typed" : name}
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

export function NoCoordinator({ channel }: { channel: Channel }) {
  const actions = useActions()
  const [pick, set] = usePick()
  const now = useSyncExternalStore(starts.subscribe, starts.get).get(channel.code)
  const asked = useSyncExternalStore(firstAsks.subscribe, firstAsks.get).get(channel.code)
  const since = channel.starting
  const waiting = now?.kind === "starting" || (since !== undefined && now?.kind !== "failed")
  const log = now?.kind === "starting" ? now.log : undefined
  useEffect(() => {
    if (!waiting) return
    const left = waitLeft(since)
    const late = window.setTimeout(() => mark(channel.code, { kind: "failed", why: log ? t("v2.new.start.late.log", { log }) : t("v2.new.start.late") }), Math.max(0, left))
    return () => window.clearTimeout(late)
  }, [waiting, since, channel.code, log])
  if (waiting) return <StartingCard channel={channel} at={now?.kind === "starting" ? now.at : since} />
  if (!channel.youOwn)
    return (
      <div className="v2-new is-inline">
        <p className="v2-new-note">{t("v2.new.none.yet")}</p>
      </div>
    )
  return (
    <form
      className="v2-new is-inline"
      onSubmit={(e) => {
        e.preventDefault()
        if (usableFolder(pick.folder)) void startOn(actions, channel.code, pick)
      }}
    >
      <header className="v2-new-head">
        <h1>{t("v2.new.start.title")}</h1>
      </header>
      {now?.kind === "failed" && <p className="v2-new-failed">{t("v2.new.start.failed", { why: now.why })}</p>}
      {asked && <QueuedAsk code={channel.code} text={asked} />}
      <CoordinatorFields pick={pick} set={set} />
      <footer className="v2-new-foot is-end">
        <button type="submit" className="v2-new-go" disabled={!usableFolder(pick.folder)}>
          {t("v2.new.start")}
        </button>
      </footer>
    </form>
  )
}

export function joinedNow(code: string): { ours: boolean; ask?: string } {
  const ask = firstAsks.get().get(code)
  const ours = starts.get().has(code) || ask !== undefined
  if (starts.get().has(code)) mark(code, null)
  if (ask === undefined) return { ours }
  holdFirstAsk(code, null)
  return { ours, ask }
}

export function useFirstAsk(channel: Channel, joined: boolean): void {
  const actions = useActions()
  useEffect(() => {
    if (!joined) return
    const { ours, ask } = joinedNow(channel.code)
    if (ours) haptic("levelChange")
    if (ask) void actions.send(channel.code, GENERAL, ask)
  }, [joined, channel.code, actions])
}

function useTick(): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(tick)
  }, [])
  return now
}

function StartingCard({ channel, at }: { channel: Channel; at: number | undefined }) {
  const actions = useActions()
  const now = useTick()
  const [opened] = useState(Date.now)
  const from = at ?? opened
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
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              send()
            }
          }}
        />
      )}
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
    </div>
  )
}
