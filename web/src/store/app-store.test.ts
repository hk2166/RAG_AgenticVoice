import { beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError, api, type StreamEvent } from "@/lib/api"
import { audioPlayer } from "@/lib/audio-player"
import { micRecorder } from "@/lib/recorder"
import { selectBusy, useAppStore } from "./app-store"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
vi.mock("@/lib/recorder", () => ({
  micRecorder: { start: vi.fn(() => Promise.resolve()), stop: vi.fn(), cancel: vi.fn(), volume: () => 0 },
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
const ready = { status: "ready", doc: { name: "notes.pdf", kind: "pdf" } } as const

beforeEach(() => {
  vi.restoreAllMocks()
  vi.mocked(audioPlayer.play).mockClear()
  vi.mocked(audioPlayer.enqueue).mockClear()
  vi.mocked(audioPlayer.stop).mockClear()
  sessionStorage.clear()
  useAppStore.setState({ ...initial, document: { status: "empty" }, messages: [], phase: "idle" })
})

describe("documents", () => {
  it("indexes text and replaces the conversation", async () => {
    useAppStore.setState({
      messages: [{ id: "old", role: "user", text: "hi", createdAt: 0, via: "text" }],
    })
    vi.spyOn(api, "ingestText").mockResolvedValue({ title: "Notes", chunks: 3, characters: 900 })

    const ok = await useAppStore.getState().indexText("x".repeat(60), "Notes")

    expect(ok).toBe(true)
    expect(useAppStore.getState().document).toEqual({
      status: "ready",
      doc: { name: "Notes", kind: "text", pages: undefined, characters: 900, chunks: 3 },
    })
    expect(useAppStore.getState().messages).toEqual([])
  })

  it("shows indexing while the upload runs, and keeps the old document if it fails", async () => {
    useAppStore.setState({ document: ready })
    let fail!: (e: Error) => void
    vi.spyOn(api, "ingestPdf").mockReturnValue(new Promise((_, reject) => (fail = reject)))

    const pending = useAppStore.getState().indexPdf(new File(["%PDF"], "next.pdf"))
    expect(useAppStore.getState().document).toMatchObject({ status: "indexing", name: "next.pdf" })
    expect(selectBusy(useAppStore.getState())).toBe(true)

    fail(new ApiError("No readable text found.", 422))
    expect(await pending).toBe(false)
    expect(useAppStore.getState().document).toEqual(ready)
  })

  it("reads what the server already has loaded", async () => {
    useAppStore.setState({ document: { status: "checking" } })
    vi.spyOn(api, "documentStatus").mockResolvedValue({ loaded: true, filename: "a.pdf", pages: 4 })

    await useAppStore.getState().loadDocumentStatus()

    expect(useAppStore.getState().document).toMatchObject({
      status: "ready",
      doc: { name: "a.pdf", kind: "pdf", pages: 4 },
    })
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
  beforeEach(() => useAppStore.setState({ document: ready, speakAnswers: false }))

  it("shows the answer as it streams in, then returns to idle", async () => {
    const stream = manualStream()

    const pending = useAppStore.getState().ask("  Q  ")
    expect(useAppStore.getState().phase).toBe("thinking")
    expect(stream.spy).toHaveBeenCalledWith("Q", false, expect.any(Function), expect.any(AbortSignal))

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

  it("does nothing without a document", async () => {
    useAppStore.setState({ document: { status: "empty" } })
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
    expect(stream.spy).toHaveBeenCalledWith("Q", true, expect.any(Function), expect.any(AbortSignal))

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
  beforeEach(() => useAppStore.setState({ document: ready, speakAnswers: false }))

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

it("a new conversation gets a new server session", () => {
  sessionStorage.setItem("voice-rag.session", "old-session-id")
  useAppStore.setState({ messages: [{ id: "1", role: "user", text: "hi", createdAt: 0, via: "text" }] })

  useAppStore.getState().newConversation()

  expect(useAppStore.getState().messages).toEqual([])
  expect(sessionStorage.getItem("voice-rag.session")).not.toBe("old-session-id")
})
