import "~/i18n/en/v2"
import { useState } from "react"

import { t } from "~/i18n/i18n"
import { Confirm } from "~/kit/confirm"
import { relayName } from "~/kit/host-of"
import type { AsideChannel } from "~/model"
import { useApp } from "~/nav"

function whyUnmade({ unanswered, here }: AsideChannel) {
  if (unanswered) return here ? "v2.unmade.waiting" : "v2.unmade.waiting.elsewhere"
  return here ? "v2.unmade.why" : "v2.unmade.elsewhere"
}

export function UnmadeList({ unmade }: { unmade: readonly AsideChannel[] }) {
  const { app } = useApp()
  const [asked, setAsked] = useState<AsideChannel | null>(null)
  const [busy, setBusy] = useState(false)
  const [trying, setTrying] = useState(false)
  if (!unmade.length) return null
  const drop = async (code: string) => {
    setBusy(true)
    await app.actions.deleteUnmade(code)
    setBusy(false)
    setAsked(null)
  }
  const again = async () => {
    setTrying(true)
    await app.actions.finishCreating()
    setTrying(false)
  }
  return (
    <section className="v2-aside" aria-label={t("v2.unmade.title")}>
      <h2 className="v2-aside-title">{t("v2.unmade.title")}</h2>
      <ul>
        {unmade.map((c) => (
          <li key={c.code}>
            <span className="v2-aside-name">{c.title}</span>
            <span className="v2-aside-relay">{t(whyUnmade(c), { relay: relayName(c.relay) })}</span>
            {!c.unanswered && (
              <button type="button" className="v2-link-other" aria-label={t("v2.unmade.delete.named", { name: c.title })} onClick={() => setAsked(c)}>
                {t("v2.unmade.delete")}
              </button>
            )}
            {c.unanswered && c.here && (
              <button type="button" className="v2-link-other" disabled={trying} aria-label={t("v2.unmade.again.named", { name: c.title })} onClick={() => void again()}>
                {t("v2.unmade.again")}
              </button>
            )}
          </li>
        ))}
      </ul>
      {asked && (
        <Confirm
          open
          title={t("v2.unmade.delete.ask", { name: asked.title })}
          sub={t("v2.unmade.delete.sub")}
          action={t("v2.unmade.delete")}
          ready={!busy}
          onClose={() => setAsked(null)}
          onConfirm={() => void drop(asked.code)}
        />
      )}
    </section>
  )
}

export function AsideList({ aside }: { aside: readonly AsideChannel[] }) {
  const { app, go } = useApp()
  const [busy, setBusy] = useState<string | null>(null)
  if (!aside.length) return null
  const back = async (code: string) => {
    setBusy(code)
    const done = await app.actions.bringBack(code)
    setBusy(null)
    if (done) go({ to: "channel", code })
  }
  return (
    <section className="v2-aside" aria-label={t("v2.aside.title")}>
      <h2 className="v2-aside-title">{t("v2.aside.title")}</h2>
      <ul>
        {aside.map((c) => (
          <li key={c.code}>
            <span className="v2-aside-name">{c.title}</span>
            <span className="v2-aside-relay">{t(c.here ? "v2.aside.relay" : "v2.aside.elsewhere", { relay: relayName(c.relay) })}</span>
            {c.here && (
              <button type="button" className="v2-link-other" disabled={busy === c.code} aria-label={t("v2.aside.back.named", { name: c.title })} onClick={() => void back(c.code)}>
                {t("v2.aside.back")}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
