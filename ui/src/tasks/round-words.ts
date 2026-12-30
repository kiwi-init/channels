import type { OnScreen } from "@kiwi/channel/task-actions.ts"

import { t } from "~/i18n/i18n"
import type { Seen } from "~/model"

const COMMIT = /^[0-9a-f]{40}$/

const commitWords = (at: string | undefined): string => (at ? (COMMIT.test(at) ? at.slice(0, 9) : at) : t("live.decide.no.commit"))

export const roundWords = (on: OnScreen | undefined): string => (on?.round === undefined ? "" : t("live.decide.round", { n: String(on.round), at: commitWords(on.at) }))

export const targetWords = (on: OnScreen | undefined, owner: string | null): string => (on ? [owner, roundWords(on)].filter(Boolean).join(" · ") : "")

interface Subject {
  task: string
  name: string
  step: string
}

function changes(who: Subject, now: OnScreen, on: Seen): string[] {
  const { task, name, step } = who
  if (on === undefined || on === "unseen") return [t("live.decide.now.new", { task })]
  return [
    now.seen === on.seen ? "" : t("live.decide.now.owner", { task, name }),
    now.round === on.round && now.at === on.at
      ? ""
      : now.round === undefined
        ? t("live.decide.now.no.round", { task })
        : t("live.decide.now.round", { task, n: String(now.round), at: commitWords(now.at) }),
    now.step === on.step ? "" : now.step === undefined ? t("live.decide.now.no.step", { task }) : t("live.decide.now.step", { task, step }),
  ]
}

export const refusedWords = (how: "unsent" | "refused", who: Subject, now: OnScreen, on: Seen): string =>
  [t(how === "unsent" ? "live.decide.unsent" : "live.decide.refused"), ...changes(who, now, on), t("live.decide.again")].filter(Boolean).join(" ")
