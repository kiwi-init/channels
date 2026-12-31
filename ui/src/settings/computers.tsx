import "~/i18n/en/kit-later"
import "~/i18n/en/settings"

import { useEffect, useRef, useState, type ReactNode } from "react"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { Details, failedToast, failure, type Failure } from "~/kit/failed"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"
import { ago, useNow } from "~/kit/time"
import { copyText } from "~/kit/toasts"
import type { Account, Computer, Device, LaunchedAgent } from "~/model"
import { useApp } from "~/nav"
import { acts, card, code, esc, field, join, note, row, say, Sheet, toggle, words, type Acts } from "~/settings/sheet"
import { useStartOver } from "~/settings/start-over"
import type { Held } from "~/v2/held"
import { LiveMark, SettingsHeld } from "~/v2/settings-controls"
import { DAY_MS, deviceDue, dueDevices, forgettingDevices, holdForgetComputer, holdForgetDevice, runnerOf, settingsHoldId, useSettingsHeld } from "~/v2/settings-state"

type Kind = "computer" | "phone"

const SHOT = new URLSearchParams(location.search).get("shot")
const PRESET: Kind | null = SHOT === "settings-link-phone" || SHOT === "settings-link-phone-stuck" ? "phone" : SHOT === "settings-add-computer" ? "computer" : null

const LOGIN = "kiwi login"
const FLASH_MS = 1600

const isPhone = (c: Computer): boolean => c.os === "iphone" || c.os === "android"

function theirFailure(device: string, err: unknown): Failure {
  const why = err instanceof Error && "why" in err ? err.why : null
  const said = why === "no-answer" ? t("settings.computers.no.answer") : why === "not-registered" ? t("settings.computers.not.registered") : why === "busy" ? t("kit.failed.busy") : null
  return failure(t("settings.computers.settings.failed", { device }), err, said ? { other: said } : {})
}

function TheirSettings({ computer }: { computer: Computer }) {
  const { app } = useApp()
  const [got, setGot] = useState<{ ok: true; lines: [string, string[]][] } | { ok: false; failed: Failure } | null>(null)
  const [round, setRound] = useState(0)
  const { computerSettings } = app.actions
  useEffect(() => {
    let live = true
    computerSettings(computer.id).then(
      (lines) => live && setGot({ ok: true, lines }),
      (err: unknown) => live && setGot({ ok: false, failed: theirFailure(computer.label, err) })
    )
    return () => {
      live = false
    }
  }, [computerSettings, computer.id, computer.label, round])
  const again = () => {
    setGot(null)
    setRound((r) => r + 1)
  }
  return (
    <div className="set-device-settings">
      {got === null ? (
        <p className="set-device-meta">{t("settings.computers.asking", { device: computer.label })}</p>
      ) : !got.ok ? (
        <div className="failed" role="alert">
          <p className="set-device-meta">
            <span className="tone-alert">{got.failed.said}</span>
            <button type="button" className="btn is-quiet is-small" onClick={again}>
              {t("settings.computers.try.again")}
            </button>
          </p>
          {got.failed.raw && <Details raw={got.failed.raw} />}
        </div>
      ) : (
        <>
          <dl className="set-their">
            {got.lines.map(([term, lines]) => (
              <div key={term} className="set-their-row">
                <dt>{term}</dt>
                <dd>
                  {lines.map((line) => (
                    <p key={line}>{line}</p>
                  ))}
                </dd>
              </div>
            ))}
          </dl>
          <p className="set-device-meta">{t("settings.computers.read.only", { device: computer.label })}</p>
        </>
      )}
    </div>
  )
}

function expiry(until: number, now = Date.now()): string {
  if (until <= now) return t("settings.computers.expired")
  const days = Math.ceil((until - now) / DAY_MS)
  return days === 1 ? t("settings.computers.expires.tomorrow") : t("settings.computers.expires.in", { count: days })
}

function ForgetChoice({ on, pick, label, about }: { on: boolean; pick: () => void; label: string; about: string }) {
  return (
    <label className={cx("set-forget-choice", on && "is-on")}>
      <input type="radio" className="sr" name="forget-agents" checked={on} onChange={pick} />
      <span className="set-forget-text">
        <span className="set-forget-label">{label}</span>
        <span className="set-forget-about">{about}</span>
      </span>
      <span className="set-forget-tick">{on && <Icon name="check" size={14} />}</span>
    </label>
  )
}

