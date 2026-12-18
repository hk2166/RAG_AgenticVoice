import { lazy, Suspense, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import { ArrowUp, AudioLines, FileSearch, Mic, RotateCcw, Square } from "lucide-react"

import { SourceChips } from "@/components/app/source-chips"
import { Button } from "@/components/ui/button"
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@/components/ui/conversation"
import { Message, MessageContent } from "@/components/ui/message"
import { Textarea } from "@/components/ui/textarea"
import { formatTime } from "@/lib/format"
import { cn } from "@/lib/utils"
import { useShallow } from "zustand/react/shallow"

import {
  selectActiveDocuments,
  selectBusy,
  selectCanAsk,
  useAppStore,
  type ChatMessage,
  type LoadedDocument,
} from "@/store/app-store"

// The markdown renderer is large; load it after the first paint and show
// plain text until it arrives.
const Response = lazy(() => import("@/components/ui/response").then((m) => ({ default: m.Response })))

/** Used when the server couldn't suggest questions for this document. */
const GENERIC_SUGGESTIONS = [
  "Summarize this in five bullet points",
  "What are the key numbers or dates?",
  "What should I read first?",
  "What questions does this leave open?",
]

/** The conversation and the composer under it. */
export function ChatView({ voiceSlot, banner }: { voiceSlot?: ReactNode; banner?: ReactNode }) {
  const messages = useAppStore((s) => s.messages)
  const phase = useAppStore((s) => s.phase)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {messages.length === 0 && phase === "idle" ? (
        <EmptyState />
      ) : (
        <Conversation className="min-h-0">
          <ConversationContent className="mx-auto w-full max-w-5xl px-4 py-6 sm:px-8 lg:px-12">
            {messages.map((message) => (
              <ChatBubble key={message.id} message={message} />
            ))}
            <PendingTurn />
          </ConversationContent>
          <ConversationScrollButton aria-label="Scroll to the latest message" />
        </Conversation>
      )}
      <Composer voiceSlot={voiceSlot} banner={banner} />
    </div>
  )
}

function ChatBubble({ message }: { message: ChatMessage }) {
  const retry = useAppStore((s) => s.retry)
  const busy = useAppStore(selectBusy)
  const isUser = message.role === "user"

  return (
    <Message from={message.role} className="animate-in fade-in-0 slide-in-from-bottom-1 py-3 duration-300">
      <div className={cn("flex max-w-[min(75ch,85%)] flex-col gap-1.5", isUser ? "items-end" : "items-start")}>
        <MessageContent
          variant={isUser ? "contained" : "flat"}
          className={cn(
            "text-[0.9375rem] leading-relaxed",
            isUser ? "max-w-full rounded-2xl rounded-br-md" : "max-w-full",
            message.error && "opacity-70",
          )}
        >
          {isUser ? (
            <p className="whitespace-pre-wrap">{message.text}</p>
          ) : (
            <Suspense fallback={<p className="whitespace-pre-wrap">{message.text}</p>}>
              <Response>{message.text}</Response>
            </Suspense>
          )}
        </MessageContent>
        {!isUser && message.sources && <SourceChips sources={message.sources} />}
        <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
          {message.via === "voice" && isUser && (
            <span className="inline-flex items-center gap-1">
              <AudioLines className="size-3" aria-hidden />
              Spoken
            </span>
          )}
          <time dateTime={new Date(message.createdAt).toISOString()}>{formatTime(message.createdAt)}</time>
        </div>
        {message.error && (
          <div className="flex items-center gap-2 px-1 text-xs text-destructive" role="alert">
            <span>Not answered: {message.error}</span>
            <Button variant="outline" size="xs" onClick={() => void retry(message.id)} disabled={busy}>
              <RotateCcw aria-hidden />
              Retry
            </Button>
          </div>
        )}
      </div>
    </Message>
  )
}

