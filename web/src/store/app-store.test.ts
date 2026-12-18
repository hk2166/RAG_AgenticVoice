import { beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError, api } from "@/lib/api"
import { audioPlayer } from "@/lib/audio-player"
import { micRecorder } from "@/lib/recorder"
import { selectBusy, useAppStore } from "./app-store"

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
vi.mock("@/lib/audio-player", () => ({
  audioPlayer: { play: vi.fn(() => Promise.resolve()), stop: vi.fn(), volume: () => 0 },
}))

const initial = useAppStore.getState()
const ready = { status: "ready", doc: { name: "notes.pdf", kind: "pdf" } } as const

beforeEach(() => {
  vi.restoreAllMocks()
  vi.mocked(audioPlayer.play).mockClear()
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

describe("asking", () => {
  beforeEach(() => useAppStore.setState({ document: ready, speakAnswers: false }))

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

  it("does nothing without a document", async () => {
    useAppStore.setState({ document: { status: "empty" } })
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

    expect(api.chat).toHaveBeenCalledWith("Q", true)
    expect(audioPlayer.play).toHaveBeenCalledOnce()
    expect(useAppStore.getState().phase).toBe("idle")
  })
})

describe("voice", () => {
  beforeEach(() => useAppStore.setState({ document: ready, speakAnswers: false }))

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

describe("hands-free", () => {
  beforeEach(() => {
    vi.mocked(micRecorder.start).mockClear()
    vi.mocked(micRecorder.hold).mockClear()
    vi.mocked(micRecorder.close).mockClear()
    vi.mocked(micRecorder.cancel).mockClear()
    vi.mocked(audioPlayer.stop).mockClear()
    useAppStore.setState({ document: ready, speakAnswers: true, handsFree: false })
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
      handsFree: true,
    })
  })

  it("listens again after an answer is spoken", async () => {
    vi.spyOn(api, "transcribe").mockResolvedValue({ question: "Q" })
    vi.spyOn(api, "chat").mockResolvedValue({ question: "Q", answer: "A", audio_base64: btoa("mp3") })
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
    vi.spyOn(api, "ingestText").mockReturnValue(new Promise(() => {}))
    vi.mocked(micRecorder).recording = true
    await useAppStore.getState().setHandsFree(true)
    void useAppStore.getState().indexText("x".repeat(60), "Notes")
    expect(micRecorder.cancel).toHaveBeenCalled()
    vi.mocked(micRecorder).recording = false
  })
})

it("a new conversation gets a new server session", () => {
  sessionStorage.setItem("voice-rag.session", "old-session-id")
  useAppStore.setState({ messages: [{ id: "1", role: "user", text: "hi", createdAt: 0, via: "text" }] })

  useAppStore.getState().newConversation()

  expect(useAppStore.getState().messages).toEqual([])
  expect(sessionStorage.getItem("voice-rag.session")).not.toBe("old-session-id")
})
