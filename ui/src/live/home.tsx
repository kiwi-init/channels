import "~/i18n/en/live-later"
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react"

import { useKnownChannels } from "@kiwi/channel/list.ts"
import { loadMember, type StoredMember } from "@kiwi/channel/store.ts"
import { useChannel } from "@kiwi/channel/use-channel.ts"
import { turnsOf } from "@kiwi/core/turns.ts"
import { useSecrets } from "@kiwi/secrets/secrets.ts"
import { withReply } from "~/chat/returned"
import { homeOf } from "~/home"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { inDoc, sendOptions, withDmRoom } from "~/live/channel"
import { dmsOnce } from "~/live/dm"
import { asksOf, factsOf, namesIn, peopleOf } from "~/live/map"
import { useTasksNow } from "~/live/tasks-now"
import { useStarting } from "~/live/starting"
import { useBoard } from "~/live/board"
import { usePinsHere } from "~/live/pins"
import { specAsksOf, specsOf } from "~/live/specs"
import { withReach } from "~/live/reach"
import { publishHome, type Run } from "~/live/store"
import { changeUnsent, newSendId, nextUnsentKey, openUnsent, rowOf, unsentIn, withRow } from "~/live/unsent"
import { hasLeft } from "~/live/unsent-exit"
import { ownerOf } from "~/live/unsent-shelf"
import { aimed } from "~/live/lead-turns"
import { discardLine } from "~/live/back-to-box"
import { Landing, sendReply, type LiveView } from "~/live/landing"
import { overRelay, sendRow, type DmFrom } from "~/live/over-relay"
import { useWakes } from "~/live/wakes"
import type { SendExtras, Where } from "~/model"

export function HomeMembers({ except = null }: { except?: string | null }) {
  const { channels } = useSecrets()
  const members = useMemo(() => channels.flatMap((c) => (c.code && c.access && !c.relay ? (loadMember(c.code) ?? []) : [])).filter((m) => !m.relay), [channels])
  return members.filter((m) => m.code !== except).map((m) => <HomeMember key={m.code} member={m} />)
}

