import "~/i18n/en/settings"

import type { TextFont } from "@kiwi/app/theme.ts"
import { personFingerprint } from "@kiwi/core/fingerprint.ts"
import { KEYS_UNSEALED } from "@kiwi/secrets/keys-at-rest.ts"
import { bridge, type KiwiBridge } from "@kiwi/secrets/secrets.ts"
import { Suspense, useEffect, useState, type ReactNode } from "react"

import { LANG_NAMES, LANGS, setLanguage, t, useLanguage, type LangPref } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { setDebugOptions, useDebugOptions } from "~/kit/debug"
import { Details, failedToast, failure, type Failure } from "~/kit/failed"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"
import { copyText } from "~/kit/toasts"
import type { Account, Prefs, Theme, UpdateCheck } from "~/model"
import { useApp } from "~/nav"
import { Confirm, InlineEdit } from "~/settings/controls"
import { acts, choices, code, esc, field, fine, join, link, main, note, row, say, Sheet, toggle, words, type Acts } from "~/settings/sheet"
import { Themes } from "~/settings/themes"
import { useLook } from "~/kit/look"
import { uiVersion } from "~/settings/ui-version"
import { updateFound } from "~/settings/update-check"
import { UsageBar } from "~/usage/meter"
import { askWhatsNew, setFeature, useOn } from "~/whatsnew/features"
import { NOTES } from "~/whatsnew/list"
import { TypesafeKeyField } from "~/whatsnew/typesafe-key"
import { useUsage, type SeenUsage } from "~/usage/store"
import { canUpgrade, levelOf, planHint, planName, resetsIn, seemsUnlimited, upgradeLabel, usageHint, usedOf } from "~/usage/words"
import { setV2Look, v2LookOn, v2Offered } from "~/v2/flag"
import { hold, undoHeld } from "~/v2/held"
import { FontPicker, HoldInline, SizeSlider } from "~/v2/settings-controls"
import { recordUndo, settingsHoldId, useSettingsHeld } from "~/v2/settings-state"

function hostOf(url: string): string {
  try {
    return new URL(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`).host || url
  } catch {
    // Not a URL yet: the relay refuses it with its own words after the confirm.
    return url
  }
}

function useFingerprint(pk: string | undefined): string | null {
  const [shown, setShown] = useState<{ pk: string; key: string } | null>(null)
  useEffect(() => {
    if (!pk) return
    let live = true
    void personFingerprint(pk).then((key) => live && setShown({ pk, key }))
    return () => {
      live = false
    }
  }, [pk])
  return pk && shown?.pk === pk ? shown.key : null
}

function usageRows(usage: SeenUsage | null): string[] {
  if (!usage) return []
  const plan = [
    esc(planName(usage)),
    canUpgrade(usage) && usage.upgradeUrl ? main(link(upgradeLabel(usage), usage.upgradeUrl)) : "",
    usage.plan === "paid" && usage.billingUrl ? link(t("settings.sections.manage"), usage.billingUrl) : "",
  ]
  return [
    row({ label: t("settings.sections.plan"), hint: esc(planHint(usage)), line: plan.filter(Boolean).join(" ") }),
    usage.limit !== null && !seemsUnlimited(usage) ? row({ label: t("usage.today"), hint: esc(usageHint(usage, resetsIn(usage.resetsAt, usage.checkedAt))), nested: [field("usage")] }) : "",
    usage.people
      ? row({
          label: t("settings.sections.people"),
          hint: say("settings.sections.people.hint"),
          line: code(t("settings.sections.people.count", { total: usage.people.total, today: usage.people.today })),
        })
      : "",
  ]
}

function accountPage(
  account: Account,
  usage: SeenUsage | null,
  loginKey: string | null,
  unlinking: boolean,
  a: Acts,
  hooks: { unlink: () => void; signOut: () => void; linkGithub: () => void }
): string {
  const github = account.github
  const ghCode = !github ? account.githubCode : undefined
  const key = account.key
  const rows = [
    row({ label: t("settings.sections.name"), tip: t("settings.sections.name.tip"), line: esc(account.name) }),
    row({
      label: "GitHub",
      hint: account.githubSignIn ? say("settings.sections.github.sign.in") : github ? "" : say("settings.sections.github.why"),
      line: unlinking
        ? ""
        : github
          ? [esc(`@${github.login}`), account.githubSignIn ? "" : a.act(t("settings.sections.github.unlink"), hooks.unlink)].filter(Boolean).join(" ")
          : main(a.act(t("settings.sections.github.link"), hooks.linkGithub)),
      nested: unlinking ? [field("unlink-hold")] : [],
    }),
    ghCode
      ? row({
          label: t("settings.sections.github.code"),
          hint: say("settings.sections.github.code.hint"),
          line: `${a.chip(ghCode.code, () => void copyText(ghCode.code, t("settings.sections.github.code.copied")), t("settings.sections.github.code.copy"))} ${link(t("settings.sections.github.open"), ghCode.url)}`,
        })
      : "",
    key
      ? row({
          label: t("settings.sections.key"),
          hint: say("settings.sections.key.hint"),
          line: a.chip(key, () => void copyText(key, t("settings.sections.key.copied")), t("settings.sections.key.copy")),
        })
      : "",
    loginKey ? row({ label: t("settings.sections.login.key"), hint: say("settings.sections.login.key.hint"), line: code(loginKey) }) : "",
    ...usageRows(usage),
  ]
  return join([
    `# ${esc(t("settings.settings.account"))}`,
    rows.filter(Boolean).join("\n"),
    account.keysUnsealed ? note(esc(KEYS_UNSEALED)) : "",
    a.act(t("settings.sections.sign.out"), hooks.signOut),
  ])
}

