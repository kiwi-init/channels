import { deflateSync } from "node:zlib";

import { decoded } from "./shot-pixels.ts";

export interface Pixels {
  size: number;
  rgba: Float64Array;
}

type Way = [from: number, share: number][][];

interface Use {
  way: Way;
  target: Pixels;
  weight: number;
}

export const TASKBAR_READS = [32, 40, 48, 64, 80, 96];
export const SMOOTH_READS = 64;
export const SMOOTH_SHOWS = 25;

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const TASKBAR_TAKES = [
  [
    [0, 3 / 4],
    [1, 1 / 4],
  ],
  [
    [1, 1 / 3],
    [2, 2 / 3],
  ],
  [
    [2, 1 / 12],
    [3, 11 / 12],
  ],
] as const;
const SMOOTH_PAINTS = 50;
const SMOOTH_WEIGHT = 4;
const KEEP = 0.1;
const ROUNDS = 600;

export function readPng(file: Uint8Array): Pixels {
  const { width, height, channels, bytes } = decoded(file);
  if (width !== height || channels !== 4) throw new Error(`an icon's picture is a square RGBA PNG, not ${width}x${height} with ${channels} channels`);
  const rgba = new Float64Array(bytes.length);
  for (let at = 0; at < bytes.length; at += 4) {
    const alpha = bytes[at + 3]!;
    for (let ch = 0; ch < 3; ch++) rgba[at + ch] = (bytes[at + ch]! * alpha) / 255;
    rgba[at + 3] = alpha;
  }
  return { size: width, rgba };
}

function chunk(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, "latin1");
  body.copy(out, 8);
  out.writeUInt32BE(Number(Bun.hash.crc32(out.subarray(4, 8 + body.length))), 8 + body.length);
  return out;
}

export function bytesOf({ size, rgba }: Pixels): Uint8Array {
  const bytes = new Uint8Array(size * size * 4);
  for (let at = 0; at < bytes.length; at += 4) {
    const alpha = Math.round(rgba[at + 3]!);
    for (let ch = 0; ch < 3; ch++) bytes[at + ch] = alpha ? Math.min(255, Math.round((rgba[at + ch]! * 255) / alpha)) : 0;
    bytes[at + 3] = alpha;
  }
  return bytes;
}

