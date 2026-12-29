import "~/i18n/en/shell-later"
import "~/styles/start.css"
import { useState } from "react"

import { relayName } from "~/kit/host-of"
import type { GoneChannel } from "~/model"
import { useApp } from "~/nav"
import { t } from "~/i18n/i18n"

export function Gone({ gone, aside }: { gone: GoneChannel; aside?: boolean }) {
  const { app, go, toast } = useApp()
  const [busy, setBusy] = useState(false)
  const lost = !!gone.lost
  const keeps = lost && !!aside && !!app.aside
  const setAside = async () => {
    setBusy(true)
    const how = await app.actions.setAside(gone.code)
    setBusy(false)
    if (how === "there") return toast(t("start.gone.lost.there"))
    if (how === "failed") return
    go({ to: "home" })
    toast(t("start.gone.lost.done", { name: gone.title }))
  }
  const title = lost ? "start.gone.lost" : gone.why === "closed" ? "start.gone.deleted" : "start.gone.no.longer.in"
  return (
    <main className="start-area">
      <div className="start-drag" />
      <div className="start-welcome start-home">
        <h1 className="start-title">{t(title, { name: gone.title })}</h1>
        {lost ? (
          <p className="start-sub">{t(keeps ? "start.gone.lost.keep" : "start.gone.lost.sub", { relay: relayName(app.account?.relay) })}</p>
        ) : (
          gone.why === "closed" && <p className="start-sub">{t("start.gone.nothing.left")}</p>
        )}
        <div className="start-gone-foot">
          {keeps && (
            <button type="button" className="btn is-primary" disabled={busy} onClick={() => void setAside()}>
              {t("start.gone.lost.aside")}
            </button>
          )}
          <button type="button" className={keeps ? "btn is-quiet" : "btn is-primary"} onClick={() => go({ to: "home" })}>
            {t("start.gone.back")}
          </button>
        </div>
      </div>
    </main>
  )
}
