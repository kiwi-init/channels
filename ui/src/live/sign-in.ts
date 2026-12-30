let turn = 0

export function signInTurn(): { over: () => boolean } {
  const mine = turn
  return { over: () => mine !== turn }
}

export const endSignIn = (): void => void turn++
