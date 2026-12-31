import "~/i18n/en/chat-later"
import { useEffect, useRef, useState } from "react"

import type { Row } from "~/chat/stash-rows"
import { t } from "~/i18n/i18n"
import { tr } from "~/i18n/rich"
import { ago } from "~/kit/time"
import { keysHint } from "~/kit/keys"

type Props = { list: readonly Row[]; box: string; other: string | null; onTake: (row: Row) => void; onDrop: (row: Row) => void; onClose: () => void }

export default function StashList({ list, box, other, onTake, onDrop, onClose }: Props) {
  const [on, setOn] = useState(0)
  const rows = useRef<HTMLUListElement>(null)
  const newest = list.findIndex((s) => s.from === box)
  useEffect(() => {
    rows.current?.querySelectorAll<HTMLButtonElement>(".stash-row")[Math.min(on, list.length - 1)]?.focus()
  }, [on, list.length])
  return (
    <div
      className="stash-list"
      onKeyDown={(e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault()
          setOn((on + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length)
        } else if (e.key === "Backspace" || e.key === "Delete") {
          e.preventDefault()
          const line = list[Math.min(on, list.length - 1)]
          if (line) onDrop(line)
          setOn(Math.max(0, Math.min(on, list.length - 2)))
        } else if (e.key === "Escape") {
          e.preventDefault()
          e.stopPropagation()
          onClose()
        }
      }}
    >
      <ul ref={rows} aria-label={t("chat.stash.list.label")}>
        {list.map((s, i) => (
          <li key={`${s.from}\n${s.id}`}>
            <button type="button" className="stash-row" onFocus={() => setOn(i)} onMouseEnter={() => setOn(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => onTake(s)}>
              <span className="stash-text">
                {[s.text, ...s.files].filter(Boolean).join(" · ")}
                {s.from !== box && other !== null && <span className="stash-from">{t("chat.stash.from.chat", { name: other })}</span>}
              </span>
              {i === newest ? <kbd>{keysHint("S", true)}</kbd> : <span className="stash-age">{ago(s.at)}</span>}
            </button>
          </li>
        ))}
      </ul>
      <p className="stash-foot">{tr("chat.stash.list.drops.one", { key: <kbd>⌫</kbd> })}</p>
    </div>
  )
}
