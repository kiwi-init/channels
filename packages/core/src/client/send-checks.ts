import type { SendAfter } from "../protocol.ts";

export function decisionNeedsStep(choices: readonly string[] | undefined): boolean {
  if (choices?.length !== 2) return false;
  const [done, waiting] = choices.map((choice) =>
    choice
      .replace(/^[A-Z]\s*[:.)-]\s*/i, "")
      .trim()
      .toLowerCase(),
  );
  return /^done(?:\s|$)/.test(done!) && /^not yet(?:\s|$)/.test(waiting!);
}

export const wellFormedAfter = (x: SendAfter): boolean => Number.isSafeInteger(x.head) && x.head >= 0 && Number.isSafeInteger(x.at) && x.at >= 0;
