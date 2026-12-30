import { lazy, Suspense } from "react"

const Arrows = lazy(() => import("~/shell/history-arrows").then((m) => ({ default: m.HistoryArrows })))

export function HistoryArrows() {
  return (
    <div className="v2-history">
      <Suspense fallback={null}>
        <Arrows button="v2-bar-btn" />
      </Suspense>
    </div>
  )
}
