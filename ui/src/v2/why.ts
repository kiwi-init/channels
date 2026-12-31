import "~/i18n/en/v2"
import { t } from "~/i18n/i18n"

const OS_WORDS: Record<string, Parameters<typeof t>[0]> = {
  ENOENT: "v2.new.why.missing",
  ENOTDIR: "v2.new.why.missing",
  EACCES: "v2.new.why.denied",
  EPERM: "v2.new.why.denied",
  EROFS: "v2.new.why.denied",
}

export function plainWhy(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  const code = /\b(E[A-Z]{3,9})\b/.exec(text)?.[1]
  const words = code ? OS_WORDS[code] : undefined
  return words ? t(words) : text
}
