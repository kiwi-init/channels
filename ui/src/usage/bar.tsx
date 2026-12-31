import "~/styles/usage.css"

import { cx } from "~/kit/bits"
import type { Usage } from "~/model"
import { levelOf, shareOf } from "~/usage/words"

export function UsageBar({ usage }: { usage: Usage }) {
  return (
    <span className={cx("usage-bar", `is-${levelOf(usage)}`)} aria-hidden="true">
      <span style={{ translate: `${shareOf(usage) * 100 - 100}% 0` }} />
    </span>
  )
}
