import "~/i18n/en/live-later"
import { t } from "~/i18n/i18n"
import { Plain } from "~/kit/failed"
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

async function followChannel(run: Run, code: string, asked: readonly string[]): Promise<void> {
  let has = asked
  for (let tries = 0; tries < MOST_TRIES; tries++) {
    const list = newest(code)
    if (same(list, has)) return
    try {
      await run.ch.setGithubRepos([...list])
      has = list
    } catch {
      // GitHub gets another try below; after the last one the person is told.
    }
  }
  if (!same(newest(code), has)) throw new Plain(t("live.manage.repos.behind"))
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
  try {
    if (!same(repos, now)) since = await send(code, repos)
  } finally {
    await followChannel(run, code, asked)
  }
  if (since !== null) await run.ch.setRepos({ list: repos, since })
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
