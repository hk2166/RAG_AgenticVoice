// Turn the conversation into a Markdown file people can keep.

import type { ChatMessage } from "@/store/app-store"

const pad = (n: number) => String(n).padStart(2, "0")

/** "2026-12-18 14:05" in local time: readable, and sorts correctly. */
export function stamp(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** The document name, the export time, then each question and answer with its time. */
export function conversationToMarkdown(documentName: string, messages: ChatMessage[], exportedAt = Date.now()): string {
  const lines = [`# ${documentName}`, "", `Conversation exported ${stamp(exportedAt)}.`, ""]
  for (const message of messages) {
    const who = message.role === "user" ? "Question" : "Answer"
    const how = message.role === "user" && message.via === "voice" ? " (spoken)" : ""
    lines.push(`## ${who} · ${stamp(message.createdAt)}${how}`, "", message.text.trim(), "")
    if (message.error) lines.push(`_Not answered: ${message.error}_`, "")
  }
  return lines.join("\n")
}

/** "Annual report.pdf" → "annual-report-conversation-2026-12-18.md" */
export function exportFileName(documentName: string, exportedAt = Date.now()): string {
  const base =
    documentName
      .replace(/\.[a-z0-9]{1,5}$/i, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "document"
  return `${base}-conversation-${stamp(exportedAt).slice(0, 10)}.md`
}

/** Save the conversation as a .md file through the browser's download. */
export function downloadConversation(documentName: string, messages: ChatMessage[]): void {
  const now = Date.now()
  const blob = new Blob([conversationToMarkdown(documentName, messages, now)], { type: "text/markdown;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const link = Object.assign(document.createElement("a"), { href: url, download: exportFileName(documentName, now) })
  document.body.append(link)
  link.click()
  link.remove()
  // Give the browser a moment to start the download before the URL goes away.
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
