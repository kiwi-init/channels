import { pictureSizeOf, type PictureSize } from "@kiwi/core/picture-size.ts"
import { store } from "~/places"

const KEEP = 500

const sizes = store("mc.picture.sizes", pictureSizeOf, KEEP)

export const pictureSize = (id: string, sent?: unknown): PictureSize | undefined => sizes.get(id) ?? pictureSizeOf(sent) ?? undefined

export const keepPictureSize = (id: string, size: PictureSize): void => sizes.set(id, pictureSizeOf(size))
