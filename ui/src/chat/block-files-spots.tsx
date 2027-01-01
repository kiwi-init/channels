import { sizeText } from "~/chat/doc/bytes"
import { ShownImage } from "~/chat/feed-image"
import { keyedFiles, keyedImages } from "~/chat/media-keys"
import { pictureBox } from "~/chat/picture-box"
import { pictureSize } from "~/live/picture-sizes"
import type { BlockFiles, Image } from "~/model"

export function BlockFilesSpots({ media, read, open }: { media: BlockFiles; read: ReadonlyMap<string, Image> | undefined; open: (url: string, alt: string) => void }) {
  return (
    <>
      {media.imgs.length > 0 && (
        <div className="msg-images">
          {keyedImages(media.imgs).map(({ key, item: img }) => {
            const image = read?.get(img.ref.id)
            return image ? <ShownImage key={key} image={image} open={open} /> : <span key={key} {...pictureBox(pictureSize(img.ref.id, img))} title={img.name} />
          })}
        </div>
      )}
      {media.files.length > 0 && (
        <div className="msg-files">
          {keyedFiles(media.files).map(({ key, item: f }) => (
            <button key={key} type="button" className="msg-file" disabled>
              <span className="msg-file-name">{f.name}</span> <span className="msg-file-size">{sizeText(f.size)}</span>
            </button>
          ))}
        </div>
      )}
    </>
  )
}
