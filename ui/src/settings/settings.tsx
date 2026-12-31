import "~/i18n/en/settings"

import DevicesGlyph from "@phosphor-icons/core/light/devices-light.svg"
import PaletteGlyph from "@phosphor-icons/core/light/palette-light.svg"
import UserCircleGlyph from "@phosphor-icons/core/light/user-circle-light.svg"

import type { Key } from "~/i18n/en"
import type { Glyph, IconName } from "~/kit/icons"
import type { Section } from "~/nav"
import { AgentsPage } from "~/settings/agents"
import { ComputersPage } from "~/settings/computers"
import { AboutPage, AccountPage, AppearancePage } from "~/settings/pages"

export const SECTIONS: readonly (readonly [Section, Key, IconName | Glyph])[] = [
  ["account", "settings.settings.account", UserCircleGlyph],
  ["appearance", "settings.settings.appearance", PaletteGlyph],
  ["computers", "settings.settings.computers", DevicesGlyph],
  ["agents", "settings.settings.agents", "agent"],
  ["about", "settings.settings.about", "info"],
]

export function Current({ section }: { section: Section }) {
  switch (section) {
    case "account":
      return <AccountPage />
    case "appearance":
      return <AppearancePage />
    case "computers":
      return <ComputersPage />
    case "agents":
      return <AgentsPage />
    case "about":
      return <AboutPage />
  }
}
