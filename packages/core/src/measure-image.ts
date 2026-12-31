import { fromBase64 } from "./crypto.ts";
import { pictureSizeOf, type PictureSize } from "./picture-size.ts";

const ORIENTATION = 0x0112;

const word = (raw: Uint8Array, at: number, length: number): string => String.fromCharCode(...raw.subarray(at, at + length));

function isTurned(view: DataView, start: number, end: number): boolean {
  const little = view.getUint16(start) === 0x4949;
  const list = start + view.getUint32(start + 4, little);
  const count = view.getUint16(list, little);
  for (let i = 0; i < count; i++) {
    const entry = list + 2 + i * 12;
    if (entry + 12 > end) return false;
    if (view.getUint16(entry, little) !== ORIENTATION) continue;
    const orientation = view.getUint16(entry + 8, little);
    return orientation >= 5 && orientation <= 8;
  }
  return false;
}

const isFrame = (marker: number): boolean => marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

function jpeg(raw: Uint8Array, view: DataView): PictureSize | null {
  let turned = false;
  let at = 2;
  while (view.getUint8(at) === 0xff) {
    const marker = view.getUint8(at + 1);
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (marker === 0xda) return null;
    const length = view.getUint16(at + 2);
    const end = at + 2 + length;
    if (length < 2 || end > raw.length) return null;
    if (marker === 0xe1 && word(raw, at + 4, 6) === "Exif\0\0") turned = isTurned(view, at + 10, end);
    if (isFrame(marker)) {
      if (length < 11 || length !== 8 + 3 * view.getUint8(at + 9)) return null;
      const height = view.getUint16(at + 5);
      const width = view.getUint16(at + 7);
      return turned ? { width: height, height: width } : { width, height };
    }
    at = end;
  }
  return null;
}

function webp(raw: Uint8Array, view: DataView): PictureSize | null {
  const kind = word(raw, 12, 4);
  const length = view.getUint32(16, true);
  if (kind === "VP8X" && length === 10 && raw.length >= 30) return { width: (view.getUint32(23, true) >>> 8) + 1, height: (view.getUint32(26, true) >>> 8) + 1 };
  if (kind === "VP8L" && length >= 5 && view.getUint8(20) === 0x2f) {
    const bits = view.getUint32(21, true);
    return bits >>> 29 === 0 ? { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 } : null;
  }
  if (kind === "VP8 " && length >= 10 && word(raw, 23, 3) === "\x9d\x01\x2a") return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
  return null;
}

function read(raw: Uint8Array): PictureSize | null {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (word(raw, 0, 16) === "\x89PNG\r\n\x1a\n\0\0\0\rIHDR") return raw.length >= 33 ? { width: view.getUint32(16), height: view.getUint32(20) } : null;
  if (/^GIF8[79]a$/.test(word(raw, 0, 6))) return raw.length >= 13 ? { width: view.getUint16(6, true), height: view.getUint16(8, true) } : null;
  if (word(raw, 0, 4) === "RIFF" && word(raw, 8, 4) === "WEBP") return webp(raw, view);
  return raw[0] === 0xff && raw[1] === 0xd8 ? jpeg(raw, view) : null;
}

export function measureImage(data: string): PictureSize | null {
  try {
    return pictureSizeOf(read(fromBase64(data)));
  } catch {
    // Cut short or not an image after all: it goes out without a size, as before.
    return null;
  }
}
