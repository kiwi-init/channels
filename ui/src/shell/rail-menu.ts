import "~/i18n/en/shell-view"
import "~/i18n/en/shell-later"
import "~/i18n/en/modals"

import type { OpenMenu } from "~/kit/menu-open"
import type { Folder } from "~/model"
import { dropOn, folderName, liveFolders, newFolderId, renamed, ungrouped } from "~/shell/folders"
import { t } from "~/i18n/i18n"

export type RailTarget = { kind: "folder"; id: string } | { kind: "channel"; code: string }

interface Rail {
  folders: readonly Folder[]
  channels: readonly string[]
  title: (code: string) => string
  muted: (code: string) => boolean
  setMute: (code: string, on: boolean) => void
  save: (folders: Folder[]) => void
  settings: ((code: string) => void) | null
  own?: boolean | undefined
  invite?: (code: string) => void
  end?: (code: string) => void
  read?: ((code: string) => void) | null
  noFolders?: true
}

export function railMenu(target: RailTarget, at: { x: number; y: number }, rail: Rail): OpenMenu | null {
  const { save } = rail
  const folders = liveFolders(rail.folders, rail.channels)
  const named = (f: Folder) => (folders.filter((o) => o.name === f.name).length > 1 ? `${f.name} · ${f.codes.map(rail.title).join(", ")}` : f.name)
  if (target.kind === "folder") {
    const folder = folders.find((f) => f.id === target.id)
    if (!folder) return null
    return {
      ...at,
      label: t("shell.rail.menu.folder.named", { name: folder.name }),
      field: { label: t("shell.rail.menu.folder.name"), value: folder.name, max: 40, save: (name) => save(renamed(folders, folder.id, name)) },
      groups: [[{ label: t("shell.rail.menu.ungroup"), run: () => save(ungrouped(folders, folder.id)) }]],
    }
  }
  const { code } = target
  const muted = rail.muted(code)
  const holder = folders.find((f) => f.codes.includes(code))
  return {
    ...at,
    label: rail.title(code),
    groups: [
      [
        ...(rail.read ? [{ label: t("shell.sidebar.mark.read"), run: () => rail.read?.(code) }] : []),
        { label: muted ? t("shell.rail.menu.unmute") : t("shell.rail.menu.mute"), run: () => rail.setMute(code, !muted) },
        ...(rail.noFolders
          ? []
          : holder
            ? [{ label: t("shell.rail.menu.take.out", { name: holder.name }), run: () => save(dropOn(folders, code, { kind: "rail" }, newFolderId)) }]
            : [
                ...folders.map((f) => ({ label: t("shell.rail.menu.add.to", { name: named(f) }), run: () => save(dropOn(folders, code, { kind: "folder", id: f.id }, newFolderId)) })),
                { label: t("shell.rail.menu.new.folder"), run: () => save([...folders, { id: newFolderId(), name: folderName(), codes: [code], open: true }]) },
              ]),
      ],
      ...(rail.settings
        ? [
            [
              { label: t("shell.channel.settings"), run: () => rail.settings?.(code) },
              ...(rail.own && rail.invite ? [{ label: t("shell.sidebar.invite.people"), run: () => rail.invite?.(code) }] : []),
            ],
          ]
        : []),
      ...(rail.settings && rail.own !== undefined && rail.end
        ? [[{ label: t(rail.own ? "modals.channel.settings.delete.channel.more" : "modals.channel.settings.leave.channel.more"), run: () => rail.end?.(code) }]]
        : []),
    ],
  }
}
