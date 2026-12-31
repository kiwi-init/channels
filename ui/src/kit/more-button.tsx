import "~/i18n/en/kit-view"
import { t } from "~/i18n/i18n"
import { Icon } from "~/kit/icons"
import { openMenu, type MenuGroups } from "~/kit/menu-open"

function showMenuBelow(el: HTMLElement, label: string, groups: MenuGroups): void {
  const shown = groups.filter((g) => g.length > 0)
  if (!shown.length) return
  const at = el.getBoundingClientRect()
  openMenu.set({ x: at.left, y: at.bottom + 4, label, groups: shown })
}

export function MoreButton({ label, groups }: { label: string; groups: () => MenuGroups }) {
  return (
    <button
      type="button"
      className="icon-btn"
      aria-label={t("kit.menu.open.more.for", { label })}
      title={t("kit.menu.open.more")}
      aria-haspopup="menu"
      onClick={(e) => showMenuBelow(e.currentTarget, label, groups())}
    >
      <Icon name="more" />
    </button>
  )
}
