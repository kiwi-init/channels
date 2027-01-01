import { escapeText, notePage } from "./note-page.ts";

export const KEYRING_GRACE_MS = 2_000;

export const ASK_AGAIN_URL = "views://internal/kiwi-ask-again";

export function openedWithin(opening: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  return Promise.race([opening.then(() => true), late]).finally(() => clearTimeout(timer));
}

export function keyringPage(index: string, platform: NodeJS.Platform): string {
  const [title, detail] =
    platform === "darwin"
      ? ["Waiting for your keychain", "Channels keeps its keys in your keychain. Answer the keychain's prompt, and Channels opens."]
      : ["Waiting for your keyring", "Channels keeps its keys in your keyring (GNOME Keyring or KDE Wallet). Unlock it in the prompt your desktop shows, and Channels opens."];
  return notePage(index, "status", `<h1>${escapeText(title)}</h1>\n<p>${escapeText(detail)}</p>\n<p class="hint">No prompt? It may be behind this window.</p>`);
}
