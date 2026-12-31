import type { Msg } from "~/i18n/en"

export default {
  "shell.keys.alt": "Alt",
  "shell.keys.ctrl": "Ctrl",
  "shell.keys.enter": "Enter",
  "shell.keys.shift": "Shift",
} as const satisfies Record<string, Msg>
