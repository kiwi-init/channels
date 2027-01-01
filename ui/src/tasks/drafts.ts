import { useCallback, useState } from "react"

import { keeper } from "~/v2/kept-words"

export interface ReasonKey {
  code: string
  field: string
}

const reasons = keeper<string>()

type AnswerBox = "ask" | "step/output" | "step/reason" | "step/how" | "overrule"

const ANSWER_BOXES: readonly AnswerBox[] = ["ask", "step/output", "step/reason", "step/how", "overrule"]

export const answerKey = (code: string, id: string, box: AnswerBox): ReasonKey => ({ code, field: `${box}/${id}` })

export function answerSent(code: string, id: string): void {
  for (const box of ANSWER_BOXES) reasons.drop(code, answerKey(code, id, box).field)
}

export const reasonKey = (code: string, task: number, what: "send-back" | "cancel"): ReasonKey => ({ code, field: `${task}/${what}` })

export function setReason({ code, field }: ReasonKey, text: string): void {
  if (text) reasons.keep(code, field, text)
  else reasons.drop(code, field)
}

export const reasonNow = ({ code, field }: ReasonKey): string => reasons.get(code, field) ?? ""

export function useBox(key: ReasonKey, opened: boolean): [string | null, (text: string | null) => void] {
  const [text, setText] = useReason(key)
  const [open, setOpen] = useState(opened || !!text)
  return [
    open ? text : null,
    (next) => {
      setText(next ?? "")
      setOpen(next !== null)
    },
  ]
}

export function reasonTaken(key: ReasonKey, sent: string): void {
  if (reasonNow(key).trim() === sent.trim()) setReason(key, "")
}

export function useReason({ code, field }: ReasonKey): [string, (text: string) => void] {
  return [reasons.useIn(code).get(field) ?? "", useCallback((text: string) => setReason({ code, field }, text), [code, field])]
}
