const DB = "kiwi-drafts"
const STORES = ["files", "rows"] as const

type Stores = Record<(typeof STORES)[number], IDBObjectStore>

let open: Promise<IDBDatabase> | null = null

const db = (): Promise<IDBDatabase> =>
  (open ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB, 2)
    req.onupgradeneeded = () => {
      for (const name of STORES) if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name)
    }
    req.onsuccess = () => {
      req.result.onclose = () => void (open = null)
      resolve(req.result)
    }
    req.onerror = () => {
      open = null
      reject(req.error)
    }
  }))

async function run<T>(mode: IDBTransactionMode, ask: (stores: Stores) => () => T): Promise<T> {
  const tx = (await db()).transaction(STORES, mode)
  const result = ask({ files: tx.objectStore("files"), rows: tx.objectStore("rows") })
  return new Promise<T>((resolve, reject) => {
    tx.oncomplete = () => resolve(result())
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

export const hasDatabase = (): boolean => typeof indexedDB !== "undefined"

export const change = (act: (stores: Stores) => void): Promise<void> => run("readwrite", (stores) => (act(stores), () => undefined))

export const everyIn = (name: keyof Stores): Promise<[string, unknown][]> =>
  run("readonly", (stores) => {
    const keys = stores[name].getAllKeys()
    const values = stores[name].getAll()
    return () => keys.result.map((key, i): [string, unknown] => [String(key), values.result[i]])
  })
