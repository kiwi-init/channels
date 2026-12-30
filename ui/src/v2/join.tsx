import "~/i18n/en/shell-later"
import { useEffect, useRef, useState } from "react"

import { t } from "~/i18n/i18n"
import { tr } from "~/i18n/rich"
import { autofocus } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"
import { useStillHere } from "~/kit/still-here"
import { announce } from "~/kit/toasts"
import type { InviteInfo } from "~/model"
import { useApp } from "~/nav"
import { inviteCode } from "~/start/join"
import { joinName, nameProblemOf } from "~/start/join-name"
import { scrimDismiss, useEscape } from "~/v2/dismiss"
import { keeper } from "~/v2/kept-words"
import { useTrap } from "~/v2/trap"
import { plainWhy } from "~/v2/why"

const focusNow = (el: HTMLElement | null) => el?.focus({ preventScroll: true })
const invites = keeper<string>()
const names = keeper<string>()
const INVITE = "typed"

export function JoinSheet() {
  const { app, nav, go } = useApp()
  const [text, setText] = useState(() => nav.invite ?? invites.get("", INVITE) ?? "")
  const [busy, setBusy] = useState(!!nav.invite)
  const [failed, setFailed] = useState<string | null>(null)
  const [found, setFound] = useState<{ info: InviteInfo; by: string } | null>(null)
  const invite = found?.info
  const [mine] = useState(() => joinName(app.account?.name))
  const code = inviteCode(text)
  const by = found?.by ?? ""
  const typedName = names.useIn("").get(by)
  const name = typedName ?? mine.name
  const [changing, setChanging] = useState(mine.asks)
  const naming = changing || (typedName !== undefined && typedName.trim() !== mine.name)
  const box = useRef<HTMLDivElement>(null)
  useTrap(box)
  const here = useStillHere()
  const asking = busy && !!found
  const close = () => !asking && go({ to: "dialog", dialog: null })
  useEscape(true, close, { modal: true })
  const bad = text.trim() !== "" && !code
  const problem = nameProblemOf(name)
  const nameProblem = problem === "allowed" ? t("start.join.name.allowed", { max: 32 }) : problem === "reserved" ? t("start.join.name.reserved") : null

  const used = (c: string, as: string | undefined) => {
    if (inviteCode(invites.get("", INVITE) ?? "") === c) invites.drop("", INVITE)
    if (names.get("", c) === as) names.drop("", c)
  }
  const inspect = async (c: string) => {
    try {
      const info = await app.actions.inviteInfo(c)
      if (!here.current) return
      if (info.state === "member") {
        used(c, names.get("", c))
        return go({ to: "channel", code: info.code })
      }
      if (info.state === "gone") setFailed(t("v2.join.gone"))
      else {
        haptic("alignment")
        setFound({ info, by: c })
      }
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

  const owner = invite?.owner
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
    haptic("generic")
    try {
      const joined = await app.actions.joinChannel(invite.code, name.trim())
      used(by, typedName)
      if (here.current) go({ to: "channel", code: joined })
      else announce(owner ? t("v2.join.sent.to", { owner }) : t("v2.join.sent"))
    } catch (err) {
      const why = `${t("start.join.send.failed")} ${plainWhy(err)}`
      if (!here.current) return announce(why, "error")
      setFailed(why)
      setBusy(false)
    }
  }

  const heading = !invite ? t("v2.join.title") : owner ? t("v2.join.invited.by", { owner }) : t("v2.join.invited")
  return (
    <div className="v2-scrim is-center" onPointerDown={(e) => scrimDismiss(e, close, !text.trim())}>
      <div ref={box} className="v2-new" role="dialog" aria-modal="true" aria-label={heading}>
        <form
          className="v2-new-form"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <div className="v2-new-head">
            <h1>{heading}</h1>
            <button type="button" className="v2-glyph-btn" aria-label={t("v2.new.close")} title={t("v2.new.close")} onClick={close}>
              <Icon name="close" size={15} />
            </button>
          </div>
          {invite ? (
            <>
              <p className="v2-new-note">{owner ? t("start.join.sub.named", { owner }) : t("start.join.sub")}</p>
              {naming || nameProblem ? (
                <label className="v2-new-field">
                  <span>{t("v2.join.your.name")}</span>
                  <input
                    key="name"
                    ref={focusNow}
                    className="v2-new-mono"
                    autoComplete="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    value={name}
                    onChange={(e) => {
                      setChanging(true)
                      names.keep("", by, e.target.value)
                    }}
                    aria-invalid={nameProblem ? true : undefined}
                  />
                  {nameProblem && <small className="is-alert">{nameProblem}</small>}
                </label>
              ) : (
                <p className="v2-join-as">
                  <span>{tr("start.join.as", { name: <b className="v2-join-name">{name.trim()}</b> })}</span>
                  <button type="button" className="v2-join-change" onClick={() => setChanging(true)}>
                    {t("start.join.change")}
                  </button>
                </p>
              )}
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
                readOnly={busy}
                onChange={(e) => {
                  invites.keep("", INVITE, e.target.value)
                  setText(e.target.value)
                  setFailed(null)
                }}
                onPaste={(e) => {
                  const pasted = inviteCode(e.clipboardData.getData("text"))
                  if (!pasted || busy) return
                  e.preventDefault()
                  const trimmed = e.clipboardData.getData("text").trim()
                  invites.keep("", INVITE, trimmed)
                  setText(trimmed)
                  setBusy(true)
                  setFailed(null)
                  void inspect(pasted)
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
              <button type="button" className="v2-new-quiet" disabled={busy} onClick={() => (setFound(null), setFailed(null), setChanging(mine.asks))}>
                {t("start.join.back")}
              </button>
            ) : (
              <button type="button" className="v2-new-quiet" disabled={busy} onClick={() => go({ to: "dialog", dialog: "new-channel" })}>
                {t("v2.join.new.instead")}
              </button>
            )}
            <button
              key={invite ? "ask" : "check"}
              ref={invite && !naming && !nameProblem ? focusNow : undefined}
              type="submit"
              className="v2-new-go"
              disabled={busy || (invite ? !!nameProblem : !code)}
            >
              {invite ? (busy ? t("start.join.asking") : t("start.join.ask")) : busy ? t("start.join.checking") : t("start.join.continue")}
            </button>
          </footer>
        </form>
      </div>
    </div>
  )
}
