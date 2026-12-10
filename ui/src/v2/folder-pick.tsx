import { bridge, type KiwiBridge } from "@kiwi/secrets/secrets.ts"
import { useState, type Ref } from "react"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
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

export const usableFolder = (folder: string): boolean => !!folder.trim() && !wholeFolder(folder)

export function FolderPick({ label, note, value, onChange, focus }: { label: string; note: string; value: string; onChange: (folder: string) => void; focus?: Ref<HTMLElement> }) {
  const [picker] = useState(folderPicker)
  const [open, setOpen] = useState(false)
  if (!picker)
    return (
      <label className="v2-new-field">
        <span>{label}</span>
        <input
          ref={focus as Ref<HTMLInputElement>}
          autoComplete="off"
          spellCheck={false}
          placeholder={t("v2.new.folder.placeholder")}
          aria-invalid={wholeFolder(value) || undefined}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <Note note={note} folder={value} />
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
      <span>{label}</span>
      <button
        ref={focus as Ref<HTMLButtonElement>}
        type="button"
        className={cx("v2-folder-pick", !chosen && "is-empty", wholeFolder(chosen) && "is-wrong")}
        aria-label={chosen ? `${label}: ${chosen}` : t("v2.new.folder.choose")}
        title={chosen || undefined}
        disabled={open}
        onClick={() => void choose()}
      >
        <Icon name="folder" size={14} />
        <span className="v2-folder-path">{chosen || t("v2.new.folder.choose")}</span>
        {chosen && <span className="v2-folder-change">{t("v2.new.folder.change")}</span>}
      </button>
      <Note note={note} folder={chosen} />
    </div>
  )
}

function Note({ note, folder }: { note: string; folder: string }) {
  return wholeFolder(folder) ? (
    <small className="is-alert" role="alert">
      {t("v2.new.folder.whole")}
    </small>
  ) : (
    <small>{note}</small>
  )
}
