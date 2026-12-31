import "~/i18n/en/shell-view"
import { t } from "~/i18n/i18n"
import { Icon } from "~/kit/icons"
import { useWindowMaximized } from "~/live/window-state"

export function WindowControls({ control }: { control: (action: "minimize" | "maximize" | "close") => void }) {
  const maximized = useWindowMaximized()
  return (
    <div className="wm-controls">
      <button type="button" className="wm-btn" aria-label={t("shell.rail.minimize.window")} title={t("shell.rail.minimize")} onClick={() => control("minimize")}>
        <Icon name="minus" size={14} />
      </button>
      <button
        type="button"
        className="wm-btn"
        aria-label={maximized ? t("shell.rail.restore.window") : t("shell.rail.maximize.window")}
        title={maximized ? t("shell.rail.restore") : t("shell.rail.maximize")}
        onClick={() => control("maximize")}
      >
        <Icon name={maximized ? "restore" : "expand"} size={14} />
      </button>
      <button type="button" className="wm-btn is-close" aria-label={t("shell.rail.close.window")} title={t("shell.rail.close")} onClick={() => control("close")}>
        <Icon name="close" size={14} />
      </button>
    </div>
  )
}
