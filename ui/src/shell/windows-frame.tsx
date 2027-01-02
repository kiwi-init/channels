import { Suspense } from "react"

import { later } from "~/kit/later"
import { onWindows } from "~/shell/on-windows"

const Frame = later(() => import("~/shell/window-controls").then((m) => m.WindowsFrame))

export function WindowsFrame() {
  return onWindows() ? (
    <Suspense fallback={null}>
      <Frame />
    </Suspense>
  ) : null
}
