import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { Live } from "@kiwi/core/client.ts";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import { PERMISSION_CHOICES, type PermissionSettled } from "@kiwi/core/permission.ts";
import { permissionReply } from "@kiwi/core/permission-answers.ts";
import type { Kind, Message, Payload } from "@kiwi/core/protocol.ts";
import { fold, type Roster } from "@kiwi/core/state.ts";
import { runAgent } from "../src/agent/shared.ts";
import { askPermission, holdSession, type Asking } from "../src/hooks/permission.ts";
import { pendingCall } from "../src/hooks/permission-call.ts";

const home = mkdtempSync(join(tmpdir(), "kiwi-permission-ask-"));
const was = process.env.KIWI_HOME;
const ids: Record<string, Identity> = {};
let roster: Roster;

beforeAll(async () => {
  process.env.KIWI_HOME = home;
  for (const n of ["ada", "bea", "dev"]) ids[n] = await generateIdentity(n);
  roster = [
    { name: "ada", pk: ids.ada!.pk, owner: true, at: 0, active: true, kind: "human", sponsor: { user: "u-ada", name: "Ada" } },
    { name: "bea", pk: ids.bea!.pk, owner: false, at: 1, active: true, kind: "human", sponsor: { user: "u-bea", name: "Bea" } },
    { name: "dev", pk: ids.dev!.pk, owner: false, at: 2, active: true, kind: "agent", sponsor: { user: "u-bea", name: "Bea" } },
  ];
});

afterAll(() => {
  if (was === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = was;
  rmSync(home, { recursive: true, force: true });
});

type Extra = Partial<Pick<Payload, "id" | "to" | "re" | "esc" | "choices" | "permission" | "perm">>;

const within = <T>(p: Promise<T>, ms = 3000): Promise<T | "still waiting"> => Promise.race([p, Bun.sleep(ms).then(() => "still waiting" as const)]);

function relay(onClose: Effect.Effect<void> = Effect.void, onRead: (readsSinceAnswer: number) => void = () => {}) {
  const log: Message[] = [];
  const missing = new Map<number, number>();
  const replies: { re: number; settled: PermissionSettled | undefined }[] = [];
  const frames = Effect.runSync(Queue.unbounded<Live>());
  let withheld = 0;
  let answered = false;
  let reads = 0;
  const view = () => {
    if (answered) onRead(++reads);
    const messages = log.filter((m) => {
      const left = missing.get(m.seq) ?? 0;
      if (!left) return true;
      missing.set(m.seq, left - 1);
      withheld++;
      return false;
    });
    return { messages, state: fold(messages, roster) };
  };
  const post = async (from: string, kind: Kind, body: string, extra: Extra, readsMissing = 0) => {
    const ts = Date.now();
    const p = await sign(ids[from]!, { v: 1 as const, id: crypto.randomUUID(), from, kind, body, ...extra, ts });
    const m: Message = { ...p, seq: log.length + 1, rts: ts, sigOk: await verify(p) };
    if (readsMissing) missing.set(m.seq, readsMissing);
    log.push(m);
    return m;
  };
  const session: Asking = {
    me: "dev",
    owe: () => {},
    state: () => Effect.sync(view),
    escalate: (body, _re, _handoff, ask = {}) =>
      Effect.promise(async () => {
        const to = ["bea", "ada"];
        const m = await post("dev", "blocking", body, {
          to,
          esc: true,
          ...(ask.choices ? { choices: ask.choices } : {}),
          ...(ask.id ? { id: ask.id } : {}),
          ...(ask.permission ? { permission: ask.permission } : {}),
        });
        return { seq: m.seq, to, also: [], lead: null, tell: null };
      }),
    reply: (seq, _body, _kind, _imgs, extra = {}) => Effect.sync(() => (replies.push({ re: seq, settled: extra.settled }), log.length)),
    ch: { fx: { head: () => Effect.succeed(log.length), live: () => Stream.fromQueue(frames).pipe(Stream.ensuring(onClose)) } },
  };
  const answer = async (allow: boolean, readsMissing = 0) => {
    for (let n = 0; n < 200 && !log.some((m) => m.permission); n++) await Bun.sleep(10);
    const ask = log.find((m) => m.permission)!;
    const perm = permissionReply(ask, allow, fold(log, roster))!;
    const m = await post("bea", "msg", allow ? PERMISSION_CHOICES[0] : PERMISSION_CHOICES[1], { to: ["dev"], re: [ask.seq], perm }, readsMissing);
    answered = true;
    Effect.runSync(Queue.offer(frames, { _tag: "Message", message: m }));
    return m;
  };
  return { session, replies, answer, withheld: () => withheld };
}

let prompts = 0;
function prompt(session: string) {
  const transcript = join(home, `t${prompts}.jsonl`);
  const id = `toolu_${String(prompts++).padStart(4, "0")}`;
  const input = { command: "touch made.txt", description: "Create a file" };
  writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { id: `msg_${id}`, content: [{ type: "tool_use", id, name: "Bash", input }] } }) + "\n");
  const held = holdSession(session)!;
  return {
    held,
    answeredInTerminal: () => appendFileSync(transcript, JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "done" }] } }) + "\n"),
    run: (s: Asking) =>
      runAgent(
        askPermission(s, { tool_name: "Bash", tool_input: input, cwd: "/srv/app" }, pendingCall(transcript, "Bash", input)!, transcript, null, held).pipe(Effect.ensuring(Effect.sync(held.release))),
      ),
  };
}

describe("the permission hook's wait for an answer", () => {
  test("an answer the fold doesn't hold yet when its frame comes is read again until it does, and decided on the fold's copy", async () => {
    const r = relay();
    const p = prompt("sess-lag");
    const decided = p.run(r.session);
    await r.answer(true, 2);
    expect(await within(decided)).toEqual({ decision: "allow", by: "bea" });
    expect(r.withheld()).toBe(2);
  });

  test("a newer prompt that starts while the wait winds down gets nothing printed for the old one: the last check runs after it has closed", async () => {
    const r = relay(Effect.promise(() => Bun.sleep(200)).pipe(Effect.andThen(Effect.sync(() => void holdSession("sess-late")))));
    const p = prompt("sess-late");
    const decided = p.run(r.session);
    await r.answer(false);
    expect(await within(decided)).toBeNull();
    expect(r.replies.map((x) => x.settled)).toEqual(["terminal"]);
  });

  test("an answer in the terminal while the wait winds down gets nothing printed for the app's answer: the last check reads the transcript after the wait has closed", async () => {
    let answeredInTerminal = () => {};
    const r = relay(Effect.sync(() => answeredInTerminal()));
    const p = prompt("sess-answered");
    answeredInTerminal = p.answeredInTerminal;
    const decided = p.run(r.session);
    await r.answer(false);
    expect(await within(decided)).toBeNull();
    expect(r.replies.map((x) => x.settled)).toEqual(["terminal"]);
  });

  test("a signal after the wait has closed doesn't kill the hook mid-reply: it closes the ask, prints nothing and lets go of its listeners", async () => {
    const r = relay(Effect.void, (reads) => {
      if (reads === 2) process.emit("SIGTERM");
    });
    const p = prompt("sess-signal");
    const decided = p.run(r.session);
    await r.answer(true);
    expect(await within(decided)).toBeNull();
    expect(r.replies.map((x) => x.settled)).toEqual(["ended"]);
    expect(process.listenerCount("SIGTERM")).toBe(0);
  });
});
