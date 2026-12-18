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
  id: string
  /** Nanoseconds since the epoch. Only used for ordering. */
  created_at?: number
  /** PDF file name, for uploads. */
  filename?: string
  /** Title, for pasted text and links. */
  title?: string
  /** Final address of a fetched link, after redirects. */
  url?: string
  pages?: number
  characters?: number
  chunks?: number
  /** Two-sentence overview. Empty when the server couldn't write one. */
  summary?: string
  /** Questions this document can answer. Empty when the server couldn't write them. */
  suggestions?: string[]
}

export interface DocumentList {
  documents: DocumentInfo[]
}

/** A passage from the document that an answer was written from. */
export interface Source {
  /** 1-based, in the order the model saw the passages. */
  id: number
  text: string
  /** Vector similarity to the search query, roughly 0 to 1. */
  score: number
  /** Name of the document the passage came from. */
  document?: string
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

export interface VoiceOption {
  /** Edge-TTS voice name, sent back as `voice` in /chat. */
  id: string
  label: string
}

export interface VoiceList {
  /** The voice used when a request names none. */
  default: string
  voices: VoiceOption[]
}

export interface SpeechModel {
  id: string
  label: string
}

export interface SpeechModels {
  default: string
  models: SpeechModel[]
}

const SESSION_KEY = "voice-rag.session"
const CLIENT_KEY = "voice-rag.client"

/**
 * One id per browser. The server files documents under it, so each visitor
 * sees only their own, across tabs and new conversations.
 */
export function clientId(): string {
  let id = localStorage.getItem(CLIENT_KEY)
  if (!id) {
    id = crypto.randomUUID()
    localStorage.setItem(CLIENT_KEY, id)
  }
  return id
}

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
  headers.set("X-Client-Id", clientId())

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
  documents: () => request<DocumentList>("/api/documents"),

  ingestPdf: (file: File) => {
    const form = new FormData()
    form.append("file", file)
    return request<DocumentInfo>("/ingest", { method: "POST", body: form })
  },

  ingestText: (text: string, title: string) =>
    request<DocumentInfo>("/ingest/text", json({ text, title })),

  removeDocument: (id: string) =>
    request<DocumentList>(`/api/documents/${encodeURIComponent(id)}`, { method: "DELETE" }),

  ingestUrl: (url: string) => request<DocumentInfo>("/ingest/url", json({ url })),

  voices: () => request<VoiceList>("/api/voices"),

  /**
   * Ask, and receive the answer as it is written: text pieces, one audio clip
   * per sentence when `speak` is on, then the sources. Resolves when the
   * answer is complete; rejects with AbortError if `signal` fires. `documents`
   * limits the answer to those ids; leave it out to use every document. `voice`
   * is one of `voices()`; leave it out for the server's default.
   */
  chatStream: async (
    message: string,
    speak: boolean,
    onEvent: (event: StreamEvent) => void,
    signal?: AbortSignal,
    documents?: string[],
    voice?: string,
  ): Promise<void> => {
    const body = { message, tts: speak, documents, ...(voice ? { voice } : {}) }
    const response = await send("/chat/stream", { ...json(body), signal })
    await readEvents(response, onEvent)
  },

  /** `documents` limits the answer to those ids; leave it out to use every document. */
  chat: (message: string, speak: boolean, documents?: string[]) =>
    request<ChatReply>("/chat", json({ message, tts: speak, documents })),

  speechModels: () => request<SpeechModels>("/api/stt-models"),

  /** `model` picks the speech recognition model; leave it out for the server's default. */
  transcribe: (audio: Blob, model?: string) => {
    const form = new FormData()
    form.append("audio", audio, `question.${extensionFor(audio.type)}`)
    if (model) form.append("model", model)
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
