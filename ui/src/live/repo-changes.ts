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

const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((r, i) => r === b[i])

async function change(code: string, next: (repos: readonly string[]) => string[]): Promise<void> {
  const before = newest(code)
  let repos = next(before)
  if (same(repos, before)) return
  const run = setup(code)
  if (run.isOwner) {
    let asked: readonly string[]
    do {
      asked = repos
      await run.ch.setGithubRepos(repos)
      repos = next(newest(code))
    } while (!same(repos, asked))
  }
  if (same(repos, newest(code))) return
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
