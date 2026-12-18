// A small voice activity detector over microphone levels (0 to 1, as
// `micRecorder.volume()` reports them). It is pure: feed it one level and the
// time at each tick, and it says when speech starts, when the speaker has
// gone quiet, or when nobody has said anything for too long.
//
// It first listens to the room for a moment to learn the noise floor, then
// treats a level well above that floor as speech, but only once it lasts long
// enough not to be a click or a cough. Silence only counts after speech.

export interface VadOptions {
  /** How long to listen to the room before detecting anything, in ms. */
  calibrationMs: number
  /** The quietest level ever treated as speech. */
  minLevel: number
  /** Speech must be this many times louder than the noise floor. */
  floorFactor: number
  /** The noise floor is never taken to be louder than this, in case someone talks through calibration. */
  maxFloor: number
  /** How long the level must stay up before it counts as speech, in ms. */
  speechMs: number
  /** How long the speaker must stay quiet, after speaking, to end the turn, in ms. */
  silenceMs: number
  /** Below this share of the speech threshold, the level counts as quiet. Between the two, it is neither. */
  releaseRatio: number
  /** Give up if nobody speaks for this long, in ms. */
  noSpeechMs: number
}

/** Hearing a question: end the turn after about 1.3 s of quiet. */
export const LISTEN_VAD: VadOptions = {
  calibrationMs: 200,
  minLevel: 0.06,
  floorFactor: 2.5,
  maxFloor: 0.1,
  speechMs: 150,
  silenceMs: 1300,
  releaseRatio: 0.6,
  noSpeechMs: 45_000,
}

/**
 * Hearing the user talk over a spoken answer. The microphone also picks up
 * what is left of the answer after echo cancellation, so speech must be
 * louder and last longer before it counts.
 */
export const BARGE_IN_VAD: VadOptions = {
  ...LISTEN_VAD,
  minLevel: 0.18,
  floorFactor: 3,
  maxFloor: 0.2,
  speechMs: 300,
  noSpeechMs: Number.POSITIVE_INFINITY,
}

export interface VadState {
  startedAt: number
  /** Levels heard while calibrating; null once the noise floor is known. */
  calibration: number[] | null
  floor: number
  /** When the level last rose above the speech threshold, while it stays there. */
  loudSince: number | null
  /** When the level last fell into the quiet band, while it stays there. */
  quietSince: number | null
  heardSpeech: boolean
  /** Set once the detector has reported "silence" or "timeout"; it reports nothing after. */
  done: boolean
}

/** What one tick found. "speech" fires once, when speech is first confirmed. */
export type VadEvent = "speech" | "silence" | "timeout" | null

export function createVad(now: number): VadState {
  return {
    startedAt: now,
    calibration: [],
    floor: 0,
    loudSince: null,
    quietSince: null,
    heardSpeech: false,
    done: false,
  }
}

function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/** The level that counts as speech, given a noise floor. */
export function speechThreshold(floor: number, options: VadOptions): number {
  return Math.max(options.minLevel, Math.min(floor, options.maxFloor) * options.floorFactor)
}

/** Feed one level at time `now`. Returns the next state and what, if anything, happened. */
export function stepVad(
  state: VadState,
  level: number,
  now: number,
  options: VadOptions,
): { state: VadState; event: VadEvent } {
  if (state.done) return { state, event: null }

  if (state.calibration) {
    const calibration = [...state.calibration, level]
    if (now - state.startedAt < options.calibrationMs) return { state: { ...state, calibration }, event: null }
    return { state: { ...state, calibration: null, floor: median(calibration) }, event: null }
  }

  const threshold = speechThreshold(state.floor, options)
  const next: VadState = { ...state }
  let event: VadEvent = null

  if (level >= threshold) {
    next.quietSince = null
    next.loudSince ??= now
    if (!next.heardSpeech && now - next.loudSince >= options.speechMs) {
      next.heardSpeech = true
      event = "speech"
    }
  } else if (level < threshold * options.releaseRatio) {
    next.loudSince = null
    next.quietSince ??= now
    // Follow the room as it changes: quickly when it gets quieter, slowly when louder.
    const rate = level < next.floor ? 0.2 : 0.02
    next.floor += (level - next.floor) * rate
    if (next.heardSpeech && now - next.quietSince >= options.silenceMs) {
      next.done = true
      event = "silence"
    }
  } else {
    // Soft but not quiet, like the tail of a word: not speech yet, but not a pause either.
    next.quietSince = null
  }

  if (!next.heardSpeech && !next.done && now - state.startedAt >= options.noSpeechMs) {
    next.done = true
    event = "timeout"
  }

  return { state: next, event }
}
