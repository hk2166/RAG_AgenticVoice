import { beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError, api } from "@/lib/api"
import { audioPlayer } from "@/lib/audio-player"
import { micRecorder } from "@/lib/recorder"
import { sourceCache } from "@/lib/source-cache"
import { describeLibrary, selectActiveDocuments, selectCanAsk, useAppStore, withRetry } from "./app-store"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
vi.mock("@/lib/recorder", () => ({
  micRecorder: { start: vi.fn(() => Promise.resolve()), stop: vi.fn(), cancel: vi.fn(), volume: () => 0 },
}))
vi.mock("@/lib/source-cache", () => ({
  sourceCache: { save: vi.fn(() => Promise.resolve()), list: vi.fn(() => Promise.resolve([])), remove: vi.fn() },
}))
vi.mock("@/lib/audio-player", () => ({
  audioPlayer: { play: vi.fn(() => Promise.resolve()), stop: vi.fn(), volume: () => 0 },
}))

const initial = useAppStore.getState()
const notes = { id: "aaaaaaaaaaaa", name: "notes.pdf", kind: "pdf" } as const
const garden = { id: "bbbbbbbbbbbb", name: "Garden", kind: "text" } as const

beforeEach(() => {
  vi.restoreAllMocks()
  vi.mocked(audioPlayer.play).mockClear()
  vi.mocked(sourceCache.save).mockClear()
  vi.mocked(sourceCache.remove).mockClear()
  vi.mocked(sourceCache.list).mockResolvedValue([])
  sessionStorage.clear()
  useAppStore.setState({
    ...initial,
    libraryStatus: "ready",
    documents: [],
    excluded: [],
    indexing: null,
    messages: [],
    phase: "idle",
  })
})

