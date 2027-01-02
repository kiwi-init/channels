import { bridge } from "@kiwi/secrets/secrets.ts"
import { cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { t } from "~/i18n/i18n"
import { useWindowMaximized } from "~/live/window-state"
import { onWindows } from "~/shell/windows-keys"

type Control = (action: "minimize" | "maximize" | "close") => void

const ask = (action: Parameters<Control>[0] | "resize-top") =>
  void bridge()
    ?.windowControl(action)
    .catch(() => {})

const GLYPHS = {
  minimize: "M0 5.5h10",
  maximize: "M.5.5h9v9h-9z",
  restore: "M.5 2.5h7v7h-7zM2.5 2.5v-2h7v7h-2",
  close: "M0 0l10 10M10 0L0 10",
} as const

function Glyph({ name }: { name: keyof typeof GLYPHS }) {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" aria-hidden="true">
      <path d={GLYPHS[name]} />
    </svg>
  )
}

export function WindowControls({ control }: { control: Control }) {
  const maximized = useWindowMaximized()
  const own = onWindows()
  return (
    <div className={cx("wm-controls", own && "is-windows")}>
      <button type="button" className="wm-btn" aria-label={t("shell.rail.minimize.window")} title={t("shell.rail.minimize")} onClick={() => control("minimize")}>
        {own ? <Glyph name="minimize" /> : <Icon name="minus" size={14} />}
      </button>
      <button
        type="button"
        className="wm-btn"
        aria-label={maximized ? t("shell.rail.restore.window") : t("shell.rail.maximize.window")}
        title={maximized ? t("shell.rail.restore") : t("shell.rail.maximize")}
        onClick={() => control("maximize")}
      >
        {own ? <Glyph name={maximized ? "restore" : "maximize"} /> : <Icon name={maximized ? "restore" : "expand"} size={14} />}
      </button>
      <button type="button" className="wm-btn is-close" aria-label={t("shell.rail.close.window")} title={t("shell.rail.close")} onClick={() => control("close")}>
        {own ? <Glyph name="close" /> : <Icon name="close" size={14} />}
      </button>
    </div>
  )
}

export function WindowsFrame() {
  const maximized = useWindowMaximized()
  if (!onWindows()) return null
  return (
    <>
      {!maximized && <div className="wm-top-edge" onPointerDown={(e) => e.button === 0 && ask("resize-top")} />}
      <WindowControls control={ask} />
    </>
  )
}
