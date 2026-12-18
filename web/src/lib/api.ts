// Typed client for the FastAPI backend. Every error the server raises comes
// back as JSON `{ "error": "..." }`; this module turns those into ApiError so
// the UI can show the server's own message.

export class ApiError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = "ApiError"
    this.status = status
  }
}

export interface DocumentInfo {
  /** PDF file name, for uploads. */
  filename?: string
  /** Title, for pasted text. */
  title?: string
  pages?: number
  characters?: number
  chunks?: number
}

export interface DocumentStatus extends DocumentInfo {
  loaded: boolean
}

/** A passage from the document that an answer was written from. */
export interface Source {
  /** 1-based, in the order the model saw the passages. */
  id: number
  text: string
  /** Vector similarity to the search query, roughly 0 to 1. */
  score: number
  page?: number
}

export interface ChatReply {
  question: string
  answer: string
  sources?: Source[]
  /** Base64 MP3 of the answer, present when speech was requested. */
  audio_base64?: string
}

/** One line of the `/chat/stream` response. */
export type StreamEvent =
  | { type: "delta"; text: string }
  /** One spoken sentence, base64 MP3. Clips arrive in order, `index` from 0. */
  | { type: "audio"; index: number; text: string; audio_base64: string }
  | { type: "sources"; sources: Source[] }
  | { type: "done"; answer: string }
  | { type: "error"; error: string }

const SESSION_KEY = "voice-rag.session"

/** One id per browser tab, so each tab keeps its own conversation memory on the server. */
export function sessionId(): string {
  let id = sessionStorage.getItem(SESSION_KEY)
  if (!id) {
    id = crypto.randomUUID()
    sessionStorage.setItem(SESSION_KEY, id)
  }
  return id
}

/** Start a fresh conversation: the server forgets earlier turns for the new id. */
export function resetSession(): string {
  sessionStorage.removeItem(SESSION_KEY)
  return sessionId()
}

async function send(path: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set("X-Session-Id", sessionId())

  let response: Response
  try {
    response = await fetch(path, { ...init, headers })
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error
    throw new ApiError("Can't reach the server. Check that it's running.", 0)
  }

  if (!response.ok) {
    const body = await response.json().catch(() => null)
    const message =
      body && typeof body.error === "string"
        ? body.error
        : `Request failed (${response.status}).`
    throw new ApiError(message, response.status)
  }
  return response
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await send(path, init)
  return (await response.json().catch(() => null)) as T
}

/**
 * Read a newline-delimited JSON body, calling `onEvent` per line as it
 * arrives. An `error` event becomes an ApiError.
 */
async function readEvents(response: Response, onEvent: (event: StreamEvent) => void): Promise<void> {
  if (!response.body) throw new ApiError("The server sent an empty answer.", response.status)
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ""

  const handle = (line: string) => {
    if (!line.trim()) return
    const event = JSON.parse(line) as StreamEvent
    if (event.type === "error") throw new ApiError(event.error, 502)
    onEvent(event)
  }

  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += value
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""
    lines.forEach(handle)
  }
  handle(buffer)
}

function json(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }
}

export const api = {
  documentStatus: () => request<DocumentStatus>("/api/document"),

  ingestPdf: (file: File) => {
    const form = new FormData()
    form.append("file", file)
    return request<DocumentInfo>("/ingest", { method: "POST", body: form })
  },

  ingestText: (text: string, title: string) =>
    request<DocumentInfo>("/ingest/text", json({ text, title })),

  chat: (message: string, speak: boolean) =>
    request<ChatReply>("/chat", json({ message, tts: speak })),

  /**
   * Ask, and receive the answer as it is written: text pieces, one audio clip
   * per sentence when `speak` is on, then the sources. Resolves when the
   * answer is complete; rejects with AbortError if `signal` fires.
   */
  chatStream: async (
    message: string,
    speak: boolean,
    onEvent: (event: StreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> => {
    const response = await send("/chat/stream", { ...json({ message, tts: speak }), signal })
    await readEvents(response, onEvent)
  },

  transcribe: (audio: Blob) => {
    const form = new FormData()
    form.append("audio", audio, `question.${extensionFor(audio.type)}`)
    return request<{ question: string }>("/voice/text", { method: "POST", body: form })
  },
}

/** File extension the speech-to-text service expects for a recorder MIME type. */
export function extensionFor(mimeType: string): string {
  if (mimeType.includes("mp4")) return "m4a"
  if (mimeType.includes("ogg")) return "ogg"
  if (mimeType.includes("wav")) return "wav"
  return "webm"
}

export function base64ToBlob(base64: string, type: string): Blob {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
  return new Blob([bytes], { type })
}
