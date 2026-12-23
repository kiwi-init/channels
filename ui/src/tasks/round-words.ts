import type { OnScreen } from "@kiwi/channel/task-actions.ts"

import { t } from "~/i18n/i18n"

const COMMIT = /^[0-9a-f]{40}$/

export const commitWords = (at: string | undefined): string => (at ? (COMMIT.test(at) ? at.slice(0, 9) : at) : t("live.decide.no.commit"))

export const roundWords = (on: OnScreen | undefined): string => (on?.round === undefined ? "" : t("live.decide.round", { n: String(on.round), at: commitWords(on.at) }))

export const targetWords = (on: OnScreen | undefined, owner: string | null): string => (on ? [owner, roundWords(on)].filter(Boolean).join(" · ") : "")
