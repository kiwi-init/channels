import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { generateIdentity } from "@kiwi/core/identity.ts";
import { startRelay } from "../src/relay/bun.ts";

const CHANGE_COUNTER_AT = 24;
const WAL_HEADER = 32;
const FRAME_HEADER = 24;

const savesOf = (file: string): number => readFileSync(file).readUInt32BE(CHANGE_COUNTER_AT);

function savesInWal(file: string): number {
  const wal = readFileSync(file);
  const frame = FRAME_HEADER + wal.readUInt32BE(8);
  let saves = 0;
  for (let at = WAL_HEADER; at + frame <= wal.length; at += frame) if (wal.readUInt32BE(at + 4) > 0) saves++;
  return saves;
}

test("a new relay folder and a new channel are set up in a few disk writes, not one per table, so a slow disk doesn't hold them up (#3430)", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "kiwi-relay-setup-"));
  const server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  try {
    expect(savesOf(join(dataDir, "people.sqlite"))).toBeLessThanOrEqual(2);
    const owner = await generateIdentity("ana");
    const { access } = await Channel.create(server.url.origin, owner, { name: "docs", kind: "human" }, []);
    const saves = savesInWal(join(dataDir, `${new Channel(access, server.url.origin, owner).roomId}.sqlite-wal`));
    expect(saves).toBeGreaterThan(0);
    expect(saves).toBeLessThanOrEqual(5);
  } finally {
    server.stop(true);
    rmSync(dataDir, { recursive: true, force: true });
  }
});
