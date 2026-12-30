import type { Check, Issue, PullRequest } from "~/model"

const REPO = "kiwi-init/channels"
const GITHUB = `https://github.com/${REPO}`

const passed = (name: string): Check => ({ name, state: "pass", word: "passed" })

const LISTS: Record<PullRequest["checks"], Check[]> = {
  pass: [{ ...passed("ci-ok"), required: true }, passed("repo / static"), passed("test / unit"), passed("build / bundles")],
  running: [{ name: "build / shots", state: "running", word: "running" }, { name: "ci-ok", state: "waiting", word: "queued", required: true }, passed("repo / static"), passed("test / unit")],
  fail: [{ name: "desktop / linux", state: "fail", word: "failed", url: `${GITHUB}/actions/runs/3` }, passed("repo / static"), passed("test / unit"), passed("build / bundles")],
  none: [],
}

function ticksOf(list: readonly Check[]): NonNullable<PullRequest["ticks"]> {
  return {
    passed: list.filter((c) => c.state === "pass").length,
    running: list.filter((c) => c.state === "running" || c.state === "waiting").length,
    failed: list.filter((c) => c.state === "fail").map((c) => c.name),
  }
}

export function pullRequest({
  title = "Add a dark mode toggle",
  number = 43,
  state = "open",
  checks: result = "pass",
  additions = 182,
  deletions = 40,
}: {
  title?: string
  number?: number
  state?: "open" | "draft" | "merged" | "closed"
  checks?: "pass" | "fail" | "running" | "none"
  additions?: number
  deletions?: number
} = {}): PullRequest {
  const at = Date.now() - 25 * 60_000
  return {
    repo: REPO,
    number,
    title,
    url: `${GITHUB}/pull/${number}`,
    state,
    checks: result,
    ticks: ticksOf(LISTS[result]),
    list: LISTS[result],
    additions,
    deletions,
    files: 7,
    branch: "T12-dark-mode",
    by: "atlas-bot",
    at,
    ...(state === "merged" ? { mergedAt: at } : {}),
  }
}

export function checks({ result = "running" }: { result?: "pass" | "fail" | "running" } = {}): Check[] {
  return LISTS[result]
}

export function issue({ state = "open" }: { state?: "open" | "completed" | "not-planned" } = {}): Issue {
  return {
    repo: REPO,
    number: 57,
    title: "Dark mode: the code blocks stay light",
    url: `${GITHUB}/issues/57`,
    state: state === "open" ? "open" : "closed",
    ...(state === "open" ? {} : { reason: state === "completed" ? "completed" : "not_planned" }),
    by: "maya-dev",
    at: Date.now() - 35 * 60_000,
  }
}
