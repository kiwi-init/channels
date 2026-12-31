import type { PictureSize } from "~/model"
import { isRecord, store } from "~/places"

const KEEP = 500

const isLength = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0

export const sizeOf = (x: unknown): PictureSize | null => (isRecord(x) && isLength(x.width) && isLength(x.height) ? { width: x.width, height: x.height } : null)

const sizes = store("mc.picture.sizes", sizeOf, KEEP)

export const pictureSize = (id: string): PictureSize | undefined => sizes.get(id)

export const keepPictureSize = (id: string, size: PictureSize): void => sizes.set(id, sizeOf(size))
