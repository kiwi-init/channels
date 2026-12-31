import { sizeText } from "~/chat/doc/bytes"
import { keyedFiles, keyedImages } from "~/chat/media-keys"
import { pictureBox } from "~/chat/picture-box"
import { pictureSize } from "~/live/picture-sizes"
import type { BlockFiles } from "~/model"

export function BlockFilesSpots({ media }: { media: BlockFiles }) {
  return (
    <>
      {media.imgs.length > 0 && (
        <div className="msg-images">
          {keyedImages(media.imgs).map(({ key, item: img }) => (
            <span key={key} {...pictureBox(pictureSize(img.ref.id))} title={img.name} />
          ))}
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
