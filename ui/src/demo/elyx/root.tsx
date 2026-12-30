import type { ReactNode } from "react"

import "~/demo/elyx/type.css"
import "~/styles/tokens.css"
import "~/demo/elyx/fonts.css"
import "~/styles/base.css"
import "~/styles/shell.css"
import "~/styles/chat.css"
import "~/styles/needs.css"
import "~/styles/tasks.css"

export function RenderRoot({ children }: { children: ReactNode }) {
  return <>{children}</>
}
