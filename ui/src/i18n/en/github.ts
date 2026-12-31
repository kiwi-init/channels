import type { Msg } from "~/i18n/en"

export default {
  "kit.boundary.whole.title": "Channels hit a problem",
  "kit.boundary.panel.title": "This panel hit a problem",
  "kit.boundary.view.title": "This view hit a problem",
  "kit.boundary.whole.sub": "Nothing was lost: your channels and keys are still here. Reload to carry on.",
  "kit.boundary.part.sub": "Nothing was lost. Reload to try again; the rest of Channels still works.",
  "kit.boundary.retry.sub": "Nothing was lost. Try again; the rest of Channels still works.",
  "kit.boundary.reload": "Reload",
  "kit.boundary.retry": "Try again",
  "kit.boundary.home": "Go home",
  "kit.time.now": "now",
  "kit.time.today": "Today",
  "kit.time.yesterday": "Yesterday",
  "kit.toasts.not.copied": "Couldn't copy. Select it and copy by hand.",
  "kit.toasts.copied": "Copied",
  "kit.toasts.dismiss": "Dismiss",
} as const satisfies Record<string, Msg>
