import type { IndexingJob, Phase } from "@/store/app-store"

export const PHASE_LABEL: Record<Phase, string> = {
  idle: "Ready",
  listening: "Listening",
  transcribing: "Transcribing",
  thinking: "Thinking",
  speaking: "Speaking",
}

/** Background class for the status dot of each phase. */
export const PHASE_DOT: Record<Phase, string> = {
  idle: "bg-success",
  listening: "bg-listening",
  transcribing: "bg-thinking",
  thinking: "bg-thinking",
  speaking: "bg-speaking",
}

export interface LibrarySummary {
  checking: boolean
  total: number
  active: number
  indexing: IndexingJob | null
}

/** One line telling the user where things stand. */
export function statusLine(
  library: LibrarySummary,
  phase: Phase,
  handsFree = false,
): { label: string; dot: string } {
  if (library.checking) return { label: "Connecting", dot: "bg-muted-foreground" }
  // A turn in progress matters more than a document indexing in the background.
  if (phase !== "idle") {
    return { label: handsFree ? `Hands-free · ${PHASE_LABEL[phase]}` : PHASE_LABEL[phase], dot: PHASE_DOT[phase] }
  }
  if (library.indexing) {
    const verb = library.indexing.restoring ? "Restoring" : "Indexing"
    return { label: `${verb} ${library.indexing.name}`, dot: "bg-thinking" }
  }
  if (library.total === 0) return { label: "Add a document to begin", dot: "bg-muted-foreground" }
  if (library.active === 0) return { label: "Turn on a document to ask", dot: "bg-muted-foreground" }
  if (handsFree) return { label: "Hands-free · Tap the mic to start", dot: PHASE_DOT.idle }
  return { label: PHASE_LABEL[phase], dot: PHASE_DOT[phase] }
}

/** Labels for the single voice control, by phase. */
export function micLabel(phase: Phase, handsFree = false): string {
  if (handsFree && phase === "listening") return "Send now"
  if (handsFree && phase === "idle") return "Start talking hands-free"
  if (phase === "listening") return "Stop and send"
  if (phase === "speaking") return "Interrupt and ask again"
  if (phase === "transcribing" || phase === "thinking") return "Working on your answer"
  return "Ask by voice"
}