export function writePng(pixels: Pixels): Buffer {
  const stride = pixels.size * 4;
  const bytes = bytesOf(pixels);
  const raw = Buffer.alloc(pixels.size * (stride + 1));
  for (let y = 0; y < pixels.size; y++) {
    let best = 0;
    let least = Infinity;
    const tries = [0, 1, 2, 3, 4].map((filter) => {
      const line = Buffer.alloc(stride);
      let sum = 0;
      for (let x = 0; x < stride; x++) {
        const a = x >= 4 ? bytes[y * stride + x - 4]! : 0;
        const b = y ? bytes[(y - 1) * stride + x]! : 0;
        const c = x >= 4 && y ? bytes[(y - 1) * stride + x - 4]! : 0;
        const p = a + b - c;
        const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
        const value = (bytes[y * stride + x]! - (filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : filter === 4 ? paeth : 0)) & 255;
        line[x] = value;
        sum += value < 128 ? value : 256 - value;
      }
      if (sum < least) {
        least = sum;
        best = filter;
      }
      return line;
    });
    raw[y * (stride + 1)] = best;
    tries[best]!.copy(raw, y * (stride + 1) + 1);
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(pixels.size, 0);
  head.writeUInt32BE(pixels.size, 4);
  head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([SIGNATURE, chunk("IHDR", head), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

const averaged = (from: number, to: number): Way =>
  Array.from({ length: to }, (_, i) => {
    const start = (i * from) / to;
    const end = ((i + 1) * from) / to;
    const row: [number, number][] = [];
    for (let j = Math.floor(start); j < from && j < end; j++) {
      const share = ((Math.min(end, j + 1) - Math.max(start, j)) * to) / from;
      if (share > 1e-12) row.push([j, share]);
    }
    return row;
  });

const byTaskbar = (to: number): Way => Array.from({ length: to }, (_, i) => TASKBAR_TAKES[i % 3]!.map(([j, share]): [number, number] => [Math.floor(i / 3) * 4 + j, share]));

function catmullRom(x: number): number {
  const d = Math.abs(x);
  if (d < 1) return 1.5 * d * d * d - 2.5 * d * d + 1;
  if (d < 2) return -0.5 * d * d * d + 2.5 * d * d - 4 * d + 2;
  return 0;
}

const cubic = (from: number, to: number): Way =>
  Array.from({ length: to }, (_, i) => {
    const wide = Math.max(1, from / to);
    const centre = ((i + 0.5) * from) / to - 0.5;
    const shares = new Map<number, number>();
    for (let j = Math.floor(centre - 2 * wide); j <= Math.ceil(centre + 2 * wide); j++) {
      const share = catmullRom((j - centre) / wide);
      const at = Math.min(from - 1, Math.max(0, j));
      if (share) shares.set(at, (shares.get(at) ?? 0) + share);
    }
    const sum = [...shares.values()].reduce((a, b) => a + b, 0);
    return [...shares].map(([j, share]): [number, number] => [j, share / sum]);
  });

const chained = (first: Way, then: Way): Way =>
  then.map((row) => {
    const shares = new Map<number, number>();
    for (const [mid, outer] of row) for (const [j, inner] of first[mid]!) shares.set(j, (shares.get(j) ?? 0) + outer * inner);
    return [...shares];
  });

const bySmooth = (from: number): Way => chained(cubic(from, SMOOTH_PAINTS), averaged(SMOOTH_PAINTS, SMOOTH_SHOWS));

function backwards(way: Way, from: number): Way {
  const back: Way = Array.from({ length: from }, () => []);
  for (const [i, row] of way.entries()) for (const [j, share] of row) back[j]!.push([i, share]);
  return back;
}

function reach(way: Way, from: number): number {
  const rows = Math.max(...way.map((row) => row.reduce((sum, [, share]) => sum + Math.abs(share), 0)));
  const columns = Math.max(...backwards(way, from).map((row) => row.reduce((sum, [, share]) => sum + Math.abs(share), 0)));
  return rows * columns;
}

function through({ size, rgba }: Pixels, way: Way): Pixels {
  const to = way.length;
  const wide = new Float64Array(size * to * 4);
  for (let y = 0; y < size; y++)
    for (const [i, row] of way.entries()) for (const [j, share] of row) for (let ch = 0; ch < 4; ch++) wide[(y * to + i) * 4 + ch]! += share * rgba[(y * size + j) * 4 + ch]!;
  const out = new Float64Array(to * to * 4);
  for (const [i, row] of way.entries()) for (const [j, share] of row) for (let at = 0; at < to * 4; at++) out[i * to * 4 + at]! += share * wide[j * to * 4 + at]!;
  return { size: to, rgba: out };
}

export const reduced = (source: Pixels, size: number): Pixels => through(source, averaged(source.size, size));

export const taskbarShows = (read: Pixels): Pixels => through(read, byTaskbar((read.size * 3) / 4));

export const smoothShows = (read: Pixels): Pixels => through(read, bySmooth(read.size));

export function apart(a: Pixels, b: Pixels): number {
  let sum = 0;
  for (let at = 0; at < a.rgba.length; at++) sum += (a.rgba[at]! - b.rgba[at]!) ** 2;
  return Math.sqrt(sum / a.rgba.length);
}

function fitted(natural: Pixels, uses: Use[]): Pixels {
  const { size } = natural;
  const step = 1 / (KEEP + uses.reduce((sum, use) => sum + use.weight * reach(use.way, size) ** 2, 0));
  const backs = uses.map((use) => backwards(use.way, size));
  const rgba = Float64Array.from(natural.rgba);
  for (let round = 0; round < ROUNDS; round++) {
    const pull = new Float64Array(rgba.length);
    for (const [u, use] of uses.entries()) {
      const miss = through({ size, rgba }, use.way);
      for (let at = 0; at < miss.rgba.length; at++) miss.rgba[at] = use.target.rgba[at]! - miss.rgba[at]!;
      const back = through(miss, backs[u]!);
      for (let at = 0; at < pull.length; at++) pull[at]! += use.weight * back.rgba[at]!;
    }
    for (let at = 0; at < rgba.length; at += 4) {
      for (let ch = 0; ch < 4; ch++) rgba[at + ch]! += step * (pull[at + ch]! - KEEP * (rgba[at + ch]! - natural.rgba[at + ch]!));
      const alpha = Math.min(255, Math.max(0, rgba[at + 3]!));
      rgba[at + 3] = alpha;
      for (let ch = 0; ch < 3; ch++) rgba[at + ch] = Math.min(alpha, Math.max(0, rgba[at + ch]!));
    }
  }
  return { size, rgba };
}

export function windowsPicture(source: Pixels, size: number): Pixels {
  const uses: Use[] = [];
  if (TASKBAR_READS.includes(size)) uses.push({ way: byTaskbar((size * 3) / 4), target: reduced(source, (size * 3) / 4), weight: 1 });
  if (size === SMOOTH_READS) uses.push({ way: bySmooth(size), target: reduced(source, SMOOTH_SHOWS), weight: SMOOTH_WEIGHT });
  const natural = reduced(source, size);
  return uses.length ? fitted(natural, uses) : natural;
}
