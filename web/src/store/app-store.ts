// All app state lives here. Components read slices with selectors and call
// the actions below; no component talks to the API directly.

import { toast } from "sonner"
import { create } from "zustand"
import { persist } from "zustand/middleware"

import { ApiError, api, base64ToBlob, resetSession, type DocumentInfo, type Source } from "@/lib/api"
import { audioPlayer } from "@/lib/audio-player"
import { micRecorder } from "@/lib/recorder"

export type SourceKind = "pdf" | "text"

export interface LoadedDocument {
  name: string
  kind: SourceKind
  pages?: number
  characters?: number
  chunks?: number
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
  /** On an assistant message: the passages the answer was written from. */
  sources?: Source[]
}

interface Settings {
  speakAnswers: boolean
}

interface AppState extends Settings {
  document: DocumentState
  phase: Phase
  messages: ChatMessage[]

  loadDocumentStatus(): Promise<void>
  indexPdf(file: File): Promise<boolean>
  indexText(text: string, title: string): Promise<boolean>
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
}

const newId = () => crypto.randomUUID()

/** The answer being streamed right now, so Stop or a new chat can cut it off. */
let activeTurn: AbortController | null = null

/** Stop the current answer: its stream and its speech. */
function endTurn() {
  activeTurn?.abort()
  activeTurn = null
  audioPlayer.stop()
}

function toLoaded(info: DocumentInfo, kind: SourceKind, fallbackName: string): LoadedDocument {
  return {
    name: info.filename ?? info.title ?? fallbackName,
    kind,
    pages: info.pages,
    characters: info.characters,
    chunks: info.chunks,
  }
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

        endTurn()
        set({ document: { status: "indexing", name, kind, previous }, phase: "idle" })
        try {
          const info = await run()
          // The server forgets the old conversation when the document changes; so do we.
          set({ document: { status: "ready", doc: toLoaded(info, kind, name) }, messages: [] })
          toast.success(`${name} is ready`)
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

        async loadDocumentStatus() {
          try {
            const status = await api.documentStatus()
            if (get().document.status !== "checking") return
            set({
              document: status.loaded
                ? { status: "ready", doc: toLoaded(status, status.filename ? "pdf" : "text", "Document") }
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

        async ask(question, via = "text") {
          const text = question.trim()
          const { document, phase } = get()
          if (!text || document.status !== "ready") return
          if (phase !== "idle" && phase !== "transcribing") return

          const userMessage: ChatMessage = { id: newId(), role: "user", text, createdAt: Date.now(), via }
          set((s) => ({ messages: [...s.messages, userMessage], phase: "thinking" }))

          const speak = get().speakAnswers
          const turn = new AbortController()
          activeTurn = turn
          const answerId = newId()
          let answered = false
          let finished = false
          const patchAnswer = (patch: (m: ChatMessage) => Partial<ChatMessage>) =>
            set((s) => ({ messages: s.messages.map((m) => (m.id === answerId ? { ...m, ...patch(m) } : m)) }))

          try {
            await api.chatStream(
              text,
              speak,
              (event) => {
                if (turn.signal.aborted) return
                switch (event.type) {
                  case "delta":
                    if (!answered) {
                      answered = true
                      const answer: ChatMessage = {
                        id: answerId,
                        role: "assistant",
                        text: event.text,
                        createdAt: Date.now(),
                        via,
                      }
                      set((s) => ({ messages: [...s.messages, answer] }))
                    } else {
                      patchAnswer((m) => ({ text: m.text + event.text }))
                    }
                    break
                  case "audio":
                    // Speech starts with the first sentence, while the rest is still being written.
                    if (get().phase === "thinking") set({ phase: "speaking" })
                    audioPlayer.enqueue(base64ToBlob(event.audio_base64, "audio/mpeg"))
                    break
                  case "sources":
                    patchAnswer(() => ({ sources: event.sources }))
                    break
                  case "done":
                    finished = true
                    patchAnswer(() => ({ text: event.answer }))
                    break
                }
              },
              turn.signal,
            )
            if (!finished) throw new ApiError("The answer was cut off. Please try again.", 0)
            if (speak) await audioPlayer.whenIdle()
          } catch (error) {
            // Stopped on purpose (Stop, Esc, the mic, a new chat): keep what arrived.
            if (turn.signal.aborted) return
            const message = errorMessage(error)
            set((s) => ({
              messages: s.messages
                .filter((m) => m.id !== answerId)
                .map((m) => (m.id === userMessage.id ? { ...m, error: message } : m)),
            }))
            toast.error(message)
          } finally {
            if (activeTurn === turn) activeTurn = null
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
          endTurn()
          if (get().phase === "speaking") set({ phase: "idle" })
        },

        newConversation() {
          endTurn()
          resetSession()
          set({ messages: [], phase: "idle" })
        },

        setSpeakAnswers(value) {
          if (!value) get().stopSpeaking()
          set({ speakAnswers: value })
        },
      }
    },
    {
      name: "voice-rag.settings",
      // Only preferences survive a reload; the conversation lives on the server per tab.
      partialize: (state): Settings => ({ speakAnswers: state.speakAnswers }),
    },
  ),
)

/** True while anything is in flight that should block starting a new turn. */
export const selectBusy = (s: AppState) => s.phase !== "idle" || s.document.status === "indexing"