describe("documents", () => {
  it("adds a document to the top of the list and keeps the conversation", async () => {
    const chatted = [{ id: "m", role: "user", text: "hi", createdAt: 0, via: "text" }] as const
    useAppStore.setState({ documents: [notes], messages: [...chatted] })
    vi.spyOn(api, "ingestText").mockResolvedValue({ id: "cccccccccccc", title: "Notes", chunks: 3, characters: 900 })

    const ok = await useAppStore.getState().indexText("x".repeat(60), "Notes")

    expect(ok).toBe(true)
    expect(useAppStore.getState().documents).toEqual([
      { id: "cccccccccccc", name: "Notes", kind: "text", pages: undefined, characters: 900, chunks: 3 },
      notes,
    ])
    expect(useAppStore.getState().messages).toHaveLength(1)
    expect(sourceCache.save).toHaveBeenCalledWith("cccccccccccc", { kind: "text", name: "Notes", text: "x".repeat(60) })
  })

  it("shows the job while it indexes, and leaves the list alone if it fails", async () => {
    useAppStore.setState({ documents: [notes] })
    let fail!: (e: Error) => void
    vi.spyOn(api, "ingestPdf").mockReturnValue(new Promise((_, reject) => (fail = reject)))

    const pending = useAppStore.getState().indexPdf(new File(["%PDF"], "next.pdf"))
    expect(useAppStore.getState().indexing).toEqual({ name: "next.pdf", kind: "pdf" })
    expect(await useAppStore.getState().indexText("y".repeat(60), "Second")).toBe(false) // one at a time

    fail(new ApiError("No readable text found.", 422))
    expect(await pending).toBe(false)
    expect(useAppStore.getState().indexing).toBeNull()
    expect(useAppStore.getState().documents).toEqual([notes])
  })

  it("reads what the server already has, and drops switches for documents that are gone", async () => {
    useAppStore.setState({ libraryStatus: "checking", excluded: ["gone00000000", garden.id] })
    vi.spyOn(api, "documents").mockResolvedValue({
      documents: [
        { id: notes.id, filename: "notes.pdf", pages: 4 },
        { id: garden.id, title: "Garden" },
      ],
    })

    await useAppStore.getState().loadDocuments()

    const state = useAppStore.getState()
    expect(state.libraryStatus).toBe("ready")
    expect(state.documents.map((d) => [d.name, d.kind])).toEqual([
      ["notes.pdf", "pdf"],
      ["Garden", "text"],
    ])
    expect(state.excluded).toEqual([garden.id])
  })

  it("restores documents the server lost from this browser's copies", async () => {
    useAppStore.setState({ libraryStatus: "checking", excluded: ["old000000000"] })
    vi.spyOn(api, "documents").mockResolvedValue({ documents: [{ id: notes.id, filename: "notes.pdf" }] })
    vi.mocked(sourceCache.list).mockResolvedValue([
      { id: notes.id, source: { kind: "pdf", name: "notes.pdf", file: new Blob(["%PDF"]) } },
      { id: "old000000000", source: { kind: "text", name: "Garden", text: "z".repeat(60) } },
    ])
    let finish!: (info: { id: string; title: string }) => void
    const ingest = vi.spyOn(api, "ingestText").mockReturnValue(new Promise((r) => (finish = r)))
    const pdf = vi.spyOn(api, "ingestPdf")

    const pending = useAppStore.getState().loadDocuments()
    await vi.waitFor(() =>
      expect(useAppStore.getState().indexing).toEqual({ name: "Garden", kind: "text", restoring: true }),
    )
    expect(useAppStore.getState().documents).toHaveLength(1) // what the server has shows straight away
    finish({ id: "new000000000", title: "Garden" })
    await pending

    expect(ingest).toHaveBeenCalledWith("z".repeat(60), "Garden")
    expect(pdf).not.toHaveBeenCalled() // the server still had that one
    const state = useAppStore.getState()
    expect(state.documents.map((d) => d.id)).toEqual([notes.id, "new000000000"])
    expect(state.excluded).toEqual(["new000000000"]) // the user's choice follows the new id
    expect(state.indexing).toBeNull()
    expect(sourceCache.save).toHaveBeenCalledWith("new000000000", expect.objectContaining({ name: "Garden" }))
    expect(sourceCache.remove).toHaveBeenCalledWith("old000000000")
  })

  it("restores each copy once, even if loading starts twice", async () => {
    vi.spyOn(api, "documents").mockResolvedValue({ documents: [] })
    vi.mocked(sourceCache.list).mockResolvedValue([
      { id: "old000000003", source: { kind: "text", name: "Once", text: "o".repeat(60) } },
    ])
    const ingest = vi.spyOn(api, "ingestText").mockResolvedValue({ id: "new000000003", title: "Once" })

    await Promise.all([useAppStore.getState().loadDocuments(), useAppStore.getState().loadDocuments()])

    expect(ingest).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().documents.map((d) => d.name)).toEqual(["Once"])
  })

  it("keeps going when one restore fails", async () => {
    vi.spyOn(api, "documents").mockResolvedValue({ documents: [] })
    vi.mocked(sourceCache.list).mockResolvedValue([
      { id: "old000000001", source: { kind: "text", name: "Bad", text: "b".repeat(60) } },
      { id: "old000000002", source: { kind: "text", name: "Good", text: "g".repeat(60) } },
    ])
    vi.spyOn(api, "ingestText")
      .mockRejectedValueOnce(new ApiError("Server busy", 503))
      .mockResolvedValueOnce({ id: "new000000002", title: "Good" })

    await useAppStore.getState().loadDocuments()

    expect(useAppStore.getState().documents.map((d) => d.name)).toEqual(["Good"])
    expect(useAppStore.getState().indexing).toBeNull()
  })

  it("removes one document and its copy", async () => {
    useAppStore.setState({ documents: [notes, garden], excluded: [garden.id] })
    vi.spyOn(api, "removeDocument").mockResolvedValue({ documents: [] })

    await useAppStore.getState().removeDocument(garden.id)

    expect(useAppStore.getState().documents).toEqual([notes])
    expect(useAppStore.getState().excluded).toEqual([])
    expect(sourceCache.remove).toHaveBeenCalledWith(garden.id)
  })

  it("switches documents on and off", () => {
    useAppStore.setState({ documents: [notes, garden] })
    useAppStore.getState().toggleDocument(notes.id)
    expect(selectActiveDocuments(useAppStore.getState())).toEqual([garden])
    useAppStore.getState().toggleDocument(garden.id)
    expect(selectCanAsk(useAppStore.getState())).toBe(false)
    useAppStore.getState().toggleDocument(notes.id)
    expect(selectActiveDocuments(useAppStore.getState())).toEqual([notes])
  })

  it("retries while the server is waking up, but not on real errors", async () => {
    const waking = vi
      .fn()
      .mockRejectedValueOnce(new ApiError("Bad gateway", 502))
      .mockRejectedValueOnce(new ApiError("Can't reach the server.", 0))
      .mockResolvedValue("ok")
    expect(await withRetry(waking, [0, 0, 0])).toBe("ok")
    expect(waking).toHaveBeenCalledTimes(3)

    const refused = vi.fn().mockRejectedValue(new ApiError("Invalid header", 400))
    await expect(withRetry(refused, [0, 0, 0])).rejects.toThrow("Invalid header")
    expect(refused).toHaveBeenCalledTimes(1)

    const down = vi.fn().mockRejectedValue(new ApiError("Bad gateway", 502))
    await expect(withRetry(down, [0, 0])).rejects.toThrow("Bad gateway")
    expect(down).toHaveBeenCalledTimes(3)
  })

  it("names what answers come from", () => {
    expect(describeLibrary([])).toBe("No document yet")
    expect(describeLibrary([notes])).toBe("notes.pdf")
    expect(describeLibrary([notes, garden])).toBe("notes.pdf + 1 more")
  })
})

