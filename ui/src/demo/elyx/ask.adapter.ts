import type { Step } from "@kiwi/core/protocol.ts"

import type { PermissionAsk, QuestionAsk } from "~/model"
import { wrote } from "~/words"

export function permissionAsk({
  summary = "Delete the old build cache",
  tool = "Bash",
  command = "rm -rf ~/.cache/kiwi-build",
  answer = "waiting",
}: {
  summary?: string
  tool?: string
  command?: string
  answer?: "waiting" | "allowed" | "denied"
} = {}): PermissionAsk {
  const now = Date.now()
  return {
    kind: "permission",
    id: "perm-elyx",
    from: "win",
    at: now - 4 * 60_000,
    canAllow: true,
    canDeny: true,
    tool,
    title: "wants to run a command",
    summary,
    code: command,
    notes: [],
    ...(answer === "waiting" ? {} : { answer: { allow: answer === "allowed", by: "jow", at: now - 60_000 } }),
  }
}

export function step({
  why = "The release tag has to be signed with the release key. Editing your git config is yours to do.",
  person = "jow",
  command = "git config --file ~/.gitconfig-personal --unset commit.gpgsign",
  expect = "The same command without --unset prints nothing.",
}: {
  why?: string
  person?: string
  command?: string
  expect?: string
} = {}): Step {
  return { why, needsPerson: person, run: [command], expect }
}

export function questionAsk({ scenario = "options" }: { scenario?: "options" | "open-question" | "step" | "browser" | "answered" } = {}): QuestionAsk {
  const now = Date.now()
  const asked = {
    kind: "question" as const,
    id: "902",
    from: "atlas",
    at: now - 2 * 60_000,
    text: wrote("Should the redesign go to everyone at once, or behind a setting first?"),
    label: "Taste call for you",
    holds: [],
  }
  const options = ["Everyone at once", "Behind a setting", "Only on Livewire"].map(wrote)
  switch (scenario) {
    case "options":
      return { ...asked, options }
    case "open-question":
      return { ...asked, options: [] }
    case "step":
      return { ...asked, options: [], step: step() }
    case "browser":
      return { ...asked, options: [], handoff: { url: "https://vercel.com/login", label: "vercel (vercel.com)", expiresAt: now + 12 * 60_000 } }
    case "answered":
      return { ...asked, options, answer: { text: wrote("Behind a setting"), by: "jow", at: now - 60_000, shownIn: "card" } }
  }
}
