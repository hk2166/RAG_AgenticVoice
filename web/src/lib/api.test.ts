import { afterEach, describe, expect, it, vi } from "vitest"

import { ApiError, api, type StreamEvent } from "./api"

/** A streamed response whose body arrives in the given pieces. */
function streamed(pieces: string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      pieces.forEach((piece) => controller.enqueue(encoder.encode(piece)))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
}

afterEach(() => vi.unstubAllGlobals())

describe("api.chatStream", () => {
  it("reads events even when lines are split across chunks", async () => {
    const fetch = vi.fn(async () =>
      streamed([
        '{"type":"delta","text":"Hel',
        'lo"}\n{"type":"delta","text":" there"}\n{"type":"sour',
        'ces","sources":[]}\n',
        '{"type":"done","answer":"Hello there"}',
      ]),
    )
    vi.stubGlobal("fetch", fetch)
    const events: StreamEvent[] = []

    await api.chatStream("Q", true, (event) => events.push(event))

    expect(events).toEqual([
      { type: "delta", text: "Hello" },
      { type: "delta", text: " there" },
      { type: "sources", sources: [] },
      { type: "done", answer: "Hello there" },
    ])
    const [path, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe("/chat/stream")
    expect(JSON.parse(init.body as string)).toEqual({ message: "Q", tts: true })
    expect(new Headers(init.headers).get("X-Session-Id")).toBeTruthy()
  })

  it("turns an error event into an ApiError", async () => {
    vi.stubGlobal("fetch", async () =>
      streamed(['{"type":"delta","text":"Hi"}\n{"type":"error","error":"stream broke"}\n']),
    )
    const events: StreamEvent[] = []
    const call = api.chatStream("Q", false, (event) => events.push(event))
    await expect(call).rejects.toEqual(new ApiError("stream broke", 502))
    expect(events).toHaveLength(1)
  })

  it("reports the server's JSON error before the stream starts", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ error: "No document is loaded." }, { status: 409 }),
    )
    await expect(api.chatStream("Q", false, () => {})).rejects.toMatchObject({
      message: "No document is loaded.",
      status: 409,
    })
  })

  it("passes an abort through as an AbortError", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new DOMException("Aborted", "AbortError")
    })
    await expect(api.chatStream("Q", false, () => {})).rejects.toMatchObject({ name: "AbortError" })
  })
})
