import "~/i18n/en/live-later"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { event, setup } from "~/live/run"
import { openedRun, type Run } from "~/live/store"

const MOST_TRIES = 3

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

async function send(code: string, repos: string[]): Promise<number> {
  const since = await event(openedRun(code) ?? setup(code), repos.length ? `repos: ${repos.join(", ")}` : "cleared the channel's repos", { op: "repos.set", repos })
  confirmed.set(code, { seq: since, repos })
  return since
}

type Follows = "level" | "apart" | "moving"

async function followChannel(run: Run, code: string, asked: readonly string[]): Promise<Follows> {
  let has = asked
  const ask = async () => {
    const list = newest(code)
    await run.ch.setGithubRepos([...list])
    has = list
  }
  for (let tries = 1; tries < MOST_TRIES && !same(newest(code), has); tries++) {
    try {
      await ask()
    } catch {
      // One more request with the newest list; when that fails too, the person is told.
      try {
        await ask()
      } catch {
        // The next change of the list, or the settings sync, repairs it.
        return "apart"
      }
    }
  }
  return same(newest(code), has) ? "level" : "moving"
}

async function level(run: Run, code: string, asked: readonly string[], taken: boolean): Promise<boolean> {
  const follows = await followChannel(run, code, asked)
  if (follows === "level") return true
  announce(t(!taken ? "live.manage.repos.apart" : follows === "apart" ? "live.manage.repos.behind" : "live.manage.repos.moving"), "error")
  return false
}

async function change(code: string, next: (repos: readonly string[]) => string[]): Promise<void> {
  const before = newest(code)
  const asked = next(before)
  if (same(asked, before)) return
  const run = setup(code)
  if (!run.isOwner) {
    await send(code, asked)
    return
  }
  await run.ch.setGithubRepos(asked)
  const now = newest(code)
  const repos = next(now)
  let since: number | null = null
  let taken = false
  let follows: boolean
  try {
    if (!same(repos, now)) since = await send(code, repos)
    taken = true
  } finally {
    follows = await level(run, code, asked, taken)
  }
  if (since === null || !follows) return
  try {
    await run.ch.setRepos({ list: repos, since })
  } catch {
    // The channel has the change; the settings sync stores the list later.
  }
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
