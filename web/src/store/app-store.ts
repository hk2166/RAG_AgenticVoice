// All app state lives here. Components read slices with selectors and call
// the actions below; no component talks to the API directly.

import { toast } from "sonner"
import { create } from "zustand"
import { persist } from "zustand/middleware"

import { api, base64ToBlob, resetSession, type DocumentInfo } from "@/lib/api"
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
}

interface Settings {
  speakAnswers: boolean
  /** Hands-free conversation: send when the user stops talking, let them talk over answers, and listen again after each one. */
  handsFree: boolean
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
  /** Hands-free: the user started talking over the answer, so stop it and listen. */
  bargeIn(): void
  /** Hands-free: nobody spoke for a long while, so drop what was recorded and keep listening. */
  restartListening(): Promise<void>
  newConversation(): void
  setSpeakAnswers(value: boolean): void
  setHandsFree(value: boolean): Promise<void>
  /** Leave hands-free mode and stop anything it was doing: listening or speaking. */
  endHandsFree(): void
}

const newId = () => crypto.randomUUID()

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

/** The microphone request was dropped because voice was turned off meanwhile: nothing to report. */
const isAbort = (error: unknown) => error instanceof DOMException && error.name === "AbortError"

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => {
      /** True while the microphone is being started, so overlapping calls don't open it twice. */
      let starting = false
      const onLimit = () => void get().stopListening()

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
        handsFree: false,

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
          try {
            const reply = await api.chat(text, speak)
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
          if (get().document.status !== "ready" || get().phase !== "idle" || starting) return
          audioPlayer.stop()
          starting = true
          try {
            // Hands-free keeps the microphone open between turns, to hear the user over answers.
            if (get().handsFree) await micRecorder.hold()
            await micRecorder.start(onLimit)
          } catch (error) {
            if (isAbort(error)) return
            toast.error(errorMessage(error))
            // Without a microphone there is nothing hands-free can do.
            if (get().handsFree) void get().setHandsFree(false)
            return
          } finally {
            starting = false
          }
          // Something else began while the microphone was starting, such as a typed question.
          if (get().phase !== "idle") return micRecorder.cancel()
          set({ phase: "listening" })
        },

        async stopListening() {
          if (get().phase !== "listening") return
          const audio = await micRecorder.stop()
          if (!audio) {
            set({ phase: "idle" })
            if (get().handsFree) return get().startListening()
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

        bargeIn() {
          if (!get().handsFree || get().phase !== "speaking") return
          // Going idle after speaking makes hands-free listen again; see the subscription below.
          get().stopSpeaking()
        },

        async restartListening() {
          if (get().phase !== "listening") return
          micRecorder.cancel()
          try {
            await micRecorder.start(onLimit)
          } catch (error) {
            if (get().phase === "listening") set({ phase: "idle" })
            if (!isAbort(error)) toast.error(errorMessage(error))
          }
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

        async setHandsFree(value) {
          if (value === get().handsFree) return
          set({ handsFree: value })
          if (!value) {
            micRecorder.close()
            if (get().phase === "listening") set({ phase: "idle" })
            return
          }
          if (get().phase === "idle") return get().startListening()
          // Mid-turn: open the microphone now, so the user can already talk over this answer.
          await micRecorder.hold().catch(() => undefined)
        },

        endHandsFree() {
          void get().setHandsFree(false)
          get().stopSpeaking()
        },
      }
    },
    {
      name: "voice-rag.settings",
      // Only preferences survive a reload; the conversation lives on the server per tab.
      partialize: (state): Settings => ({ speakAnswers: state.speakAnswers, handsFree: state.handsFree }),
    },
  ),
)

// Hands-free keeps the conversation going: when an answer is done (spoken,
// interrupted, or failed), listen for the next question.
useAppStore.subscribe((state, prev) => {
  if (state.phase !== "idle" || prev.phase === "idle") return
  // Leaving "listening" any other way than by sending (indexing a new document,
  // say) must not leave the microphone recording in the background.
  if (prev.phase === "listening") {
    if (micRecorder.recording) micRecorder.cancel()
    return
  }
  if (state.handsFree) void state.startListening()
})

/** True while anything is in flight that should block starting a new turn. */
export const selectBusy = (s: AppState) => s.phase !== "idle" || s.document.status === "indexing"
