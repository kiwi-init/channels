import { Icon } from "~/kit/icons"
import { LOGOS } from "~/kit/logos"
import type { Harness } from "~/model"

export function HarnessLogo({ harness, size = 16 }: { harness: Harness | undefined; size?: number }) {
  const logo = harness ? LOGOS[harness] : undefined
  if (!logo) return <Icon name="agent" size={size} />
  return (
    <svg className="harness-logo" width={size} height={size} viewBox="0 0 24 24" data-harness={harness} aria-hidden="true">
      {logo.map((p, i) => (
        <path key={i} d={p.d} transform={p.transform} fillRule={p.rule} opacity={p.opacity} />
      ))}
    </svg>
  )
}
