import { describe, expect, it } from "vitest"

import { BARGE_IN_VAD, LISTEN_VAD, createVad, speechThreshold, stepVad, type VadOptions } from "./vad"

const TICK = 50

/** Plays `[ms, level]` segments through a detector, one tick every 50 ms, and records what it reports. */
function run(segments: [number, number][], options: VadOptions = LISTEN_VAD) {
  let state = createVad(0)
  const events: { at: number; event: string }[] = []
  let now = 0
  for (const [ms, level] of segments) {
    for (const end = now + ms; now < end; now += TICK) {
      const result = stepVad(state, level, now, options)
      state = result.state
      if (result.event) events.push({ at: now, event: result.event })
    }
  }
  return { state, events }
}

const ROOM = 0.02
const VOICE = 0.4

describe("voice activity detector", () => {
  it("learns the noise floor before detecting anything", () => {
    const { state, events } = run([[300, ROOM]])
    expect(state.calibration).toBeNull()
    expect(state.floor).toBeCloseTo(ROOM)
    expect(events).toEqual([])
  })

  it("ignores loud levels while still calibrating", () => {
    const { events } = run([[150, VOICE]])
    expect(events).toEqual([])
  })

  it("ends the turn after speech and then about 1.3 s of quiet", () => {
    const { events } = run([
      [300, ROOM],
      [1000, VOICE],
      [2000, ROOM],
    ])
    expect(events.map((e) => e.event)).toEqual(["speech", "silence"])
    const [speech, silence] = events
    expect(speech.at).toBe(300 + LISTEN_VAD.speechMs)
    expect(silence.at).toBe(1300 + LISTEN_VAD.silenceMs)
  })

  it("never ends on silence when nobody has spoken", () => {
    const { events } = run([[10_000, ROOM]])
    expect(events).toEqual([])
  })

  it("does not count a short click as speech", () => {
    const { events } = run([
      [300, ROOM],
      [100, VOICE],
      [3000, ROOM],
    ])
    expect(events).toEqual([])
  })

  it("keeps listening through short pauses between words", () => {
    const { events } = run([
      [300, ROOM],
      [800, VOICE],
      [800, ROOM],
      [800, VOICE],
      [800, ROOM],
    ])
    expect(events.map((e) => e.event)).toEqual(["speech"])
  })

  it("does not treat soft trailing sound as a pause", () => {
    const soft = speechThreshold(ROOM, LISTEN_VAD) * 0.8
    const { events } = run([
      [300, ROOM],
      [500, VOICE],
      [3000, soft],
    ])
    expect(events.map((e) => e.event)).toEqual(["speech"])
  })

  it("raises the bar in a noisy room", () => {
    const noisy = 0.08
    expect(speechThreshold(noisy, LISTEN_VAD)).toBeCloseTo(0.2)
    // A level that would be speech in a quiet room is only noise here.
    const { events } = run([
      [300, noisy],
      [1000, 0.15],
      [2000, noisy],
    ])
    expect(events).toEqual([])
  })

  it("caps the noise floor if someone talks through calibration", () => {
    const { state } = run([[300, VOICE]])
    expect(speechThreshold(state.floor, LISTEN_VAD)).toBeCloseTo(LISTEN_VAD.maxFloor * LISTEN_VAD.floorFactor)
    expect(speechThreshold(state.floor, LISTEN_VAD)).toBeLessThan(VOICE)
  })

  it("follows the room as it gets quieter", () => {
    const { state } = run([
      [300, 0.05],
      [3000, 0.01],
    ])
    expect(state.floor).toBeLessThan(0.02)
  })

  it("times out when nobody speaks for too long", () => {
    const options = { ...LISTEN_VAD, noSpeechMs: 5000 }
    const { events } = run([[8000, ROOM]], options)
    expect(events).toEqual([{ at: 5000, event: "timeout" }])
  })

  it("reports nothing more once the turn has ended", () => {
    const { events } = run([
      [300, ROOM],
      [1000, VOICE],
      [2000, ROOM],
      [1000, VOICE],
      [2000, ROOM],
    ])
    expect(events.map((e) => e.event)).toEqual(["speech", "silence"])
  })

  describe("while an answer is playing", () => {
    it("ignores echo that a normal turn would take for speech", () => {
      const echo = 0.12
      expect(echo).toBeGreaterThan(speechThreshold(ROOM, LISTEN_VAD))
      const { events } = run(
        [
          [300, ROOM],
          [3000, echo],
        ],
        BARGE_IN_VAD,
      )
      expect(events).toEqual([])
    })

    it("needs speech to last longer before it interrupts", () => {
      const { events } = run(
        [
          [300, ROOM],
          [200, VOICE],
          [500, ROOM],
        ],
        BARGE_IN_VAD,
      )
      expect(events).toEqual([])
    })

    it("hears the user talking over it", () => {
      const { events } = run(
        [
          [300, ROOM],
          [600, VOICE],
        ],
        BARGE_IN_VAD,
      )
      expect(events).toEqual([{ at: 300 + BARGE_IN_VAD.speechMs, event: "speech" }])
    })

    it("never times out", () => {
      const { events } = run([[120_000, ROOM]], BARGE_IN_VAD)
      expect(events).toEqual([])
    })
  })
})
