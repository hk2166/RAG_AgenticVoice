// All app state lives here. Components read slices with selectors and call
// the actions below; no component talks to the API directly.

import { toast } from "sonner"
import { create } from "zustand"
import { persist } from "zustand/middleware"

import { api, base64ToBlob, resetSession, type DocumentInfo, type VoiceOption } from "@/lib/api"
import { audioPlayer } from "@/lib/audio-player"
import { linkLabel } from "@/lib/links"
import { micRecorder } from "@/lib/recorder"

export type SourceKind = "pdf" | "text" | "url"

export interface LoadedDocument {
  name: string
  kind: SourceKind
  pages?: number
  characters?: number
  chunks?: number
  summary?: string
  suggestions?: string[]
  /** Where a fetched link ended up. */
  url?: string
}

/** Where the knowledge source is. Exactly one of these at a time. */
export type DocumentState =
  | { status: "checking" }
  | { status: "empty" }
  | { status: "indexing"; name: string; kind: SourceKind; previous: LoadedDocument | null }
  | { status: "ready"; doc: LoadedDocument }

/** What the assistant is doing right now. */
export type Phase = "idle" | "listening" | "transcribing" | "thinking" | "speaking"

export interface ChatMessage {
  id: string
  role: "user" | "assistant"
  text: string
  createdAt: number
  via: "text" | "voice"
  /** Set on a user message whose answer failed, so it can be retried. */
  error?: string
}

interface Settings {
  speakAnswers: boolean
  /** Chosen voice for spoken answers; null means the server's default. */
  voice: string | null
}

interface AppState extends Settings {
  document: DocumentState
  phase: Phase
  messages: ChatMessage[]
  /** Voices the server offers; empty until loaded, or if they couldn't be. */
  voices: VoiceOption[]
  defaultVoice: string | null

  loadDocumentStatus(): Promise<void>
  indexPdf(file: File): Promise<boolean>
  indexText(text: string, title: string): Promise<boolean>
  indexUrl(url: string): Promise<boolean>
  ask(question: string, via?: ChatMessage["via"]): Promise<void>
  retry(messageId: string): Promise<void>
  /** The one voice control: start listening, send what was said, or interrupt speech. */
  toggleVoice(): Promise<void>
  startListening(): Promise<void>
  stopListening(): Promise<void>
  cancelListening(): void
  submitRecording(audio: Blob): Promise<void>
  stopSpeaking(): void
  newConversation(): void
  setSpeakAnswers(value: boolean): void
  loadVoices(): Promise<void>
  setVoice(id: string | null): void
}

const newId = () => crypto.randomUUID()

function toLoaded(info: DocumentInfo, kind: SourceKind, fallbackName: string): LoadedDocument {
  return {
    name: info.filename ?? info.title ?? fallbackName,
    kind,
    pages: info.pages,
    characters: info.characters,
    chunks: info.chunks,
    summary: info.summary || undefined,
    suggestions: info.suggestions?.length ? info.suggestions : undefined,
    url: info.url,
  }
}

