import "~/i18n/en/v2"
import { t } from "~/i18n/i18n"
import { Icon } from "~/kit/icons"

export const SIDE_ID = "v2-side"

export function SideToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const label = open ? t("v2.side.hide") : t("v2.side.show")
  return (
    <button type="button" className="v2-bar-btn" aria-label={label} title={label} aria-controls={SIDE_ID} aria-expanded={open} onClick={onToggle}>
      <Icon name="sidebar" size={16} />
    </button>
  )
}
