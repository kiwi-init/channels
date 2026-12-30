import "~/i18n/en/kit-later"

import { adoptThisComputer } from "@kiwi/app/computers.ts"

import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"

export async function pairThisComputer(adopt: () => Promise<unknown> = adoptThisComputer): Promise<void> {
  try {
    await adopt()
  } catch {
    // Pairing handles keys, so the error itself is neither shown nor logged: its text could carry one.
    announce(t("kit.failed.line", { what: t("live.computer.pair.failed"), next: t("live.computer.pair.again") }), "error")
  }
}
