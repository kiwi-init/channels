import "~/i18n/en/v2"
import "~/i18n/en/modals"
import "~/i18n/en/shell-later"
import "~/styles/new-room.css"
import "~/styles/rooms-page.css"
import BellSlashGlyph from "@phosphor-icons/core/light/bell-slash-light.svg"

import { type KeyboardEvent, useState } from "react"
import { roomProblem } from "@kiwi/app/rooms.ts"

import { composing } from "~/chat/send-keys"
import { t } from "~/i18n/i18n"
import { Avatar, cx } from "~/kit/bits"
import { Failed, failedToast, failure, type Failure } from "~/kit/failed"
import { Track } from "~/kit/glide"
import { GlyphIcon, Icon } from "~/kit/icons"
import { useStillHere } from "~/kit/still-here"
import { useAppCan } from "~/live/app-can"
import { roomProblemWords } from "~/live/room-problem"
import { roomSelection } from "~/modals/room-selection"
import type { Channel, Person, Room } from "~/model"
import { nickname, roleWord, roomPeople, shown } from "~/names"
import { useApp, useOpenToType } from "~/nav"
import { DraftMoved } from "~/v2/draft-moved"
import { drafts, movedOn, saveDraft, typedOver, unsaved, wordsIn } from "~/v2/kept-words"
import { BLANK_ROOM, changeMembers, makeRoom, memberSaves, NEW_ROOM, type NewRoom, newRoomName, newRooms, unsavedNewRoom, unsavedRooms } from "~/v2/room-drafts"
import { LEAD_CHAT } from "~/v2/one-place"
import { roomField } from "~/v2/unsaved-sections"

type Editing = { kind: "new" } | { kind: "name"; id: string } | { kind: "members"; id: string } | { kind: "leave"; id: string }

const escapes = (close: () => void) => (e: KeyboardEvent) => {
  if (e.key !== "Escape" || composing(e)) return
  e.preventDefault()
  e.stopPropagation()
  close()
}

