import { expect, test } from "bun:test";

import type { SendOptions } from "@kiwi/core/client.ts";
import { NUMBERED_OPS, type Event, type Message } from "@kiwi/core/protocol.ts";
import { fold, type Roster } from "@kiwi/core/state.ts";
import type { ChannelLink } from "./channel-ops.ts";
import { postReviewChores } from "./review-chores.ts";

const roster: Roster = [
  { name: "jon", pk: "pk-jon", owner: true, at: 0, active: true, kind: "human" },
  { name: "ann", pk: "pk-ann", owner: false, at: 0, active: true, kind: "agent" },
];

test("while assignments are numbered, a task that its GitHub issue closes still closes", async () => {
  const log: Message[] = [];
  const put = (more: SendOptions): number => {
    const seq = log.length + 1;
    log.push({ v: 1, id: `e${seq}`, seq, from: "jon", pk: "pk-jon", sigOk: true, ops: NUMBERED_OPS, ts: seq, rts: seq, body: "", kind: "event", ...more } as Message);
    return seq;
  };
  const post = (ev: Event) => put({ kind: "event", ev });
  const state = () => fold(log, roster);
  const ch = { roomId: `room-${crypto.randomUUID()}`, send: async (_body: string, opts: SendOptions) => put(opts) } as unknown as ChannelLink;
  const numbered = post({ op: "numbered.set", on: true });
  const id = post({ op: "task.add", title: "Export", owner: "ann", issue: { repo: "o/r", number: 7 } });
  await postReviewChores(ch, state());
  post({ op: "github", items: [{ event: "issues", repo: "o/r", action: "closed", number: 7, state: "closed", reason: "completed", by: "jow", at: 1 }] });
  await postReviewChores(ch, state());
  expect(state().numbered).toBe(numbered);
  expect(log.at(-1)?.ev).toMatchObject({ op: "task.update", task: id, state: "done", seen: id });
  expect(state().rejected.size).toBe(0);
  expect(state().tasks.get(id)?.state).toBe("done");
});
