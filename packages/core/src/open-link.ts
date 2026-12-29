export type OpenItem = { ask: number } | { task: number };

export interface OpenAt {
  channel: string;
  item: OpenItem | null;
}

const TAG = "[0-9a-f]{32}";
const N = "[1-9]\\d{0,14}";
const WHOLE = new RegExp(`^kiwi://open/(${TAG})/?(?:\\?(?:ask=(${N})|task=T(${N})))?$`);

export async function openTag(roomId: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`kiwi://open/ ${roomId}`)));
  return Array.from(digest.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function openLink(channel: string, item?: OpenItem): string {
  const at = item === undefined ? "" : "ask" in item ? `?ask=${item.ask}` : `?task=T${item.task}`;
  return `kiwi://open/${channel}${at}`;
}

export function openAt(url: string): OpenAt | null {
  const m = WHOLE.exec(url.trim());
  if (!m?.[1]) return null;
  const ask = m[2] === undefined ? null : Number(m[2]);
  const task = m[3] === undefined ? null : Number(m[3]);
  if (ask !== null) return Number.isSafeInteger(ask) ? { channel: m[1], item: { ask } } : null;
  if (task !== null) return Number.isSafeInteger(task) ? { channel: m[1], item: { task } } : null;
  return { channel: m[1], item: null };
}
