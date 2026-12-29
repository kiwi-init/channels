import { IMAGES, type Carried, type CarriedIn } from "./old-page-carry.ts";

export function imagesIn(idb: IDBFactory, images: Carried["images"]): Promise<CarriedIn["images"]> {
  if (!images.length) return Promise.resolve({ brought: 0, kept: 0, refused: 0 });
  return new Promise((resolve) => {
    const refused = (): void => resolve({ brought: 0, kept: 0, refused: images.length });
    const open = idb.open(IMAGES.db, IMAGES.version);
    open.onupgradeneeded = () => void open.result.createObjectStore(IMAGES.store);
    open.onerror = refused;
    open.onsuccess = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains(IMAGES.store)) {
        db.close();
        return refused();
      }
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
      tx.oncomplete = () => {
        db.close();
        resolve({ brought, kept: images.length - brought, refused: 0 });
      };
      tx.onabort = () => {
        db.close();
        refused();
      };
    };
  });
}
