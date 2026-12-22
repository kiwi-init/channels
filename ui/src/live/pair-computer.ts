import { adoptThisComputer } from "@kiwi/app/computers.ts"

import { t } from "~/i18n/i18n"
import { failedToast } from "~/kit/failed"

export async function pairThisComputer(adopt: () => Promise<unknown> = adoptThisComputer): Promise<void> {
  try {
    await adopt()
  } catch (err) {
    const again = t("live.computer.pair.again")
    failedToast(t("live.computer.pair.failed"), err, { offline: again, other: again })
  }
}
