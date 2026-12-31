import "~/i18n/en/v2"
import { bridge, type KiwiBridge } from "@kiwi/secrets/secrets.ts"
import { useId, useState, type Ref } from "react"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"

type Picker = Pick<KiwiBridge, "chooseFolder">

function folderPicker(b: Partial<KiwiBridge> | null = bridge()): Picker | null {
  return b && typeof b.chooseFolder === "function" ? (b as Picker) : null
}

const WHOLE = [/^~$/, /^$/, /^\/(Users|home)\/[^/]+$/, /^\/root$/, /^\/var\/home\/[^/]+$/, /^[A-Za-z]:$/, /^[A-Za-z]:\\Users\\[^\\]+$/i]

export const wholeFolder = (folder: string): boolean => {
  const f = folder.trim()
  return !!f && WHOLE.some((re) => re.test(f.replace(/[\\/]+$/, "")))
}

const RECENT_KEY = "kiwi:v2:folders"
const LAST_KEY = "kiwi:v2:folder"
const RECENT_MAX = 4

export function recentFolders(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]")
    const list = Array.isArray(raw) ? raw.filter((f): f is string => typeof f === "string" && usableFolder(f)) : []
    const last = localStorage.getItem(LAST_KEY)?.trim()
    return (list.length || !last || !usableFolder(last) ? list : [last]).slice(0, RECENT_MAX)
  } catch {
    // Storage off or unreadable: no recent folders to offer.
    return []
  }
}

export function noteFolder(folder: string): void {
  const f = folder.trim()
  if (!usableFolder(f)) return
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify([f, ...recentFolders().filter((x) => x !== f)].slice(0, RECENT_MAX)))
  } catch {
    // Storage off or full: the next pick starts without this folder in the list.
  }
}

export const folderName = (folder: string): string =>
  folder
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .at(-1) || folder

function Recent({ value, onChange }: { value: string; onChange: (folder: string) => void }) {
  const [recent] = useState(recentFolders)
  if (recent.length < 1 || (recent.length === 1 && recent[0] === value.trim())) return null
  return (
    <span className="v2-folder-recent" role="group" aria-label={t("v2.new.folder.recent")}>
      {recent.map((f) => (
        <button
          key={f}
          type="button"
          className="v2-spawn-chip"
          aria-pressed={f === value.trim()}
          title={f}
          onClick={() => {
            if (f === value.trim()) return
            haptic("alignment")
            onChange(f)
          }}
        >
          <Icon name="folder" size={12} />
          {folderName(f)}
        </button>
      ))}
    </span>
  )
}

export const usableFolder = (folder: string): boolean => !!folder.trim() && !wholeFolder(folder)

export function FolderPick({ label, note, value, onChange, focus }: { label: string; note: string; value: string; onChange: (folder: string) => void; focus?: Ref<HTMLElement> }) {
  const [picker] = useState(folderPicker)
  const [open, setOpen] = useState(false)
  const id = useId()
  if (!picker)
    return (
      <label className="v2-new-field">
        <span>{label}</span>
        <input
          ref={focus as Ref<HTMLInputElement>}
          className="v2-new-mono"
          autoComplete="off"
          spellCheck={false}
          placeholder={t("v2.new.folder.placeholder")}
          aria-invalid={wholeFolder(value) || undefined}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <Recent value={value} onChange={onChange} />
        <FolderNote note={note} folder={value} />
      </label>
    )
  const choose = async () => {
    if (open) return
    setOpen(true)
    try {
      const picked = await picker.chooseFolder(value.trim())
      if (picked) onChange(picked)
    } catch {
      // The system picker didn't open (an older app or a refused dialog): the field keeps what it had.
    } finally {
      setOpen(false)
    }
  }
  const chosen = value.trim()
  return (
    <div className="v2-new-field">
      <span id={`${id}-label`}>{label}</span>
      <button
        ref={focus as Ref<HTMLButtonElement>}
        id={id}
        type="button"
        className={cx("v2-folder-pick", !chosen && "is-empty", wholeFolder(chosen) && "is-wrong")}
        aria-labelledby={`${id}-label ${id}`}
        title={chosen || undefined}
        aria-disabled={open || undefined}
        onClick={() => void choose()}
      >
        <Icon name="folder" size={14} />
        <span className="v2-folder-path">{chosen || t("v2.new.folder.choose")}</span>
        {chosen && <span className="v2-folder-change">{t("v2.new.folder.change")}</span>}
      </button>
      <Recent value={chosen} onChange={onChange} />
      <FolderNote note={note} folder={chosen} />
    </div>
  )
}

export function FolderNote({ note, folder }: { note: string; folder: string }) {
  if (!note && !wholeFolder(folder)) return null
  return wholeFolder(folder) ? (
    <small className="is-alert" role="alert">
      {t("v2.new.folder.whole")}
    </small>
  ) : (
    <small>{note}</small>
  )
}
