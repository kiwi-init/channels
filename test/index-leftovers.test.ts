import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ChannelIdentityView } from "../desktop/src/bridge.ts";
import { sweepLeftIndexes } from "../desktop/src/search-files.ts";
import { indexName } from "../desktop/src/seats.ts";
import { keptIndexes, openStore } from "../desktop/src/store.ts";
import { bunKeysWorker } from "./bun-workers.ts";

const dir = mkdtempSync(join(tmpdir(), "kiwi-left-indexes-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ROOM = { here: "a".repeat(32), aside: "b".repeat(32), left: "c".repeat(32) };
const seat = (roomId: string): ChannelIdentityView => ({ label: "me", pk: "pk_me-1", sk: "sk", code: "code", roomId });
const here = indexName(ROOM.here, "pk_me-1");
const aside = indexName(ROOM.aside, "pk_me-1");
const left = indexName(ROOM.left, "pk_me-1");
const foreign = ["notes.txt", "room-1.idx", `${ROOM.left}.idx`, `${left}.bak`, `old-${left}`];

function folder(name: string): string {
  const at = join(dir, name, "search");
  mkdirSync(at, { recursive: true });
  for (const f of [here, `${here}.4242.tmp`, aside, left, `${left}.4242.tmp`, ...foreign]) writeFileSync(join(at, f), "x");
  return at;
}

const opened = (read: Parameters<typeof openStore>[0]["load"]): void => openStore({ where: () => "memory", load: read, save: () => {} });

describe("search indexes of channels people left earlier", () => {
  test("the app's own process clears them at its start, and keeps every other file", async () => {
    opened(() => ({ ok: true, file: { channels: [seat(ROOM.here)], aside: [{ ...seat(ROOM.aside), label: 7 }] } as never, resave: false }));
    const at = folder("start");
    const worker = bunKeysWorker();
    try {
      worker.post({ to: "host", m: { type: "init", relay: "https://relay.invalid", dir: join(dir, "start"), indexes: keptIndexes(), seats: [], person: null, mine: [], signedOut: false } });
      for (let i = 0; i < 500 && readdirSync(at).includes(left); i++) await Bun.sleep(10);
      expect(readdirSync(at).sort()).toEqual([here, `${here}.4242.tmp`, aside, ...foreign].sort());
    } finally {
      worker.kill();
    }
  });

  test("keys that can't be read never look like no channels, and an empty list clears nothing", async () => {
    const at = folder("broken");
    const before = readdirSync(at);
    opened(() => ({ ok: true, file: { channels: [seat(ROOM.here)] } as never, resave: false }));
    expect(keptIndexes()).toEqual([here]);
    opened(() => ({ ok: false, why: "the keyring is locked" }));
    expect(keptIndexes()).toEqual([]);
    await sweepLeftIndexes(at, keptIndexes());
    expect(readdirSync(at)).toEqual(before);
  });
});
