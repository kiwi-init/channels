import { useEffect, useRef, useState } from "react"

import type { Actions, SendExtras, Where } from "~/model"

export function useLookup<T>(subject: string) {
  const [busy, setBusy] = useState(false)
  const going = useRef<symbol | null>(null)
  const cancel = () => {
    going.current = null
    setBusy(false)
  }
  useEffect(
    () => () => {
      going.current = null
      setBusy(false)
    },
    [subject]
  )
  const look = (ask: () => Promise<T | null>, found: (it: T) => void) => {
    if (going.current) return
    const mine = Symbol()
    going.current = mine
    setBusy(true)
    void ask().then((it) => {
      if (going.current !== mine) return
      cancel()
      if (it !== null) found(it)
    })
  }
  return { busy, look, cancel }
}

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
