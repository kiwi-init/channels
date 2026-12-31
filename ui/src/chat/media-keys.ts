import type { BlockFiles, DocFile, DocImage } from "~/model"

interface Keyed<T> {
  key: string
  item: T
}

function keyed<T>(items: readonly T[], idOf: (item: T) => string): Keyed<T>[] {
  const seen = new Map<string, number>()
  return items.map((item) => {
    const id = idOf(item)
    const nth = (seen.get(id) ?? 0) + 1
    seen.set(id, nth)
    return { key: `${nth}:${id}`, item }
  })
}

export const keyedImages = (imgs: BlockFiles["imgs"]): Keyed<DocImage>[] => keyed(imgs, (img) => img.ref.id)

export const keyedFiles = (files: BlockFiles["files"]): Keyed<DocFile>[] => keyed(files, (f) => f.pieces.map((p) => p.id).join("+") || f.name)
