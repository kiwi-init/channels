import { forkKickoff, specOfRoom } from "@kiwi/core/fork.ts"
import { t } from "~/i18n/i18n"
import { startFork, stopAgent } from "~/live/coordinator"
import { addForkRoom } from "~/live/manage"
import { need } from "~/live/run"
import type { ForkAsk } from "~/model"

export function freeNick(base: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((n) => n.toLowerCase()))
  if (!used.has(base.toLowerCase())) return base
  for (let n = 2; ; n++) if (!used.has(`${base} ${n}`.toLowerCase())) return `${base} ${n}`
}

export async function forkRoom(code: string, f: ForkAsk): Promise<string> {
  const run = need(code)
  const source = run.state.rooms.get(f.from)?.name ?? f.from
  const nick = freeNick(
    t("v2.fork.nick"),
    [...run.state.members.values()].flatMap((m) => (m.display ? [m.display] : []))
  )
  const started = await startFork(code, { folder: f.folder, harness: f.harness, ...(f.model ? { model: f.model } : {}), ...(f.effort ? { effort: f.effort } : {}) }, f.commit, nick)
  const room = await addForkRoom(code, f.from, f.at).catch(async (err: unknown) => {
    await stopAgent(code, started.handle).catch(() => {
      // The room failed first and is the error worth showing; an agent that won't stop shows in the rail with its own Stop.
    })
    throw err
  })
  const ask = specOfRoom(f.from)
  await need(code).post(
    { kind: "room", room: room.id },
    forkKickoff({ handle: started.handle, room: source, at: f.at, commit: f.commit, branch: started.branch ?? "", ...(ask !== null ? { ask } : {}) }),
    {}
  )
  return room.id
}
