let handing = false

export function handBack(target: HTMLElement | null): void {
  handing = true
  try {
    target?.focus({ preventScroll: true })
  } finally {
    handing = false
  }
}

export const handingBack = (): boolean => handing
