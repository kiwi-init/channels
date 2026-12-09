import { Fragment } from "react"
import { useNicknames } from "~/nav"
import { inlineRuns } from "~/specs/read"
import { wordsPlain, type Words } from "~/words"

export function Title({ value }: { value: Words }) {
  return (
    <>
      {inlineRuns(wordsPlain(value, useNicknames())).map((r, i) =>
        r.kind === "code" ? (
          <code key={i} className="title-code">
            {r.text}
          </code>
        ) : (
          <Fragment key={i}>{r.text}</Fragment>
        )
      )}
    </>
  )
}
