export function plural(count: number, word: string): string {
  return `${count.toLocaleString()} ${word}${count === 1 ? "" : "s"}`
}

/** "12 pages · 48 passages", leaving out whatever the server didn't report. */
export function describeDocument(doc: { pages?: number; characters?: number; chunks?: number }): string {
  const parts: string[] = []
  if (doc.pages) parts.push(plural(doc.pages, "page"))
  else if (doc.characters) parts.push(plural(doc.characters, "character"))
  if (doc.chunks) parts.push(plural(doc.chunks, "passage"))
  return parts.join(" · ")
}

const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" })
export const formatTime = (ms: number) => time.format(ms)
