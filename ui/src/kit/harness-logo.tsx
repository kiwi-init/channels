import { useId } from "react"

import { Icon } from "~/kit/icons"
import { LOGOS } from "~/kit/logos"
import type { Harness } from "~/model"

export const BRAND: Partial<Record<Harness, string | readonly string[]>> = {
  claude: "#d97757",
  agy: ["#4285f4", "#34a853", "#fbbc05", "#ea4335"],
  gemini: ["#4796e3", "#9177c7", "#ca6673"],
  mimo: "#ff6900",
  mcode: ["#e2167e", "#fe603c"],
}

export function HarnessLogo({ harness, size = 16 }: { harness: Harness | undefined; size?: number }) {
  const id = useId()
  const logo = harness ? LOGOS[harness] : undefined
  if (!logo) return <Icon name="agent" size={size} />
  const brand = harness ? BRAND[harness] : undefined
  const fill = Array.isArray(brand) ? `url(#${id})` : undefined
  return (
    <svg
      className={brand ? "harness-logo is-brand" : "harness-logo"}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      data-harness={harness}
      aria-hidden="true"
      style={typeof brand === "string" ? { color: brand } : undefined}
    >
      {Array.isArray(brand) && (
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
            {brand.map((c, i) => (
              <stop key={c} offset={`${(i / (brand.length - 1)) * 100}%`} stopColor={c} />
            ))}
          </linearGradient>
        </defs>
      )}
      {logo.map((p, i) => (
        <path key={i} d={p.d} transform={p.transform} fillRule={p.rule} opacity={p.opacity} fill={fill} />
      ))}
    </svg>
  )
}
