// Plays spoken answers and exposes their loudness, so the voice orb can move
// with the speech. A streamed answer arrives as one clip per sentence; clips
// queue up and play back to back. stop() silences everything at once.

let queue: Blob[] = []
let audio: HTMLAudioElement | null = null
let url: string | null = null
let waiters: (() => void)[] = []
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

function release() {
  if (audio) {
    audio.onended = null
    audio.onerror = null
    audio.pause()
  }
  audio = null
  analyser = null
  if (url) URL.revokeObjectURL(url)
  url = null
}

function settle() {
  const done = waiters
  waiters = []
  done.forEach((resolve) => resolve())
}

function playNext() {
  if (audio) return
  const blob = queue.shift()
  if (!blob) {
    settle()
    return
  }

  url = URL.createObjectURL(blob)
  const element = new Audio(url)
  audio = element
  connectAnalyser(element)

  const next = () => {
    if (audio !== element) return // stopped meanwhile
    release()
    playNext()
  }
  element.onended = next
  // A clip that can't be decoded is skipped; the rest of the answer still plays.
  element.onerror = next
  element.play().catch(() => {
    // Autoplay blocked (or the clip is unplayable): the text is on screen, so
    // drop the spoken answer rather than fail the turn.
    if (audio === element) audioPlayer.stop()
  })
}

export const audioPlayer = {
  /** Add a clip to the end of the queue; it plays when the ones before it finish. */
  enqueue(blob: Blob) {
    queue.push(blob)
    playNext()
  },

  /** Resolves once nothing is playing or queued (straight away if already so). */
  whenIdle(): Promise<void> {
    if (!audio && queue.length === 0) return Promise.resolve()
    return new Promise((resolve) => waiters.push(resolve))
  },

  /** Play one MP3 on its own, replacing anything queued. Resolves when it ends or is stopped. */
  play(blob: Blob): Promise<void> {
    audioPlayer.stop()
    audioPlayer.enqueue(blob)
    return audioPlayer.whenIdle()
  },

  /** Silence the current clip and drop the queue. */
  stop() {
    queue = []
    release()
    settle()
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
