import { useEffect } from "react"

import { micRecorder } from "@/lib/recorder"
import { BARGE_IN_VAD, LISTEN_VAD, createVad, stepVad } from "@/lib/vad"
import { useAppStore } from "@/store/app-store"

const TICK_MS = 50

/**
 * While hands-free is on, watch the microphone level:
 * - listening: send the question once the user stops talking;
 * - speaking: if the user talks over the answer, stop it and listen.
 * The store takes it from there, and listens again after each answer.
 */
export function useHandsFree() {
  const mode = useAppStore((s) =>
    !s.handsFree ? null : s.phase === "listening" ? "listen" : s.phase === "speaking" ? "barge-in" : null,
  )

  useEffect(() => {
    if (!mode) return
    const options = mode === "listen" ? LISTEN_VAD : BARGE_IN_VAD
    let vad = createVad(performance.now())

    const id = window.setInterval(() => {
      const now = performance.now()
      const result = stepVad(vad, micRecorder.volume(), now, options)
      vad = result.state
      const store = useAppStore.getState()

      if (result.event === "speech" && mode === "barge-in") store.bargeIn()
      else if (result.event === "silence") void store.stopListening()
      else if (result.event === "timeout") {
        vad = createVad(now)
        void store.restartListening()
      }
    }, TICK_MS)
    return () => window.clearInterval(id)
  }, [mode])
}