/** What a document's source was, from what the server reports about it. */
function kindOf(info: DocumentInfo): SourceKind {
  if (info.url) return "url"
  return info.filename ? "pdf" : "text"
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong."
}

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => {
      async function index(
        kind: SourceKind,
        name: string,
        run: () => Promise<DocumentInfo>,
      ): Promise<boolean> {
        const current = get().document
        if (current.status === "indexing") return false
        const previous = current.status === "ready" ? current.doc : null

        audioPlayer.stop()
        set({ document: { status: "indexing", name, kind, previous }, phase: "idle" })
        try {
          const info = await run()
          // The server forgets the old conversation when the document changes; so do we.
          const doc = toLoaded(info, kind, name)
          set({ document: { status: "ready", doc }, messages: [] })
          toast.success(`${doc.name} is ready`)
          return true
        } catch (error) {
          set({ document: previous ? { status: "ready", doc: previous } : { status: "empty" } })
          toast.error(errorMessage(error))
          return false
        }
      }

      return {
        document: { status: "checking" },
        phase: "idle",
        messages: [],
        speakAnswers: true,
        voice: null,
        voices: [],
        defaultVoice: null,

        async loadDocumentStatus() {
          try {
            const status = await api.documentStatus()
            if (get().document.status !== "checking") return
            set({
              document: status.loaded
                ? { status: "ready", doc: toLoaded(status, kindOf(status), "Document") }
                : { status: "empty" },
            })
          } catch (error) {
            if (get().document.status === "checking") set({ document: { status: "empty" } })
            toast.error(errorMessage(error))
          }
        },

        indexPdf: (file) => index("pdf", file.name, () => api.ingestPdf(file)),

        indexText: (text, title) => {
          const name = title.trim() || "Pasted text"
          return index("text", name, () => api.ingestText(text, name))
        },

        indexUrl: (url) => {
          const link = url.trim()
          return index("url", linkLabel(link), () => api.ingestUrl(link))
        },

        async ask(question, via = "text") {
          const text = question.trim()
          const { document, phase } = get()
          if (!text || document.status !== "ready") return
          if (phase !== "idle" && phase !== "transcribing") return

          const userMessage: ChatMessage = { id: newId(), role: "user", text, createdAt: Date.now(), via }
          set((s) => ({ messages: [...s.messages, userMessage], phase: "thinking" }))

          const speak = get().speakAnswers
          try {
            const reply = await api.chat(text, speak, get().voice ?? undefined)
            set((s) => ({
              messages: [
                ...s.messages,
                { id: newId(), role: "assistant", text: reply.answer, createdAt: Date.now(), via },
              ],
            }))
            if (speak && reply.audio_base64 && get().phase === "thinking") {
              set({ phase: "speaking" })
              await audioPlayer.play(base64ToBlob(reply.audio_base64, "audio/mpeg")).catch(() => {
                toast.error("Couldn't play the spoken answer.")
              })
            }
          } catch (error) {
            const message = errorMessage(error)
            set((s) => ({
              messages: s.messages.map((m) => (m.id === userMessage.id ? { ...m, error: message } : m)),
            }))
            toast.error(message)
          } finally {
            const now = get().phase
            if (now === "thinking" || now === "speaking") set({ phase: "idle" })
          }
        },

        async retry(messageId) {
          const failed = get().messages.find((m) => m.id === messageId && m.error)
          if (!failed) return
          set((s) => ({ messages: s.messages.filter((m) => m.id !== messageId) }))
          await get().ask(failed.text, failed.via)
        },

        async toggleVoice() {
          const { phase } = get()
          if (phase === "listening") return get().stopListening()
          if (phase === "speaking") get().stopSpeaking()
          if (get().phase === "idle") return get().startListening()
        },

        async startListening() {
          if (get().document.status !== "ready" || get().phase !== "idle") return
          audioPlayer.stop()
          try {
            await micRecorder.start(() => void get().stopListening())
          } catch (error) {
            toast.error(errorMessage(error))
            return
          }
          set({ phase: "listening" })
        },

        async stopListening() {
          if (get().phase !== "listening") return
          const audio = await micRecorder.stop()
          if (!audio) {
            set({ phase: "idle" })
            toast("Didn't catch that. Tap the mic, ask your question, then tap again to send.")
            return
          }
          await get().submitRecording(audio)
        },

        cancelListening() {
          micRecorder.cancel()
          if (get().phase === "listening") set({ phase: "idle" })
        },

        async submitRecording(audio) {
          if (get().phase !== "listening") return
          set({ phase: "transcribing" })
          try {
            const { question } = await api.transcribe(audio)
            await get().ask(question, "voice")
          } catch (error) {
            toast.error(errorMessage(error))
          } finally {
            if (get().phase === "transcribing") set({ phase: "idle" })
          }
        },

        stopSpeaking() {
          audioPlayer.stop()
          if (get().phase === "speaking") set({ phase: "idle" })
        },

        newConversation() {
          audioPlayer.stop()
          resetSession()
          set({ messages: [], phase: "idle" })
        },

        setSpeakAnswers(value) {
          if (!value) get().stopSpeaking()
          set({ speakAnswers: value })
        },

        async loadVoices() {
          if (get().voices.length) return
          try {
            const list = await api.voices()
            const { voice } = get()
            set({
              voices: list.voices,
              defaultVoice: list.default,
              // A saved voice the server no longer offers would make every spoken answer fail.
              voice: voice && list.voices.some((v) => v.id === voice) ? voice : null,
            })
          } catch {
            // Not worth a toast: answers still use the server's default voice.
          }
        },

        setVoice(id) {
          set({ voice: id && id !== get().defaultVoice ? id : null })
        },
      }
    },
    {
      name: "voice-rag.settings",
      // Only preferences survive a reload; the conversation lives on the server per tab.
      partialize: (state): Settings => ({ speakAnswers: state.speakAnswers, voice: state.voice }),
    },
  ),
)

/** True while anything is in flight that should block starting a new turn. */
export const selectBusy = (s: AppState) => s.phase !== "idle" || s.document.status === "indexing"
