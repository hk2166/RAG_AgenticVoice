// Everything here draws with WebGL (three.js), so it is loaded lazily and
// only mounted where it is shown.

import { useEffect, useMemo, useState } from "react"
import { useTexture } from "@react-three/drei"
import { X } from "lucide-react"

import { MicButton } from "@/components/app/mic-button"
import { Button } from "@/components/ui/button"
import { Orb, type AgentState } from "@/components/ui/orb"
import { WaveGridBackground } from "@/components/ui/wave-grid-background"
import { useReducedMotion } from "@/hooks/use-media-query"
import { audioPlayer } from "@/lib/audio-player"
import { micRecorder } from "@/lib/recorder"
import { useAppStore, type Phase } from "@/store/app-store"

const ORB_STATE: Record<Phase, AgentState> = {
  idle: null,
  listening: "listening",
  transcribing: "thinking",
  thinking: "thinking",
  speaking: "talking",
}

const ORB_COLORS: [string, string] = ["#CADCFC", "#A0B9D1"]

// Start fetching the orb's texture as soon as this chunk loads.
useTexture.preload("/textures/perlin-noise.png")

function headline(phase: Phase, ready: boolean, handsFree: boolean): { title: string; hint: string } {
  if (!ready) return { title: "Voice is ready when you are", hint: "Add a document, then ask out loud." }
  if (handsFree) {
    switch (phase) {
      case "listening":
        return { title: "Listening…", hint: "Just talk. It sends when you pause." }
      case "speaking":
        return { title: "Speaking", hint: "Talk any time to interrupt." }
      case "idle":
        return { title: "Hands-free is on", hint: "Tap the mic or press Space to start talking." }
    }
  }
  switch (phase) {
    case "listening":
      return { title: "Listening…", hint: "Tap again to send. Esc cancels." }
    case "transcribing":
      return { title: "Writing it down…", hint: "Turning your voice into a question." }
    case "thinking":
      return { title: "Thinking…", hint: "Searching the document for an answer." }
    case "speaking":
      return { title: "Speaking", hint: "Tap the mic to interrupt and ask again." }
    default:
      return { title: "Tap the mic and ask", hint: "Or press Space. Answers are read aloud." }
  }
}

function VoiceOrb({ className }: { className: string }) {
  const phase = useAppStore((s) => s.phase)
  return (
    <div className={`relative ${className}`}>
      {/* Shown until the WebGL orb draws over it, so the spot is never empty. */}
      <div
        className="absolute inset-[4%] rounded-full bg-[radial-gradient(circle_at_35%_30%,#e6eefc,#a0b9d1_55%,#6f86a8)] opacity-80"
        aria-hidden
      />
      <Orb
        className="relative size-full"
        colors={ORB_COLORS}
        // The voice panel is dark in both themes; the light look reads best on it.
        appearance="light"
        agentState={ORB_STATE[phase]}
        getInputVolume={micRecorder.volume}
        getOutputVolume={audioPlayer.volume}
      />
    </div>
  )
}

