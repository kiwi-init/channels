import type { CSSProperties } from "react"

import type { PictureSize } from "@kiwi/core/picture-size.ts"

const WIDEST = 360
export const TALLEST = 1_600
export const THINNEST = 24

export function onScreen({ width, height }: PictureSize): CSSProperties {
  if (width / height < THINNEST / TALLEST) return { width: THINNEST, aspectRatio: `${THINNEST} / ${Math.min(height, TALLEST)}` }
  const flattest = WIDEST / THINNEST
  return { width: Math.min(width, (TALLEST * width) / height), aspectRatio: width / height > flattest ? `${flattest}` : `${width} / ${height}` }
}

export function pictureBox(size: PictureSize | undefined): { className: string; style?: CSSProperties } {
  if (!size?.width || !size.height) return { className: "msg-image-spot" }
  return { className: "msg-image-spot is-sized", style: onScreen(size) }
}
