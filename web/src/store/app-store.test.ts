import { beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError, api, type DocumentInfo, type StreamEvent } from "@/lib/api"
import { audioPlayer } from "@/lib/audio-player"
import { micRecorder } from "@/lib/recorder"
import { sourceCache } from "@/lib/source-cache"
import { describeLibrary, selectActiveDocuments, selectCanAsk, useAppStore, withRetry } from "./app-store"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
vi.mock("@/lib/recorder", () => ({
  micRecorder: {
    start: vi.fn(() => Promise.resolve()),
    stop: vi.fn(),
    cancel: vi.fn(),
    hold: vi.fn(() => Promise.resolve()),
    close: vi.fn(),
    volume: () => 0,
  },
}))
vi.mock("@/lib/source-cache", () => ({
  sourceCache: { save: vi.fn(() => Promise.resolve()), list: vi.fn(() => Promise.resolve([])), remove: vi.fn() },
}))
vi.mock("@/lib/audio-player", () => ({
  audioPlayer: {
    play: vi.fn(() => Promise.resolve()),
    enqueue: vi.fn(),
    whenIdle: vi.fn(() => Promise.resolve()),
    stop: vi.fn(),
    volume: () => 0,
  },
}))

const initial = useAppStore.getState()
const notes = { id: "aaaaaaaaaaaa", name: "notes.pdf", kind: "pdf" } as const
const garden = { id: "bbbbbbbbbbbb", name: "Garden", kind: "text" } as const

