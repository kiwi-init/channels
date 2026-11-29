import { expect, test } from "bun:test";
import type { Message } from "../packages/core/src/protocol.ts";
import { fold } from "../packages/core/src/state.ts";
import { folded } from "../packages/core/src/state/fold-on.ts";
import { roster, stream } from "./fold-stream.ts";

test("a new message keeps every member and task it didn't change as the same object", () => {
  let kept = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const { messages, times } = stream(seed, 140);
    const people = roster();
    const now = times.at(-1)!;
    const f = folded(messages, people, now);
    const before = f.state;
    const last = messages.at(-1)!;
    const chat = { ...last, id: `shared-${seed}`, seq: last.seq + 1, kind: "msg", body: "one more", from: "win", pk: "w".repeat(43), ts: now + 1, rts: now + 1, room: "general" } as Message;
    delete (chat as Partial<Message>).ev;
    const after = f.next([chat], now + 1);
    if (!after) continue;
    expect(after).toEqual(fold([...messages, chat], people, now + 1));
    for (const [name, member] of after.members) {
      if (Bun.deepEquals(member, before.members.get(name))) {
        expect(member).toBe(before.members.get(name)!);
        kept++;
      }
    }
    for (const [id, task] of after.tasks) if (Bun.deepEquals(task, before.tasks.get(id))) expect(task).toBe(before.tasks.get(id)!);
  }
  expect(kept).toBeGreaterThan(12);
});