/** What the assistant is doing between the question and the answer. */
function PendingTurn() {
  const phase = useAppStore((s) => s.phase)
  const stopSpeaking = useAppStore((s) => s.stopSpeaking)
  // Once the answer starts streaming in, it speaks for itself.
  const answering = useAppStore((s) => s.messages.at(-1)?.role === "assistant")

  if (phase === "transcribing" || (phase === "thinking" && !answering)) {
    return (
      <Message from="assistant" className="py-3">
        <div className="flex items-center gap-3 text-sm text-muted-foreground" role="status">
          <span className="flex gap-1" aria-hidden>
            {[0, 1, 2].map((i) => (
              <span
                key={i}
                className="size-1.5 animate-pulse rounded-full bg-thinking"
                style={{ animationDelay: `${i * 160}ms` }}
              />
            ))}
          </span>
          {phase === "transcribing" ? "Writing down your question…" : "Searching the document…"}
        </div>
      </Message>
    )
  }
  if (phase === "speaking") {
    return (
      <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground" role="status">
        <AudioLines className="size-3.5 text-speaking" aria-hidden />
        Speaking the answer
        <Button variant="ghost" size="xs" onClick={stopSpeaking}>
          <Square className="fill-current" aria-hidden />
          Stop
        </Button>
      </div>
    )
  }
  return null
}

function EmptyState() {
  const active = useAppStore(useShallow(selectActiveDocuments))
  const total = useAppStore((s) => s.documents.length)
  const ask = useAppStore((s) => s.ask)

  if (total > 0 && active.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col justify-end overflow-y-auto">
        <div className="mx-auto w-full max-w-5xl px-4 pb-8 sm:px-8 lg:px-12">
          <h1 className="text-3xl font-semibold tracking-tight text-balance sm:text-4xl">
            Every document is switched off.
          </h1>
          <p className="mt-3 max-w-xl text-muted-foreground">
            Turn on at least one in the documents list, and answers will come from it.
          </p>
        </div>
      </div>
    )
  }

  if (active.length > 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col justify-end overflow-y-auto">
        <div className="mx-auto w-full max-w-5xl px-4 pb-8 sm:px-8 lg:px-12">
          <p className="text-sm text-muted-foreground">Ready to answer from</p>
          <h1 className="mt-1 text-3xl font-semibold tracking-tight text-balance sm:text-4xl">
            {active.length === 1 ? active[0].name : `${active.length} documents`}
          </h1>
          {active.length > 1 && (
            <p className="mt-2 max-w-2xl truncate text-sm text-muted-foreground">
              {active.map((d) => d.name).join(" · ")}
            </p>
          )}
          {active.length === 1 && active[0].summary && (
            <p className="mt-3 max-w-2xl text-pretty text-muted-foreground">{active[0].summary}</p>
          )}
          <p className="mt-3 max-w-xl text-muted-foreground">
            {active.length === 1
              ? "Ask anything about it. Type below, or press the mic and just say it."
              : "Ask about any of them, or ask them to be compared. Type below, or press the mic."}
          </p>
          <div className="mt-8 grid gap-2 sm:grid-cols-2">
            {suggestionsFor(active).map((question) => (
              <button
                key={question}
                type="button"
                onClick={() => void ask(question)}
                className="group flex items-center justify-between gap-3 rounded-xl border bg-card px-4 py-3 text-left text-sm shadow-xs transition hover:border-foreground/20 hover:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none active:scale-[0.99]"
              >
                {question}
                <ArrowUp className="size-4 shrink-0 rotate-45 text-muted-foreground transition group-hover:text-foreground" aria-hidden />
              </button>
            ))}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col justify-end overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl px-4 pb-10 sm:px-8 lg:px-12">
        <h1 className="max-w-2xl text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
          Talk to your documents.
        </h1>
        <p className="mt-4 max-w-xl text-lg text-muted-foreground">
          Add a PDF, paste some text or a link, then ask questions out loud or by typing. Answers come from that
          document, and can be read back to you.
        </p>
        <ol className="mt-10 grid gap-3 sm:grid-cols-3">
          <Step n={1} icon={<FileSearch className="size-4" />} title="Add a source">
            A PDF, a link to a web page, or anything you paste.
          </Step>
          <Step n={2} icon={<Mic className="size-4" />} title="Ask your question">
            Speak it, or type it.
          </Step>
          <Step n={3} icon={<AudioLines className="size-4" />} title="Hear the answer">
            Grounded in your document, read aloud.
          </Step>
        </ol>
      </div>
    </div>
  )
}

