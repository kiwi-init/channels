import "~/i18n/en/live-later"
import { memo, useCallback, useLayoutEffect, useMemo, useState } from "react"

import { useKnownChannels } from "@kiwi/channel/list.ts"
import { loadMember, type StoredMember } from "@kiwi/channel/store.ts"
import { useChannel } from "@kiwi/channel/use-channel.ts"
import { useSecrets } from "@kiwi/secrets/secrets.ts"
import { homeOf } from "~/home"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { sendWhole } from "~/live/channel"
import { dmsOnce } from "~/live/dm"
import { asksOf, peopleOf } from "~/live/map"
import { useTasksNow } from "~/live/tasks-now"
import { useBoard } from "~/live/board"
import { usePinsHere } from "~/live/pins"
import { specAsksOf, specsOf } from "~/live/specs"
import { withReach } from "~/live/reach"
import { publishHome, type Run } from "~/live/store"
import { changeUnsent, newSendId, nextUnsentKey, pendingOf } from "~/live/unsent"
import { refusal } from "~/live/refused"
import { backWords, composerKey, giveBack } from "~/chat/drafts"
import { stashText } from "~/chat/stash"
import { useWakes } from "~/live/wakes"
import type { SendExtras, Where } from "~/model"
import { nicknamesOf } from "~/names"

export function HomeMembers({ except = null }: { except?: string | null }) {
  const { channels } = useSecrets()
  const members = useMemo(() => channels.flatMap((c) => (c.code && c.access && !c.relay ? (loadMember(c.code) ?? []) : [])).filter((m) => !m.relay), [channels])
  return members.filter((m) => m.code !== except).map((m) => <HomeMember key={m.code} member={m} />)
}

type Sender = Parameters<typeof sendWhole>[0] & Pick<Run, "code" | "roomId"> & { title: string }

export async function postFromHome(from: Sender, where: Where, text: string, opts: SendExtras): Promise<number> {
  const { code, roomId, title } = from
  if (where.kind === "theirs") throw new Error(t("live.channel.theirs"))
  const body = text.trim()
  const id = opts.id ?? newSendId()
  try {
    return await sendWhole(from, where, body, id, opts)
  } catch (err) {
    const refused = refusal(err)
    if (refused !== null) {
      if (opts.block || opts.keptInBox) {
        announce(t("live.home.refused", { title, text: refused }), "error")
        throw err
      }
      const images = opts.images ?? []
      announce(t("live.home.refused", { title, text: backWords(refused, giveBack(composerKey(code, where, opts.inThread), body, images, stashText), images.length) }), "error")
      throw err
    }
    const why = err instanceof Error ? err.message : String(err)
    changeUnsent(roomId, (list) => [...list, { ...pendingOf(nextUnsentKey(), where, body, id, opts), failed: why }])
    announce(t("live.home.not.sent", { title, why }), "error")
    throw err
  }
}

const HomeMember = memo(function HomeMember({ member }: { member: StoredMember }) {
  const { ch, state, messages: shown, reach, roster, online, requests, isOwner, gone, ready, send, refreshRequests, refreshRoster, foldFrom, older, keepDocLines } = useChannel(member, undefined, true)
  const messages = useMemo(() => withReach(reach, shown, state.openAsks), [reach, shown, state.openAsks])
  const me = member.identity.name
  const roomId = member.access.roomId
  const code = member.code
  const wakes = useWakes(roomId)
  const pins = usePinsHere(requests)
  const known = useKnownChannels()
  const title = known.find((c) => c.code === code)?.name ?? member.name ?? code
  const people = useMemo(() => peopleOf(state, roster, online, me, wakes), [state, roster, online, me, wakes])
  const asks = useMemo(() => asksOf(state, messages, me, isOwner, requests, roster, pins), [state, messages, me, isOwner, requests, roster, pins])
  const tasks = useTasksNow(state, asks.held, me, messages)
  const board = useBoard(state)
  const specs = useMemo(() => specsOf(board, me), [board, me])
  const nicknames = useMemo(() => nicknamesOf(state.members.values()), [state.members])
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
        ...(ready ? {} : { loading: true as const }),
      }),
    [code, title, lead, people, asks.asks, specs, tasks, nicknames, ready]
  )

  const [dmOnce] = useState(dmsOnce)
  const post = useCallback(
    (where: Where, text: string, opts: SendExtras): Promise<number> => postFromHome({ ch, code, dmOnce, me, messages, people, roomId, roster, send, state, title }, where, text, opts),
    [state, messages, me, send, roomId, title, code, ch, dmOnce, people, roster]
  )
  const retry = useCallback(async (): Promise<number> => {
    throw new Error(t("live.home.open.to.retry"))
  }, [])
  const discard = useCallback((key: number) => void changeUnsent(roomId, (list) => list.filter((p) => p.key !== key)), [roomId])

  const run = useMemo(
    (): Run => ({ code, roomId, me, isOwner, ch, state, messages, roster, requests, send, post, retry, discard, refreshRequests, refreshRoster, foldFrom, older, keepDocLines }),
    [code, roomId, me, isOwner, ch, state, messages, roster, requests, send, post, retry, discard, refreshRequests, refreshRoster, foldFrom, older, keepDocLines]
  )

  useLayoutEffect(() => publishHome(code, gone ? null : { channel: summary, run }), [code, summary, run, gone])
  useLayoutEffect(() => () => publishHome(code, null), [code])
  return null
})
