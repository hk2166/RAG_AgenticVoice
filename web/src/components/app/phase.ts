import type { DocumentState, Phase } from "@/store/app-store"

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

/** One line telling the user where things stand. */
export function statusLine(document: DocumentState, phase: Phase): { label: string; dot: string } {
  if (document.status === "checking") return { label: "Connecting", dot: "bg-muted-foreground" }
  if (document.status === "indexing") return { label: `Indexing ${document.name}`, dot: "bg-thinking" }
  if (document.status === "empty") return { label: "Add a document to begin", dot: "bg-muted-foreground" }
  return { label: PHASE_LABEL[phase], dot: PHASE_DOT[phase] }
}
