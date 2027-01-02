import fs from "node:fs";
import path from "node:path";

export interface IconImage {
  size: number;
  png: Buffer;
}

export const SIZES = [16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 128, 256];
const RT_ICON = 3n;
const RT_GROUP_ICON = 14n;
const GROUP_ID = 1n;
const NEUTRAL = 0;
const HEADER_BYTES = 6;
const FILE_ENTRY_BYTES = 16;
const GROUP_ENTRY_BYTES = 14;

export const iconImages = (dir: string): IconImage[] => SIZES.map((size) => ({ size, png: fs.readFileSync(path.join(dir, `${size}x${size}.png`)) }));

function directory(images: IconImage[], entryBytes: number, where: (entry: Buffer, index: number) => void): Buffer {
  const out = Buffer.alloc(HEADER_BYTES + entryBytes * images.length);
  out.writeUInt16LE(1, 2);
  out.writeUInt16LE(images.length, 4);
  for (const [i, { size, png }] of images.entries()) {
    const entry = out.subarray(HEADER_BYTES + entryBytes * i, HEADER_BYTES + entryBytes * (i + 1));
    entry.writeUInt8(size % 256, 0);
    entry.writeUInt8(size % 256, 1);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    where(entry, i);
  }
  return out;
}

export function iconFile(images: IconImage[]): Buffer {
  let at = HEADER_BYTES + FILE_ENTRY_BYTES * images.length;
  const head = directory(images, FILE_ENTRY_BYTES, (entry, i) => {
    entry.writeUInt32LE(at, 12);
    at += images[i]?.png.length ?? 0;
  });
  return Buffer.concat([head, ...images.map((m) => m.png)]);
}

export const iconGroup = (images: IconImage[]): Buffer => directory(images, GROUP_ENTRY_BYTES, (entry, i) => void entry.writeUInt16LE(i + 1, 12));

export async function setExeIcon(file: string, images: IconImage[]): Promise<void> {
  const { dlopen } = await import("bun:ffi");
  const kernel32 = dlopen("kernel32.dll", {
    BeginUpdateResourceW: { args: ["ptr", "i32"], returns: "u64" },
    UpdateResourceW: { args: ["u64", "u64", "u64", "u16", "ptr", "u32"], returns: "i32" },
    EndUpdateResourceW: { args: ["u64", "i32"], returns: "i32" },
  }).symbols;
  const update = kernel32.BeginUpdateResourceW(Buffer.from(`${file}\0`, "utf16le"), 0);
  if (!update) throw new Error(`Windows couldn't open ${file} to set its icon`);
  const resources: [bigint, bigint, Buffer][] = [...images.map((m, i): [bigint, bigint, Buffer] => [RT_ICON, BigInt(i + 1), m.png]), [RT_GROUP_ICON, GROUP_ID, iconGroup(images)]];
  const written = resources.every(([type, id, data]) => kernel32.UpdateResourceW(update, type, id, NEUTRAL, data, data.length) !== 0);
  if (kernel32.EndUpdateResourceW(update, written ? 0 : 1) === 0 || !written) throw new Error(`Windows couldn't write the icon into ${file}`);
}
