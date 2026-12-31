import "~/i18n/en/v2"
import { useState } from "react"

import { t } from "~/i18n/i18n"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"
import { notePlace, placeOf, type Place } from "~/live/remote-places"
import { FolderPick, folderName, recentFolders, usableFolder } from "~/v2/folder-pick"
import { Pick } from "~/v2/pick"
import { RemoteFolder, useOthers } from "~/v2/remote-folder"

const HERE = "here"

function placeWords(place: Place | null, others: readonly { id: string; label: string }[]): string {
  if (!place) return t("v2.there.place.none")
  const folder = folderName(place.folder)
  if (place.on === undefined) return t("v2.there.place.here", { folder })
  return t("v2.there.place", { device: others.find((c) => c.id === place.on)?.label ?? place.on.slice(0, 4), folder })
}

export function PlaceTray({ code }: { code: string }) {
  const others = useOthers()
  const [place, setPlace] = useState<Place | null>(() => placeOf(code) ?? localPlace())
  const [on, setOn] = useState(place?.on ?? HERE)
  const [open, setOpen] = useState(false)
  if (!others.length && place?.on === undefined) return null
  const take = (folder: string) => {
    if (!usableFolder(folder)) return
    const next = { folder, ...(on === HERE ? {} : { on }) }
    notePlace(code, next)
    setPlace(next)
  }
  const folder = place && (place.on ?? HERE) === on ? place.folder : ""
  return (
    <>
      <button
        type="button"
        className="v2-spawn-chip is-quiet v2-place"
        aria-expanded={open}
        title={place?.folder}
        onClick={() => {
          haptic("alignment")
          setOpen(!open)
        }}
      >
        <Icon name="folder" size={12} />
        <span>{placeWords(place, others)}</span>
        <Icon name={open ? "up" : "down"} size={10} />
      </button>
      {open && (
        <div className="v2-place-form">
          <div className="v2-new-field">
            <span>{t("v2.there.where")}</span>
            <Pick label={t("v2.there.where")} className="is-field" value={on} options={[{ id: HERE, label: t("v2.new.where.here") }, ...others]} onChange={setOn} />
          </div>
          {on === HERE ? (
            <FolderPick label={t("v2.new.folder")} note="" value={folder} onChange={take} />
          ) : (
            <RemoteFolder key={on} on={on} device={others.find((c) => c.id === on)?.label ?? ""} value={folder} onChange={take} />
          )}
        </div>
      )}
    </>
  )
}

function localPlace(): Place | null {
  const folder = recentFolders()[0]
  return folder ? { folder } : null
}