function Step({ n, icon, title, children }: { n: number; icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <li className="rounded-xl border bg-card/70 p-4 backdrop-blur-sm">
      <div className="flex items-center justify-between text-muted-foreground">
        <span className="grid size-8 place-items-center rounded-lg bg-muted" aria-hidden>
          {icon}
        </span>
        <span className="text-xs tabular-nums">0{n}</span>
      </div>
      <p className="mt-4 text-sm font-medium">{title}</p>
      <p className="mt-1 text-sm text-muted-foreground">{children}</p>
    </li>
  )
}

function Composer({ voiceSlot, banner }: { voiceSlot?: ReactNode; banner?: ReactNode }) {
  const ready = useAppStore(selectCanAsk)
  const busy = useAppStore(selectBusy)
  const ask = useAppStore((s) => s.ask)
  const [draft, setDraft] = useState("")
  const field = useRef<HTMLTextAreaElement>(null)

  const canSend = ready && !busy && draft.trim().length > 0

  function send() {
    if (!canSend) return
    void ask(draft)
    setDraft("")
    field.current?.focus()
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      send()
    }
  }

  return (
    <div className="shrink-0 space-y-2 px-4 pb-4 sm:px-8 sm:pb-6 lg:px-12">
      {banner}
      <form
        className="mx-auto flex w-full max-w-5xl items-end gap-2 rounded-2xl border bg-card p-2 shadow-sm transition focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/30"
        onSubmit={(e) => {
          e.preventDefault()
          send()
        }}
      >
        {voiceSlot}
        <label htmlFor="question" className="sr-only">
          Your question
        </label>
        <Textarea
          id="question"
          ref={field}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          disabled={!ready}
          rows={1}
          placeholder={ready ? "Ask a question, or tap the mic" : "Add a document to start asking"}
          className="max-h-48 min-h-10 flex-1 resize-none border-0 bg-transparent px-2 py-2.5 text-[0.9375rem] shadow-none focus-visible:ring-0 dark:bg-transparent"
        />
        <Button type="submit" size="icon" className="size-10 shrink-0 rounded-xl" disabled={!canSend} aria-label="Send">
          <ArrowUp className="size-5" aria-hidden />
        </Button>
      </form>
      <p className="mx-auto mt-2 hidden w-full max-w-5xl px-2 text-xs text-muted-foreground sm:block">
        <kbd className="font-sans">Enter</kbd> to send, <kbd className="font-sans">Shift</kbd> +{" "}
        <kbd className="font-sans">Enter</kbd> for a new line, <kbd className="font-sans">Space</kbd> outside
        the box to talk
      </p>
    </div>
  )
}

/**
 * Starter questions for the documents in use: the ones the server wrote for
 * each document, taken in turn so every document gets a say, or generic ones.
 */
function suggestionsFor(docs: LoadedDocument[], limit = 4): string[] {
  const lists = docs.map((d) => d.suggestions ?? [])
  const picked: string[] = []
  for (let round = 0; picked.length < limit && lists.some((l) => round < l.length); round++) {
    for (const list of lists) {
      if (round < list.length && picked.length < limit && !picked.includes(list[round])) picked.push(list[round])
    }
  }
  return picked.length ? picked : GENERIC_SUGGESTIONS
}
