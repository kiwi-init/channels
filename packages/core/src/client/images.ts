import * as Effect from "effect/Effect";
import { fromBase64, toBase64 } from "../crypto.ts";
import { measureImage } from "../measure-image.ts";
import { MAX_IMAGE_BYTES, type ImageAttachment, type InlineImage } from "../protocol.ts";
import { Rejected } from "../refusals.ts";
import { fetchBlob, openSized, storeSealed } from "./blob-io.ts";
import { pictureSizeOf } from "../picture-size.ts";
import type { ChannelCore } from "./core.ts";
import { gone, type MemberRefusal } from "./errors.ts";
import type { Relay } from "./relay.ts";
import type { ChannelSettings } from "./settings.ts";

export interface ImagesFx {
  image(img: ImageAttachment): Effect.Effect<string | null, MemberRefusal, Relay>;
  images(imgs: readonly ImageAttachment[]): Effect.Effect<InlineImage[], MemberRefusal, Relay>;
  putImage(img: InlineImage): Effect.Effect<ImageAttachment, MemberRefusal | Rejected, Relay>;
}

function sized(img: ImageAttachment): ImageAttachment {
  const size = img.data === undefined ? null : measureImage(img.data);
  return size ? { ...img, ...size } : img;
}

function allSized(given: ImageAttachment[]): ImageAttachment[] {
  const imgs = given.map(sized);
  return imgs.some((img, i) => img !== given[i]) ? imgs : given;
}

const NO_BLOBS = "this channel's relay doesn't hold images yet: it needs an update";

export class ChannelImages {
  constructor(
    private readonly ch: ChannelCore,
    private readonly settings: ChannelSettings,
  ) {}

  readonly fx: ImagesFx = {
    image: Effect.fn("Channel.image")({ self: this }, function* (this: ChannelImages, img: ImageAttachment) {
      if (img.data !== undefined) return img.data;
      const ref = img.ref;
      if (!ref) return null;
      const cached = blobMemory.get(this.ch.roomId, ref.id);
      const kept = cached ? yield* openSized(ref, cached) : null;
      if (kept) return toBase64(kept);
      const blob = yield* fetchBlob(this.ch, ref.id, () => blobMemory.drop(this.ch.roomId, ref.id));
      if (!blob) return null;
      const raw = yield* openSized(ref, blob);
      if (!raw) return null;
      blobMemory.set(this.ch.roomId, ref.id, blob);
      return toBase64(raw);
    }),

    putImage: Effect.fn("Channel.putImage")({ self: this }, function* (this: ChannelImages, img: InlineImage) {
      const raw = fromBase64(img.data);
      if (!raw.length) return yield* new Rejected(`${img.name} is empty`);
      if (raw.length > MAX_IMAGE_BYTES) return yield* new Rejected(`${img.name} is ${Math.ceil(raw.length / 1024)} KB; an image is at most ${MAX_IMAGE_BYTES / 1024} KB`);
      const info = yield* this.ch.fx.info();
      if (info.blobs !== true) return yield* new Rejected(NO_BLOBS);
      const { id, key, blob } = yield* storeSealed(this.ch, raw).pipe(Effect.mapError(gone));
      blobMemory.set(this.ch.roomId, id, blob);
      const stored: ImageAttachment = { name: img.name, mime: img.mime, ref: { id, key, size: raw.length }, ...measureImage(img.data) };
      return stored;
    }),

    images: Effect.fn("Channel.images")({ self: this }, function* (this: ChannelImages, imgs: readonly ImageAttachment[]) {
      const data = yield* Effect.forEach(imgs, (img) => this.ch.fx.image(img), { concurrency: 4 });
      return imgs.flatMap((img, i): InlineImage[] => {
        const d = data[i];
        return d == null ? [] : [{ name: img.name, mime: img.mime, data: d }];
      });
    }),
  };

  stored(given: ImageAttachment[]): Effect.Effect<ImageAttachment[], never, Relay> {
    return Effect.gen({ self: this }, function* () {
      const imgs = allSized(given);
      if (!imgs.some((i) => i.data !== undefined)) return imgs;
      const info = yield* Effect.option(this.ch.fx.info());
      if (info._tag === "None" || info.value.blobs !== true) return imgs;
      const settings = yield* Effect.option(this.settings.settings(info.value));
      if (settings._tag === "None" || settings.value?.imageRefs !== true) return imgs;
      return yield* Effect.forEach(
        imgs,
        (img) =>
          Effect.gen({ self: this }, function* () {
            if (img.data === undefined) return img;
            const raw = fromBase64(img.data);
            const { id, key, blob } = yield* storeSealed(this.ch, raw);
            blobMemory.set(this.ch.roomId, id, blob);
            const ref: ImageAttachment = { name: img.name, mime: img.mime, ref: { id, key, size: raw.length }, ...pictureSizeOf(img) };
            return ref;
          }).pipe(Effect.orElseSucceed(() => img)),
        { concurrency: 4 },
      );
    });
  }
}

export interface BlobMemory {
  get(room: string, id: string): Uint8Array<ArrayBuffer> | null;
  set(room: string, id: string, blob: Uint8Array<ArrayBuffer>): void;
  drop(room: string, id: string): void;
}
const blobsInProcess = new Map<string, Uint8Array<ArrayBuffer>>();
let blobMemory: BlobMemory = {
  get: (_room, id) => blobsInProcess.get(id) ?? null,
  set: (_room, id, blob) => {
    blobsInProcess.delete(id);
    blobsInProcess.set(id, blob);
    while (blobsInProcess.size > 64) blobsInProcess.delete(blobsInProcess.keys().next().value!);
  },
  drop: (_room, id) => void blobsInProcess.delete(id),
};
export function keepBlobsIn(memory: BlobMemory): void {
  blobMemory = memory;
}