const HomeMember = memo(function HomeMember({ member }: { member: StoredMember }) {
  const {
    ch,
    state,
    messages: shown,
    reach,
    roster,
    rosterIn,
    caughtUp,
    online,
    asleep,
    requests,
    isOwner,
    gone,
    ready,
    arrived,
    send,
    refreshRequests,
    refreshRoster,
    foldFrom,
    savedPlaces,
    older,
    keepDocLines,
    synced,
  } = useChannel(member, undefined, true)
  const messages = useMemo(() => withReach(reach, shown, state.openAsks), [reach, shown, state.openAsks])
  const me = member.identity.name
  const roomId = member.access.roomId
  const code = member.code
  const owner = ownerOf(roomId, member.identity.pk)
  useEffect(() => void openUnsent(member), [member])
  const wakes = useWakes(roomId)
  const pins = usePinsHere(requests)
  const known = useKnownChannels()
  const title = known.find((c) => c.code === code)?.name ?? member.name ?? code
  const joined = useMemo(() => peopleOf(state, roster, online, me, wakes, asleep), [state, roster, online, me, wakes, asleep])
  const facts = useMemo(() => factsOf({ facts: state.facts }), [state.facts])
  const turns = useMemo(() => turnsOf(messages), [messages])
  const people = useStarting(joined, facts)
  const asks = useMemo(() => asksOf(state, messages, me, isOwner, requests, roster, pins), [state, messages, me, isOwner, requests, roster, pins])
  const tasks = useTasksNow(state, asks.held, me, messages)
  const board = useBoard(state)
  const specs = useMemo(() => specsOf(board, me), [board, me])
  const nicknames = useMemo(() => namesIn(state), [state])
  const lead = state.lead
  const summary = useMemo(
    () =>
      homeOf({
        code,
        title,
        ...(lead ? { lead } : {}),
        people,
        asks: [...asks.asks, ...specAsksOf(specs)],
        specs,
        tasks,
        nicknames,
        facts,
        turns,
        ...(ready ? {} : { loading: true as const }),
        ...(ready && !arrived ? { behind: true as const } : {}),
      }),
    [code, title, lead, people, asks.asks, specs, tasks, nicknames, facts, turns, ready, arrived]
  )

  const [dmOnce] = useState(dmsOnce)
  const dmFrom = useMemo(
    (): DmFrom => ({ ch, me, messages, send, state, savedPlaces, roster, settled: ready && rosterIn && caughtUp, dmOnce }),
    [ch, me, messages, send, state, savedPlaces, roster, ready, rosterIn, caughtUp, dmOnce]
  )
  const [landing] = useState(() => new Landing())
  useEffect(() => landing.saw({ messages, turns: null, lead: lead ?? undefined, from: dmFrom }), [landing, messages, lead, dmFrom])
  useEffect(() => landing.opens(), [landing])
  const post = useCallback(
    async (where: Where, text: string, extras: SendExtras): Promise<number> => {
      if (where.kind === "theirs") throw new Error(t("live.channel.theirs"))
      if (extras.held !== undefined && !unsentIn(owner).some((p) => p.id === extras.held)) throw new Error(t("live.channel.message.gone"))
      const body = text.trim()
      const id = extras.id ?? extras.held ?? newSendId()
      const had = unsentIn(owner).find((p) => p.id === id)
      const opts = withDmRoom(aimed(inDoc(dmFrom, where, withReply(extras, extras.held === undefined ? undefined : had)), { messages, turns: null, lead: lead ?? undefined }), had, state, me, where)
      const row = rowOf(where, body, id, had?.key ?? nextUnsentKey(), opts)
      if (!hasLeft(owner, member.at)) changeUnsent(owner, (list) => withRow(list, row))
      const plain = { ...sendOptions(state, messages, me, where, body, { ...opts, id }), ...(opts.images?.length ? { imgs: opts.images } : {}) }
      return overRelay(member, row, {
        held: extras.held !== undefined,
        byItself: false,
        from: { files: ch, state },
        line: { back: "writer" },
        send: (stillGoes) => {
          const { replyId, replyFrom } = opts
          if (replyId === undefined || replyFrom === undefined) return sendRow(dmFrom, owner, row, opts, plain, stillGoes)
          const options = (view: LiveView, found: SendExtras) => ({
            ...sendOptions(view.from.state, view.messages, me, where, body, { ...found, id }),
            ...(found.images?.length ? { imgs: found.images } : {}),
          })
          return sendReply(landing, { owner, row, opts: { ...opts, replyId, replyFrom }, options, inTurn: (run) => run(), stillGoes })
        },
        refused: (words) => t("live.home.refused", { title, text: words }),
        failed: (_err, why) => announce(t("live.home.not.sent", { title, why }), "error"),
      })
    },
    [ch, state, messages, me, owner, title, member, lead, dmFrom, landing]
  )
  const retry = useCallback(async (): Promise<number> => {
    throw new Error(t("live.home.open.to.retry"))
  }, [])
  const discard = useCallback((key: number): Promise<void> => discardLine(member, key, { files: ch, state }), [member, ch, state])

  const takeBack = useCallback(async (): Promise<void> => {
    throw new Error(t("live.home.open.to.retry"))
  }, [])

  const run = useMemo(
    (): Run => ({
      code,
      roomId,
      me,
      isOwner,
      synced,
      ch,
      state,
      savedPlaces,
      messages,
      roster,
      requests,
      send,
      post,
      retry,
      discard,
      takeBack,
      refreshRequests,
      refreshRoster,
      foldFrom,
      older,
      keepDocLines,
    }),
    [code, roomId, me, isOwner, synced, ch, state, savedPlaces, messages, roster, requests, send, post, retry, discard, takeBack, refreshRequests, refreshRoster, foldFrom, older, keepDocLines]
  )

  useLayoutEffect(() => publishHome(code, gone ? null : { channel: summary, run }), [code, summary, run, gone])
  useLayoutEffect(() => () => publishHome(code, null), [code])
  return null
})