function InlineForget({ title, sub, onCancel, onForget, children }: { title: string; sub: string; onCancel: () => void; onForget: () => void; children?: ReactNode }) {
  return (
    <div className="v2-set-inline-forget" role="region" aria-label={title}>
      <p className="v2-set-inline-forget-sub">{sub}</p>
      {children}
      <div className="v2-set-inline-forget-foot">
        <button type="button" className="btn is-quiet is-small" onClick={onCancel}>
          {t("settings.controls.cancel")}
        </button>
        <button type="button" className="btn is-danger is-small" onClick={onForget}>
          {t("settings.computers.forget")}
        </button>
      </div>
    </div>
  )
}

function InlineForgetAgents({ device, agents, onCancel, onForget }: { device: Device; agents: readonly LaunchedAgent[]; onCancel: () => void; onForget: (keep: boolean) => void }) {
  const { app } = useApp()
  const [keep, setKeep] = useState(false)
  const title = (code: string): string => app.channels.find((c) => c.code === code)?.title ?? code
  return (
    <InlineForget title={t("settings.computers.forget.title", { device: device.label })} sub={t("settings.computers.forget.ran")} onCancel={onCancel} onForget={() => onForget(keep)}>
      <ul className="set-forget-agents">
        {[...new Set(agents.map((a) => a.code))].map((c) => (
          <li key={c}>
            <span className="set-forget-names">
              {agents
                .filter((a) => a.code === c)
                .map((a) => a.name)
                .join(", ")}
            </span>
            <span className="set-forget-in"> {t("settings.computers.forget.in", { channel: title(c) })}</span>
          </li>
        ))}
      </ul>
      <div className="set-forget-choices" role="radiogroup" aria-label={t("settings.computers.forget.agents")}>
        <ForgetChoice
          on={!keep}
          pick={() => {
            haptic("alignment")
            setKeep(false)
          }}
          label={t("settings.computers.forget.lost")}
          about={t("settings.computers.forget.lost.about")}
        />
        <ForgetChoice
          on={keep}
          pick={() => {
            haptic("alignment")
            setKeep(true)
          }}
          label={t("settings.computers.forget.keep")}
          about={t("settings.computers.forget.keep.about")}
        />
      </div>
    </InlineForget>
  )
}

function phoneWarning(phone: Computer): string {
  return phone.holds?.length ? t("settings.computers.phone.holds", { channels: phone.holds.join(", ") }) : t("settings.computers.phone.holds.linked")
}

const day = (at: number): string => new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" })

function notices(account: Account): string {
  return join([
    account.listUnsent ? note(say(UNSENT[account.listUnsent])) : "",
    ...(account.listNotes ?? []).map((n) => note(say(n === "split" ? "settings.computers.list.split" : "settings.computers.list.refused"))),
    account.forgotHere ? note(say("settings.computers.forgot.here", { who: account.forgotHere.by })) : "",
    ...(account.forgotten ?? []).map((f) => note(say("settings.computers.forgot", { who: f.by, device: f.label, day: day(f.at) }))),
  ])
}

const UNSENT = {
  relay: "settings.computers.unsent.relay",
  "signed-out": "settings.computers.unsent.signed.out",
  expired: "settings.computers.unsent.expired",
} as const

type Forgetting = { row: Device; runner: Device | null; agents: LaunchedAgent[] }

interface Hooks {
  renew: (rowId: string, ...ids: string[]) => void
  forgetDevice: (row: Device, runner: Device | null) => void
  forgetComputer: (c: Computer) => void
  toggle: (id: string) => void
  link: (kind: Kind | null) => void
  linkThis: () => void
}