/** Right-hand panel on wide screens: the orb on a dark, reactive grid. */
export function VoiceStage() {
  const phase = useAppStore((s) => s.phase)
  const ready = useAppStore((s) => s.document.status === "ready")
  const handsFree = useAppStore((s) => s.handsFree)
  const endHandsFree = useAppStore((s) => s.endHandsFree)
  const lastSpoken = useAppStore((s) => s.messages.findLast((m) => m.role === "user" && m.via === "voice"))
  const reducedMotion = useReducedMotion()
  const { title, hint } = headline(phase, ready, handsFree)

  // The grid is decoration: let the orb set up first, then add it.
  const [showGrid, setShowGrid] = useState(false)
  useEffect(() => {
    const id = window.setTimeout(() => setShowGrid(true), 1200)
    return () => window.clearTimeout(id)
  }, [])

  // The grid's colours are fixed: this panel is dark in both themes.
  const grid = useMemo(
    () => (
      <WaveGridBackground
        className="absolute inset-0 opacity-60"
        colorBase="#26262b"
        colorHigh="#5f74d9"
        gridSize={32}
        waveAmplitude={0.3}
        autoAnimate={!reducedMotion}
      />
    ),
    [reducedMotion],
  )

  return (
    <div className="relative flex h-full flex-col overflow-hidden bg-neutral-950 text-neutral-50">
      {showGrid && grid}
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-neutral-950/80 via-neutral-950/20 to-neutral-950/95" />

      <div className="pointer-events-none relative flex h-full flex-col px-6 py-5">
        <div className="flex h-7 items-center justify-between gap-3">
          <p className="text-xs font-medium tracking-wide text-neutral-400 uppercase">Voice</p>
          {handsFree && <HandsFreePill onEnd={endHandsFree} />}
        </div>

        <div className="grid flex-1 place-items-center">
          <VoiceOrb className="size-60 drop-shadow-[0_20px_60px_rgba(124,156,255,0.25)]" />
        </div>

        <div className="space-y-5 text-center">
          <div aria-live="polite">
            <p className="text-xl font-semibold tracking-tight">{title}</p>
            <p className="mt-1 text-sm text-neutral-400">{hint}</p>
          </div>
          <div className="pointer-events-auto flex justify-center">
            <MicButton size="lg" className="bg-white/10 text-white backdrop-blur-md hover:bg-white/20" />
          </div>
          <p className="line-clamp-2 min-h-10 text-sm text-neutral-400">
            {lastSpoken ? <>You asked: “{lastSpoken.text}”</> : null}
          </p>
        </div>
      </div>
    </div>
  )
}

/** Shows that hands-free mode is on, and ends it. */
function HandsFreePill({ onEnd }: { onEnd: () => void }) {
  return (
    <button
      type="button"
      onClick={onEnd}
      aria-label="End hands-free mode"
      className="pointer-events-auto flex items-center gap-1.5 rounded-full border border-white/15 bg-white/10 py-1 pr-2 pl-2.5 text-xs font-medium text-neutral-100 backdrop-blur-md transition-colors hover:bg-white/20 focus-visible:ring-2 focus-visible:ring-white/50 focus-visible:outline-none"
    >
      <span className="size-1.5 animate-pulse rounded-full bg-listening" aria-hidden />
      Hands-free
      <span className="text-neutral-400">· Esc to end</span>
      <X className="size-3.5 text-neutral-400" aria-hidden />
    </button>
  )
}

/** On narrower screens: a small card above the composer while voice is active. */
export function VoiceCard() {
  const phase = useAppStore((s) => s.phase)
  const handsFree = useAppStore((s) => s.handsFree)
  const cancelListening = useAppStore((s) => s.cancelListening)
  const stopSpeaking = useAppStore((s) => s.stopSpeaking)
  const endHandsFree = useAppStore((s) => s.endHandsFree)
  const { title, hint } = headline(phase, true, handsFree)

  const dismiss = handsFree
    ? endHandsFree
    : phase === "listening"
      ? cancelListening
      : phase === "speaking"
        ? stopSpeaking
        : null
  const dismissLabel = handsFree ? "End hands-free mode" : phase === "listening" ? "Cancel recording" : "Stop speaking"

  return (
    <div
      className="mx-auto flex w-full max-w-5xl animate-in items-center gap-3 rounded-2xl border bg-neutral-950 p-2 pr-3 text-neutral-50 shadow-lg duration-300 fade-in-0 slide-in-from-bottom-2"
      role="status"
    >
      <VoiceOrb className="size-14 shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">
          {title}
          {handsFree && <span className="ml-2 text-xs font-normal text-listening">Hands-free</span>}
        </p>
        <p className="truncate text-xs text-neutral-400">{hint}</p>
      </div>
      {dismiss && (
        <Button
          variant="ghost"
          size="icon-sm"
          className="text-neutral-300 hover:bg-white/10 hover:text-white"
          onClick={dismiss}
          aria-label={dismissLabel}
        >
          <X aria-hidden />
        </Button>
      )}
    </div>
  )
}
