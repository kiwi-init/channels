import type { CSSProperties } from "react"

import type { PictureSize } from "~/model"

export function pictureBox(size: PictureSize | undefined): { className: string; style?: CSSProperties } {
  if (!size?.width || !size.height) return { className: "msg-image-spot" }
  return { className: "msg-image-spot is-sized", style: { width: size.width, aspectRatio: `${size.width} / ${size.height}` } }
}
