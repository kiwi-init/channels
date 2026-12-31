import "~/i18n/en/shell-view"
import { useLayoutEffect } from "react"

import { t } from "~/i18n/i18n"
import type { Channel } from "~/model"
import { PanelView } from "~/shell/panel-view"
import { usePanelWidth } from "~/shell/panel-width"

export function NarrowPanel({ channel, hidden }: { channel: Channel; hidden: boolean }) {
  const panel = usePanelWidth(hidden)
  useLayoutEffect(() => {
    const root = document.documentElement
    root.style.setProperty("--panel-w", `${panel.width}px`)
    return () => void root.style.removeProperty("--panel-w")
  }, [panel.width])
  return (
    <aside className="panel" aria-label={t("shell.channel.details")}>
      <div
        className="panel-grip"
        role="separator"
        aria-orientation="vertical"
        aria-label={t("shell.channel.resize")}
        aria-valuemin={panel.min}
        aria-valuemax={panel.max}
        aria-valuenow={panel.width}
        tabIndex={0}
        title={t("shell.channel.resize.title")}
        {...panel.grip}
      />
      <PanelView channel={channel} />
    </aside>
  )
}
