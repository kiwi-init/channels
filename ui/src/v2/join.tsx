import "~/i18n/en/shell-later"
import { useEffect, useRef, useState } from "react"

import { t } from "~/i18n/i18n"
import { autofocus } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import type { InviteInfo } from "~/model"
import { useApp } from "~/nav"
import { inviteCode } from "~/start/join"
import { joinName, nameProblemOf } from "~/start/join-name"
import { useTrap } from "~/v2/trap"
import { plainWhy } from "~/v2/why"

export function JoinSheet() {
  const { app, nav, go } = useApp()
  const [text, setText] = useState(nav.invite ?? "")
  const [busy, setBusy] = useState(!!nav.invite)
  const [failed, setFailed] = useState<string | null>(null)
  const [invite, setInvite] = useState<InviteInfo | null>(null)
  const [mine] = useState(() => joinName(app.account?.name))
  const [name, setName] = useState(mine.name)
  const box = useRef<HTMLFormElement>(null)
  useTrap(box)
  const close = () => !busy && go({ to: "dialog", dialog: null })
  const code = inviteCode(text)
  const bad = text.trim() !== "" && !code
  const problem = nameProblemOf(name)
  const nameProblem = problem === "allowed" ? t("start.join.name.allowed", { max: 32 }) : problem === "reserved" ? t("start.join.name.reserved") : null

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) go({ to: "dialog", dialog: null })
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [busy, go])

  const inspect = async (c: string) => {
    try {
      const info = await app.actions.inviteInfo(c)
      if (info.state === "member") return go({ to: "channel", code: info.code })
      if (info.state === "gone") setFailed(t("v2.join.gone"))
      else setInvite(info)
    } catch (err) {
      setFailed(`${t("start.join.check.failed")} ${plainWhy(err)}`)
    } finally {
      setBusy(false)
    }
  }
  const first = useRef(nav.invite)
  useEffect(() => {
    if (first.current) void inspect(first.current)
    first.current = undefined
  })

  const submit = async () => {
    if (busy) return
    if (!invite) {
      if (!code) return
      setBusy(true)
      setFailed(null)
      return inspect(code)
    }
    if (nameProblem) return
    setBusy(true)
    setFailed(null)
    try {
      go({ to: "channel", code: await app.actions.joinChannel(invite.code, name.trim()) })
    } catch (err) {
      setFailed(`${t("start.join.send.failed")} ${plainWhy(err)}`)
      setBusy(false)
    }
  }

  const owner = invite?.owner
  const heading = !invite ? t("v2.join.title") : owner ? t("v2.join.invited.by", { owner }) : t("v2.join.invited")
  return (
    <div className="v2-scrim is-center" onPointerDown={(e) => e.target === e.currentTarget && !text.trim() && close()}>
      <form
        ref={box}
        className="v2-new"
        role="dialog"
        aria-modal="true"
        aria-label={heading}
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <header className="v2-new-head">
          <h1>{heading}</h1>
          <button type="button" className="v2-glyph-btn" aria-label={t("v2.new.close")} title={t("v2.new.close")} onClick={close}>
            <Icon name="close" size={15} />
          </button>
        </header>
        {invite ? (
          <>
            <p className="v2-new-note">{owner ? t("start.join.sub.named", { owner }) : t("start.join.sub")}</p>
            <label className="v2-new-field">
              <span>{t("v2.join.your.name")}</span>
              <input
                key="name"
                ref={autofocus}
                className="v2-new-mono"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                value={name}
                onChange={(e) => setName(e.target.value)}
                aria-invalid={nameProblem ? true : undefined}
              />
              {nameProblem && <small className="is-alert">{nameProblem}</small>}
            </label>
          </>
        ) : (
          <label className="v2-new-field">
            <span>{t("start.join.invite.label")}</span>
            <input
              key="code"
              ref={autofocus}
              className="v2-new-mono"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder={t("start.join.placeholder")}
              value={text}
              onChange={(e) => {
                setText(e.target.value)
                setFailed(null)
              }}
              aria-invalid={bad ? true : undefined}
            />
            <small className={bad ? "is-alert" : undefined}>{bad ? t("start.join.not.invite") : t("v2.join.note")}</small>
          </label>
        )}
        {failed && (
          <p className="v2-new-failed" role="alert">
            {failed}
          </p>
        )}
        <footer className="v2-new-foot">
          {invite ? (
            <button type="button" className="v2-new-quiet" disabled={busy} onClick={() => (setInvite(null), setFailed(null))}>
              {t("start.join.back")}
            </button>
          ) : (
            <button type="button" className="v2-new-quiet" disabled={busy} onClick={() => go({ to: "dialog", dialog: "new-channel" })}>
              {t("v2.join.new.instead")}
            </button>
          )}
          <button type="submit" className="v2-new-go" disabled={busy || (invite ? !!nameProblem : !code)}>
            {invite ? (busy ? t("start.join.asking") : t("start.join.ask")) : busy ? t("start.join.checking") : t("start.join.continue")}
          </button>
        </footer>
      </form>
    </div>
  )
}
