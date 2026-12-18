import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeAll, describe, expect, it } from "vitest"

import { SourceChips } from "./source-chips"

const SOURCES = [
  { id: 1, text: "The traffic project uses cameras at busy junctions.", score: 0.71 },
  { id: 2, text: "The water project monitors reservoirs.", score: 0.42, page: 3 },
]

beforeAll(() => {
  // Radix measures the popover with ResizeObserver, which jsdom lacks.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

afterEach(cleanup)

describe("SourceChips", () => {
  it("renders one numbered chip per source", () => {
    render(<SourceChips sources={SOURCES} />)
    const chips = screen.getAllByRole("button")
    expect(chips.map((chip) => chip.textContent?.charAt(0))).toEqual(["1", "2"])
  })

  it("renders nothing without sources", () => {
    const { container } = render(<SourceChips sources={[]} />)
    expect(container.innerHTML).toBe("")
  })

  it("opens the passage text when a chip is clicked", async () => {
    render(<SourceChips sources={SOURCES} />)
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Source 2/ }))
    })
    const dialog = await screen.findByRole("dialog")
    expect(dialog.textContent).toContain("The water project monitors reservoirs.")
    expect(dialog.textContent).toContain("page 3")
    expect(dialog.textContent).toContain("0.42")
  })
})
