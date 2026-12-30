import { useEffect } from "react"

import type { Channel, Room } from "~/model"
import { type Draft, drafts, keeper, unsaved } from "~/v2/kept-words"

export interface NewRoom {
  typed: string
  only: boolean
  picked: readonly string[]
  saving?: object
}

export const NEW_ROOM = "room"
export const BLANK_ROOM: NewRoom = { typed: "", only: false, picked: [] }
export const newRooms = keeper<NewRoom>()

export const roomField = (id: string): string => `room:${id}`

export const newRoomName = (typed: string): string => typed.trim().replace(/^#/, "").trim().toLowerCase().replace(/\s+/g, "-")

export const unsavedNewRoom = (draft: NewRoom | undefined): boolean => !!draft && (!!newRoomName(draft.typed) || draft.picked.length > 0)

export const unsavedRooms = (kept: ReadonlyMap<string, Draft>, rooms: readonly Pick<Room, "id" | "name">[]): string[] =>
  rooms.flatMap((r) => (unsaved(kept.get(roomField(r.id)), r.name) ? [r.id] : []))

export function useRoomsUnsaved({ code, rooms, youOwn, youTrusted }: Pick<Channel, "code" | "rooms" | "youOwn" | "youTrusted">): boolean {
  const half = unsavedNewRoom(newRooms.useIn(code).get(NEW_ROOM))
  const renamed = unsavedRooms(drafts.useIn(code), rooms).length > 0
  return (youOwn || !!youTrusted) && (half || renamed)
}

export interface MembersSave {
  picked: readonly string[]
  sent?: true
}

export const memberSaves = keeper<MembersSave>()

export async function changeMembers(code: string, room: string, picked: readonly string[], send: () => Promise<boolean>): Promise<boolean> {
  if (memberSaves.get(code, room)) return false
  const sending: MembersSave = { picked }
  memberSaves.keep(code, room, sending)
  const ok = await send()
  if (memberSaves.get(code, room) !== sending) return ok
  if (ok) memberSaves.keep(code, room, { picked, sent: true })
  else memberSaves.drop(code, room)
  return ok
}

export const membersLanded = ({ picked, sent }: MembersSave, now: readonly string[]): boolean => !!sent && picked.length === now.length && picked.every((name) => now.includes(name))

const LIST_MS = 10_000

export function useMembersSaving({ code, connection, loading, behind }: Pick<Channel, "code" | "connection" | "loading" | "behind">, room: string, now: readonly string[]): boolean {
  const save = memberSaves.useIn(code).get(room)
  const landed = !!save && membersLanded(save, now)
  const reads = connection === "live" && !loading && !behind
  useEffect(() => {
    if (!save?.sent || (!landed && !reads)) return
    const timer = setTimeout(() => memberSaves.get(code, room) === save && memberSaves.drop(code, room), landed ? 0 : LIST_MS)
    return () => clearTimeout(timer)
  }, [save, landed, reads, code, room])
  return !!save && !landed
}

export async function makeRoom(code: string, { typed, only, picked }: NewRoom, add: () => Promise<string>): Promise<string> {
  const saving = {}
  const mine = () => newRooms.get(code, NEW_ROOM)?.saving === saving
  newRooms.keep(code, NEW_ROOM, { typed, only, picked, saving })
  let made = false
  try {
    const id = await add()
    made = true
    return id
  } finally {
    if (mine()) {
      if (made) newRooms.drop(code, NEW_ROOM)
      else newRooms.keep(code, NEW_ROOM, { typed, only, picked })
    }
  }
}
