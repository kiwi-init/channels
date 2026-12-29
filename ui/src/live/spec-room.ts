import { roomOfMessage } from "@kiwi/app/rooms.ts"
import { GENERAL_ROOM, type Message as Wire } from "@kiwi/core/protocol.ts"
import type { ChannelState } from "@kiwi/core/state.ts"
import { isSpecRoom } from "~/places"

export const shownRoom = (id: string): string => (isSpecRoom(id) ? GENERAL_ROOM : id)

export const shownRoomOf = (state: Pick<ChannelState, "roomOf">, m: Pick<Wire, "seq" | "room">): string => shownRoom(roomOfMessage(state, m))