export function AccountPage() {
  const { app } = useApp()
  const [leaving, setLeaving] = useState(false)
  const usage = useUsage(app.actions.myUsage)
  const loginKey = useFingerprint(app.account?.personPk)
  const held = useSettingsHeld()
  const unlinkKey = settingsHoldId("unlink-github")
  const unlinkHeld = held.find((h) => h.id === unlinkKey) ?? null
  const account = app.account
  if (!account) return null
  const { actions } = app
  const a = acts()
  const startUnlink = () => {
    if (!account.github) return
    haptic("generic")
    hold(unlinkKey, t("settings.account.unlinking", { login: account.github.login }), () => {
      haptic("generic")
      actions.unlinkGithub()
    })
  }
  const md = accountPage(account, usage, loginKey, !!unlinkHeld, a, { unlink: startUnlink, signOut: () => setLeaving(true), linkGithub: actions.linkGithub })
  const near = usage ? levelOf(usage) !== "calm" : false
  return (
    <>
      <Sheet
        md={md}
        seal={a.seal}
        field={(name) =>
          name === "usage" && usage ? (
            <span className="set-usage">
              <span className={cx("set-value set-mono", near && "is-near")}>{usedOf(usage)}</span>
              <UsageBar usage={usage} />
            </span>
          ) : name === "unlink-hold" && unlinkHeld ? (
            <HoldInline
              held={unlinkHeld}
              onUndo={() => {
                if (undoHeld(unlinkKey)) haptic("levelChange")
              }}
            />
          ) : undefined
        }
      />
      <Confirm
        open={leaving}
        title={t("settings.sections.sign.out.title")}
        sub={t("settings.sections.sign.out.sub")}
        action={t("settings.sections.sign.out")}
        onClose={() => setLeaving(false)}
        onConfirm={() => {
          setLeaving(false)
          actions.signOut()
        }}
      />
    </>
  )
}

const themes = () =>
  [
    ["system", t("settings.sections.theme.system")],
    ["dark", t("settings.sections.theme.dark")],
    ["light", t("settings.sections.theme.light")],
  ] as const satisfies readonly (readonly [Theme, string])[]

const sizes = () =>
  [
    [-1, t("settings.sections.size.small")],
    [0, t("settings.sections.size.default")],
    [1, t("settings.sections.size.large")],
    [2, t("settings.sections.size.larger")],
    [3, t("settings.sections.size.largest")],
  ] as const satisfies readonly (readonly [number, string])[]

const fonts = () =>
  [
    ["system", t("settings.sections.font.system")],
    ["inter", "Inter"],
    ["lato", "Lato"],
    ["atkinson", "Atkinson"],
  ] as const satisfies readonly (readonly [TextFont, string])[]

