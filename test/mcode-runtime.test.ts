import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { closeSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcodeActivity } from "../src/harness.ts";
import { boundMcodeSession, mcodePaneTitle, savedMcodeSession } from "../src/mcode.ts";
import { processStart } from "../src/pid.ts";
import { planUp } from "../src/up/plan.ts";

const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "kiwi-mcode-runtime-")));
const id = "mvs_27c0c68fd22d40e49dd4ff3c67ce65a0";
const history = "2026/12/04/14-54-43-454-session_bXZzXzI3YzBjNjhmZDIyZDQwZTQ5ZGQ0ZmYzYzY3Y2U2NWEw";
const session = { id, dataDir };
const updatedAt = 1796396084008;
const sqlite = join(dataDir, "v2", "sqlite");
const transcript = join(dataDir, "v2", "sessions", history);
const logs = join(dataDir, "v2", "observability", "logs", "sessions", id);
mkdirSync(sqlite, { recursive: true });
mkdirSync(transcript, { recursive: true });
mkdirSync(logs, { recursive: true });

writeFileSync(
  join(transcript, "messages.jsonl"),
  `${JSON.stringify({ message: { role: "assistant", model: "kiwi-probe", provider: "custom_provider:kiwi-probe", stopReason: "stop", timestamp: 1796396083946 } })}\n`,
);
const db = new Database(join(sqlite, "runtime-state.sqlite"));
db.run("CREATE TABLE local_runtime_sessions (session_id TEXT PRIMARY KEY, workspace_dir TEXT, history_relative_dir TEXT, title TEXT, status TEXT, updated_at_ms INTEGER, archived INTEGER)");
db.run("CREATE TABLE local_runtime_turn_ingress (session_id TEXT, status TEXT, accepted_at_ms INTEGER)");
db.run("INSERT INTO local_runtime_sessions VALUES (?, ?, ?, 'Reply kiwi probe.', 'idle', ?, 0)", [id, dataDir, history, updatedAt]);
db.run("INSERT INTO local_runtime_turn_ingress VALUES (?, 'accepted', ?)", [id, updatedAt - 100]);

afterAll(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test("uses mcode's session state and assistant model and ignores an old accepted turn in an idle session", () => {
  expect(mcodeActivity(session)).toEqual({ state: "idle", since: updatedAt, model: "kiwi-probe" });
  const stored = savedMcodeSession(session);
  if (!stored) throw new Error("mcode session is missing");
  expect(mcodePaneTitle(session, stored)).toBe("Ready | Reply kiwi probe. | MCode");
  db.run("UPDATE local_runtime_sessions SET status = 'started' WHERE session_id = ?", [id]);
  expect(mcodeActivity(session)).toEqual({ state: "working", model: "kiwi-probe" });
  db.run("UPDATE local_runtime_sessions SET status = 'idle' WHERE session_id = ?", [id]);
  expect(mcodeActivity({ id: `${id}0`, dataDir })).toBeUndefined();
});

test.if(process.platform === "linux")("an old process start or an absent session descriptor cannot report mcode activity", () => {
  const started = processStart(process.pid) ?? undefined;
  expect(boundMcodeSession(process.pid, started)).toBeNull();
  const fd = openSync(join(logs, "runtime-12-04.log"), "a");
  try {
    expect(boundMcodeSession(process.pid, started)).toEqual(session);
    expect(boundMcodeSession(process.pid, "old-process-start")).toBeNull();
  } finally {
    closeSync(fd);
  }
  expect(boundMcodeSession(process.pid, started)).toBeNull();
});

test.if(process.platform === "linux")("Bring agents back offers only a recorded mcode session in its saved workspace", () => {
  const plans = planUp(
    {
      channels: { test: { roomId: "room", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-x" } },
      bindings: {
        [dataDir]: [
          { alias: "test", as: "resumable", harness: "mcode", mcode: session },
          { alias: "test", as: "unrecorded", harness: "mcode" },
        ],
        [transcript]: { alias: "test", as: "wrong-workspace", harness: "mcode", mcode: session },
      },
    },
    () => ({ kind: "dead" }),
  );
  expect(plans.map(({ as, kind }) => [as, kind])).toEqual([
    ["resumable", "restore"],
    ["unrecorded", "tool"],
    ["wrong-workspace", "tool"],
  ]);
});
