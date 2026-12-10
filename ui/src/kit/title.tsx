import { Fragment } from "react"
import { useNicknames } from "~/nav"
import { inlineRuns } from "~/specs/read"
import { wordsPlain, type Words } from "~/words"

const SPEC_PREFIX = /^\s*spec\s*#?\d+\s*[:·—–-]\s*/i

export const bareTitle = (text: string): string => text.replace(SPEC_PREFIX, "") || text

export function Title({ value, bare }: { value: Words; bare?: boolean }) {
  const plain = wordsPlain(value, useNicknames())
  return (
    <>
      {inlineRuns(bare ? bareTitle(plain) : plain).map((r, i) =>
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

const TAIL = 7
const SPLIT_FROM = 20

export function splitTail(name: string): readonly [string, string] | null {
  return name.length > SPLIT_FROM ? [name.slice(0, -TAIL), name.slice(-TAIL)] : null
}

export function EndsShown({ value, className }: { value: string; className: string }) {
  const parts = splitTail(value)
  if (!parts) return <span className={className}>{value}</span>
  return (
    <span className={`${className} ends-shown`} title={value}>
      <span>{parts[0]}</span>
      <span>{parts[1]}</span>
    </span>
  )
}