function deviceRows(devices: readonly Device[], now: number, heldById: ReadonlyMap<string, Held>, renewed: ReadonlySet<string>, expandingId: string | null, a: Acts, hooks: Hooks): string {
  return devices
    .filter((d) => !(d.app && devices.some((x) => x.id === d.app)))
    .map((d) => {
      const runner = runnerOf(devices, d)
      const soonest = [d, runner].flatMap((x) => (x && deviceDue(x.until, now) ? [x.until] : [])).sort((p, q) => p - q)[0]
      const about = [d.os, d.as === "computer" ? t("settings.computers.agents.only") : "", runner ? t("settings.computers.runs.agents") : ""].filter(Boolean).map(esc)
      const renew = [d, runner].flatMap((x) => (x && deviceDue(x.until, now) ? [x.id] : []))
      const held = heldById.has(settingsHoldId("forget-device", d.id))
      const justRenewed = renewed.has(d.id) && !renew.length
      const nested: string[] = []
      if (held) nested.push(field(`hold-device:${d.id}`))
      else if (justRenewed) nested.push(field(`renewed:${d.id}`))
      if (expandingId === d.id) nested.push(field(`forget-agents:${d.id}`))
      return row({
        mark: d.as === "phone" ? "phone" : "computer",
        label: d.label,
        tag: d.thisOne ? t("settings.computers.this.app") : undefined,
        hint: [...about, soonest === undefined ? "" : soonest <= now ? words(esc(expiry(soonest, now)), { tone: "alert" }) : `**${esc(expiry(soonest, now))}**`].filter(Boolean).join(" · "),
        line:
          held || justRenewed
            ? ""
            : [renew.length ? a.act(t("settings.computers.renew"), () => hooks.renew(d.id, ...renew)) : "", d.thisOne ? "" : a.act(t("settings.computers.forget"), () => hooks.forgetDevice(d, runner))]
                .filter(Boolean)
                .join(" "),
        nested,
      })
    })
    .join("\n")
}

function computerRow(c: Computer, shown: string | null, held: boolean, asking: boolean, a: Acts, hooks: Hooks): string {
  const status = [
    c.online ? t("settings.computers.online") : t("settings.computers.offline", { ago: ago(c.lastSeen) }),
    isPhone(c) ? "" : c.agents === 0 ? t("settings.computers.no.agents") : t("settings.computers.agents", { count: c.agents }),
  ]
  const actsList =
    held || asking || c.thisOne ? [] : [isPhone(c) ? "" : a.act(t("settings.computers.its.settings"), () => hooks.toggle(c.id)), a.act(t("settings.computers.forget"), () => hooks.forgetComputer(c))]
  const nested: string[] = []
  if (held) nested.push(field(`hold-computer:${c.id}`))
  else if (asking) nested.push(field(`forget-phone:${c.id}`))
  if (shown === c.id) nested.push(field(`their:${c.id}`))
  return row({
    mark: isPhone(c) ? "phone" : "computer",
    label: c.label,
    tag: c.thisOne ? t("settings.computers.this.computer") : undefined,
    hint: `${code(c.online ? "online" : "offline")} ${status.filter(Boolean).map(esc).join(" · ")}`,
    line: actsList.filter(Boolean).join(" "),
    nested,
  })
}

function pairing(linking: Kind | null, a: Acts, hooks: Hooks, fresh: boolean, blocked: boolean): string {
  if (!linking)
    return [
      a.act(t("settings.computers.add.computer"), () => hooks.link("computer"), { mark: "computer" }),
      a.act(t("settings.computers.link.phone"), () => hooks.link("phone"), { mark: "phone" }),
      fresh ? a.act(t("settings.computers.link.this"), hooks.linkThis) : "",
    ].join(" ")
  const phone = linking === "phone"
  return card([
    `### ${esc(phone ? t("settings.computers.link.phone") : t("settings.computers.add.computer"))}`,
    say(blocked ? "settings.start.no.linking" : phone ? "settings.computers.how.phone" : "settings.computers.how.computer"),
    phone || blocked ? "" : a.chip(LOGIN, () => void copyText(LOGIN), t("settings.computers.copy.command")),
    blocked ? "" : field("pair-status"),
    a.act(t("settings.controls.cancel"), () => hooks.link(null)),
  ])
}

function PairStatus({ kind, error }: { kind: Kind; error: string | undefined }) {
  if (error)
    return (
      <span className="set-pair-wait is-stuck" role="alert">
        {t(kind === "phone" ? "settings.computers.stuck.phone" : "settings.computers.stuck.computer", { error: error.replace(/[.\s]+$/, "") })}
      </span>
    )
  return (
    <span className="set-pair-wait">
      <span className="set-pip is-waiting" aria-hidden="true" />
      {t(kind === "phone" ? "settings.computers.waiting.phone" : "settings.computers.waiting.computer")}
    </span>
  )
}