beforeEach(() => {
  vi.restoreAllMocks()
  vi.mocked(audioPlayer.play).mockClear()
  vi.mocked(audioPlayer.enqueue).mockClear()
  vi.mocked(audioPlayer.stop).mockClear()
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

/** Answer `chatStream` with these events, one after another. */
function streamReplies(...events: StreamEvent[]) {
  return vi.spyOn(api, "chatStream").mockImplementation(async (_message, _speak, onEvent) => {
    for (const event of events) onEvent(event)
  })
}

/** A stream you feed by hand, to look at the store between events. */
function manualStream() {
  let onEvent!: (event: StreamEvent) => void
  let finish!: () => void
  let fail!: (error: Error) => void
  let signal: AbortSignal | undefined
  const spy = vi.spyOn(api, "chatStream").mockImplementation((_message, _speak, handler, abort) => {
    onEvent = handler
    signal = abort
    return new Promise<void>((resolve, reject) => {
      finish = resolve
      fail = reject
      abort?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
    })
  })
  return {
    spy,
    send: (event: StreamEvent) => onEvent(event),
    finish: () => finish(),
    fail: (error: Error) => fail(error),
    aborted: () => signal?.aborted ?? false,
  }
}

const answerText = () => useAppStore.getState().messages.find((m) => m.role === "assistant")?.text
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("asking", () => {
  beforeEach(() => useAppStore.setState({ documents: [notes], speakAnswers: false }))

  it("shows the answer as it streams in, then returns to idle", async () => {
    const stream = manualStream()

    const pending = useAppStore.getState().ask("  Q  ")
    expect(useAppStore.getState().phase).toBe("thinking")
    expect(stream.spy).toHaveBeenCalledWith("Q", false, expect.any(Function), expect.any(AbortSignal), undefined, undefined)

    stream.send({ type: "delta", text: "The answer " })
    expect(answerText()).toBe("The answer ")
    stream.send({ type: "delta", text: "grows." })
    expect(answerText()).toBe("The answer grows.")
    expect(useAppStore.getState().phase).toBe("thinking")

    stream.send({ type: "sources", sources: [] })
    stream.send({ type: "done", answer: "The answer grows." })
    stream.finish()
    await pending

    const { messages, phase } = useAppStore.getState()
    expect(messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "Q"],
      ["assistant", "The answer grows."],
    ])
    expect(phase).toBe("idle")
  })

  it("keeps the sources on the answer", async () => {
    const sources = [
      { id: 1, text: "Passage one", score: 0.8 },
      { id: 2, text: "Passage two", score: 0.5, page: 3 },
    ]
    streamReplies(
      { type: "delta", text: "A" },
      { type: "sources", sources },
      { type: "done", answer: "A" },
    )

    await useAppStore.getState().ask("Q")

    const [question, answer] = useAppStore.getState().messages
    expect(question.sources).toBeUndefined()
    expect(answer.sources).toEqual(sources)
  })

  it("asks only the documents that are switched on", async () => {
    useAppStore.setState({ documents: [notes, garden], excluded: [notes.id] })
    const chat = streamReplies({ type: "delta", text: "A" }, { type: "done", answer: "A" })
    await useAppStore.getState().ask("Q")
    expect(chat).toHaveBeenCalledWith("Q", false, expect.any(Function), expect.any(AbortSignal), [garden.id], undefined)
  })

  it("asks every document when none is switched off", async () => {
    useAppStore.setState({ documents: [notes, garden] })
    const chat = streamReplies({ type: "delta", text: "A" }, { type: "done", answer: "A" })
    await useAppStore.getState().ask("Q")
    expect(chat).toHaveBeenCalledWith("Q", false, expect.any(Function), expect.any(AbortSignal), undefined, undefined)
  })

  it("does nothing without a document switched on", async () => {
    useAppStore.setState({ excluded: [notes.id] })
    const chat = vi.spyOn(api, "chatStream")
    await useAppStore.getState().ask("Q")
    expect(chat).not.toHaveBeenCalled()
  })

  it("marks a failed question so it can be retried", async () => {
    vi.spyOn(api, "chatStream").mockRejectedValueOnce(new ApiError("Upstream timeout", 502))
    await useAppStore.getState().ask("Q")

    const [failed] = useAppStore.getState().messages
    expect(failed.error).toBe("Upstream timeout")
    expect(useAppStore.getState().phase).toBe("idle")

    streamReplies({ type: "delta", text: "A" }, { type: "done", answer: "A" })
    await useAppStore.getState().retry(failed.id)
    expect(useAppStore.getState().messages.map((m) => [m.text, m.error])).toEqual([
      ["Q", undefined],
      ["A", undefined],
    ])
  })

  it("drops a half-written answer when the stream fails", async () => {
    const stream = manualStream()
    const pending = useAppStore.getState().ask("Q")
    stream.send({ type: "delta", text: "Half an" })
    stream.fail(new ApiError("stream broke", 502))
    await pending

    const { messages, phase } = useAppStore.getState()
    expect(messages.map((m) => [m.role, m.error])).toEqual([["user", "stream broke"]])
    expect(phase).toBe("idle")
  })

  it("treats a stream that ends without finishing as a failure", async () => {
    streamReplies({ type: "delta", text: "Half" })
    await useAppStore.getState().ask("Q")
    expect(useAppStore.getState().messages).toHaveLength(1)
    expect(useAppStore.getState().messages[0].error).toMatch(/cut off/)
  })

  it("starts speaking on the first clip and waits for the last one", async () => {
    useAppStore.setState({ speakAnswers: true })
    let spoken!: () => void
    vi.mocked(audioPlayer.whenIdle).mockReturnValueOnce(new Promise((resolve) => (spoken = resolve)))
    const stream = manualStream()

    const pending = useAppStore.getState().ask("Q")
    expect(stream.spy).toHaveBeenCalledWith("Q", true, expect.any(Function), expect.any(AbortSignal), undefined, undefined)

    stream.send({ type: "delta", text: "One. " })
    expect(useAppStore.getState().phase).toBe("thinking")
    stream.send({ type: "audio", index: 0, text: "One.", audio_base64: btoa("mp3-1") })
    expect(useAppStore.getState().phase).toBe("speaking")
    stream.send({ type: "delta", text: "Two." })
    stream.send({ type: "audio", index: 1, text: "Two.", audio_base64: btoa("mp3-2") })
    stream.send({ type: "done", answer: "One. Two." })
    stream.finish()

    await flush()
    expect(audioPlayer.enqueue).toHaveBeenCalledTimes(2)
    const clips = vi.mocked(audioPlayer.enqueue).mock.calls.map(([blob]) => blob)
    expect(await Promise.all(clips.map((blob) => blob.text()))).toEqual(["mp3-1", "mp3-2"])
    expect(useAppStore.getState().phase).toBe("speaking") // the last clip is still playing

    spoken()
    await pending
    expect(useAppStore.getState().phase).toBe("idle")
  })

  it("stopping the speech cuts the answer off and keeps what arrived", async () => {
    useAppStore.setState({ speakAnswers: true })
    const stream = manualStream()

    const pending = useAppStore.getState().ask("Q")
    stream.send({ type: "delta", text: "First sentence. " })
    stream.send({ type: "audio", index: 0, text: "First sentence.", audio_base64: btoa("mp3") })

    useAppStore.getState().stopSpeaking()
    expect(stream.aborted()).toBe(true)
    expect(audioPlayer.stop).toHaveBeenCalled()
    expect(useAppStore.getState().phase).toBe("idle")

    stream.send({ type: "delta", text: "Late text." }) // ignored once stopped
    await pending

    const { messages } = useAppStore.getState()
    expect(messages.map((m) => [m.role, m.text, m.error])).toEqual([
      ["user", "Q", undefined],
      ["assistant", "First sentence. ", undefined],
    ])
    expect(audioPlayer.enqueue).toHaveBeenCalledOnce()
  })

  it("a new chat cuts off the answer in progress", async () => {
    const stream = manualStream()
    const pending = useAppStore.getState().ask("Q")
    stream.send({ type: "delta", text: "Hello" })

    useAppStore.getState().newConversation()
    await pending

    expect(stream.aborted()).toBe(true)
    expect(useAppStore.getState().messages).toEqual([])
    expect(useAppStore.getState().phase).toBe("idle")
  })
})

