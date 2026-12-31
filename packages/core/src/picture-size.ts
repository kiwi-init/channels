export interface PictureSize {
  width: number;
  height: number;
}

const MAX_SIDE = 65_535;

const isSide = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0 && (x as number) <= MAX_SIDE;

export function pictureSizeOf(x: unknown): PictureSize | null {
  if (!x || typeof x !== "object" || !("width" in x) || !("height" in x)) return null;
  return isSide(x.width) && isSide(x.height) ? { width: x.width, height: x.height } : null;
}
