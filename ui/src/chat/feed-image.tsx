import "~/i18n/en/chat-view"
import { Suspense } from "react"

import { pictureBox } from "~/chat/picture-box"
import { t } from "~/i18n/i18n"
import { later } from "~/kit/later"
import type { Image } from "~/model"

const shots = () => import("~/chat/image-button")
const ImageButton = later(() => shots().then((m) => m.ImageButton))

export function ShownImage({ image, open }: { image: Image; open: (url: string, alt: string) => void }) {
  return (
    <Suspense
      fallback={
        <span {...pictureBox(image)} title={image.alt} role="status">
          {t("chat.feed.image.loading")}
        </span>
      }
    >
      <ImageButton image={image} onOpen={open} />
    </Suspense>
  )
}
