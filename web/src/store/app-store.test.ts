import { beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError, api } from "@/lib/api"
import { audioPlayer } from "@/lib/audio-player"
import { micRecorder } from "@/lib/recorder"
import { selectBusy, useAppStore } from "./app-store"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
vi.mock("@/lib/recorder", () => ({
  micRecorder: { start: vi.fn(() => Promise.resolve()), stop: vi.fn(), cancel: vi.fn(), volume: () => 0 },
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

  it("keeps the summary and suggested questions the server wrote", async () => {
    vi.spyOn(api, "ingestText").mockResolvedValue({
      title: "Notes",
      summary: "Meeting notes. They cover the budget.",
      suggestions: ["What was the budget?", "Who attended?"],
    })

    await useAppStore.getState().indexText("x".repeat(60), "Notes")

    expect(useAppStore.getState().document).toMatchObject({
      status: "ready",
      doc: {
        summary: "Meeting notes. They cover the budget.",
        suggestions: ["What was the budget?", "Who attended?"],
      },
    })
  })

  it("leaves the overview out when the server couldn't write one", async () => {
    vi.spyOn(api, "ingestText").mockResolvedValue({ title: "Notes", summary: "", suggestions: [] })

    await useAppStore.getState().indexText("x".repeat(60), "Notes")

    const { document } = useAppStore.getState()
    expect(document.status === "ready" && document.doc.summary).toBeUndefined()
    expect(document.status === "ready" && document.doc.suggestions).toBeUndefined()
  })

  it("indexes a link and names it by the page title", async () => {
    let finish!: (info: object) => void
    vi.spyOn(api, "ingestUrl").mockReturnValue(new Promise((resolve) => (finish = resolve)))

    const pending = useAppStore.getState().indexUrl("  https://example.com/solar/  ")
    expect(api.ingestUrl).toHaveBeenCalledWith("https://example.com/solar/")
    expect(useAppStore.getState().document).toMatchObject({
      status: "indexing",
      kind: "url",
      name: "example.com/solar",
    })

    finish({ title: "Solar Notes", url: "https://example.com/solar/", chunks: 2 })
    expect(await pending).toBe(true)
    expect(useAppStore.getState().document).toMatchObject({
      status: "ready",
      doc: { name: "Solar Notes", kind: "url", url: "https://example.com/solar/" },
    })
  })

  it("a link that can't be fetched leaves things as they were", async () => {
    vi.spyOn(api, "ingestUrl").mockRejectedValue(new ApiError("That link points to a private address.", 400))
    expect(await useAppStore.getState().indexUrl("http://10.0.0.1/")).toBe(false)
    expect(useAppStore.getState().document).toEqual({ status: "empty" })
  })

  it("remembers that the loaded document came from a link", async () => {
    useAppStore.setState({ document: { status: "checking" } })
    vi.spyOn(api, "documentStatus").mockResolvedValue({
      loaded: true,
      filename: "report.pdf",
      url: "https://example.com/report.pdf",
    })
    await useAppStore.getState().loadDocumentStatus()
    expect(useAppStore.getState().document).toMatchObject({ status: "ready", doc: { kind: "url", name: "report.pdf" } })
  })

  it("reads what the server already has loaded", async () => {
    useAppStore.setState({ document: { status: "checking" } })
    vi.spyOn(api, "documentStatus").mockResolvedValue({
      loaded: true,
      filename: "a.pdf",
      pages: 4,
      summary: "A short report.",
      suggestions: ["What is it about?"],
    })

    await useAppStore.getState().loadDocumentStatus()

    expect(useAppStore.getState().document).toMatchObject({
      status: "ready",
      doc: {
        name: "a.pdf",
        kind: "pdf",
        pages: 4,
        summary: "A short report.",
        suggestions: ["What is it about?"],
      },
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

    expect(api.chat).toHaveBeenCalledWith("Q", true, undefined)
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

describe("voices", () => {
  const list = {
    default: "en-IN-NeerjaNeural",
    voices: [
      { id: "en-IN-NeerjaNeural", label: "Neerja" },
      { id: "en-GB-OliverNeural", label: "Oliver" },
    ],
  }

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
    useAppStore.setState({ document: ready, speakAnswers: true, voice: "en-GB-OliverNeural" })
    vi.spyOn(api, "chat").mockResolvedValue({ question: "Q", answer: "A", audio_base64: btoa("mp3") })
    await useAppStore.getState().ask("Q")
    expect(api.chat).toHaveBeenCalledWith("Q", true, "en-GB-OliverNeural")
  })

  it("saves the voice with the other preferences", () => {
    useAppStore.getState().setVoice("en-GB-OliverNeural")
    const saved = JSON.parse(localStorage.getItem("voice-rag.settings") ?? "{}")
    expect(saved.state).toEqual({ speakAnswers: true, voice: "en-GB-OliverNeural" })
  })
})

it("a new conversation gets a new server session", () => {
  sessionStorage.setItem("voice-rag.session", "old-session-id")
  useAppStore.setState({ messages: [{ id: "1", role: "user", text: "hi", createdAt: 0, via: "text" }] })

  useAppStore.getState().newConversation()

  expect(useAppStore.getState().messages).toEqual([])
  expect(sessionStorage.getItem("voice-rag.session")).not.toBe("old-session-id")
})
