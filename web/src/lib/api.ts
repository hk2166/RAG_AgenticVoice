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

export interface DocumentStatus extends DocumentInfo {
  loaded: boolean
}

export interface ChatReply {
  question: string
  answer: string
  /** Base64 MP3 of the answer, present when speech was requested. */
  audio_base64?: string
}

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

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  headers.set("X-Session-Id", sessionId())

  let response: Response
  try {
    response = await fetch(path, { ...init, headers })
  } catch {
    throw new ApiError("Can't reach the server. Check that it's running.", 0)
  }

  const body = await response.json().catch(() => null)
  if (!response.ok) {
    const message =
      body && typeof body.error === "string"
        ? body.error
        : `Request failed (${response.status}).`
    throw new ApiError(message, response.status)
  }
  return body as T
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

  ingestUrl: (url: string) => request<DocumentInfo>("/ingest/url", json({ url })),

  /** `voice` is one of `voices()`; leave it out for the server's default. */
  chat: (message: string, speak: boolean, voice?: string) =>
    request<ChatReply>("/chat", json({ message, tts: speak, ...(voice ? { voice } : {}) })),

  voices: () => request<VoiceList>("/api/voices"),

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