const motions = () =>
  [
    ["full", t("settings.sections.motion.full")],
    ["reduced", t("settings.sections.motion.reduced")],
  ] as const

const transparencies = () =>
  [
    ["full", t("settings.sections.transparency.full")],
    ["reduced", t("settings.sections.transparency.reduced")],
  ] as const

function LanguageSelect() {
  const { pref } = useLanguage()
  return (
    <span className="set-select">
      <select
        className="input"
        aria-label={t("settings.language")}
        value={pref}
        onChange={(e) => {
          const prev = pref
          const next = e.target.value as LangPref
          if (next === prev) return
          haptic("alignment")
          setLanguage(next)
          const label = next === "system" ? t("settings.language.system") : LANG_NAMES[next]
          recordUndo(t("settings.undo.changed", { label: t("settings.language"), value: label }), () => setLanguage(prev))
        }}
      >
        <option value="system">{t("settings.language.system")}</option>
        {LANGS.map((lang) => (
          <option key={lang} value={lang} lang={lang}>
            {LANG_NAMES[lang]}
          </option>
        ))}
      </select>
      <Icon name="down" size={14} />
    </span>
  )
}

export function AppearancePage() {
  const { app } = useApp()
  const { prefs, actions } = app
  const set = (p: Partial<Prefs>) => actions.setPrefs(p)
  const a = acts()
  const themed = useLook() !== "logos"
  const themeOpts = themes()
  const sizeOpts = sizes()
  const fontOpts = fonts()
  const motionOpts = motions()
  const transOpts = transparencies()

  const pickWithUndo = <T,>(label: string, valueLabel: string, apply: (v: T) => void, prev: T, next: T) => {
    if (prev === next) return
    haptic("alignment")
    apply(next)
    recordUndo(t("settings.undo.changed", { label, value: valueLabel }), () => apply(prev))
  }

  const labelOf = <T,>(opts: readonly (readonly [T, string])[], v: T): string => opts.find(([x]) => x === v)?.[1] ?? String(v)

  const md = join([
    `# ${esc(t("settings.settings.appearance"))}`,
    say("settings.sections.appearance.lede"),
    [
      row({
        label: t("settings.sections.mode"),
        nested: [choices(a, themeOpts, prefs.theme, (theme) => pickWithUndo(t("settings.sections.mode"), labelOf(themeOpts, theme), (v) => set({ theme: v }), prefs.theme, theme))],
      }),
      row({ label: t("settings.sections.text.size"), nested: [field("text-size")] }),
      row({ label: t("settings.sections.font"), nested: [field("font")] }),
      row({
        label: t("settings.sections.motion"),
        nested: [
          choices(a, motionOpts, prefs.reduceMotion ? "reduced" : "full", (m) =>
            pickWithUndo(t("settings.sections.motion"), labelOf(motionOpts, m), (v) => set({ reduceMotion: v === "reduced" }), prefs.reduceMotion ? "reduced" : "full", m)
          ),
        ],
      }),
      row({
        label: t("settings.sections.transparency"),
        nested: [
          choices(a, transOpts, prefs.reduceTransparency ? "reduced" : "full", (m) =>
            pickWithUndo(t("settings.sections.transparency"), labelOf(transOpts, m), (v) => set({ reduceTransparency: v === "reduced" }), prefs.reduceTransparency ? "reduced" : "full", m)
          ),
        ],
      }),
      row({ label: t("settings.language"), nested: [field("language")] }),
    ].join("\n"),
    themed ? field("themes") : "",
  ])

  const fields = (name: string): ReactNode | undefined => {
    if (name === "text-size")
      return (
        <SizeSlider
          value={prefs.textSize}
          stops={sizeOpts.map(([value, label]) => ({ value, label }))}
          onChange={(textSize) => set({ textSize })}
          onCommit={(from, to) => recordUndo(t("settings.undo.changed", { label: t("settings.sections.text.size"), value: labelOf(sizeOpts, to) }), () => set({ textSize: from }))}
        />
      )
    if (name === "font")
      return (
        <FontPicker
          value={prefs.font}
          options={fontOpts}
          onChange={(font) => {
            const prev = prefs.font
            set({ font })
            recordUndo(t("settings.undo.changed", { label: t("settings.sections.font"), value: labelOf(fontOpts, font) }), () => set({ font: prev }))
          }}
        />
      )
    if (name === "language") return <LanguageSelect />
    if (name === "themes")
      return (
        <Suspense fallback={null}>
          <Themes />
        </Suspense>
      )
    return undefined
  }

  return <Sheet md={md} seal={a.seal} field={fields} />
}