describe("voice", () => {
  beforeEach(() => useAppStore.setState({ documents: [notes], speakAnswers: false }))

  it("goes listening, transcribing, thinking, idle", async () => {
    vi.spyOn(api, "transcribe").mockResolvedValue({ question: "What is it?" })
    streamReplies({ type: "delta", text: "A thing." }, { type: "done", answer: "A thing." })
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

describe("hands-free", () => {
  beforeEach(() => {
    vi.mocked(micRecorder.start).mockClear()
    vi.mocked(micRecorder.hold).mockClear()
    vi.mocked(micRecorder.close).mockClear()
    vi.mocked(micRecorder.cancel).mockClear()
    vi.mocked(audioPlayer.stop).mockClear()
    useAppStore.setState({ documents: [notes], speakAnswers: true, handsFree: false })
  })

  const phase = () => useAppStore.getState().phase

  it("turning it on starts listening with the microphone held open", async () => {
    await useAppStore.getState().setHandsFree(true)
    expect(micRecorder.hold).toHaveBeenCalled()
    expect(micRecorder.start).toHaveBeenCalled()
    expect(phase()).toBe("listening")
  })

  it("turning it off closes the microphone and stops listening", async () => {
    await useAppStore.getState().setHandsFree(true)
    await useAppStore.getState().setHandsFree(false)
    expect(micRecorder.close).toHaveBeenCalled()
    expect(phase()).toBe("idle")
  })

  it("is remembered across reloads, like speaking answers", async () => {
    await useAppStore.getState().setHandsFree(true)
    expect(JSON.parse(localStorage.getItem("voice-rag.settings")!).state).toEqual({
      speakAnswers: true,
      voice: null,
      handsFree: true,
      excluded: [],
      sttModel: null,
    })
  })

  it("listens again after an answer is spoken", async () => {
    vi.spyOn(api, "transcribe").mockResolvedValue({ question: "Q" })
    streamReplies(
      { type: "delta", text: "A" },
      { type: "audio", index: 0, text: "A", audio_base64: btoa("mp3") },
      { type: "done", answer: "A" },
    )
    vi.mocked(micRecorder.stop).mockResolvedValue(new Blob(["a"]))
    const phases: string[] = []
    const unsubscribe = useAppStore.subscribe((s, prev) => {
      if (s.phase !== prev.phase) phases.push(s.phase)
    })

    await useAppStore.getState().setHandsFree(true)
    // The voice detector heard the user stop talking.
    await useAppStore.getState().stopListening()
    await vi.waitFor(() => expect(phases.at(-1)).toBe("listening"))
    unsubscribe()

    expect(phases).toEqual(["listening", "transcribing", "thinking", "speaking", "idle", "listening"])
    expect(micRecorder.start).toHaveBeenCalledTimes(2)
  })

  it("listens again after a failed answer", async () => {
    vi.spyOn(api, "transcribe").mockRejectedValue(new ApiError("Couldn't make out any speech.", 422))
    vi.mocked(micRecorder.stop).mockResolvedValue(new Blob(["a"]))
    await useAppStore.getState().setHandsFree(true)
    await useAppStore.getState().stopListening()
    await vi.waitFor(() => expect(phase()).toBe("listening"))
  })

  it("listens again, without a hint, after a recording too short to send", async () => {
    vi.mocked(micRecorder.stop).mockResolvedValue(null)
    const transcribe = vi.spyOn(api, "transcribe")
    await useAppStore.getState().setHandsFree(true)
    await useAppStore.getState().stopListening()
    expect(transcribe).not.toHaveBeenCalled()
    expect(phase()).toBe("listening")
    expect(micRecorder.start).toHaveBeenCalledTimes(2)
  })

  it("stops the answer and listens when the user talks over it", async () => {
    useAppStore.setState({ handsFree: true, phase: "speaking" })
    useAppStore.getState().bargeIn()
    expect(audioPlayer.stop).toHaveBeenCalled()
    await vi.waitFor(() => expect(phase()).toBe("listening"))
    expect(micRecorder.start).toHaveBeenCalledOnce()
  })

  it("does not barge in when hands-free is off", () => {
    useAppStore.setState({ handsFree: false, phase: "speaking" })
    useAppStore.getState().bargeIn()
    expect(audioPlayer.stop).not.toHaveBeenCalled()
    expect(phase()).toBe("speaking")
  })

  it("tapping the mic while an answer plays opens the microphone only once", async () => {
    useAppStore.setState({ handsFree: true, phase: "speaking" })
    await useAppStore.getState().toggleVoice()
    await vi.waitFor(() => expect(phase()).toBe("listening"))
    expect(micRecorder.start).toHaveBeenCalledOnce()
  })

  it("ending it while an answer plays stops the answer and the microphone", async () => {
    useAppStore.setState({ handsFree: true, phase: "speaking" })
    useAppStore.getState().endHandsFree()
    expect(audioPlayer.stop).toHaveBeenCalled()
    expect(micRecorder.close).toHaveBeenCalled()
    await Promise.resolve()
    expect(phase()).toBe("idle")
    expect(useAppStore.getState().handsFree).toBe(false)
    expect(micRecorder.start).not.toHaveBeenCalled()
  })

  it("turns itself off when the microphone is blocked", async () => {
    vi.mocked(micRecorder.start).mockRejectedValueOnce(new Error("Microphone access is blocked."))
    await useAppStore.getState().setHandsFree(true)
    expect(phase()).toBe("idle")
    expect(useAppStore.getState().handsFree).toBe(false)
    expect(micRecorder.close).toHaveBeenCalled()
  })

  it("turning it on during an answer opens the microphone for barge-in, without listening yet", async () => {
    useAppStore.setState({ phase: "speaking" })
    await useAppStore.getState().setHandsFree(true)
    expect(micRecorder.hold).toHaveBeenCalled()
    expect(micRecorder.start).not.toHaveBeenCalled()
    expect(phase()).toBe("speaking")
  })

  it("drops a long silent recording and keeps listening", async () => {
    await useAppStore.getState().setHandsFree(true)
    await useAppStore.getState().restartListening()
    expect(micRecorder.cancel).toHaveBeenCalled()
    expect(micRecorder.start).toHaveBeenCalledTimes(2)
    expect(phase()).toBe("listening")
  })

  it("stays off: an answer ending leaves the assistant idle", async () => {
    vi.spyOn(api, "chat").mockResolvedValue({ question: "Q", answer: "A", audio_base64: btoa("mp3") })
    await useAppStore.getState().ask("Q")
    await Promise.resolve()
    expect(phase()).toBe("idle")
    expect(micRecorder.start).not.toHaveBeenCalled()
  })

  it("leaving listening without sending stops the recording", async () => {
    vi.mocked(micRecorder).recording = true
    await useAppStore.getState().setHandsFree(true)
    useAppStore.getState().newConversation()
    expect(micRecorder.cancel).toHaveBeenCalled()
    vi.mocked(micRecorder).recording = false
  })

  it("keeps listening while a document indexes in the background", async () => {
    vi.spyOn(api, "ingestText").mockReturnValue(new Promise(() => {}))
    await useAppStore.getState().setHandsFree(true)
    void useAppStore.getState().indexText("x".repeat(60), "Notes")
    expect(phase()).toBe("listening")
    expect(micRecorder.cancel).not.toHaveBeenCalled()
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

describe("document overview and links", () => {
  it("keeps the summary and suggested questions the server wrote", async () => {
    vi.spyOn(api, "ingestText").mockResolvedValue({
      id: "cccccccccccc",
      title: "Notes",
      summary: "Meeting notes. They cover the budget.",
      suggestions: ["What was the budget?", "Who attended?"],
    })

    await useAppStore.getState().indexText("x".repeat(60), "Notes")

    expect(useAppStore.getState().documents[0]).toMatchObject({
      summary: "Meeting notes. They cover the budget.",
      suggestions: ["What was the budget?", "Who attended?"],
    })
  })

  it("leaves the overview out when the server couldn't write one", async () => {
    vi.spyOn(api, "ingestText").mockResolvedValue({ id: "cccccccccccc", title: "Notes", summary: "", suggestions: [] })

    await useAppStore.getState().indexText("x".repeat(60), "Notes")

    const [doc] = useAppStore.getState().documents
    expect(doc.summary).toBeUndefined()
    expect(doc.suggestions).toBeUndefined()
  })

  it("adds a link, names it by the page title, and keeps the link to restore it", async () => {
    let finish!: (info: DocumentInfo) => void
    vi.spyOn(api, "ingestUrl").mockReturnValue(new Promise((resolve) => (finish = resolve)))

    const pending = useAppStore.getState().indexUrl("  https://example.com/solar/  ")
    expect(api.ingestUrl).toHaveBeenCalledWith("https://example.com/solar/")
    expect(useAppStore.getState().indexing).toMatchObject({ kind: "url", name: "example.com/solar" })

    finish({ id: "cccccccccccc", title: "Solar Notes", url: "https://example.com/solar/", chunks: 2 })
    expect(await pending).toBe(true)
    expect(useAppStore.getState().documents[0]).toMatchObject({
      name: "Solar Notes",
      kind: "url",
      url: "https://example.com/solar/",
    })
    expect(sourceCache.save).toHaveBeenCalledWith("cccccccccccc", {
      kind: "url",
      name: "example.com/solar",
      url: "https://example.com/solar/",
    })
  })

  it("a link that can't be fetched leaves the library as it was", async () => {
    useAppStore.setState({ documents: [notes] })
    vi.spyOn(api, "ingestUrl").mockRejectedValue(new ApiError("That link points to a private address.", 400))
    expect(await useAppStore.getState().indexUrl("http://10.0.0.1/")).toBe(false)
    expect(useAppStore.getState().documents).toEqual([notes])
    expect(useAppStore.getState().indexing).toBeNull()
  })

  it("knows which documents on the server came from a link", async () => {
    useAppStore.setState({ libraryStatus: "checking" })
    vi.spyOn(api, "documents").mockResolvedValue({
      documents: [{ id: notes.id, filename: "report.pdf", url: "https://example.com/report.pdf" }],
    })
    await useAppStore.getState().loadDocuments()
    expect(useAppStore.getState().documents[0]).toMatchObject({ kind: "url", name: "report.pdf" })
  })

  it("restores a link the server lost by fetching it again", async () => {
    vi.spyOn(api, "documents").mockResolvedValue({ documents: [] })
    vi.mocked(sourceCache.list).mockResolvedValue([
      { id: "oldoldoldold", source: { kind: "url", name: "example.com/solar", url: "https://example.com/solar" } },
    ])
    const ingestUrl = vi
      .spyOn(api, "ingestUrl")
      .mockResolvedValue({ id: "newnewnewnew", title: "Solar Notes", url: "https://example.com/solar" })

    await useAppStore.getState().loadDocuments()

    expect(ingestUrl).toHaveBeenCalledWith("https://example.com/solar")
    expect(useAppStore.getState().documents.map((d) => d.id)).toEqual(["newnewnewnew"])
  })
})

describe("voices", () => {
  const list = {
    default: "en-IN-NeerjaNeural",
    voices: [
      { id: "en-IN-NeerjaNeural", label: "Neerja" },
      { id: "en-GB-OliverNeural", label: "Oliver" },
    ],
  }

  beforeEach(() => useAppStore.setState({ voices: [], defaultVoice: null, voice: null }))

  it("loads the voices the server offers", async () => {
    vi.spyOn(api, "voices").mockResolvedValue(list)
    await useAppStore.getState().loadVoices()
    expect(useAppStore.getState()).toMatchObject({ voices: list.voices, defaultVoice: "en-IN-NeerjaNeural" })
  })

  it("forgets a saved voice the server no longer offers", async () => {
    useAppStore.setState({ voice: "en-GB-RyanNeural" })
    vi.spyOn(api, "voices").mockResolvedValue(list)
    await useAppStore.getState().loadVoices()
    expect(useAppStore.getState().voice).toBeNull()
  })

  it("keeps a saved voice the server still offers", async () => {
    useAppStore.setState({ voice: "en-GB-OliverNeural" })
    vi.spyOn(api, "voices").mockResolvedValue(list)
    await useAppStore.getState().loadVoices()
    expect(useAppStore.getState().voice).toBe("en-GB-OliverNeural")
  })

  it("stays usable when the list can't be loaded", async () => {
    vi.spyOn(api, "voices").mockRejectedValue(new ApiError("Not found", 404))
    await useAppStore.getState().loadVoices()
    expect(useAppStore.getState().voices).toEqual([])
  })

  it("picking the default stores no choice, so it follows the server", () => {
    useAppStore.setState({ defaultVoice: "en-IN-NeerjaNeural" })
    useAppStore.getState().setVoice("en-GB-OliverNeural")
    expect(useAppStore.getState().voice).toBe("en-GB-OliverNeural")
    useAppStore.getState().setVoice("en-IN-NeerjaNeural")
    expect(useAppStore.getState().voice).toBeNull()
  })

  it("asks for spoken answers in the chosen voice", async () => {
    useAppStore.setState({ documents: [notes], speakAnswers: true, voice: "en-GB-OliverNeural" })
    const chat = streamReplies({ type: "delta", text: "A" }, { type: "done", answer: "A" })
    await useAppStore.getState().ask("Q")
    expect(chat).toHaveBeenCalledWith(
      "Q",
      true,
      expect.any(Function),
      expect.any(AbortSignal),
      undefined,
      "en-GB-OliverNeural",
    )
  })

  it("saves the voice with the other preferences", () => {
    useAppStore.getState().setVoice("en-GB-OliverNeural")
    const saved = JSON.parse(localStorage.getItem("voice-rag.settings") ?? "{}")
    expect(saved.state).toMatchObject({ voice: "en-GB-OliverNeural" })
  })
})
