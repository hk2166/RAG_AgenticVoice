// A copy of each document's source (the PDF, the pasted text or the link), kept in this
// browser's IndexedDB under the server's document id. The server saves
// documents too, but some hosts wipe their disk when they sleep (Render's free
// plan does). When the server is missing a document we still have, the app
// quietly indexes it again, so the user never has to upload twice.

export type SavedSource =
  | { kind: "pdf"; name: string; file: Blob }
  | { kind: "text"; name: string; text: string }
  | { kind: "url"; name: string; url: string }

export interface SavedEntry {
  id: string
  source: SavedSource
}

const DB_NAME = "voice-rag"
const STORE = "sources"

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
  async save(id: string, source: SavedSource): Promise<void> {
    await run("readwrite", (s) => s.put(source, id)).catch(() => undefined)
  },

  async list(): Promise<SavedEntry[]> {
    try {
      const db = await open()
      try {
        // One cursor in one transaction, so keys and values can't drift apart.
        return await new Promise<SavedEntry[]>((resolve, reject) => {
          const entries: SavedEntry[] = []
          const request = db.transaction(STORE, "readonly").objectStore(STORE).openCursor()
          request.onsuccess = () => {
            const cursor = request.result
            if (!cursor) return resolve(entries)
            entries.push({ id: String(cursor.key), source: cursor.value as SavedSource })
            cursor.continue()
          }
          request.onerror = () => reject(request.error)
        })
      } finally {
        db.close()
      }
    } catch {
      return []
    }
  },

  async remove(id: string): Promise<void> {
    await run("readwrite", (s) => s.delete(id)).catch(() => undefined)
  },
}