function useRemoteHere(): { on: boolean | null; set: (on: boolean) => void } {
  const { app } = useApp()
  const { remoteHere } = app.actions
  const [on, setOn] = useState<boolean | null>(null)
  useEffect(() => {
    let live = true
    remoteHere().then(
      (here) => live && setOn(here.on),
      () => {
        // A browser, or an app or daemon from before this setting: the row stays away.
      }
    )
    return () => {
      live = false
    }
  }, [remoteHere])
  const set = (next: boolean) =>
    void remoteHere(next).then(
      (here) => setOn(here.on),
      (err: unknown) => failedToast(t("settings.computers.remote.failed"), err)
    )
  return { on, set }
}

export function ComputersPage() {
  const { app } = useApp()
  const now = useNow(60_000)
  const held = useSettingsHeld()
  const heldById = new Map(held.map((h) => [h.id, h]))
  const [linking, setLinking] = useState<Kind | null>(PRESET)
  const [forgetting, setForgetting] = useState<Forgetting | null>(null)
  const [shown, setShown] = useState<string | null>(null)
  const [askingPhone, setAskingPhone] = useState<string | null>(() => (SHOT === "settings-forget-phone" ? (app.account?.computers.find(isPhone)?.id ?? null) : null))
  const [renewed, setRenewed] = useState<ReadonlySet<string>>(() => new Set())
  const presetRan = useRef(false)
  const over = useStartOver()
  const remote = useRemoteHere()
  const asked = app.account?.enrollAsk?.id
  const [seen, setSeen] = useState(asked)
  if (asked !== seen) {
    setSeen(asked)
    if (asked) setLinking(null)
  }

  const account = app.account
  const accountDevices = account?.devices
  const { actions } = app

  useEffect(() => {
    if (presetRan.current || SHOT !== "settings-forget-agents") return
    const list = accountDevices ?? []
    const target = list.find((d) => d.as === "desktop" && !d.thisOne && runnerOf(list, d))
    if (!target) return
    presetRan.current = true
    const runner = runnerOf(list, target)
    const ids = [...(runner ? [runner.id] : []), target.id]
    void actions.launchedFrom(ids).then(
      (agents) => {
        if (agents.length) setForgetting({ row: target, runner, agents })
      },
      () => {
        // Preset shot ignores lookup failure when no agent list is available.
      }
    )
  }, [actions, accountDevices])

  if (!account) return null
  const devices = accountDevices ?? []

  const flashRenewed = (ids: readonly string[]) => {
    setRenewed((was) => new Set([...was, ...ids]))
    setTimeout(() => {
      setRenewed((was) => {
        const next = new Set(was)
        for (const id of ids) next.delete(id)
        return next
      })
    }, FLASH_MS)
  }

  const startForgetDevice = (d: Device, runner: Device | null, keepAgents?: LaunchedAgent[]) => {
    haptic("generic")
    holdForgetDevice(actions, t("settings.computers.forgetting", { device: d.label }), d, runner, keepAgents)
  }

  const startForgetComputer = (c: Computer) => {
    haptic("generic")
    holdForgetComputer(actions, t("settings.computers.forgetting", { device: c.label }), c)
  }

  const askForgetDevice = (d: Device, runner: Device | null) => {
    const ids = [...(runner ? [runner.id] : []), d.id]
    void actions.launchedFrom(ids).then(
      (agents) => {
        if (agents.length) {
          haptic("alignment")
          setForgetting({ row: d, runner, agents })
        } else {
          startForgetDevice(d, runner)
        }
      },
      () => {
        // Fallback when agent lookup fails: forget via standard 5 s undo hold.
        startForgetDevice(d, runner)
      }
    )
  }

  const due = dueDevices(devices, now, forgettingDevices(held))
  const computers = [...account.computers].sort((x, y) => Number(y.thisOne) - Number(x.thisOne) || Number(y.online) - Number(x.online))
  const a = acts()
  const hooks: Hooks = {
    renew: (rowId, ...ids) => {
      haptic("generic")
      actions.renewDevice(...ids)
      flashRenewed([rowId])
    },
    forgetDevice: askForgetDevice,
    forgetComputer: (c) => {
      if (!isPhone(c)) return startForgetComputer(c)
      haptic("alignment")
      setAskingPhone(c.id)
    },
    toggle: (id) => {
      haptic("alignment")
      setShown((was) => (was === id ? null : id))
    },
    link: setLinking,
    linkThis: () => actions.enrollBegin(),
  }

  const renewAll = () => {
    if (!due.ids.length) return
    haptic("levelChange")
    actions.renewDevice(...due.ids)
    flashRenewed(due.rows)
  }

  const md = join([
    `# ${esc(t("settings.settings.computers"))}`,
    over.md(a),
    !devices.length && (account.forgotHere || account.listUnsent || account.listNotes?.length) ? notices(account) : "",
    devices.length
      ? join([field("signed-in-head"), notices(account), deviceRows(devices, now, heldById, renewed, forgetting?.row.id ?? null, a, hooks), `## ${esc(t("settings.computers.paired"))}`])
      : "",
    computers.map((c) => computerRow(c, shown, heldById.has(settingsHoldId("forget-computer", c.id)), askingPhone === c.id, a, hooks)).join("\n"),
    remote.on === null
      ? ""
      : toggle(
          remote.on,
          a.act(t("settings.computers.remote"), () => {
            haptic("alignment")
            remote.set(!remote.on)
          }),
          say("settings.computers.remote.hint"),
          "*"
        ),
    pairing(linking, a, hooks, !app.channels.length && !devices.length, !!account.startOver && account.startOver.kind !== "asked"),
  ])

  const fields = (name: string): ReactNode | undefined => {
    if (name === "signed-in-head")
      return (
        <div className="v2-set-group-head">
          <h2>{t("settings.computers.signed.in")}</h2>
          {due.rows.length >= 2 && (
            <button type="button" className="btn is-small v2-set-batch" onClick={renewAll}>
              {t("settings.computers.renew.all", { count: due.rows.length })}
            </button>
          )}
        </div>
      )
    if (name === "pair-status") return linking ? <PairStatus kind={linking} error={account.enrollError} /> : undefined
    if (name.startsWith("hold-device:")) {
      const h = heldById.get(settingsHoldId("forget-device", name.slice("hold-device:".length)))
      return h ? <SettingsHeld held={h} /> : null
    }
    if (name.startsWith("renewed:")) {
      const id = name.slice("renewed:".length)
      const d = devices.find((x) => x.id === id)
      const runner = d ? runnerOf(devices, d) : null
      return (
        <span className="v2-set-row-acts">
          <LiveMark label={t("settings.computers.renewed")} />
          {d && !d.thisOne && (
            <button type="button" className="btn is-quiet is-small" onClick={() => askForgetDevice(d, runner)}>
              {t("settings.computers.forget")}
            </button>
          )}
        </span>
      )
    }
    if (name.startsWith("forget-agents:") && forgetting && forgetting.row.id === name.slice("forget-agents:".length)) {
      return (
        <InlineForgetAgents
          device={forgetting.row}
          agents={forgetting.agents}
          onCancel={() => setForgetting(null)}
          onForget={(keep) => {
            const target = forgetting
            setForgetting(null)
            startForgetDevice(target.row, target.runner, keep ? target.agents : undefined)
          }}
        />
      )
    }
    if (name.startsWith("hold-computer:")) {
      const h = heldById.get(settingsHoldId("forget-computer", name.slice("hold-computer:".length)))
      return h ? <SettingsHeld held={h} /> : null
    }
    if (name.startsWith("forget-phone:")) {
      const phone = computers.find((c) => c.id === name.slice("forget-phone:".length))
      return phone ? (
        <InlineForget
          title={t("settings.computers.forget.title", { device: phone.label })}
          sub={phoneWarning(phone)}
          onCancel={() => setAskingPhone(null)}
          onForget={() => {
            setAskingPhone(null)
            startForgetComputer(phone)
          }}
        />
      ) : null
    }
    const computer = name.startsWith("their:") ? computers.find((c) => c.id === name.slice("their:".length)) : undefined
    return computer ? <TheirSettings computer={computer} /> : undefined
  }

  return (
    <>
      <Sheet md={md} seal={a.seal} field={fields} />
      {over.dialogs}
    </>
  )
}
