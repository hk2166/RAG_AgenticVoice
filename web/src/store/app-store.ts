// All app state lives here. Components read slices with selectors and call
// the actions below; no component talks to the API directly.

import { toast } from "sonner"
import { create } from "zustand"
import { persist } from "zustand/middleware"

import { ApiError, api, base64ToBlob, resetSession, type DocumentInfo, type Source, type SpeechModel, type VoiceOption } from "@/lib/api"
import { audioPlayer } from "@/lib/audio-player"
import { linkLabel } from "@/lib/links"
import { micRecorder } from "@/lib/recorder"
import { sourceCache, type SavedSource } from "@/lib/source-cache"

export type SourceKind = "pdf" | "text" | "url"

export interface LoadedDocument {
  id: string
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

/** A document being split and embedded on the server. One at a time. */
export interface IndexingJob {
  name: string
  kind: SourceKind
  /** Indexing again from this browser's copy, because the server lost it. */
  restoring?: boolean
}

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
  /** Chosen voice for spoken answers; null means the server's default. */
  voice: string | null
  /** Hands-free conversation: send when the user stops talking, let them talk over answers, and listen again after each one. */
  handsFree: boolean
  /** Ids of documents the user switched off; answers draw on all the others. */
  excluded: string[]
  /** Speech recognition model chosen in Preferences; null uses the server's default. */
  sttModel: string | null
}

interface AppState extends Settings {
  /** "checking" until the first answer from the server about this browser's documents. */
  libraryStatus: "checking" | "ready"
  /** Newest first. */
  documents: LoadedDocument[]
  indexing: IndexingJob | null
  phase: Phase
  messages: ChatMessage[]
  /** Voices the server offers; empty until loaded, or if they couldn't be. */
  voices: VoiceOption[]
  defaultVoice: string | null