describe("asking", () => {
  beforeEach(() => useAppStore.setState({ documents: [notes], speakAnswers: false }))

  it("adds the question and the answer, and returns to idle", async () => {
    vi.spyOn(api, "chat").mockResolvedValue({ question: "Q", answer: "A" })

    const pending = useAppStore.getState().ask("  Q  ")
    expect(useAppStore.getState().phase).toBe("thinking")
    await pending

    const { messages, phase } = useAppStore.getState()
    expect(messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "Q"],
      ["assistant", "A"],
    ])
    expect(phase).toBe("idle")
  })

  it("keeps the sources on the answer", async () => {
    const sources = [
      { id: 1, text: "Passage one", score: 0.8 },
      { id: 2, text: "Passage two", score: 0.5, page: 3 },
    ]
    vi.spyOn(api, "chat").mockResolvedValue({ question: "Q", answer: "A", sources })

    await useAppStore.getState().ask("Q")

    const [question, answer] = useAppStore.getState().messages
    expect(question.sources).toBeUndefined()
    expect(answer.sources).toEqual(sources)
  })

  it("asks only the documents that are switched on", async () => {
    useAppStore.setState({ documents: [notes, garden], excluded: [notes.id] })
    const chat = vi.spyOn(api, "chat").mockResolvedValue({ question: "Q", answer: "A" })
    await useAppStore.getState().ask("Q")
    expect(chat).toHaveBeenCalledWith("Q", false, [garden.id])
  })

  it("does nothing without a document switched on", async () => {
    useAppStore.setState({ excluded: [notes.id] })
    const chat = vi.spyOn(api, "chat")
    await useAppStore.getState().ask("Q")
    expect(chat).not.toHaveBeenCalled()
  })

  it("marks a failed question so it can be retried", async () => {
    vi.spyOn(api, "chat").mockRejectedValueOnce(new ApiError("Upstream timeout", 502))
    await useAppStore.getState().ask("Q")

    const [failed] = useAppStore.getState().messages
    expect(failed.error).toBe("Upstream timeout")
    expect(useAppStore.getState().phase).toBe("idle")

    vi.spyOn(api, "chat").mockResolvedValue({ question: "Q", answer: "A" })
    await useAppStore.getState().retry(failed.id)
    expect(useAppStore.getState().messages.map((m) => [m.text, m.error])).toEqual([
      ["Q", undefined],
      ["A", undefined],
    ])
  })

  it("speaks the answer when speech is on", async () => {
    useAppStore.setState({ speakAnswers: true })
    vi.spyOn(api, "chat").mockResolvedValue({ question: "Q", answer: "A", audio_base64: btoa("mp3") })

    await useAppStore.getState().ask("Q")

    expect(api.chat).toHaveBeenCalledWith("Q", true, undefined)
    expect(audioPlayer.play).toHaveBeenCalledOnce()
    expect(useAppStore.getState().phase).toBe("idle")
  })
})

