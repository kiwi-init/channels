import type { SendOptions } from "@kiwi/core/client.ts"
import { isRasterMime } from "@kiwi/core/protocol.ts"
import type { Run } from "~/live/store"
import type { Upload } from "~/model"

export async function withFiles(ch: Pick<Run["ch"], "putFileData">, sending: SendOptions, uploads: readonly Upload[]): Promise<SendOptions> {
  const files = await Promise.all(uploads.filter((u) => !isRasterMime(u.mime)).map((u) => ch.putFileData(u.name, u.mime, u.data)))
  return { ...sending, imgs: uploads.filter((u) => isRasterMime(u.mime)), files: [...(sending.files ?? []), ...files] }
}
