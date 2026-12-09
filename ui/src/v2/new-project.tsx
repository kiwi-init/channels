import { useEffect, useRef, useState, useSyncExternalStore } from "react"

import { harnessName } from "@kiwi/app/harness.ts"
import { isSpawnHarness, type SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import { t } from "~/i18n/i18n"
import { autofocus } from "~/kit/bits"
import { HarnessLogo } from "~/kit/harness-logo"
import { Icon } from "~/kit/icons"
import { kitOf, spawnChoices } from "~/live/harness-rows"
import { store } from "~/live/value"
import type { Actions, Channel } from "~/model"
import { useActions, useApp, useGo } from "~/nav"
import { ModelPick } from "~/v2/model-pick"
import { Pick } from "~/v2/pick"
import { useTrap } from "~/v2/trap"
import { plainWhy } from "~/v2/why"

const FOLDER_KEY = "kiwi:v2:folder"
const PICK_KEY = "kiwi:v2:coordinator"
const JOIN_WAIT_MS = 3 * 60_000

const waitLeft = (since: number | undefined): number => (since === undefined ? JOIN_WAIT_MS : JOIN_WAIT_MS - (Date.now() - since))

type Starting = { kind: "starting"; log?: string } | { kind: "failed"; why: string }

const starts = store<ReadonlyMap<string, Starting>>(new Map())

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
  mark(code, { kind: "starting" })
  try {
    const log = await actions.startCoordinator(code, {
      folder: pick.folder.trim(),
      harness: pick.harness,
      ...(pick.model ? { model: pick.model } : {}),
      ...(pick.effort ? { effort: pick.effort } : {}),
    })
    if (log && starts.get().get(code)?.kind === "starting") mark(code, { kind: "starting", log })
  } catch (err) {
    mark(code, { kind: "failed", why: plainWhy(err) })
  }
}

function CoordinatorFields({ pick, set }: { pick: Pick; set: (p: Partial<Pick>) => void }) {
  const { app } = useApp()
  const kit = kitOf(app.harnesses, pick.harness)
  return (
    <>
      <label className="v2-new-field">
        <span>{t("v2.new.folder")}</span>
        <input autoComplete="off" spellCheck={false} placeholder="~/code/my-app" value={pick.folder} onChange={(e) => set({ folder: e.target.value })} />
        <small>{t("v2.new.folder.note")}</small>
      </label>
      <div className="v2-new-field">
        <span>{t("v2.new.coordinator")}</span>
        <Pick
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
        <small>{t("v2.new.coordinator.note")}</small>
      </div>
    </>
  )
}

export function NewProjectSheet() {
  const go = useGo()
  const actions = useActions()
  const [name, setName] = useState("")
  const [pick, set] = usePick()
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
  const ready = !!title && !!pick.folder.trim() && !busy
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
        aria-label={t("v2.new.project")}
        onSubmit={(e) => {
          e.preventDefault()
          void create()
        }}
      >
        <header className="v2-new-head">
          <h1>{t("v2.new.project")}</h1>
          <button type="button" className="v2-glyph-btn" aria-label={t("v2.new.close")} title={t("v2.new.close")} onClick={close}>
            <Icon name="close" size={15} />
          </button>
        </header>
        <label className="v2-new-field">
          <span>{t("v2.new.name")}</span>
          <input ref={autofocus} autoComplete="off" spellCheck={false} maxLength={40} placeholder={t("v2.new.name.placeholder")} value={name} onChange={(e) => setName(e.target.value)} />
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

export function NoCoordinator({ channel }: { channel: Channel }) {
  const actions = useActions()
  const [pick, set] = usePick()
  const now = useSyncExternalStore(starts.subscribe, starts.get).get(channel.code)
  const since = channel.starting
  const waiting = now?.kind === "starting" || (since !== undefined && now?.kind !== "failed")
  const log = now?.kind === "starting" ? now.log : undefined
  useEffect(() => {
    if (!waiting) return
    const left = waitLeft(since)
    const late = window.setTimeout(() => mark(channel.code, { kind: "failed", why: log ? t("v2.new.start.late.log", { log }) : t("v2.new.start.late") }), Math.max(0, left))
    return () => window.clearTimeout(late)
  }, [waiting, since, channel.code, log])
  if (waiting)
    return (
      <div className="v2-new is-inline" role="status">
        <p className="v2-new-wait">
          <span className="v2-indicator is-working" />
          {t("v2.new.starting")}
        </p>
        <small className="v2-new-note">{t("v2.new.starting.note")}</small>
        {log && (
          <small className="v2-new-note">
            {t("v2.new.starting.log")} <code className="v2-new-log">{log}</code>
          </small>
        )}
        {channel.youOwn && (
          <footer className="v2-new-foot is-end">
            <button
              type="button"
              className="v2-new-quiet"
              onClick={() =>
                void actions.cancelCoordinator(channel.code).then(
                  () => mark(channel.code, null),
                  (err: unknown) => mark(channel.code, { kind: "failed", why: plainWhy(err) })
                )
              }
            >
              {t("v2.new.start.cancel")}
            </button>
          </footer>
        )}
      </div>
    )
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
        if (pick.folder.trim()) void startOn(actions, channel.code, pick)
      }}
    >
      <header className="v2-new-head">
        <h1>{t("v2.new.start.title")}</h1>
      </header>
      {now?.kind === "failed" && <p className="v2-new-failed">{t("v2.new.start.failed", { why: now.why })}</p>}
      <CoordinatorFields pick={pick} set={set} />
      <footer className="v2-new-foot is-end">
        <button type="submit" className="v2-new-go" disabled={!pick.folder.trim()}>
          {t("v2.new.start")}
        </button>
      </footer>
    </form>
  )
}
