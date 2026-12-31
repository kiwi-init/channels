import "~/i18n/en/v2"
import "~/i18n/en/modals"
import "~/i18n/en/settings"
import "~/styles/settings.css"

import { useRef, useState } from "react"

import type { Key } from "~/i18n/en"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { useSayHeld } from "~/kit/held"
import { Icon, type IconName } from "~/kit/icons"
import { QUIET_MINUTES } from "@kiwi/core/protocol.ts"
import { End, General, GitHub, Tasks } from "~/modals/channel-settings"
import type { Channel } from "~/model"
import { type ChannelTab, useApp } from "~/nav"
import { QuietSlider } from "~/v2/quiet-slider"
import { useUnsavedSections } from "~/v2/unsaved-sections"
import { MemoryPage } from "~/v2/memory"
import { Overview } from "~/v2/overview"
import { useRoomsUnsaved } from "~/v2/room-drafts"
import { RoomsPage } from "~/v2/rooms"
import { RoutingPage } from "~/v2/routing"
import { scrimDismiss, useEscape } from "~/v2/dismiss"
import { useTrap } from "~/v2/trap"
import { awayFrom, isChannelHold, repoHold } from "~/v2/channel-holds"
import { useHeld } from "~/v2/held"
import { UndoBar } from "~/v2/undo-bar"

import { SchedulesPage } from "~/v2/schedules"

const SECTIONS: readonly (readonly [ChannelTab, Key, IconName])[] = [
  ["overview", "v2.ov.title", "home"],
  ["general", "modals.channel.settings.tab.general", "gear"],
  ["rooms", "modals.channel.settings.tab.rooms", "thread"],
  ["routing", "v2.route.title", "route"],
  ["memory", "v2.memory.title", "spec"],
  ["schedules", "v2.sched.title", "play"],
  ["tasks", "modals.channel.settings.tab.tasks", "check"],
  ["github", "modals.channel.settings.tab.github", "github"],
]

const typedIn = (el: EventTarget | null): boolean =>
  el instanceof HTMLTextAreaElement ||
  (el instanceof HTMLInputElement && !["checkbox", "radio", "range", "file", "color", "button", "submit", "search"].includes(el.type)) ||
  (el instanceof HTMLElement && el.isContentEditable)

export function ChannelSheet({ channel, tab, end, onClose }: { channel: Channel; tab?: ChannelTab | undefined; end?: true | undefined; onClose: () => void }) {
  const { app, go, toast } = useApp()
  const own = channel.youOwn
  const [ending, setEnding] = useState(!!end)
  const [picked, setPicked] = useState<ChannelTab>(tab === "notes" ? "memory" : (tab ?? "overview"))
  const section = SECTIONS.some(([id]) => id === picked) ? picked : "overview"
  const away = useHeld().filter((h) => awayFrom(channel.code, section, h.id))
  useSayHeld((id) => isChannelHold(channel.code, id), channel.title)
  const box = useRef<HTMLDivElement>(null)
  const typed = useRef(false)
  const kept = useUnsavedSections(channel)
  const roomsKept = useRoomsUnsaved(channel)
  const pickSection = (next: ChannelTab) => {
    if (next === section) return
    typed.current = false
    setPicked(next)
  }
  useTrap(box)
  useEscape(true, onClose, { modal: true })
  return (
    <div className="v2-scrim is-center" onPointerDown={(e) => scrimDismiss(e, onClose, !typed.current)}>
      <div
        className={cx("v2-sheet", section === "routing" && "is-wide")}
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-label={t("modals.channel.settings.label")}
        onInput={(e) => {
          if (typedIn(e.target)) typed.current = true
        }}
      >
        <nav className="v2-sheet-side" aria-label={t("modals.channel.settings.sections")}>
          <h1 className="v2-sheet-title">{channel.title}</h1>
          <ul>
            {SECTIONS.map(([id, label, icon]) => {
              const on = section === id
              return (
                <li key={id}>
                  <button type="button" className={cx("v2-sheet-row", on && "is-on")} aria-current={on ? "page" : undefined} onClick={() => pickSection(id)}>
                    <span className="v2-sheet-tile">
                      <Icon name={icon} size={14} />
                    </span>
                    <span>{t(label)}</span>
                    {(kept.has(id) || (id === "rooms" && roomsKept)) && (
                      <span className="v2-sheet-kept" role="img" aria-label={t("v2.kept.unsaved")} title={t("v2.kept.unsaved")}>
                        <Icon name="edit" size={12} />
                      </span>
                    )}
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
              <div className="set-head">
                <h2 className="set-title">{t(SECTIONS.find(([id]) => id === section)![1])}</h2>
                {section === "rooms" && <p className="set-lede">{t("modals.channel.settings.rooms.hint")}</p>}
                {section === "memory" && <p className="set-lede">{t("v2.memory.note")}</p>}
                {section === "schedules" && <p className="set-lede">{t("v2.sched.note")}</p>}
              </div>
              {section === "overview" ? (
                <Overview channel={channel} onOpen={pickSection} />
              ) : section === "general" ? (
                <General channel={channel} onEnd={() => setEnding(true)} />
              ) : section === "rooms" ? (
                <RoomsPage channel={channel} />
              ) : section === "routing" ? (
                <RoutingPage channel={channel} />
              ) : section === "memory" ? (
                <MemoryPage channel={channel} />
              ) : section === "schedules" ? (
                <SchedulesPage channel={channel} />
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
              ) : (
                <GitHub channel={channel} undo />
              )}
            </div>
          </div>
          <UndoBar held={away} tone={(h) => (h.id === repoHold(channel.code) ? "alert" : "live")} />
        </div>
      </div>
      <End
        channel={channel}
        open={ending}
        onClose={() => setEnding(false)}
        aside
        onEnded={(how) => {
          setEnding(false)
          const next = app.channels.find((c) => c.code !== channel.code && c.state === "member")
          if (next) go({ to: "channel", code: next.code })
          else go({ to: "home" })
          toast(t(how === "aside" ? "modals.channel.settings.away.done" : own ? "modals.channel.settings.deleted" : "modals.channel.settings.left", { title: channel.title }))
        }}
      />
    </div>
  )
}
