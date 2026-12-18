import { afterEach, describe, expect, it, vi } from "vitest"

import type { ChatMessage } from "@/store/app-store"
import { conversationToMarkdown, downloadConversation, exportFileName, stamp } from "./export"

const at = (h: number, m: number) => new Date(2026, 11, 18, h, m).getTime()

const messages: ChatMessage[] = [
  { id: "1", role: "user", text: "What does it cost?", createdAt: at(9, 5), via: "voice" },
  { id: "2", role: "assistant", text: "**Twelve** dollars a month.", createdAt: at(9, 6), via: "voice" },
  { id: "3", role: "user", text: "  And yearly?  ", createdAt: at(14, 30), via: "text", error: "Server is down." },
]

afterEach(() => vi.restoreAllMocks())

it("stamps times in local time, zero-padded", () => {
  expect(stamp(at(9, 5))).toBe("2026-12-18 09:05")
})

describe("conversationToMarkdown", () => {
  it("writes the document name, then each question and answer with its time", () => {
    expect(conversationToMarkdown("Pricing.pdf", messages, at(15, 0))).toBe(
      [
        "# Pricing.pdf",
        "",
        "Conversation exported 2026-12-18 15:00.",
        "",
        "## Question · 2026-12-18 09:05 (spoken)",
        "",
        "What does it cost?",
        "",
        "## Answer · 2026-12-18 09:06",
        "",
        "**Twelve** dollars a month.",
        "",
        "## Question · 2026-12-18 14:30",
        "",
        "And yearly?",
        "",
        "_Not answered: Server is down._",
        "",
      ].join("\n"),
    )
  })

  it("still has a heading with no messages", () => {
    expect(conversationToMarkdown("Notes", [], at(8, 0))).toBe("# Notes\n\nConversation exported 2026-12-18 08:00.\n")
  })
})

it.each([
  ["Annual Report 2026.pdf", "annual-report-2026-conversation-2026-12-18.md"],
  ["example.com/docs/page", "example-com-docs-page-conversation-2026-12-18.md"],
  ["!!!", "document-conversation-2026-12-18.md"],
])("names the file after %j", (name, expected) => {
  expect(exportFileName(name, at(10, 0))).toBe(expected)
})

it("downloads a markdown file", async () => {
  const created = vi.fn<(obj: Blob | MediaSource) => string>(() => "blob:fake")
  vi.spyOn(URL, "createObjectURL").mockImplementation(created)
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    expect(this.download).toMatch(/^pricing-conversation-\d{4}-\d{2}-\d{2}\.md$/)
    expect(this.href).toBe("blob:fake")
  })

  downloadConversation("Pricing.pdf", messages)

  expect(click).toHaveBeenCalledOnce()
  const blob = created.mock.calls[0][0] as Blob
  expect(blob.type).toBe("text/markdown;charset=utf-8")
  expect(await blob.text()).toContain("## Answer · 2026-12-18 09:06")
  expect(document.querySelector("a[download]")).toBeNull()
})
