import type { ListNote } from "@kiwi/core/list-notes.ts";
import { daemonSock } from "./daemon.ts";
import { tryHello } from "./daemon/rpc.ts";
import { listSplit } from "./machine.ts";

export async function listNotesHere(): Promise<ListNote[]> {
  const told = (await tryHello(daemonSock()))?.listNotes ?? [];
  return [...(listSplit() ? ["split" as const] : []), ...told.filter((n) => n !== "split")];
}
