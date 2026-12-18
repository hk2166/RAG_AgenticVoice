import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { audioPlayer } from "./audio-player"

/** Stands in for HTMLAudioElement: records what played, ends when told to. */
class FakeAudio {
  static all: FakeAudio[] = []
  static blockAutoplay = false
  onended: (() => void) | null = null
  onerror: (() => void) | null = null
  paused = true
  readonly src: string

  constructor(src: string) {
    this.src = src
    FakeAudio.all.push(this)
  }

  play() {
    if (FakeAudio.blockAutoplay) return Promise.reject(new DOMException("blocked", "NotAllowedError"))
    this.paused = false
    return Promise.resolve()
  }

  pause() {
    this.paused = true
  }

  end() {
    this.paused = true
    this.onended?.()
  }
}

const playing = () => FakeAudio.all.filter((a) => !a.paused).map((a) => a.src)
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  FakeAudio.all = []
  FakeAudio.blockAutoplay = false
  let n = 0
  vi.stubGlobal("Audio", FakeAudio)
  vi.stubGlobal("AudioContext", undefined) // no analyser in tests
  URL.createObjectURL = vi.fn(() => `blob:${++n}`)
  URL.revokeObjectURL = vi.fn()
})

afterEach(() => {
  audioPlayer.stop()
  vi.unstubAllGlobals()
})

describe("audioPlayer queue", () => {
  it("plays clips one after another", async () => {
    audioPlayer.enqueue(new Blob(["1"]))
    audioPlayer.enqueue(new Blob(["2"]))
    audioPlayer.enqueue(new Blob(["3"]))
    expect(playing()).toEqual(["blob:1"])

    let idle = false
    void audioPlayer.whenIdle().then(() => (idle = true))

    FakeAudio.all[0].end()
    expect(playing()).toEqual(["blob:2"])
    FakeAudio.all[1].end()
    expect(playing()).toEqual(["blob:3"])
    await flush()
    expect(idle).toBe(false)

    FakeAudio.all[2].end()
    await flush()
    expect(idle).toBe(true)
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(3)
  })

  it("is idle straight away when nothing is queued", async () => {
    await expect(audioPlayer.whenIdle()).resolves.toBeUndefined()
  })

  it("stop silences the current clip and drops the rest", async () => {
    audioPlayer.enqueue(new Blob(["1"]))
    audioPlayer.enqueue(new Blob(["2"]))
    const idle = audioPlayer.whenIdle()

    audioPlayer.stop()

    await idle
    expect(playing()).toEqual([])
    expect(FakeAudio.all).toHaveLength(1) // the second clip never started
  })

  it("skips a clip that fails to play", () => {
    audioPlayer.enqueue(new Blob(["bad"]))
    audioPlayer.enqueue(new Blob(["good"]))
    FakeAudio.all[0].onerror?.()
    expect(playing()).toEqual(["blob:2"])
  })

  it("gives up quietly when autoplay is blocked", async () => {
    FakeAudio.blockAutoplay = true
    audioPlayer.enqueue(new Blob(["1"]))
    audioPlayer.enqueue(new Blob(["2"]))
    await expect(audioPlayer.whenIdle()).resolves.toBeUndefined()
    expect(FakeAudio.all).toHaveLength(1)
  })

  it("play() replaces the queue and resolves when its clip ends", async () => {
    audioPlayer.enqueue(new Blob(["queued"]))
    let done = false
    const played = audioPlayer.play(new Blob(["solo"])).then(() => (done = true))

    expect(playing()).toEqual(["blob:2"])
    await flush()
    expect(done).toBe(false)
    FakeAudio.all[1].end()
    await played
    expect(done).toBe(true)
  })
})
