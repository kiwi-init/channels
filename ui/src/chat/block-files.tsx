import "~/i18n/en/chat-later"
import { useEffect, useState } from "react"

import { bytesOf, sizeText } from "~/chat/doc/bytes"
import { ImageButton, warmFeed } from "~/chat/image-button"
import { inPlaceOf, type KeptPictures, type Shot } from "~/chat/kept-pictures"
import { keyedFiles, keyedImages } from "~/chat/media-keys"
import { pictureBox } from "~/chat/picture-box"
import { keepPictureSize, pictureSize } from "~/live/picture-sizes"
import type { BlockFiles, DocFile, DocImage, Image } from "~/model"
import { t } from "~/i18n/i18n"
import { useAct } from "~/nav"

function DocShot({ code, img, read, kept, open }: { code: string; img: DocImage; read: Image | undefined; kept: KeptPictures; open: (url: string, alt: string) => void }) {
  const { actions } = useAct()
  const [shot, setShot] = useState<Shot>({ state: "loading" })
  useEffect(() => {
    let live = true
    actions
      .docImage(code, img)
      .then(async (data): Promise<Image | null> => {
        if (data === null) return null
        const url = `data:${img.mime};base64,${data}`
        const { width, height } = await warmFeed(img.ref.id, url)
        keepPictureSize(img.ref.id, { width, height })
        return { url, width, height, alt: img.name, id: img.ref.id }
      })
      .then(
        (image) => live && setShot(image === null ? { state: "gone", why: t("chat.block.files.gone", { name: img.name }) } : { state: "shown", image }),
        () => live && setShot({ state: "gone", why: t("chat.block.files.failed", { name: img.name }) })
      )
    return () => {
      live = false
    }
  }, [actions, code, img])
  const own = shot.state === "shown" ? shot.image : undefined
  useEffect(() => {
    if (own) kept.set(img.ref.id, own)
  }, [kept, img, own])
  const image = inPlaceOf(shot, read)
  if (image) return <ImageButton image={image} onOpen={open} />
  return (
    <span {...pictureBox(shot.state === "loading" ? pictureSize(img.ref.id, img) : undefined)} title={img.name} role="status">
      {shot.state === "gone" ? shot.why : t("chat.block.files.loading")}
    </span>
  )
}

function DocFileChip({ code, file }: { code: string; file: DocFile }) {
  const { actions } = useAct()
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState(sizeText(file.size))
  const download = () => {
    setBusy(true)
    actions
      .docFile(code, file)
      .then((data) => {
        if (data === null) return setSaid(t("chat.block.files.no.longer"))
        const url = URL.createObjectURL(new Blob([bytesOf(data)], { type: file.mime || "application/octet-stream" }))
        const a = document.createElement("a")
        a.href = url
        a.download = file.name || "file"
        a.click()
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
      })
      .catch(() => setSaid(t("chat.block.files.no.download")))
      .finally(() => setBusy(false))
  }
  return (
    <button type="button" className="msg-file" disabled={busy} aria-label={`${t("chat.block.files.download", { name: file.name })} ${said}`} onClick={download}>
      <span className="msg-file-name">{file.name}</span> <span className="msg-file-size">{said}</span>
    </button>
  )
}

export function BlockFilesView({
  code,
  media,
  read,
  kept,
  open,
}: {
  code: string
  media: BlockFiles
  read: ReadonlyMap<string, Image> | undefined
  kept: KeptPictures
  open: (url: string, alt: string) => void
}) {
  return (
    <>
      {media.imgs.length > 0 && (
        <div className="msg-images">
          {keyedImages(media.imgs).map(({ key, item: img }) => (
            <DocShot key={key} code={code} img={img} read={read?.get(img.ref.id)} kept={kept} open={open} />
          ))}
        </div>
      )}
      {media.files.length > 0 && (
        <div className="msg-files">
          {keyedFiles(media.files).map(({ key, item: f }) => (
            <DocFileChip key={key} code={code} file={f} />
          ))}
        </div>
      )}
    </>
  )
}