  loadDocuments(): Promise<void>
  indexPdf(file: File): Promise<boolean>
  indexText(text: string, title: string): Promise<boolean>
  indexUrl(url: string): Promise<boolean>
  removeDocument(id: string): Promise<void>
  /** Include or leave out one document when answering. */
  toggleDocument(id: string): void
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
  loadVoices(): Promise<void>
  setVoice(id: string | null): void
  setHandsFree(value: boolean): Promise<void>
  /** Leave hands-free mode and stop anything it was doing: listening or speaking. */
  endHandsFree(): void
  /** Models the server offers for speech recognition, default first. Empty until loaded. */
  speechModels: SpeechModel[]
  defaultSpeechModel: string | null
  loadSpeechModels(): Promise<void>
  /** Switch speech recognition model; takes effect on the next recording. */
  setSttModel(id: string): void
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

function toLoaded(info: DocumentInfo, fallbackName = "Document"): LoadedDocument {
  return {
    id: info.id,
    name: info.filename ?? info.title ?? fallbackName,
    kind: kindOf(info),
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

function ingest(source: SavedSource): Promise<DocumentInfo> {
  return source.kind === "pdf"
    ? api.ingestPdf(new File([source.file], source.name, { type: "application/pdf" }))
    : source.kind === "text"
      ? api.ingestText(source.text, source.name)
      : api.ingestUrl(source.url)
}

/** Errors worth another try: the server is unreachable or still starting up. */
function isTransient(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 0 || error.status >= 502)
}

/** Retry a request a few times, waiting longer each time, while the server wakes up. */
export async function withRetry<T>(run: () => Promise<T>, delaysMs = [1000, 2000, 4000]): Promise<T> {
  for (const delay of delaysMs) {
    try {
      return await run()
    } catch (error) {
      if (!isTransient(error)) throw error
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
  return run()
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong."
}

/** The microphone request was dropped because voice was turned off meanwhile: nothing to report. */
const isAbort = (error: unknown) => error instanceof DOMException && error.name === "AbortError"

let loading: Promise<void> | null = null

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => {
      /** True while the microphone is being started, so overlapping calls don't open it twice. */
      let starting = false
      const onLimit = () => void get().stopListening()

      async function index(source: SavedSource): Promise<boolean> {
        if (get().indexing) return false
        const { kind, name } = source

        set({ indexing: { name, kind } })
        try {
          const info = await ingest(source)
          const doc = toLoaded(info, name)
          set((s) => ({ documents: [doc, ...s.documents], indexing: null }))
          toast.success(`${doc.name} is ready`)
          void sourceCache.save(doc.id, source)
          return true
        } catch (error) {
          set({ indexing: null })
          toast.error(errorMessage(error))
          return false
        }
      }

      /** Index again every source this browser kept but the server no longer has. */
      async function restoreMissing(onServer: LoadedDocument[]) {
        const known = new Set(onServer.map((d) => d.id))
        const missing = (await sourceCache.list()).filter((entry) => !known.has(entry.id))

        for (const { id: oldId, source } of missing) {
          set({ indexing: { name: source.name, kind: source.kind, restoring: true } })
          try {
            const doc = toLoaded(await ingest(source), source.name)
            set((s) => ({
              documents: [...s.documents, doc],
              // The copy comes back under a new id; keep the user's on/off choice for it.
              excluded: s.excluded.map((x) => (x === oldId ? doc.id : x)),
            }))
            await sourceCache.save(doc.id, source)
            await sourceCache.remove(oldId)
          } catch (error) {
            toast.error(`Couldn't restore ${source.name}: ${errorMessage(error)}`)
          }
        }
        set({ indexing: null })
      }

      async function loadDocumentsOnce(): Promise<void> {
        let onServer: LoadedDocument[]
        try {
          onServer = (await withRetry(api.documents)).documents.map((info) => toLoaded(info))
        } catch (error) {
          set({ libraryStatus: "ready" })
          toast.error(errorMessage(error))
          return
        }
        set({ documents: onServer, libraryStatus: "ready" })
        await restoreMissing(onServer)
        // Only now drop switches for documents that are gone for good: a restored
        // document comes back under a new id, and restoreMissing moves its switch over.
        const now = new Set(get().documents.map((d) => d.id))
        set((s) => ({ excluded: s.excluded.filter((id) => now.has(id)) }))
      }

      return {
        libraryStatus: "checking",
        documents: [],
        indexing: null,
        phase: "idle",
        messages: [],
        speakAnswers: true,
        voice: null,
        voices: [],
        defaultVoice: null,
        handsFree: false,
        excluded: [],
        sttModel: null,
        speechModels: [],
        defaultSpeechModel: null,

        loadDocuments() {
          // One load at a time: two at once (React runs effects twice in development)
          // would both restore the same missing documents.
          loading ??= loadDocumentsOnce().finally(() => (loading = null))
          return loading
        },

        indexPdf: (file) => index({ kind: "pdf", name: file.name, file }),

        indexText: (text, title) => index({ kind: "text", name: title.trim() || "Pasted text", text }),

        async removeDocument(id) {
          const doc = get().documents.find((d) => d.id === id)
          if (!doc) return
          try {
            await api.removeDocument(id)
          } catch (error) {
            // 404 means it was already gone; tidy up locally either way.
            if (!(error instanceof ApiError && error.status === 404)) {
              toast.error(errorMessage(error))
              return
            }
          }
          void sourceCache.remove(id)
          set((s) => ({
            documents: s.documents.filter((d) => d.id !== id),
            excluded: s.excluded.filter((x) => x !== id),
          }))
          toast.success(`Removed ${doc.name}`)
        },

        toggleDocument(id) {
          set((s) => ({
            excluded: s.excluded.includes(id) ? s.excluded.filter((x) => x !== id) : [...s.excluded, id],
          }))
        },

        indexUrl: (url) => {
          const link = url.trim()
          return index({ kind: "url", name: linkLabel(link), url: link })
        },

        async ask(question, via = "text") {
          const text = question.trim()
          const { phase } = get()
          const active = selectActiveDocuments(get())
          if (!text || active.length === 0) return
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
            // Send the ids only when the user narrowed things down, so new documents are included.
            const scope = active.length === get().documents.length ? undefined : active.map((d) => d.id)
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
              scope,
              get().voice ?? undefined,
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
          if (!selectCanAsk(get()) || get().phase !== "idle" || starting) return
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
            const { question } = await api.transcribe(audio, get().sttModel ?? undefined)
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
          endTurn()
          resetSession()
          set({ messages: [], phase: "idle" })
        },

        async loadSpeechModels() {
          try {
            const { default: fallback, models } = await api.speechModels()
            // A saved choice the server no longer offers falls back to its default.
            const offered = models.some((m) => m.id === get().sttModel)
            set((s) => ({
              speechModels: models,
              defaultSpeechModel: fallback,
              sttModel: offered ? s.sttModel : null,
            }))
          } catch {
            // Not fatal: recordings still use the server's default model.
          }
        },

        setSttModel(id) {
          set({ sttModel: id === get().defaultSpeechModel ? null : id })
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
      partialize: (state): Settings => ({
        speakAnswers: state.speakAnswers,
        voice: state.voice,
        handsFree: state.handsFree,
        excluded: state.excluded,
        sttModel: state.sttModel,
      }),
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
export const selectBusy = (s: AppState) => s.phase !== "idle"

/** The documents answers draw on: every one the user hasn't switched off. */
export function selectActiveDocuments(s: Pick<AppState, "documents" | "excluded">): LoadedDocument[] {
  return s.documents.filter((d) => !s.excluded.includes(d.id))
}

/** There is something to ask about. */
export const selectCanAsk = (s: Pick<AppState, "documents" | "excluded">) =>
  s.documents.some((d) => !s.excluded.includes(d.id))

/** How to name what the assistant is answering from, in a title. */
export function describeLibrary(active: LoadedDocument[]): string {
  if (active.length === 0) return "No document yet"
  if (active.length === 1) return active[0].name
  return `${active[0].name} + ${active.length - 1} more`
}
