import type { SendOptions } from "@kiwi/core/client.ts"
import { isRasterMime } from "@kiwi/core/protocol.ts"
import { t } from "~/i18n/i18n"
import { appCan } from "~/live/app-can"
import type { Run } from "~/live/store"
import type { Upload } from "~/model"

export async function withFiles(ch: Pick<Run["ch"], "putFileData">, sending: SendOptions, uploads: readonly Upload[]): Promise<SendOptions> {
  if (!(await appCan("putFileData"))) throw new Error(t("live.actions.update.for.media"))
  const files = await Promise.all(uploads.filter((u) => !isRasterMime(u.mime)).map((u) => ch.putFileData(u.name, u.mime, u.data)))
  return { ...sending, imgs: uploads.filter((u) => isRasterMime(u.mime)), files: [...(sending.files ?? []), ...files] }
}
