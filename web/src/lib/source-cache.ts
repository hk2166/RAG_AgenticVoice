// A copy of the user's document source (the PDF or the pasted text), kept in
// this browser's IndexedDB. The server saves documents too, but some hosts wipe
// their disk when they sleep (Render's free plan does). When the server says
// nothing is loaded and we still have the source, the app quietly indexes it
// again, so the user never has to upload twice.

export type SavedSource =
  | { kind: "pdf"; name: string; file: Blob }
  | { kind: "text"; name: string; text: string }

const DB_NAME = "voice-rag"
const STORE = "sources"
const KEY = "current"

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("IndexedDB is unavailable"))
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest): Promise<T> {
  const db = await open()
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = action(db.transaction(STORE, mode).objectStore(STORE))
      request.onsuccess = () => resolve(request.result as T)
      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}

// Every call swallows storage errors (private mode, quota, no IndexedDB):
// losing the backup copy must never break indexing or asking.
export const sourceCache = {
  async save(source: SavedSource): Promise<void> {
    await run("readwrite", (s) => s.put(source, KEY)).catch(() => undefined)
  },

  async load(): Promise<SavedSource | null> {
    const found = await run<SavedSource | undefined>("readonly", (s) => s.get(KEY)).catch(() => undefined)
    return found ?? null
  },

  async clear(): Promise<void> {
    await run("readwrite", (s) => s.delete(KEY)).catch(() => undefined)
  },
}
