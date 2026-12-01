import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { fileId, holds, type FileId } from "../scripts/eb-keys-probe.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-probe-fd-"));

function open(name: string): number {
  const p = path.join(dir, name);
  fs.writeFileSync(p, name);
  return fs.openSync(p, "r");
}

function idOf(fd: number): FileId {
  const id = fileId(fd);
  if (!id) throw new Error(`nothing open at fd ${fd}`);
  return id;
}

test("the probe finds the channel while its number still holds it, as when the runtime never moved it", () => {
  const channel = open("channel");
  expect(holds(channel, idOf(channel))).toBe(true);
  fs.closeSync(channel);
});

test("once the channel moves, another file at its old number is not the channel, so a runtime that opens one there still passes", () => {
  const channel = open("moving");
  const id = idOf(channel);
  const moved = fs.openSync(`/dev/fd/${channel}`, "r");
  fs.closeSync(channel);
  const other = open("other");
  expect(holds(moved, id)).toBe(true);
  expect(holds(other, id)).toBe(false);
  expect(holds(channel, id)).toBe(false);
  fs.closeSync(moved);
  fs.closeSync(other);
});

test.if(process.platform === "darwin")("on macOS a socket's identity tells it from another socket and matches its /dev/fd copy", () => {
  const perl = `use Socket; socketpair(my $a, my $b, AF_UNIX, SOCK_STREAM, PF_UNSPEC) or die "socketpair: $!"; open(my $d, "+<", "/dev/fd/" . fileno($a)) or die "dev fd: $!"; print join(",", map { join(":", (stat $_)[0, 1]) } ($a, $b, $d)), "\\n";`;
  const r = spawnSync("/usr/bin/perl", ["-e", perl], { encoding: "utf8" });
  expect(r.stderr).toBe("");
  const [a, b, d] = r.stdout.trim().split(",");
  expect(a).not.toBe(b);
  expect(a).toBe(d);
  expect(a?.endsWith(":0")).toBe(false);
});
