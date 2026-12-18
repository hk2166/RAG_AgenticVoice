// Helpers for documents that come from a web link.

/** "example.com/docs/page" for showing a link while it's fetched. */
export function linkLabel(url: string): string {
  try {
    const { host, pathname } = new URL(url)
    const path = pathname.replace(/\/$/, "")
    return host + path
  } catch {
    return url
  }
}

/** "example.com/page" → "https://example.com/page"; anything that isn't an http(s) link → null. */
export function normalizeLink(input: string): string | null {
  const value = input.trim()
  if (!value) return null
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`
  try {
    const url = new URL(withScheme)
    if (url.protocol !== "http:" && url.protocol !== "https:") return null
    if (!url.hostname.includes(".") && url.hostname !== "localhost") return null
    return url.toString()
  } catch {
    return null
  }
}
