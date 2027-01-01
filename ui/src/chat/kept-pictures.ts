import type { Image, Message } from "~/model"

export type KeptPictures = Map<string, Image>

export type Shot = { state: "loading" } | { state: "gone"; why: string } | { state: "shown"; image: Image }

export function inPlaceOf(shot: Shot, read: Image | undefined): Image | undefined {
  if (shot.state === "loading") return read
  return shot.state === "shown" ? shot.image : undefined
}

export function dropUnused(kept: KeptPictures, { images = [], docMedia }: Pick<Message, "images" | "docMedia">): void {
  const used = new Set(docMedia?.imgs.map((img) => img.ref.id))
  for (const img of images) if ("spot" in img && img.state === "waiting" && img.twin) used.add(img.twin)
  for (const id of kept.keys()) if (!used.has(id)) kept.delete(id)
}
