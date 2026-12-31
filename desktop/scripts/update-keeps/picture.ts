import { randomInt } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";

import type { Locator } from "playwright-core";

const SIDE = 8;
const BLOCK = 32;
const LEVELS = [16, 128, 240];

export interface Picture {
  png: Buffer;
  colours: string[];
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([size, body, sum]);
}

const level = (value: number): number => LEVELS.reduce((best, l) => (Math.abs(l - value) < Math.abs(best - value) ? l : best));

const nearest = (rgb: readonly number[]): string => rgb.map(level).join(" ");

export function madePicture(): Picture {
  const blocks = Array.from({ length: SIDE * SIDE }, () => [0, 0, 0].map(() => LEVELS[randomInt(LEVELS.length)] ?? 0));
  const width = SIDE * BLOCK;
  const rows = Array.from({ length: width }, (_, y) => Buffer.from([0, ...Array.from({ length: width }, (_, x) => blocks[Math.floor(y / BLOCK) * SIDE + Math.floor(x / BLOCK)] ?? []).flat()]));
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(width, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
  return { png, colours: blocks.map(nearest) };
}

export async function blocksOff(shown: Locator, picture: Picture, timeout: number): Promise<number> {
  const middles = await shown.evaluate(
    async (el, side) => {
      if (!(el instanceof HTMLImageElement)) throw new Error("it isn't an image");
      await el.decode();
      const canvas = document.createElement("canvas");
      canvas.width = el.naturalWidth;
      canvas.height = el.naturalHeight;
      const g = canvas.getContext("2d");
      if (!g) throw new Error("the page gave no canvas");
      g.drawImage(el, 0, 0);
      return Array.from({ length: side * side }, (_, i) => {
        const x = Math.floor((((i % side) + 0.5) * canvas.width) / side);
        const y = Math.floor(((Math.floor(i / side) + 0.5) * canvas.height) / side);
        return [...g.getImageData(x, y, 1, 1).data.slice(0, 3)];
      });
    },
    SIDE,
    { timeout },
  );
  return middles.filter((rgb, i) => nearest(rgb) !== picture.colours[i]).length;
}