function versionRow(account: Account, a: Acts, check: { busy: boolean; result: UpdateCheck | null; run: () => void; install: () => void }, ui: string): string {
  const update = account.update
  const withUi = (line?: string): string => [line, ui].filter(Boolean).join(" ")
  const on = { version: account.version }
  if (update?.ready)
    return row({
      mark: "new",
      label: t("settings.sections.update.ready", { version: update.version }),
      hint: say("settings.sections.update.ready.hint", {}, on),
      line: withUi(main(a.act(t("settings.sections.update.restart"), check.install))),
    })
  if (update?.state === "available")
    return row({
      mark: "new",
      label: t("settings.sections.update.out", { version: update.version }),
      hint: update.stuck ? say("settings.sections.update.stuck") : update.blocked ? say("settings.sections.update.blocked") : say("settings.sections.update.on", {}, on),
      line: withUi(main(a.act(update.blocked ? t("settings.sections.update.get") : t("settings.sections.update.download"), check.install))),
    })
  if (update)
    return row({
      mark: "doing",
      label: t("settings.sections.update.downloading", { version: update.version }),
      tag: update.progress ? `${Math.round(update.progress * 100)}%` : "…",
      hint: say("settings.sections.update.keep.working"),
      line: withUi(),
    })
  if (!account.desktop) return row({ mark: "fine", label: t("settings.sections.up.to.date"), hint: code(account.version), line: withUi() })
  const found = check.result ? esc(updateFound(check.result)) : ""
  return row({
    mark: "fine",
    label: t("settings.sections.up.to.date"),
    hint: check.busy ? say("settings.sections.checking") : check.result?.state === "failed" ? words(found, { tone: "alert" }) : found || code(account.version),
    line: withUi(
      a.act(t("settings.sections.check.now"), () => {
        if (!check.busy) check.run()
      })
    ),
  })
}

const firstLine = (body: string): string => body.split(/(?<=[.!?])\s/)[0] ?? body

function featureRows(a: Acts, on: readonly string[]): string[] {
  if (!NOTES.length) return []
  return [
    `## ${esc(t("settings.sections.features"))}`,
    ...NOTES.filter((n) => n.toggle).flatMap((n) => [
      toggle(
        on.includes(n.id),
        a.act(n.title, () => {
          const was = on.includes(n.id)
          haptic("alignment")
          setFeature(n.id, !was)
          recordUndo(n.title, () => setFeature(n.id, was))
        }),
        esc(firstLine(n.body))
      ),
      on.includes(n.id) && n.needs ? field(`needs-${n.needs}`) : "",
    ]),
    a.act(t("settings.sections.features.open"), askWhatsNew),
  ]
}

type Track = "stable" | "rc"

type Tracks = Pick<KiwiBridge, "updateTrack" | "setUpdateTrack">

function tracks(b: Partial<KiwiBridge> | null = bridge()): Tracks | null {
  return b && typeof b.updateTrack === "function" && typeof b.setUpdateTrack === "function" ? (b as Tracks) : null
}

