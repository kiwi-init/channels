import { useState } from "react"

import { useLookup } from "~/kit/lookup"
import type { Actions, SendExtras, Where } from "~/model"

export function useCommentSend(subject: string, code: string, actions: Pick<Actions, "placeOf" | "send">) {
  const { busy: looking, look, cancel } = useLookup<Where>(subject)
  const [sending, setSending] = useState(false)
  const send = (ask: number, comment: { text: string; extras: SendExtras }, queued: () => void) => {
    if (sending) return
    look(
      () => actions.placeOf(code, comment.extras.replyTo ?? ask),
      (where) => {
        setSending(true)
        void actions.send(code, where, comment.text, { ...comment.extras, keptInBox: true }).then((ok) => {
          setSending(false)
          if (ok) queued()
        })
      }
    )
  }
  return { busy: looking || sending, send, cancel: looking ? cancel : undefined }
}
