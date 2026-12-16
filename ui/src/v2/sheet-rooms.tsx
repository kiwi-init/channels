import "~/i18n/en/shell-later"

import BellGlyph from "@phosphor-icons/core/light/bell-light.svg"
import BellSlashGlyph from "@phosphor-icons/core/light/bell-slash-light.svg"
import { useId, useState } from "react"

import { roomProblem } from "@kiwi/app/rooms.ts"
import { t } from "~/i18n/i18n"
import { Avatar, cx } from "~/kit/bits"
import { failedToast } from "~/kit/failed"
import { haptic } from "~/kit/haptic"
import { HeldStrip, useHeld } from "~/kit/held"
import { GlyphIcon, Icon } from "~/kit/icons"
import { useAppCan } from "~/live/app-can"
import { roomProblemWords } from "~/live/room-problem"
import { Edit } from "~/modals/channel-fields"
import { roomSelection } from "~/modals/room-selection"
import type { Channel, Person, Room } from "~/model"
import { useApp } from "~/nav"
import { nickname, roomPeople, shown } from "~/names"

import { radioKeys } from "./radio-keys"

const SCOPES: readonly boolean[] = [false, true]

export const roomName = (typed: string): string => typed.trim().replace(/^#/, "").trim().toLowerCase().replace(/\s+/g, "-")

export function membersAfter(now: readonly string[], flips: ReadonlyMap<string, boolean>): string[] {
  const set = new Set(now)
  for (const [name, on] of flips) {
    if (on) set.add(name)
    else set.delete(name)
  }
  return [...set]
}

type Change = { room: string; flips: ReadonlyMap<string, boolean> }

function Faces({ channel, people, inside, onFlip }: { channel: Channel; people: readonly Person[]; inside: ReadonlySet<string>; onFlip: (name: string) => void }) {
  return (
    <div className="v2-room-faces" role="group" aria-label={t("modals.channel.settings.room.change.members")}>
      {people.map((p) => {
        const on = inside.has(p.name)
        return (
          <button key={p.name} type="button" className={cx("v2-room-face", on && "is-in")} aria-pressed={on} title={shown(p)} aria-label={nickname(channel, p.name)} onClick={() => onFlip(p.name)}>
            <Avatar person={p} size="sm" />
          </button>
        )
      })}
    </div>
  )
}

function RoomRow({
  channel,
  room,
  people,
  sets,
  canChange,
  held,
  onFlip,
  onUndo,
}: {
  channel: Channel
  room: Room
  people: readonly Person[]
  sets: boolean
  canChange: boolean
  held: { flips: ReadonlyMap<string, boolean>; at: number } | null
  onFlip: (name: string) => void
  onUndo: () => void
}) {
  const { app } = useApp()
  const [naming, setNaming] = useState(false)
  const nameId = useId()
  const now = roomSelection(channel, room.members ?? [])
  const inside = new Set(held ? membersAfter(now, held.flips) : now)
  const who = room.members
    ? [t("modals.channel.settings.room.you"), ...[...inside].map((m) => nickname(channel, m))].join(t("modals.channel.settings.room.list.sep"))
    : t("modals.channel.settings.room.everyone")
  const out = held ? [...held.flips].filter(([, on]) => !on).map(([n]) => nickname(channel, n)) : []
  const gone = held ? [...held.flips].filter(([, on]) => on).map(([n]) => nickname(channel, n)) : []
  return (
    <li className="v2-room">
      <span className="v2-room-mark" aria-hidden="true">
        {room.members ? <Icon name="people" size={14} /> : <span className="csheet-hash">#</span>}
      </span>
      <span className="v2-room-text">
        {naming ? (
          <Edit
            value={room.name}
            label={t("modals.channel.settings.room.name", { room: room.name })}
            onSave={(next) => app.actions.renameRoom(channel.code, room.id, next)}
            onDone={() => setNaming(false)}
          />
        ) : (
          <>
            <span className="v2-room-name" id={nameId}>
              {room.name}
            </span>
            <span className="v2-room-who">{who}</span>
          </>
        )}
      </span>
      {!naming && room.members && sets && canChange && <Faces channel={channel} people={people} inside={inside} onFlip={onFlip} />}
      {!naming && sets && (
        <button type="button" className="v2-room-act" aria-describedby={nameId} onClick={() => setNaming(true)}>
          {t("modals.channel.settings.rename")}
        </button>
      )}
      {!naming && (
        <button
          type="button"
          className={cx("v2-room-bell", room.muted && "is-muted")}
          aria-pressed={!!room.muted}
          aria-label={t(room.muted ? "modals.channel.settings.room.unmute" : "modals.channel.settings.room.mute", { room: room.name })}
          title={t(room.muted ? "modals.channel.settings.room.unmute" : "modals.channel.settings.room.mute", { room: room.name })}
          onClick={() => {
            haptic("alignment")
            app.actions.setMute(channel.code, room.id, !room.muted)
          }}
        >
          <GlyphIcon glyph={room.muted ? BellSlashGlyph : BellGlyph} size={15} />
        </button>
      )}
      {held && (
        <div className="v2-room-held">
          <HeldStrip
            text={[gone.length ? t("v2.room.in", { names: gone.join(", ") }) : "", out.length ? t("v2.room.out", { names: out.join(", ") }) : ""].filter(Boolean).join(" · ")}
            at={held.at}
            onUndo={onUndo}
            undo={t("v2.decide.undo")}
          />
          {out.length > 0 && <p className="v2-room-note">{t("modals.channel.settings.room.take.out")}</p>}
        </div>
      )}
    </li>
  )
}

function NewRoomRow({ channel }: { channel: Channel }) {
  const { app } = useApp()
  const canPick = useAppCan("makeRoom")
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState("")
  const [only, setOnly] = useState(false)
  const [busy, setBusy] = useState(false)
  const [back, setBack] = useState(false)
  const name = roomName(typed)
  const problem = name ? roomProblem(channel.rooms, name) : null
  if (!open)
    return (
      <li>
        <button type="button" className="v2-room-new" autoFocus={back} onClick={() => setOpen(true)}>
          <Icon name="plus" size={13} />
          {t("modals.channel.settings.new.room")}
        </button>
      </li>
    )
  const close = (byKey = false) => {
    setBack(byKey)
    setOpen(false)
    setTyped("")
    setOnly(false)
  }
  return (
    <li className="v2-room is-new">
      <form
        className="v2-room-form"
        onKeyDown={(e) => {
          if (e.key !== "Escape") return
          e.preventDefault()
          e.stopPropagation()
          close(true)
        }}
        onSubmit={(e) => {
          e.preventDefault()
          if (!name || problem || busy) return
          setBusy(true)
          void app.actions
            .addRoom(channel.code, name, only && canPick ? [] : undefined)
            .then(() => {
              haptic("generic")
              close()
            })
            .catch((err: unknown) => failedToast(t("shell.new.room.failed"), err))
            .finally(() => setBusy(false))
        }}
      >
        <span className="v2-room-mark" aria-hidden="true">
          #
        </span>
        <input
          autoFocus
          className="input is-mono v2-room-input"
          autoComplete="off"
          spellCheck={false}
          maxLength={40}
          placeholder={t("shell.new.room.placeholder")}
          aria-label={t("shell.new.room.name")}
          aria-invalid={problem ? true : undefined}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
        {canPick && (
          <span
            className="v2-room-scope"
            role="radiogroup"
            aria-label={t("shell.new.room.who")}
            onKeyDown={radioKeys(SCOPES, only, (v) => {
              haptic("alignment")
              setOnly(v)
            })}
          >
            {SCOPES.map((v) => (
              <button
                key={String(v)}
                type="button"
                role="radio"
                aria-checked={only === v}
                tabIndex={only === v ? 0 : -1}
                className={cx("v2-room-scope-opt", only === v && "is-on")}
                onClick={() => {
                  haptic("alignment")
                  setOnly(v)
                }}
              >
                {t(v ? "shell.new.room.members.only" : "shell.new.room.everyone")}
              </button>
            ))}
          </span>
        )}
        <button type="submit" className="btn is-small" disabled={!name || !!problem || busy}>
          {t("shell.new.room.create")}
        </button>
      </form>
      {problem && <p className="v2-room-note is-bad">{roomProblemWords(problem)}</p>}
    </li>
  )
}

export function SheetRooms({ channel }: { channel: Channel }) {
  const { app } = useApp()
  const canChange = useAppCan("changeRoom")
  const sets = channel.youOwn || !!channel.youTrusted
  const rooms = channel.rooms.filter((r) => r.name.trim())
  const people = roomPeople(channel)
  const held = useHeld<Change>(`rooms:${channel.code}`, (change) => {
    const room = channel.rooms.find((r) => r.id === change.room)
    if (room) void app.actions.setRoomMembers(channel.code, room.id, membersAfter(roomSelection(channel, room.members ?? []), change.flips))
  })
  const flip = (room: Room, name: string) => {
    if (held.value && held.value.room !== room.id) held.flush()
    const was = held.value?.room === room.id ? held.value.flips : new Map<string, boolean>()
    const now = roomSelection(channel, room.members ?? [])
    const inside = membersAfter(now, was).includes(name)
    const next = new Map(was)
    if (now.includes(name) === !inside) next.delete(name)
    else next.set(name, !inside)
    if (next.size === 0) return held.undo()
    held.hold({ room: room.id, flips: next }, `#${room.name}`)
  }
  return (
    <ul className="v2-rooms">
      {rooms.map((room) => (
        <RoomRow
          key={room.id}
          channel={channel}
          room={room}
          people={people}
          sets={sets}
          canChange={canChange}
          held={held.value?.room === room.id ? { flips: held.value.flips, at: held.at } : null}
          onFlip={(name) => flip(room, name)}
          onUndo={held.undo}
        />
      ))}
      {sets && <NewRoomRow channel={channel} />}
    </ul>
  )
}