function aboutPage(
  account: Account,
  a: Acts,
  debug: boolean,
  relayFailed: Failure | null,
  check: Parameters<typeof versionRow>[2],
  on: readonly string[],
  track: { now: Track | null; ask: (to: Track) => void }
): string {
  const version = uiVersion()
  const relay = account.desktop
    ? row({
        label: t("settings.sections.relay"),
        hint: relayFailed ? words(esc(relayFailed.said), { tone: "alert" }) : say("settings.sections.relay.hint"),
        nested: [field("relay"), relayFailed?.raw ? field("relay-failed") : ""],
      })
    : row({ label: t("settings.sections.relay"), line: account.relay ? code(account.relay) : esc(t("settings.sections.relay.none")) })
  return join([
    `# ${esc(t("settings.settings.about"))}`,
    say("settings.sections.about.lede"),
    [
      versionRow(
        account,
        a,
        check,
        a.chip(version, () => void copyText(version, t("settings.sections.interface.copied")), t("settings.sections.interface.copy"))
      ),
      relay,
    ].join("\n"),
    track.now
      ? toggle(
          track.now === "rc",
          a.act(t("settings.sections.candidates"), () => track.ask(track.now === "rc" ? "stable" : "rc")),
          say("settings.sections.candidates.hint"),
          "*"
        )
      : "",
    v2Offered()
      ? toggle(
          v2LookOn(),
          a.act(t("settings.sections.look"), () => setV2Look(!v2LookOn())),
          say("settings.sections.look.hint"),
          "*"
        )
      : "",
    toggle(
      debug,
      a.act(t("settings.sections.debug"), () => {
        const was = debug
        haptic("alignment")
        setDebugOptions(!was)
        recordUndo(t("settings.sections.debug"), () => setDebugOptions(was))
      }),
      say("settings.sections.debug.hint"),
      "*"
    ),
    ...featureRows(a, on),
    fine(say("settings.sections.licenses")),
  ])
}

export function AboutPage() {
  const { app } = useApp()
  const debug = useDebugOptions()
  const on = useOn()
  const [result, setResult] = useState<UpdateCheck | null>(null)
  const [busy, setBusy] = useState(false)
  const [relayFailed, setRelayFailed] = useState<Failure | null>(null)
  const [moving, setMoving] = useState<string | null>(null)
  const [switcher] = useState(tracks)
  const [track, setTrack] = useState<Track | null>(null)
  const [switching, setSwitching] = useState<Track | null>(null)
  useEffect(() => {
    if (!switcher) return
    let live = true
    switcher.updateTrack().then(
      (now) => live && setTrack(now),
      () => {
        // An app without update tracks (older, or a browser) shows no switch.
      }
    )
    return () => {
      live = false
    }
  }, [switcher])
  const account = app.account
  if (!account) return null
  const { actions } = app
  const relay = account.relay ?? ""
  const run = () => {
    setBusy(true)
    void actions
      .checkUpdate()
      .then(setResult, (err: unknown) => failedToast(t("settings.sections.check.failed"), err))
      .finally(() => setBusy(false))
  }
  const a = acts()
  const md = aboutPage(account, a, debug, relayFailed, { busy, result, run, install: actions.installUpdate }, on, { now: track, ask: setSwitching })
  return (
    <>
      <Sheet
        md={md}
        seal={a.seal}
        field={(name) =>
          name === "needs-typesafe-key" ? (
            <TypesafeKeyField />
          ) : name === "relay" ? (
            <InlineEdit value={relay} label={t("settings.sections.relay")} verb={t("settings.sections.relay.change")} onSave={(url) => (url.trim() === relay ? undefined : setMoving(url))} />
          ) : name === "relay-failed" && relayFailed?.raw ? (
            <Details raw={relayFailed.raw} />
          ) : undefined
        }
      />
      <Confirm
        open={switching !== null}
        title={t(switching === "rc" ? "settings.sections.candidates.on.ask" : "settings.sections.candidates.off.ask")}
        sub={t(switching === "rc" ? "settings.sections.candidates.on.sub" : "settings.sections.candidates.off.sub")}
        action={t(switching === "rc" ? "settings.sections.candidates.on.yes" : "settings.sections.candidates.off.yes")}
        onClose={() => setSwitching(null)}
        onConfirm={() => {
          const to = switching
          setSwitching(null)
          if (to && switcher) void switcher.setUpdateTrack(to).then(setTrack, (err: unknown) => failedToast(t("settings.sections.candidates.failed"), err))
        }}
      />
      <Confirm
        open={moving !== null}
        title={t("settings.sections.relay.change.ask", { relay: hostOf(moving ?? "") })}
        sub={t("settings.sections.relay.change.sub")}
        action={t("settings.sections.relay.change.yes")}
        onClose={() => setMoving(null)}
        onConfirm={() => {
          const url = moving
          setMoving(null)
          setRelayFailed(null)
          if (url) void actions.setRelay(url).catch((err: unknown) => setRelayFailed(failure(t("settings.sections.relay.failed"), err)))
        }}
      />
    </>
  )
}
