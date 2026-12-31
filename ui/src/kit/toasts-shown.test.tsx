import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import { t } from "~/i18n/i18n"
import { Toasts, type ToastAction } from "~/kit/toasts"

const shown = (action: ToastAction) => renderToStaticMarkup(<Toasts toasts={[{ id: 1, text: "Still there", tone: "error", action }]} onDismiss={() => {}} />)
const lasts = { key: "k", until: () => () => {} }

test("a notice that stays has a button only when it has something to press, and can always be closed", () => {
  const bare = shown({ lasts })
  expect(bare).not.toContain("toast-action")
  expect(bare).toContain(t("kit.toasts.dismiss"))
  expect(shown({ label: "Try again", run: () => {}, lasts })).toContain("Try again")
})
