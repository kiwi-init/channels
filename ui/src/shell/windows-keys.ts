import { stepTextSize } from "@kiwi/app/theme.ts"
import { bridge } from "@kiwi/secrets/secrets.ts"
import type { TextStep } from "../../../desktop/src/text-size.ts"
import { HELP_URL, type UiCommand } from "../../../desktop/src/ui-command.ts"
import { keyRan, runCommand } from "~/kit/commands"
import { dialogOpen } from "~/kit/keys"
import { openOutside } from "~/kit/outside"

type WindowsKey = { command: UiCommand } | { text: TextStep } | { window: "minimize" | "fullscreen" } | { help: true }

const TEXT: Record<string, TextStep> = { "=": "bigger", "+": "bigger", "-": "smaller", "0": "reset" }

export const onWindows = (): boolean => typeof document !== "undefined" && document.documentElement.dataset["os"] === "windows"

export function windowsKey(e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">): WindowsKey | null {
  if (e.altKey || e.metaKey) return null
  if (!e.ctrlKey) return e.shiftKey ? null : e.key === "F11" ? { window: "fullscreen" } : e.key === "F1" ? { help: true } : null
  const text = TEXT[e.key]
  if (text && (!e.shiftKey || e.key === "+")) return { text }
  if (e.shiftKey) return null
  const key = e.key.toLowerCase()
  if (key === "n") return { command: "new-channel" }
  if (key === "w") return { command: "close-pane" }
  if (key === "m") return { window: "minimize" }
  return /^[1-9]$/.test(key) ? { command: `channel-${key}` as UiCommand } : null
}

function run(key: WindowsKey): void {
  if ("command" in key) {
    if (dialogOpen()) return
    runCommand(key.command)
    keyRan(key.command)
  } else if ("text" in key) stepTextSize(key.text)
  else if ("window" in key)
    void bridge()
      ?.windowControl(key.window)
      .catch(() => {})
  else openOutside(HELP_URL)
}

export function startWindowsKeys(): void {
  if (!onWindows()) return
  window.addEventListener("keydown", (e) => {
    const key = e.defaultPrevented ? null : windowsKey(e)
    if (!key) return
    e.preventDefault()
    if (!e.repeat || "text" in key) run(key)
  })
}
