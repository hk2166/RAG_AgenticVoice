// Plays spoken answers and exposes their loudness, so the voice orb can move
// with the speech. One answer plays at a time.

let audio: HTMLAudioElement | null = null
let url: string | null = null
let finish: (() => void) | null = null
let analyser: AnalyserNode | null = null
let context: AudioContext | null = null
let samples: Uint8Array<ArrayBuffer> | null = null

function connectAnalyser(element: HTMLAudioElement) {
  try {
    context ??= new AudioContext()
    const source = context.createMediaElementSource(element)
    analyser = context.createAnalyser()
    analyser.fftSize = 256
    samples = new Uint8Array(analyser.frequencyBinCount)
    source.connect(analyser)
    analyser.connect(context.destination)
    void context.resume()
  } catch {
    // Without Web Audio the answer still plays; the orb just won't react to it.
    analyser = null
  }
}

export const audioPlayer = {
  /** Play an MP3 answer. Resolves when it ends or is stopped. */
  play(blob: Blob): Promise<void> {
    audioPlayer.stop()
    url = URL.createObjectURL(blob)
    audio = new Audio(url)
    connectAnalyser(audio)

    return new Promise<void>((resolve, reject) => {
      finish = () => {
        finish = null
        resolve()
      }
      audio!.onended = () => audioPlayer.stop()
      audio!.onerror = () => {
        audioPlayer.stop()
        reject(new Error("Couldn't play the spoken answer."))
      }
      audio!.play().catch((error: unknown) => {
        audioPlayer.stop()
        // Autoplay blocked: the text answer is already on screen, so don't fail the turn.
        if (error instanceof DOMException && error.name === "NotAllowedError") resolve()
        else reject(error)
      })
    })
  },

  stop() {
    audio?.pause()
    audio = null
    analyser = null
    if (url) URL.revokeObjectURL(url)
    url = null
    finish?.()
  },

  /** Loudness of the answer being played, 0 to 1. */
  volume(): number {
    if (!analyser || !samples) return 0
    analyser.getByteFrequencyData(samples)
    let sum = 0
    for (const value of samples) sum += value
    return Math.min(1, sum / samples.length / 128)
  },
}
