import { lazy, memo, Suspense, useCallback, useContext, useMemo, useRef, useState } from "react"

import { useHug } from "~/chat/hug"
import { linked, useMentionParser } from "~/chat/linked"
import type { Draw } from "~/chat/markdown"
import { parseKey, parsedFor } from "~/chat/parsed"
import { loadMarkdown, markdownNow, parsedOnceLoaded } from "~/chat/markdown-load"
import { FeedRevealed } from "~/chat/revealed"
import type { ASTNode } from "react-native-enriched-markdown/lib/typescript/src/web/types"
import { useAct } from "~/nav"
import { type Words, wordsPlain, wordsRaw } from "~/words"
import { personGo } from "~/person-go"

const Markdown = lazy(loadMarkdown)

export const Body = memo(function Body({
  text,
  seq,
  names,
  tasks,
  onImage,
  onMessage,
  onPage,
  draw,
  hug = false,
  at,
}: {
  text: Words
  seq: number
  names: ReadonlyMap<string, string>
  tasks: ReadonlySet<number>
  onImage: (url: string, alt: string) => void
  onMessage: (seq: number) => void
  onPage?: (url: string) => void
  draw?: Draw
  hug?: boolean
  at?: number
}) {
  const { go, now } = useAct()
  const parser = useMentionParser()
  const { markdown } = useMemo(() => ({ parser, markdown: linked(wordsRaw(text), names, tasks, seq) }), [parser, text, names, tasks, seq])
  const revealed = useContext(FeedRevealed)
  const [shown, setShown] = useState<ASTNode | undefined>(() => parsedFor(parseKey(markdown, at)) ?? (revealed?.current ? parsedOnceLoaded(markdown, at) : undefined))
  const [View] = useState(() => markdownNow() ?? Markdown)
  const onShown = useCallback((ast: ASTNode) => setShown(ast), [])
  const box = useRef<HTMLDivElement>(null)
  useHug(box, hug, shown ?? markdown)
  const onMention = useCallback(
    (name: string) => {
      const open = now?.().channel ?? null
      go(open ? personGo(open, name) : { to: "modal", modal: { kind: "person", name } })
    },
    [go, now]
  )
  const onTask = useCallback((task: number) => go({ to: "task", task }), [go])
  return (
    <div className="msg-text" ref={box}>
      {!draw && !shown && !parsedFor(parseKey(markdown, at)) && <p className="md-plain">{wordsPlain(text, names)}</p>}
      <Suspense fallback={null}>
        <View markdown={markdown} at={at} onMention={onMention} onTask={onTask} onMessage={onMessage} onImage={onImage} onShown={onShown} onPage={onPage} draw={draw} />
      </Suspense>
    </div>
  )
})
