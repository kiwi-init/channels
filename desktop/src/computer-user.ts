import os from "node:os";

export function computerUser(): string | undefined {
  try {
    return os.userInfo().username || undefined;
  } catch {
    // An account with no entry in the user database has no name to offer; the UI picks one instead.
    return undefined;
  }
}
