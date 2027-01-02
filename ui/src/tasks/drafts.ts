import { useCallback, useState } from "react"

import type { StepReply } from "@kiwi/core/protocol.ts"

import { keeper } from "~/v2/kept-words"

export interface ReasonKey {
  code: string
  field: string
}

const reasons = keeper<string>()

type AnswerBox = "ask" | "step/output" | "step/reason" | "step/how" | "overrule"

export type Answered = Partial<Record<AnswerBox, string>>

export const answerKey = (code: string, id: string, box: AnswerBox): ReasonKey => ({ code, field: `${box}/${id}` })

export const stepAnswered = (reply: StepReply): Answered => (reply.outcome === "done" ? { "step/output": reply.output ?? "" } : { "step/reason": reply.reason, "step/how": reply.outcome })

export function answerTaken(code: string, id: string, sent: Answered): void {
  const boxes = (Object.entries(sent) as [AnswerBox, string][]).map(([box, text]) => ({ key: answerKey(code, id, box), text }))
  if (boxes.every(({ key, text }) => stillSays(key, text))) for (const { key } of boxes) setReason(key, "")
}

export const reasonKey = (code: string, task: number, what: "send-back" | "cancel"): ReasonKey => ({ code, field: `${task}/${what}` })

export function setReason({ code, field }: ReasonKey, text: string): void {
  if (text) reasons.keep(code, field, text)
  else reasons.drop(code, field)
}

export const reasonNow = ({ code, field }: ReasonKey): string => reasons.get(code, field) ?? ""

export interface Box {
  text: string | null
  type: (text: string) => void
  open: () => void
  cancel: () => void
}

export function useBox(key: ReasonKey, opened: boolean): Box {
  const [text, type] = useReason(key)
  const [open, setOpen] = useState(opened || !!text)
  return {
    text: open ? text : null,
    type,
    open: () => setOpen(true),
    cancel: () => {
      type("")
      setOpen(false)
    },
  }
}

const stillSays = (key: ReasonKey, sent: string): boolean => reasonNow(key).trim() === sent.trim()

export function reasonTaken(key: ReasonKey, sent: string): void {
  if (stillSays(key, sent)) setReason(key, "")
}

export function useReason({ code, field }: ReasonKey): [string, (text: string) => void] {
  return [reasons.useIn(code).get(field) ?? "", useCallback((text: string) => setReason({ code, field }, text), [code, field])]
}
