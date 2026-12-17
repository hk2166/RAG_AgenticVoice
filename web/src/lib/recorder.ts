// Records one spoken question at a time and reports the microphone level,
// so the orb can react to the user's voice.

const MAX_SECONDS = 60
const MIN_MS = 400

export class MicrophoneError extends Error {}

let stream: MediaStream | null = null
let recorder: MediaRecorder | null = null
let chunks: Blob[] = []
let startedAt = 0
let limitTimer: ReturnType<typeof setTimeout> | undefined
let context: AudioContext | null = null
let analyser: AnalyserNode | null = null
let samples: Uint8Array<ArrayBuffer> | null = null

/** A format the browser can record and the speech-to-text service accepts. */
function pickMimeType(): string | undefined {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]
  return candidates.find((type) => MediaRecorder.isTypeSupported(type))
}

function describe(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError" || error.name === "SecurityError")
      return "Microphone access is blocked. Allow it in your browser's site settings, then try again."
    if (error.name === "NotFoundError") return "No microphone found. Plug one in, or type your question."
    if (error.name === "NotReadableError") return "Another app is using the microphone."
  }
  return "Couldn't start the microphone."
}

function release() {
  clearTimeout(limitTimer)
  stream?.getTracks().forEach((track) => track.stop())
  stream = null
  recorder = null
  analyser = null
  chunks = []
}

export const micRecorder = {
  get recording() {
    return recorder !== null
  },

  /** Ask for the microphone and start recording. `onLimit` fires if the question runs too long. */
  async start(onLimit: () => void): Promise<void> {
    if (recorder) return
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      throw new MicrophoneError("This browser can't record audio. Type your question instead.")
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
    } catch (error) {
      throw new MicrophoneError(describe(error))
    }

    const mimeType = pickMimeType()
    recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
    chunks = []
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data)
    }
    recorder.start()
    startedAt = performance.now()
    limitTimer = setTimeout(onLimit, MAX_SECONDS * 1000)

    try {
      context ??= new AudioContext()
      void context.resume()
      analyser = context.createAnalyser()
      analyser.fftSize = 512
      samples = new Uint8Array(analyser.fftSize)
      context.createMediaStreamSource(stream).connect(analyser)
    } catch {
      analyser = null // Recording still works; only the level meter is missing.
    }
  },

  /** Stop and return the recording, or null if it was too short to be a question. */
  stop(): Promise<Blob | null> {
    const active = recorder
    if (!active) return Promise.resolve(null)
    return new Promise((resolve) => {
      active.onstop = () => {
        const blob = new Blob(chunks, { type: active.mimeType || "audio/webm" })
        const long = performance.now() - startedAt >= MIN_MS
        release()
        resolve(long && blob.size > 0 ? blob : null)
      }
      active.stop()
    })
  },

  /** Stop without keeping anything. */
  cancel() {
    if (!recorder) return
    recorder.onstop = null
    if (recorder.state !== "inactive") recorder.stop()
    release()
  },

  /** Microphone level, 0 to 1. */
  volume(): number {
    if (!analyser || !samples) return 0
    analyser.getByteTimeDomainData(samples)
    let sum = 0
    for (const value of samples) {
      const centred = (value - 128) / 128
      sum += centred * centred
    }
    return Math.min(1, Math.sqrt(sum / samples.length) * 4)
  },
}
