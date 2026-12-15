import "~/i18n/en/modals"
import "~/i18n/en/settings"
import "~/styles/settings.css"

import { useEffect, useRef, useState } from "react"

import type { Key } from "~/i18n/en"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { Icon, type IconName } from "~/kit/icons"
import { isMemoryKey } from "@kiwi/core/memory.ts"
import { QUIET_MINUTES } from "@kiwi/core/protocol.ts"
import { AREA_FACT, ROLE_FACT, ROUTE_FACT } from "@kiwi/core/roles.ts"
import { RAN_FACT, SCHEDULE_FACT } from "@kiwi/core/schedules.ts"
import { End, Facts, General, GitHub, Tasks } from "~/modals/channel-settings"
import type { Channel } from "~/model"
import { type ChannelTab, useApp } from "~/nav"
import { QuietSlider } from "~/v2/quiet-slider"
import { MemoryPage } from "~/v2/memory"
import { Overview } from "~/v2/overview"
import { RoutingPage } from "~/v2/routing"
import { SheetRooms } from "~/v2/sheet-rooms"
import { useTrap } from "~/v2/trap"

import { SchedulesPage } from "~/v2/schedules"

const hiddenNote = (key: string): boolean => isMemoryKey(key) || [ROLE_FACT, ROUTE_FACT, AREA_FACT, SCHEDULE_FACT, RAN_FACT].some((prefix) => key.startsWith(prefix))

const SECTIONS: readonly (readonly [ChannelTab, Key, IconName])[] = [
  ["overview", "v2.ov.title", "home"],
  ["general", "modals.channel.settings.tab.general", "gear"],
  ["routing", "v2.route.title", "route"],
  ["memory", "v2.memory.title", "spec"],
  ["schedules", "v2.sched.title", "play"],
  ["rooms", "modals.channel.settings.tab.rooms", "thread"],
  ["tasks", "modals.channel.settings.tab.tasks", "check"],
  ["github", "modals.channel.settings.tab.github", "github"],
  ["notes", "modals.channel.settings.tab.notes", "edit"],
]

export function ChannelSheet({ channel, tab, end, onClose }: { channel: Channel; tab?: ChannelTab | undefined; end?: true | undefined; onClose: () => void }) {
  const { app, go, toast } = useApp()
  const own = channel.youOwn
  const [ending, setEnding] = useState(!!end)
  const sections = SECTIONS.filter(([id]) => id !== "notes" || (channel.facts ?? []).some((f) => !hiddenNote(f.key)))
  const [picked, setPicked] = useState<ChannelTab>(tab ?? "overview")
  const section = sections.some(([id]) => id === picked) ? picked : "overview"
  const box = useRef<HTMLDivElement>(null)
  useTrap(box)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("dialog[open]")) return
      onClose()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])
  return (
    <div className="v2-scrim is-center" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={cx("v2-sheet", section === "routing" && "is-wide")} ref={box} role="dialog" aria-modal="true" aria-label={t("modals.channel.settings.label")}>
        <nav className="v2-sheet-side" aria-label={t("modals.channel.settings.sections")}>
          <h1 className="v2-sheet-title">{channel.title}</h1>
          <ul>
            {sections.map(([id, label, icon]) => {
              const on = section === id
              return (
                <li key={id}>
                  <button type="button" className={cx("v2-sheet-row", on && "is-on")} aria-current={on ? "page" : undefined} onClick={() => setPicked(id)}>
                    <span className="v2-sheet-tile">
                      <Icon name={icon} size={14} />
                    </span>
                    <span>{t(label)}</span>
                  </button>
                </li>
              )
            })}
          </ul>
          {own && (
            <button type="button" className="v2-sheet-row v2-sheet-foot" onClick={() => go({ to: "modal", modal: { kind: "invite" } })}>
              <span className="v2-sheet-tile">
                <Icon name="people" size={14} />
              </span>
              <span>{t("v2.invite.people")}</span>
            </button>
          )}
        </nav>
        <div className="v2-sheet-detail">
          <div className="v2-sheet-scroll">
            <button type="button" className="v2-glyph-btn v2-sheet-close" aria-label={t("settings.settings.back")} title={t("settings.settings.back")} onClick={onClose}>
              <Icon name="close" size={15} />
            </button>
            <div className="v2-sheet-body set-body" key={section}>
              <header className="set-head">
                <h2 className="set-title">{t(sections.find(([id]) => id === section)![1])}</h2>
                {section === "routing" && <p className="set-lede">{t("v2.route.note")}</p>}
                {section === "memory" && <p className="set-lede">{t("v2.memory.note")}</p>}
                {section === "schedules" && <p className="set-lede">{t("v2.sched.note")}</p>}
              </header>
              {section === "overview" ? (
                <Overview channel={channel} onOpen={setPicked} />
              ) : section === "general" ? (
                <General channel={channel} onEnd={() => setEnding(true)} />
              ) : section === "routing" ? (
                <RoutingPage channel={channel} />
              ) : section === "memory" ? (
                <MemoryPage channel={channel} />
              ) : section === "schedules" ? (
                <SchedulesPage channel={channel} />
              ) : section === "rooms" ? (
                <SheetRooms channel={channel} />
              ) : section === "tasks" ? (
                <Tasks
                  channel={channel}
                  quiet={
                    <QuietSlider
                      code={channel.code}
                      minutes={channel.quietMinutes ?? QUIET_MINUTES}
                      can={own || !!channel.youTrusted}
                      onSet={(minutes) => app.actions.setQuiet(channel.code, String(minutes))}
                    />
                  }
                />
              ) : section === "github" ? (
                <GitHub channel={channel} undo />
              ) : (
                <Facts channel={{ ...channel, facts: (channel.facts ?? []).filter((f) => !hiddenNote(f.key)) }} undo />
              )}
            </div>
          </div>
        </div>
      </div>
      <End
        channel={channel}
        open={ending}
        onClose={() => setEnding(false)}
        onDone={() => {
          setEnding(false)
          if (own) app.actions.closeChannel(channel.code)
          else app.actions.leaveChannel(channel.code)
          const next = app.channels.find((c) => c.code !== channel.code && c.state === "member")
          if (next) go({ to: "channel", code: next.code })
          else go({ to: "home" })
          toast(own ? t("modals.channel.settings.deleted", { title: channel.title }) : t("modals.channel.settings.left", { title: channel.title }))
        }}
      />
    </div>
  )
}
