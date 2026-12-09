import { forkKickoff, specOfRoom } from "@kiwi/core/fork.ts"
import { t } from "~/i18n/i18n"
import { startFork } from "~/live/coordinator"
import { addForkRoom } from "~/live/manage"
import { need } from "~/live/run"
import type { ForkAsk } from "~/model"

export async function forkRoom(code: string, f: ForkAsk): Promise<string> {
  const room = await addForkRoom(code, f.from, f.at)
  const source = need(code).state.rooms.get(f.from)?.name ?? f.from
  const started = await startFork(code, { folder: f.folder, harness: f.harness, ...(f.model ? { model: f.model } : {}), ...(f.effort ? { effort: f.effort } : {}) }, f.commit, t("v2.fork.nick"))
  const ask = specOfRoom(f.from)
  await need(code).post(
    { kind: "room", room: room.id },
    forkKickoff({ handle: started.handle, room: source, at: f.at, commit: f.commit, branch: started.branch ?? "", ...(ask !== null ? { ask } : {}) }),
    {}
  )
  return room.id
}