describe("voice", () => {
  beforeEach(() => useAppStore.setState({ documents: [notes], speakAnswers: false }))

  it("goes listening, transcribing, thinking, idle", async () => {
    vi.spyOn(api, "transcribe").mockResolvedValue({ question: "What is it?" })
    vi.spyOn(api, "chat").mockResolvedValue({ question: "What is it?", answer: "A thing." })
    const phases: string[] = []
    const unsubscribe = useAppStore.subscribe((s, prev) => {
      if (s.phase !== prev.phase) phases.push(s.phase)
    })

    vi.mocked(micRecorder.stop).mockResolvedValue(new Blob(["a"], { type: "audio/webm" }))
    await useAppStore.getState().toggleVoice()
    await useAppStore.getState().toggleVoice()
    unsubscribe()

    expect(phases).toEqual(["listening", "transcribing", "thinking", "idle"])
    expect(useAppStore.getState().messages[0]).toMatchObject({ text: "What is it?", via: "voice" })
  })

  it("returns to idle when nothing was heard", async () => {
    vi.spyOn(api, "transcribe").mockRejectedValue(new ApiError("Couldn't make out any speech.", 422))
    vi.mocked(micRecorder.stop).mockResolvedValue(new Blob(["a"]))
    await useAppStore.getState().startListening()
    await useAppStore.getState().stopListening()
    expect(useAppStore.getState().phase).toBe("idle")
    expect(useAppStore.getState().messages).toEqual([])
  })

  it("drops a recording too short to be a question", async () => {
    const transcribe = vi.spyOn(api, "transcribe")
    vi.mocked(micRecorder.stop).mockResolvedValue(null)
    await useAppStore.getState().startListening()
    await useAppStore.getState().stopListening()
    expect(transcribe).not.toHaveBeenCalled()
    expect(useAppStore.getState().phase).toBe("idle")
  })

  it("stays idle when the microphone is blocked", async () => {
    vi.mocked(micRecorder.start).mockRejectedValueOnce(new Error("Microphone access is blocked."))
    await useAppStore.getState().startListening()
    expect(useAppStore.getState().phase).toBe("idle")
  })

  it("tapping the mic while an answer is spoken interrupts it and listens", async () => {
    useAppStore.setState({ phase: "speaking" })
    await useAppStore.getState().toggleVoice()
    expect(audioPlayer.stop).toHaveBeenCalled()
    expect(useAppStore.getState().phase).toBe("listening")
  })
})

it("a new conversation gets a new server session", () => {
  sessionStorage.setItem("voice-rag.session", "old-session-id")
  useAppStore.setState({ messages: [{ id: "1", role: "user", text: "hi", createdAt: 0, via: "text" }] })

  useAppStore.getState().newConversation()

  expect(useAppStore.getState().messages).toEqual([])
  expect(sessionStorage.getItem("voice-rag.session")).not.toBe("old-session-id")
})

describe("speech recognition model", () => {
  const offered = {
    default: "gemini-3.5-flash-lite",
    models: [
      { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite" },
      { id: "gemini-3.1-flash-lite", label: "Gemini 3.1 Flash-Lite" },
    ],
  }

  it("loads the offered models and forgets a choice that is no longer offered", async () => {
    useAppStore.setState({ sttModel: "gemini-2.5-flash" })
    vi.spyOn(api, "speechModels").mockResolvedValue(offered)

    await useAppStore.getState().loadSpeechModels()

    const s = useAppStore.getState()
    expect(s.speechModels).toHaveLength(2)
    expect(s.defaultSpeechModel).toBe("gemini-3.5-flash-lite")
    expect(s.sttModel).toBeNull()
  })

  it("sends the chosen model with the next recording, and none for the default", async () => {
    useAppStore.setState({ documents: [notes], defaultSpeechModel: offered.default, speakAnswers: false })
    const transcribe = vi.spyOn(api, "transcribe").mockResolvedValue({ question: "Q" })
    vi.spyOn(api, "chat").mockResolvedValue({ question: "Q", answer: "A" })
    vi.mocked(micRecorder.stop).mockResolvedValue(new Blob(["a"], { type: "audio/webm" }))
    const record = async () => {
      await useAppStore.getState().toggleVoice()
      await useAppStore.getState().toggleVoice()
    }

    useAppStore.getState().setSttModel("gemini-3.1-flash-lite")
    await record()
    expect(transcribe).toHaveBeenLastCalledWith(expect.any(Blob), "gemini-3.1-flash-lite")

    useAppStore.getState().setSttModel("gemini-3.5-flash-lite")
    expect(useAppStore.getState().sttModel).toBeNull()
    await record()
    expect(transcribe).toHaveBeenLastCalledWith(expect.any(Blob), undefined)
  })
})
