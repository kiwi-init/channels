let next: { code: string; seq: number } | null = null

export function replyNextTo(code: string, seq: number): void {
  next = { code, seq }
}

export const replyWaiting = (code: string): number | null => (next?.code === code ? next.seq : null)

export function replyTaken(code: string): void {
  if (next?.code === code) next = null
}
