import { useState } from "react"

import "~/i18n/en/settings"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"
import { undoHeld, type Held } from "~/v2/held"

export function UndoBar({ held, tone }: { held: readonly Held[]; tone: (h: Held) => "live" | "alert" }) {
  const last = held.at(-1)
  return last ? <Bar key={`${last.id}:${last.until}`} held={last} more={held.length - 1} tone={tone(last)} /> : null
}

function Bar({ held, more, tone }: { held: Held; more: number; tone: "live" | "alert" }) {
  const [left] = useState(() => Math.max(0, held.until - Date.now()))
  return (
    <div className={cx("v2-set-undo", `is-${tone}`)} role="status">
      <Icon name={tone === "alert" ? "close" : "check"} size={14} />
      <span className="v2-set-undo-label">{held.label}</span>
      {more > 0 && <span className="v2-set-undo-more num">+{more}</span>}
      <button
        type="button"
        className="v2-set-undo-btn"
        onClick={() => {
          if (undoHeld(held.id)) haptic("levelChange")
        }}
      >
        {t("settings.undo")}
      </button>
      <span className="v2-set-undo-line" style={{ animationDuration: `${held.ms}ms`, animationDelay: `${left - held.ms}ms` }} aria-hidden="true" />
    </div>
  )
}
