import { event, setup } from "~/live/run"
import { openedRun } from "~/live/store"

const last = new Map<string, Promise<void>>()
const confirmed = new Map<string, { seq: number; repos: readonly string[] }>()

function newest(code: string): readonly string[] {
  const run = setup(code)
  const sent = confirmed.get(code)
  if (sent && (run.messages.at(-1)?.seq ?? 0) < sent.seq) return sent.repos
  confirmed.delete(code)
  return run.state.repos
}

async function change(code: string, next: (repos: readonly string[]) => string[]): Promise<void> {
  const before = newest(code)
  const repos = next(before)
  if (repos.length === before.length && repos.every((r, i) => r === before[i])) return
  const run = setup(code)
  if (run.isOwner) await run.ch.setGithubRepos(repos)
  const since = await event(openedRun(code) ?? run, repos.length ? `repos: ${repos.join(", ")}` : "cleared the channel's repos", { op: "repos.set", repos })
  confirmed.set(code, { seq: since, repos })
  if (run.isOwner) await run.ch.setRepos({ list: repos, since })
}

export function changeRepos(code: string, next: (repos: readonly string[]) => string[]): Promise<void> {
  const mine = (last.get(code) ?? Promise.resolve()).then(() => change(code, next))
  const settled = mine.catch(() => {
    // Whoever asked for this change hears why it failed; the next one starts from the list as it is.
  })
  last.set(code, settled)
  void settled.then(() => {
    if (last.get(code) === settled) last.delete(code)
  })
  return mine
}
