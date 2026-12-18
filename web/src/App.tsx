import { lazy, Suspense, useEffect } from "react"

import { ChatView } from "@/components/app/chat-view"
import { ErrorBoundary } from "@/components/app/error-boundary"
import { MicButton } from "@/components/app/mic-button"
import { SourcePanel } from "@/components/app/source-panel"
import { TopBar } from "@/components/app/top-bar"
import { useHandsFree } from "@/hooks/use-hands-free"
import { useMediaQuery } from "@/hooks/use-media-query"
import { useAppStore } from "@/store/app-store"

const VoiceStage = lazy(() => import("@/components/app/voice-visuals").then((m) => ({ default: m.VoiceStage })))
const VoiceCard = lazy(() => import("@/components/app/voice-visuals").then((m) => ({ default: m.VoiceCard })))

/** Keys that should not trigger the Space shortcut: anything that takes typing or its own Space. */
function isInteractive(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || !!target.closest("input, textarea, select, button, a, [role=switch], [role=tab]"))
  )
}

function useVoiceShortcuts() {
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const { phase, handsFree, toggleVoice, cancelListening, stopSpeaking, endHandsFree } = useAppStore.getState()
      if (event.key === "Escape") {
        if (handsFree) endHandsFree()
        else if (phase === "listening") cancelListening()
        else if (phase === "speaking") stopSpeaking()
        return
      }
      if (event.code === "Space" && !event.repeat && !isInteractive(event.target)) {
        event.preventDefault()
        void toggleVoice()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])
}

/**
 * Full-screen layout: source and settings on the left (a sheet on small
 * screens), the conversation in the middle, and on wide screens a voice
 * panel on the right.
 */
export default function App() {
  const loadDocuments = useAppStore((s) => s.loadDocuments)
  const loadSpeechModels = useAppStore((s) => s.loadSpeechModels)
  // In hands-free mode the card stays up through the whole turn, so it doesn't flicker between steps.
  const voiceActive = useAppStore(
    (s) =>
      s.phase === "listening" ||
      s.phase === "speaking" ||
      s.phase === "transcribing" ||
      (s.handsFree && s.phase === "thinking"),
  )
  const wide = useMediaQuery("(min-width: 80rem)")

  useEffect(() => {
    void loadDocuments()
    void loadSpeechModels()
  }, [loadDocuments, loadSpeechModels])
  useVoiceShortcuts()
  useHandsFree()

  return (
    <div className="flex h-dvh overflow-hidden bg-background">
      <aside className="hidden w-[22rem] shrink-0 border-r bg-sidebar lg:block" aria-label="Documents and settings">
        <SourcePanel />
      </aside>
      <main className="relative flex min-w-0 flex-1 flex-col">
        <TopBar />
        <ChatView
          voiceSlot={<MicButton />}
          banner={
            !wide && voiceActive ? (
              <ErrorBoundary fallback={null}>
                <Suspense fallback={null}>
                  <VoiceCard />
                </Suspense>
              </ErrorBoundary>
            ) : null
          }
        />
      </main>
      {wide && (
        <aside className="w-[24rem] shrink-0 border-l" aria-label="Voice">
          <ErrorBoundary fallback={<VoiceFallback />}>
            <Suspense fallback={<div className="h-full bg-neutral-950" />}>
              <VoiceStage />
            </Suspense>
          </ErrorBoundary>
        </aside>
      )}
    </div>
  )
}

/** The voice panel without its visuals: still a working mic. */
function VoiceFallback() {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 bg-neutral-950 p-6 text-center text-neutral-50">
      <MicButton size="lg" className="bg-white/10 text-white hover:bg-white/20" />
      <p className="text-sm text-neutral-400">Tap the mic or press Space to ask out loud.</p>
    </div>
  )
}