export function RoomsPage({ channel }: { channel: Channel }) {
  const { code } = channel
  const sets = channel.youOwn || !!channel.youTrusted
  const rooms = channel.rooms.filter((r) => r.name.trim())
  const renamed = unsavedRooms(drafts.useIn(code), rooms)
  const half = unsavedNewRoom(newRooms.useIn(code).get(NEW_ROOM))
  const [asked, setEditing] = useState<Editing | null>(() => (half ? { kind: "new" } : renamed[0] ? { kind: "name", id: renamed[0] } : null))
  const editing = sets || asked?.kind === "leave" ? asked : null
  const close = () => setEditing(null)
  return (
    <div className="v2-sched">
      {sets && editing?.kind !== "new" && (
        <button type="button" className="v2-sched-new" onClick={() => setEditing({ kind: "new" })}>
          <Icon name="plus" size={12} />
          <span>{t("modals.channel.settings.new.room")}</span>
        </button>
      )}
      {editing?.kind === "new" && <NewRoomForm channel={channel} onClose={close} />}
      <ul className="v2-sched-list">
        {rooms.map((room) => (
          <li key={room.id}>
            {editing?.kind === "name" && editing.id === room.id ? (
              <NameForm code={code} room={room} rooms={rooms} onClose={close} />
            ) : (
              <RoomCard
                channel={channel}
                room={room}
                sets={sets}
                waiting={renamed.includes(room.id)}
                doing={(editing?.kind === "members" || editing?.kind === "leave") && editing.id === room.id ? editing.kind : null}
                onRename={() => setEditing({ kind: "name", id: room.id })}
                onPick={() => setEditing({ kind: "members", id: room.id })}
                onLeave={() => setEditing({ kind: "leave", id: room.id })}
                onClose={close}
              />
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}

function RoomCard({
  channel,
  room,
  sets,
  waiting,
  doing,
  onRename,
  onPick,
  onLeave,
  onClose,
}: {
  channel: Channel
  room: Room
  sets: boolean
  waiting: boolean
  doing: "members" | "leave" | null
  onRename: () => void
  onPick: () => void
  onLeave: () => void
  onClose: () => void
}) {
  const { app } = useApp()
  const open = useOpenToType()
  const canChange = useAppCan("changeRoom")
  const canLeave = useAppCan("leaveRoom")
  const roots = roomSelection(channel, room.members ?? [])
  const saving = memberSaves.useIn(channel.code).has(room.id)
  const who = room.members
    ? [t("modals.channel.settings.room.you"), ...roots.map((m) => nickname(channel, m))].join(t("modals.channel.settings.room.list.sep"))
    : t("modals.channel.settings.room.everyone")
  return (
    <div className={cx("v2-sched-card", doing && "is-form")}>
      <div className="v2-room-top">
        <span className="v2-room-mark" aria-hidden="true">
          {room.members ? <Icon name="people" size={14} /> : "#"}
        </span>
        <button
          type="button"
          className="v2-room-open"
          title={t("modals.channel.settings.room.open", { room: room.name })}
          aria-label={t("modals.channel.settings.room.open", { room: room.name })}
          onClick={() => open(channel.code, { kind: "room", room: room.id })}
        >
          {room.name}
        </button>
        {room.muted && (
          <span className="v2-room-mark" role="img" aria-label={t("modals.channel.settings.room.muted")} title={t("modals.channel.settings.room.muted")}>
            <GlyphIcon glyph={BellSlashGlyph} size={14} />
          </span>
        )}
      </div>
      {doing === "members" && room.members ? (
        <MembersForm channel={channel} room={room} members={room.members} saving={saving} onClose={onClose} />
      ) : doing === "leave" ? (
        <LeaveAsk code={channel.code} room={room} alone={!roots.length} onClose={onClose} />
      ) : (
        <div className="v2-sched-foot">
          <span>{who}</span>
          {waiting && <span>{t("v2.kept.unsaved")}</span>}
          {saving && <span role="status">{t("modals.channel.settings.saving")}</span>}
          <span className="v2-room-acts">
            {sets && (
              <button type="button" className="v2-rail-act" aria-label={`${t("modals.channel.settings.rename")} #${room.name}`} onClick={onRename}>
                {t("modals.channel.settings.rename")}
              </button>
            )}
            {sets && canChange && room.members && (
              <button type="button" className="v2-rail-act" aria-label={`${t("modals.channel.settings.room.change.members")} #${room.name}`} disabled={saving} onClick={onPick}>
                {t("modals.channel.settings.room.change.members")}
              </button>
            )}
            <button type="button" className="v2-rail-act" onClick={() => app.actions.setMute(channel.code, room.id, !room.muted)}>
              {t(room.muted ? "modals.channel.settings.room.unmute" : "modals.channel.settings.room.mute", { room: room.name })}
            </button>
            {canLeave && room.members && (
              <button type="button" className="v2-rail-act" aria-label={t("modals.channel.settings.room.leave.named", { room: room.name })} disabled={saving} onClick={onLeave}>
                {t("modals.channel.settings.room.leave")}
              </button>
            )}
          </span>
        </div>
      )}
    </div>
  )
}

function NameForm({ code, room, rooms, onClose }: { code: string; room: Room; rooms: readonly Room[]; onClose: () => void }) {
  const { app } = useApp()
  const here = useStillHere()
  const field = roomField(room.id)
  const draft = drafts.useIn(code).get(field)
  const waiting = unsaved(draft, room.name)
  const words = wordsIn(draft, room.name)
  const moved = waiting ? movedOn(waiting, room.name) : null
  const busy = !!draft?.saving
  const problem = words.trim() && !busy ? roomProblem(rooms, words, room.id) : null
  const ready = !!words.trim() && !problem && !busy
  const stop = () => {
    drafts.drop(code, field)
    onClose()
  }
  const submit = async () => {
    if (!ready) return
    if (!waiting) return stop()
    const ok = await saveDraft(code, field, waiting, (name) => app.actions.renameRoom(code, room.id, name))
    if (ok && here.current) onClose()
  }
  return (
    <form
      className="v2-sched-card is-form"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
      onKeyDown={escapes(onClose)}
    >
      {moved && <DraftMoved how={moved} now={room.name} onDrop={() => drafts.drop(code, field)} />}
      <input
        autoFocus
        readOnly={busy}
        className="v2-sched-input is-mono"
        autoComplete="off"
        spellCheck={false}
        aria-label={t("modals.channel.settings.room.name", { room: room.name })}
        aria-invalid={!!problem}
        value={words}
        onChange={(e) => {
          const next = typedOver(draft, room.name, e.target.value)
          if (next) drafts.keep(code, field, next)
          else drafts.drop(code, field)
        }}
      />
      {problem && (
        <p className="v2-sched-why" role="alert">
          {roomProblemWords(problem)}
        </p>
      )}
      <div className="v2-sched-acts">
        <button type="button" className="v2-rail-act" disabled={busy} onClick={stop}>
          {t("modals.channel.settings.cancel")}
        </button>
        <button type="submit" className="v2-sched-save" disabled={!ready}>
          {t(moved ? "v2.kept.save.mine" : "modals.channel.settings.save")}
        </button>
      </div>
    </form>
  )
}

function MembersForm({ channel, room, members, saving, onClose }: { channel: Channel; room: Room; members: readonly string[]; saving: boolean; onClose: () => void }) {
  const { app } = useApp()
  const here = useStillHere()
  const [edits, setEdits] = useState<ReadonlyMap<string, boolean>>(new Map())
  const picked = roomSelection(channel, members, edits)
  const out = roomSelection(channel, members).some((m) => !picked.includes(m))
  const save = async () => {
    const ok = await changeMembers(channel.code, room.id, () => app.actions.setRoomMembers(channel.code, room.id, picked))
    if (ok && here.current) onClose()
  }
  return (
    <form
      className="v2-room-members"
      onSubmit={(e) => {
        e.preventDefault()
        if (!saving) void save()
      }}
      onKeyDown={escapes(onClose)}
    >
      <PeoplePick people={roomPeople(channel)} picked={picked} off={saving} focus onPick={(who, on) => setEdits((was) => new Map(was).set(who, on))} />
      <p className="v2-room-hint">{t("modals.channel.settings.room.add")}</p>
      {out && <p className="v2-room-hint">{t("modals.channel.settings.room.out")}</p>}
      <div className="v2-sched-acts">
        <button type="button" className="v2-rail-act" disabled={saving} onClick={onClose}>
          {t("modals.channel.settings.cancel")}
        </button>
        <button type="submit" className="v2-sched-save" disabled={saving}>
          {t(saving ? "modals.channel.settings.saving" : "modals.channel.settings.save")}
        </button>
      </div>
    </form>
  )
}

function LeaveAsk({ code, room, alone, onClose }: { code: string; room: Room; alone: boolean; onClose: () => void }) {
  const { app, nav, go } = useApp()
  const here = useStillHere()
  const [busy, setBusy] = useState(false)
  const question = t("modals.channel.settings.room.leave.ask", { room: room.name })
  const leave = async () => {
    setBusy(true)
    const ok = await app.actions.leaveRoom(code, room.id, room.name)
    if (ok && nav.channel === code && nav.where.kind === "room" && nav.where.room === room.id) go({ to: "where", where: LEAD_CHAT, replace: true })
    if (!here.current) return
    if (ok) onClose()
    else setBusy(false)
  }
  return (
    <div role="alertdialog" aria-label={question} className="v2-room-members" onKeyDown={escapes(onClose)}>
      <p className="v2-room-hint">
        {question} {t(alone ? "modals.channel.settings.room.leave.alone" : "modals.channel.settings.room.leave.back")}
      </p>
      <div className="v2-sched-acts">
        <button type="button" className="v2-rail-act" autoFocus disabled={busy} onClick={onClose}>
          {t("modals.channel.settings.cancel")}
        </button>
        <button type="button" className="v2-sched-danger" disabled={busy} onClick={() => void leave()}>
          {t("modals.channel.settings.room.leave")}
        </button>
      </div>
    </div>
  )
}

function NewRoomForm({ channel, onClose }: { channel: Channel; onClose: () => void }) {
  const { app } = useApp()
  const open = useOpenToType()
  const here = useStillHere()
  const { code } = channel
  const canPick = useAppCan("makeRoom")
  const draft = newRooms.useIn(code).get(NEW_ROOM) ?? BLANK_ROOM
  const [failed, setFailed] = useState<Failure | null>(null)
  const { typed, only } = draft
  const busy = !!draft.saving
  const people = roomPeople(channel)
  const picked = people.flatMap((p) => (draft.picked.includes(p.name) ? [p.name] : []))
  const name = newRoomName(typed)
  const problem = name && !busy ? roomProblem(channel.rooms, name) : null
  const ready = !!name && !problem && !busy && (!only || (canPick && picked.length > 0))
  const set = (patch: Partial<NewRoom>) => !busy && newRooms.keep(code, NEW_ROOM, { ...draft, ...patch })
  const submit = async () => {
    if (!ready) return
    setFailed(null)
    try {
      const id = await makeRoom(code, draft, () => app.actions.addRoom(code, name, only ? picked : undefined))
      if (!here.current) return
      onClose()
      open(code, { kind: "room", room: id })
    } catch (err) {
      // The form keeps what was typed and says what went wrong; if it was closed meanwhile, a toast says it.
      if (here.current) setFailed(failure(t("shell.new.room.failed"), err))
      else failedToast(t("shell.new.room.failed"), err)
    }
  }
  const create = only ? (picked.length ? t("shell.new.room.create.members.for", { count: picked.length + 1 }) : t("shell.new.room.create.members")) : t("shell.new.room.create")
  return (
    <form
      className="v2-sched-card is-form"
      aria-label={t("shell.new.room.title")}
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
      onKeyDown={escapes(onClose)}
    >
      <input
        autoFocus
        readOnly={busy}
        className="v2-sched-input is-mono"
        autoComplete="off"
        spellCheck={false}
        maxLength={40}
        placeholder={t("shell.new.room.placeholder")}
        aria-label={t("shell.new.room.name")}
        aria-invalid={!!problem}
        value={typed}
        onChange={(e) => set({ typed: e.target.value })}
      />
      {problem && (
        <p className="v2-sched-why" role="alert">
          {roomProblemWords(problem)}
        </p>
      )}
      <Track className="seg room-who" role="group" aria-label={t("shell.new.room.who")}>
        <button type="button" aria-pressed={!only} onClick={() => set({ only: false })}>
          {t("shell.new.room.everyone")}
        </button>
        <button type="button" aria-pressed={only} disabled={!canPick} title={canPick ? undefined : t("shell.new.room.update.to.pick")} onClick={() => set({ only: true })}>
          {t("shell.new.room.members.only")}
        </button>
      </Track>
      {only && <p className="v2-room-hint">{t("shell.new.room.members.hint")}</p>}
      {only && <PeoplePick people={people} picked={picked} off={busy} onPick={(who, on) => set({ picked: on ? [...draft.picked, who] : draft.picked.filter((n) => n !== who) })} />}
      {failed && <Failed failure={failed} />}
      <div className="v2-sched-acts">
        <button
          type="button"
          className="v2-rail-act"
          disabled={busy}
          onClick={() => {
            newRooms.drop(code, NEW_ROOM)
            onClose()
          }}
        >
          {t("modals.channel.settings.cancel")}
        </button>
        <button type="submit" className="v2-sched-save" disabled={!ready}>
          {busy ? t("shell.new.room.making") : create}
        </button>
      </div>
    </form>
  )
}

function PeoplePick({
  people,
  picked,
  off,
  focus = false,
  onPick,
}: {
  people: readonly Person[]
  picked: readonly string[]
  off: boolean
  focus?: boolean
  onPick: (who: string, on: boolean) => void
}) {
  const groups = [
    { title: t("shell.new.room.people"), list: people.filter((p) => p.kind === "human") },
    { title: t("shell.new.room.agents"), list: people.filter((p) => p.kind === "agent") },
  ]
  const first = focus ? groups.find((g) => g.list.length)?.list[0] : undefined
  return (
    <div className="room-pick">
      {groups.map(({ title, list }) =>
        list.length ? (
          <fieldset key={title} className="room-group" disabled={off}>
            <legend>{title}</legend>
            {list.map((p) => (
              <label key={p.name} className={cx("room-member", picked.includes(p.name) && "is-on")}>
                <input type="checkbox" autoFocus={p === first} checked={picked.includes(p.name)} onChange={(e) => onPick(p.name, e.target.checked)} />
                <Avatar person={p} size="sm" />
                <span className="room-member-name">{shown(p)}</span>
                {p.role && <span className="room-member-role">{roleWord(p.role)}</span>}
              </label>
            ))}
          </fieldset>
        ) : null
      )}
    </div>
  )
}
