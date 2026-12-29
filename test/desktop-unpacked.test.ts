import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dropUnpackedCopy, unpackedCopy } from "../desktop/src/unpacked.ts";

const COPY = `appimage_extracted_${"a1".repeat(16)}`;

test.skipIf(process.platform === "win32")("quitting deletes the copy the AppImage runtime unpacked, and nothing else", () => {
  const tmp = mkdtempSync(join(tmpdir(), "unpacked-"));
  try {
    const dir = join(tmp, COPY);
    mkdirSync(join(dir, "resources"), { recursive: true });
    writeFileSync(join(dir, "channels"), "");
    writeFileSync(join(tmp, "kept"), "");
    dropUnpackedCopy({ APPDIR: dir, APPIMAGE: "/home/x/Channels.AppImage" }, join(dir, "channels"));
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(tmp, "kept"))).toBe(true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("a mounted AppImage, another app's copy and an installed app have no copy to delete", () => {
  const image = "/home/x/Channels.AppImage";
  expect(unpackedCopy({ APPDIR: "/tmp/.mount_ChanneXYZ", APPIMAGE: image }, "/tmp/.mount_ChanneXYZ/channels")).toBeNull();
  expect(unpackedCopy({ APPDIR: `/tmp/${COPY}`, APPIMAGE: image }, "/opt/channels/channels")).toBeNull();
  expect(unpackedCopy({ APPDIR: `/tmp/${COPY}` }, `/tmp/${COPY}/channels`)).toBeNull();
  expect(unpackedCopy({}, "/opt/channels/channels")).toBeNull();
});
