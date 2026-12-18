import { describe, expect, it } from "vitest"

import { linkLabel, normalizeLink } from "./links"

describe("normalizeLink", () => {
  it.each([
    ["https://example.com/a", "https://example.com/a"],
    ["  http://example.com  ", "http://example.com/"],
    ["example.com/article", "https://example.com/article"],
    ["example.com:8080/page", "https://example.com:8080/page"],
  ])("accepts %s", (input, expected) => {
    expect(normalizeLink(input)).toBe(expected)
  })

  it.each(["", "   ", "ftp://example.com/a.pdf", "file:///etc/passwd", "javascript:alert(1)", "not a link", "intranet"])(
    "refuses %j",
    (input) => {
      expect(normalizeLink(input)).toBeNull()
    },
  )
})

it("labels a link by its host and path", () => {
  expect(linkLabel("https://example.com/docs/page/")).toBe("example.com/docs/page")
  expect(linkLabel("https://example.com/")).toBe("example.com")
  expect(linkLabel("nonsense")).toBe("nonsense")
})
