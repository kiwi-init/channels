import "~/i18n/en/v2"
import { useCallback, useEffect, useId, useRef, useState } from "react"

import type { RemoteFolders } from "@kiwi/core/remote-start.ts"

import { composing } from "~/chat/send-keys"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"
import { store } from "~/live/value"
import type { Computer, RemoteLook } from "~/model"
import { useActions, useApp } from "~/nav"
import { FolderNote, folderName, wholeFolder } from "~/v2/folder-pick"
import { plainWhy } from "~/v2/why"

export type Look = { at: "asking" } | { at: "here"; look: RemoteLook } | { at: "failed"; why: string }

const looks = store<ReadonlyMap<string, Look>>(new Map())
const setLook = (id: string, look: Look): void => looks.set(new Map(looks.get()).set(id, look))

export const lookAt = (id: string | undefined): Look | undefined => (id === undefined ? undefined : looks.get().get(id))
export const subscribeLooks = looks.subscribe
const NONE: RemoteLook["harnesses"] = []
export const harnessesOn = (look: Look | undefined): RemoteLook["harnesses"] => (look?.at === "here" ? look.look.harnesses : NONE)

const isPhone = (c: Computer): boolean => c.os === "iphone" || c.os === "android"

export function otherComputers(computers: readonly Computer[]): { id: string; label: string }[] {
  const others = computers.filter((c) => !c.thisOne && !isPhone(c))
  return others.map((c) => ({ id: c.id, label: others.filter((x) => x.label === c.label).length > 1 ? `${c.label} · ${c.id.slice(0, 4)}` : c.label }))
}

export function useOthers(): { id: string; label: string }[] {
  const { app } = useApp()
  return otherComputers(app.account?.computers ?? [])
}

const under = (path: string, name: string): string => {
  const slash = path.includes("\\") ? "\\" : "/"
  return path.endsWith(slash) ? path + name : path + slash + name
}

export function RemoteFolder({ on, device, value, onChange }: { on: string; device: string; value: string; onChange: (folder: string) => void }) {
  const { placesOn } = useActions()
  const [look, setNow] = useState<Look>(() => lookAt(on) ?? { at: "asking" })
  const load = useCallback(() => {
    let live = true
    const set = (next: Look) => {
      if (next.at !== "asking") setLook(on, next)
      if (live) setNow(next)
    }
    placesOn(on).then(
      (got) => set({ at: "here", look: got }),
      (err: unknown) => set({ at: "failed", why: plainWhy(err) })
    )
    return () => {
      live = false
    }
  }, [placesOn, on])
  useEffect(load, [load])
  const again = () => {
    haptic("alignment")
    setNow({ at: "asking" })
    load()
  }
  if (look.at === "asking") return <p className="v2-new-note">{t("v2.there.asking", { device })}</p>
  if (look.at === "failed") return <Trouble why={look.why} again={again} />
  if (!look.look.on) return <Trouble why={t("v2.there.off", { device })} again={again} />
  return <Browse key={on} on={on} device={device} look={look.look} value={value} onChange={onChange} />
}

function Trouble({ why, again }: { why: string; again: () => void }) {
  return (
    <div className="v2-new-field" role="status">
      <small>{why}</small>
      <button type="button" className="v2-spawn-chip v2-there-again" onClick={again}>
        {t("v2.there.again")}
      </button>
    </div>
  )
}

function Browse({ on, device, look, value, onChange }: { on: string; device: string; look: RemoteLook; value: string; onChange: (folder: string) => void }) {
  const { foldersOn } = useActions()
  const [at, setAt] = useState<RemoteFolders | null>(null)
  const [busy, setBusy] = useState(false)
  const [why, setWhy] = useState<string | null>(null)
  const [open, setOpen] = useState(!value && look.recent.length === 0)
  const id = useId()
  const asked = useRef(0)
  useEffect(
    () => () => {
      asked.current = -1
    },
    []
  )
  const go = async (folder: string, pick = true) => {
    if (busy || !folder.trim()) return
    const mine = ++asked.current
    setBusy(true)
    setWhy(null)
    try {
      const got = await foldersOn(on, folder.trim())
      if (asked.current !== mine) return
      setAt(got)
      if (pick) onChange(got.path)
    } catch (err) {
      if (asked.current === mine) setWhy(plainWhy(err))
    } finally {
      if (asked.current !== -1) setBusy(false)
    }
  }
  const show = () => {
    haptic("alignment")
    setOpen(true)
    void go(value || look.home || "/", !!value)
  }
  const first = useRef(open)
  useEffect(() => {
    if (!first.current) return
    first.current = false
    void go(look.home ?? "/", false)
  })
  return (
    <div className="v2-new-field">
      <span id={`${id}-label`}>{t("v2.there.folder", { device })}</span>
      {open ? (
        <div className="v2-there" aria-busy={busy || undefined}>
          <div className="v2-there-at">
            <button type="button" className="v2-glyph-btn" aria-label={t("v2.there.up")} title={t("v2.there.up")} disabled={busy || !at?.parent} onClick={() => at?.parent && void go(at.parent)}>
              <Icon name="up" size={13} />
            </button>
            <input
              key={at?.path ?? ""}
              className="v2-new-mono"
              aria-labelledby={`${id}-label`}
              autoComplete="off"
              spellCheck={false}
              defaultValue={at?.path ?? value}
              onChange={() => value && onChange("")}
              onBlur={(e) => e.currentTarget.value !== (at?.path ?? value) && void go(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || composing(e)) return
                e.preventDefault()
                void go(e.currentTarget.value)
              }}
            />
          </div>
          {at && (
            <ul className="v2-there-list" key={at.path}>
              {at.folders.length === 0 && <li className="v2-there-none">{t("v2.there.empty")}</li>}
              {at.folders.map((name) => (
                <li key={name}>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      haptic("alignment")
                      void go(under(at.path, name))
                    }}
                  >
                    <Icon name="folder" size={13} />
                    <span>{name}</span>
                  </button>
                </li>
              ))}
              {at.more && <li className="v2-there-none">{t("v2.there.more")}</li>}
            </ul>
          )}
        </div>
      ) : (
        <button
          type="button"
          className={cx("v2-folder-pick", !value && "is-empty", wholeFolder(value) && "is-wrong")}
          aria-labelledby={`${id}-label ${id}`}
          id={id}
          title={value || undefined}
          onClick={show}
        >
          <Icon name="folder" size={14} />
          <span className="v2-folder-path">{value || t("v2.new.folder.choose")}</span>
          {value && <span className="v2-folder-change">{t("v2.new.folder.change")}</span>}
        </button>
      )}
      {look.recent.length > 0 && (
        <span className="v2-folder-recent" role="group" aria-label={t("v2.new.folder.recent")}>
          {look.recent.map((f) => (
            <button
              key={f}
              type="button"
              className="v2-spawn-chip"
              aria-pressed={f === value}
              title={f}
              onClick={() => {
                haptic("alignment")
                asked.current++
                setOpen(false)
                onChange(f)
              }}
            >
              <Icon name="folder" size={12} />
              {folderName(f)}
            </button>
          ))}
        </span>
      )}
      {why ? (
        <small className="is-alert" role="alert">
          {why}
        </small>
      ) : (
        <FolderNote note={open && value ? t("v2.there.picked", { folder: folderName(value) }) : ""} folder={value} />
      )}
    </div>
  )
}
