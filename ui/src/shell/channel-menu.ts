import "~/i18n/en/shell-view"
import "~/i18n/en/shell-later"
import "~/i18n/en/modals"

import { t } from "~/i18n/i18n"
import type { OpenMenu } from "~/kit/menu-open"

interface ChannelRow {
  title: string
  muted: boolean
  setMute: (on: boolean) => void
  read: (() => void) | null
  settings: () => void
  own: boolean | undefined
  invite: () => void
  end: () => void
}

export const channelMenu = (at: { x: number; y: number }, row: ChannelRow): OpenMenu => ({
  ...at,
  label: row.title,
  groups: [
    [...(row.read ? [{ label: t("shell.sidebar.mark.read"), run: row.read }] : []), { label: row.muted ? t("shell.rail.menu.unmute") : t("shell.rail.menu.mute"), run: () => row.setMute(!row.muted) }],
    [{ label: t("shell.channel.settings"), run: row.settings }, ...(row.own ? [{ label: t("shell.sidebar.invite.people"), run: row.invite }] : [])],
    ...(row.own === undefined ? [] : [[{ label: t(row.own ? "modals.channel.settings.delete.channel.more" : "modals.channel.settings.leave.channel.more"), run: row.end }]]),
  ],
})
