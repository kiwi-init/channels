import { IMAGES, type Carried, type CarriedIn } from "./old-page-carry.ts";

const opened = (idb: IDBFactory): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const open = idb.open(IMAGES.db, IMAGES.version);
    open.onupgradeneeded = () => void open.result.createObjectStore(IMAGES.store);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });

const put = (db: IDBDatabase, images: Carried["images"]): Promise<number> =>
  new Promise((resolve, reject) => {
    const tx = db.transaction(IMAGES.store, "readwrite");
    const store = tx.objectStore(IMAGES.store);
    let brought = 0;
    for (const [key, value] of images) {
      const has = store.count(key);
      has.onsuccess = () => {
        if (has.result) return;
        store.put(value, key);
        brought++;
      };
    }
    tx.oncomplete = () => resolve(brought);
    tx.onabort = () => reject(tx.error);
  });

export async function imagesIn(idb: IDBFactory, images: Carried["images"]): Promise<CarriedIn["images"]> {
  if (!images.length) return { brought: 0, kept: 0, refused: 0 };
  try {
    const db = await opened(idb);
    try {
      const brought = await put(db, images);
      return { brought, kept: images.length - brought, refused: 0 };
    } finally {
      db.close();
    }
  } catch {
    // Storage that is full, off or damaged takes none of them; the next start tries again, and the log counts them.
    return { brought: 0, kept: 0, refused: images.length };
  }
}
