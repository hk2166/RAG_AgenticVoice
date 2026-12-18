import { useEffect, useId, useRef, useState, type DragEvent } from "react"
import { ChevronDown, FileText, FileUp, Link2, LoaderCircle, RefreshCw, TextCursorInput } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Separator } from "@/components/ui/separator"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { describeDocument } from "@/lib/format"
import { cn } from "@/lib/utils"
import { linkLabel, normalizeLink } from "@/lib/links"
import { useAppStore, type LoadedDocument, type SourceKind } from "@/store/app-store"

const MIN_TEXT = 50
const MAX_PDF_MB = 20

const SOURCE_ICONS = { pdf: FileText, text: TextCursorInput, url: Link2 } satisfies Record<SourceKind, unknown>

/** Left column: what the assistant knows about, and how it answers. */
export function SourcePanel({ onDone }: { onDone?: () => void }) {
  const document = useAppStore((s) => s.document)
  const [replacing, setReplacing] = useState(false)
  // Kept here, not in the form: the form unmounts while a document indexes, and
  // a link that fails should still be there, in its tab, to fix and retry.
  const [tab, setTab] = useState("pdf")
  const [link, setLink] = useState("")

  const showForm = document.status === "empty" || (document.status === "ready" && replacing)

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2.5 px-5 pt-5 pb-4">
        <img src="/favicon.svg" alt="" className="size-7" />
        <div className="leading-tight">
          <p className="text-sm font-semibold tracking-tight">Voice RAG</p>
          <p className="text-xs text-muted-foreground">Answers from your document</p>
        </div>
      </div>

      <div className="flex-1 space-y-6 overflow-y-auto px-5 pb-6">
        <section aria-labelledby="source-heading" className="space-y-3">
          <h2 id="source-heading" className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
            Source
          </h2>

          {document.status === "checking" && <SourceSkeleton />}
          {document.status === "indexing" && <IndexingCard name={document.name} kind={document.kind} />}
          {document.status === "ready" && (
            <DocumentCard
              doc={document.doc}
              replacing={replacing}
              onReplace={() => setReplacing((r) => !r)}
            />
          )}
          {showForm && (
            <AddSource
              tab={tab}
              onTabChange={setTab}
              link={link}
              onLinkChange={setLink}
              onIndexed={() => {
                setReplacing(false)
                onDone?.()
              }}
            />
          )}
        </section>

        <Separator />

        <Preferences />
      </div>

      <p className="border-t px-5 py-4 text-xs leading-relaxed text-muted-foreground">
        Answers come only from the document you add. If it isn't in there, the assistant says so.
      </p>
    </div>
  )
}

function DocumentCard({
  doc,
  replacing,
  onReplace,
}: {
  doc: LoadedDocument
  replacing: boolean
  onReplace: () => void
}) {
  const Icon = SOURCE_ICONS[doc.kind]
  return (
    <div className="rounded-xl border bg-card p-4 shadow-xs">
      <div className="flex items-start gap-3">
        <div className="grid size-10 shrink-0 place-items-center rounded-lg bg-success/12 text-success">
          <Icon className="size-5" aria-hidden />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium" title={doc.name}>
            {doc.name}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">{describeDocument(doc) || "Indexed"}</p>
          {doc.url && (
            <a
              href={doc.url}
              target="_blank"
              rel="noreferrer noopener"
              className="mt-0.5 block truncate text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              title={doc.url}
            >
              {linkLabel(doc.url)}
            </a>
          )}
        </div>
        <Badge variant="secondary" className="gap-1.5">
          <span className="size-1.5 rounded-full bg-success" aria-hidden />
          Ready
        </Badge>
      </div>
      {doc.summary && <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{doc.summary}</p>}
      <Button variant="ghost" size="sm" className="mt-3 -ml-2 text-muted-foreground" onClick={onReplace}>
        <RefreshCw aria-hidden />
        {replacing ? "Keep this document" : "Replace document"}
      </Button>
    </div>
  )
}

const INDEXING_STEPS: Record<SourceKind, string> = {
  pdf: "Reading pages and indexing passages…",
  text: "Indexing passages…",
  url: "Fetching the page and indexing passages…",
}

function IndexingCard({ name, kind }: { name: string; kind: SourceKind }) {
  return (
    <div className="rounded-xl border bg-card p-4 shadow-xs" role="status">
      <div className="flex items-center gap-3">
        <div className="grid size-10 shrink-0 place-items-center rounded-lg bg-thinking/12 text-thinking">
          <LoaderCircle className="size-5 animate-spin" aria-hidden />
        </div>
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{name}</p>
          <p className="text-xs text-muted-foreground">{INDEXING_STEPS[kind]}</p>
        </div>
      </div>
      <div className="mt-4 h-1 overflow-hidden rounded-full bg-muted">
        <div className="h-full w-1/3 animate-[indeterminate_1.4s_ease-in-out_infinite] rounded-full bg-thinking" />
      </div>
    </div>
  )
}

function SourceSkeleton() {
  return <div className="h-[5.5rem] animate-pulse rounded-xl bg-muted" aria-label="Checking for a document" />
}

interface AddSourceProps {
  tab: string
  onTabChange: (tab: string) => void
  link: string
  onLinkChange: (link: string) => void
  onIndexed: () => void
}

function AddSource({ tab, onTabChange, link, onLinkChange, onIndexed }: AddSourceProps) {
  return (
    <Tabs value={tab} onValueChange={onTabChange} className="gap-3">
      <TabsList className="w-full">
        <TabsTrigger value="pdf">
          <FileUp aria-hidden />
          PDF
        </TabsTrigger>
        <TabsTrigger value="text">
          <TextCursorInput aria-hidden />
          Paste text
        </TabsTrigger>
        <TabsTrigger value="url">
          <Link2 aria-hidden />
          Link
        </TabsTrigger>
      </TabsList>
      <TabsContent value="pdf">
        <PdfDropzone onIndexed={onIndexed} />
      </TabsContent>
      <TabsContent value="text">
        <TextForm onIndexed={onIndexed} />
      </TabsContent>
      <TabsContent value="url">
        <LinkForm value={link} onChange={onLinkChange} onIndexed={onIndexed} />
      </TabsContent>
    </Tabs>
  )
}

function PdfDropzone({ onIndexed }: { onIndexed: () => void }) {
  const indexPdf = useAppStore((s) => s.indexPdf)
  const input = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  async function take(file: File | undefined) {
    if (!file) return
    if (!file.name.toLowerCase().endsWith(".pdf")) {
      setProblem("That isn't a PDF. Choose a .pdf file.")
      return
    }
    if (file.size > MAX_PDF_MB * 1024 * 1024) {
      setProblem(`That file is over ${MAX_PDF_MB} MB.`)
      return
    }
    setProblem(null)
    if (await indexPdf(file)) onIndexed()
  }

  function onDrop(event: DragEvent) {
    event.preventDefault()
    setDragging(false)
    void take(event.dataTransfer.files[0])
  }

  return (
    <div className="space-y-2">
      <button
        type="button"
        onClick={() => input.current?.click()}
        onDragOver={(e) => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={cn(
          "flex w-full flex-col items-center gap-3 rounded-xl border border-dashed bg-background px-4 py-8 text-center transition-colors",
          "hover:border-foreground/30 hover:bg-accent/50 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none",
          dragging && "border-foreground/40 bg-accent",
        )}
      >
        <span className="grid size-11 place-items-center rounded-full bg-muted">
          <FileUp className="size-5 text-muted-foreground" aria-hidden />
        </span>
        <span className="space-y-1">
          <span className="block text-sm font-medium">Drop a PDF here, or choose one</span>
          <span className="block text-xs text-muted-foreground">Text-based PDFs up to {MAX_PDF_MB} MB</span>
        </span>
      </button>
      <input
        ref={input}
        type="file"
        accept="application/pdf,.pdf"
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        onChange={(e) => {
          void take(e.target.files?.[0])
          e.target.value = ""
        }}
      />
      {problem && (
        <p className="text-xs text-destructive" role="alert">
          {problem}
        </p>
      )}
    </div>
  )
}

function TextForm({ onIndexed }: { onIndexed: () => void }) {
  const indexText = useAppStore((s) => s.indexText)
  const [title, setTitle] = useState("")
  const [text, setText] = useState("")
  const ids = { title: useId(), text: useId(), hint: useId() }
  const length = text.trim().length
  const tooShort = length < MIN_TEXT

  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault()
        if (tooShort) return
        if (await indexText(text, title)) {
          setText("")
          setTitle("")
          onIndexed()
        }
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor={ids.title}>Title</Label>
        <Input
          id={ids.title}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Meeting notes"
          maxLength={200}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={ids.text}>Text</Label>
        <Textarea
          id={ids.text}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Paste anything: notes, an article, a policy…"
          className="max-h-64 min-h-32"
          aria-describedby={ids.hint}
        />
        <p id={ids.hint} className="text-xs text-muted-foreground tabular-nums">
          {tooShort ? `${MIN_TEXT - length} more characters needed` : `${length.toLocaleString()} characters`}
        </p>
      </div>
      <Button type="submit" className="w-full" disabled={tooShort}>
        Index text
      </Button>
    </form>
  )
}

function LinkForm({
  value,
  onChange,
  onIndexed,
}: {
  value: string
  onChange: (value: string) => void
  onIndexed: () => void
}) {
  const indexUrl = useAppStore((s) => s.indexUrl)
  const [problem, setProblem] = useState<string | null>(null)
  const ids = { url: useId(), hint: useId() }

  return (
    <form
      className="space-y-3"
      noValidate
      onSubmit={async (e) => {
        e.preventDefault()
        const url = normalizeLink(value)
        if (!url) {
          setProblem("Enter a web address, like https://example.com/article.")
          return
        }
        setProblem(null)
        if (await indexUrl(url)) {
          onChange("")
          onIndexed()
        }
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor={ids.url}>Web page or PDF link</Label>
        <Input
          id={ids.url}
          type="url"
          inputMode="url"
          autoComplete="url"
          value={value}
          onChange={(e) => {
            onChange(e.target.value)
            setProblem(null)
          }}
          placeholder="https://example.com/article"
          aria-describedby={ids.hint}
          aria-invalid={problem ? true : undefined}
        />
        <p id={ids.hint} className="text-xs text-muted-foreground">
          The page's text is read once and indexed. Public sites only.
        </p>
      </div>
      {problem && (
        <p className="text-xs text-destructive" role="alert">
          {problem}
        </p>
      )}
      <Button type="submit" className="w-full" disabled={!value.trim()}>
        Fetch and index
      </Button>
    </form>
  )
}

function Preferences() {
  const speakAnswers = useAppStore((s) => s.speakAnswers)
  const setSpeakAnswers = useAppStore((s) => s.setSpeakAnswers)
  const id = useId()

  return (
    <section aria-labelledby="prefs-heading" className="space-y-3">
      <h2 id="prefs-heading" className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
        Preferences
      </h2>
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-0.5">
          <Label htmlFor={id}>Speak answers</Label>
          <p className="text-xs text-muted-foreground">Read each answer aloud as it arrives.</p>
        </div>
        <Switch id={id} checked={speakAnswers} onCheckedChange={setSpeakAnswers} />
      </div>
      <VoicePicker />
    </section>
  )
}

function VoicePicker() {
  const voices = useAppStore((s) => s.voices)
  const voice = useAppStore((s) => s.voice)
  const defaultVoice = useAppStore((s) => s.defaultVoice)
  const speakAnswers = useAppStore((s) => s.speakAnswers)
  const loadVoices = useAppStore((s) => s.loadVoices)
  const setVoice = useAppStore((s) => s.setVoice)
  const ids = { select: useId(), hint: useId() }

  useEffect(() => {
    void loadVoices()
  }, [loadVoices])

  // Without the list there's nothing to choose; answers use the server's default.
  if (!voices.length) return null

  return (
    <div className="space-y-1.5">
      <Label htmlFor={ids.select}>Voice</Label>
      <div className="relative">
        <select
          id={ids.select}
          value={voice ?? defaultVoice ?? voices[0].id}
          onChange={(e) => setVoice(e.target.value)}
          disabled={!speakAnswers}
          aria-describedby={ids.hint}
          className="h-8 w-full appearance-none rounded-lg border border-input bg-transparent py-1 pr-8 pl-2.5 text-base transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 md:text-sm dark:bg-input/30"
        >
          {voices.map((v) => (
            <option key={v.id} value={v.id}>
              {v.label}
            </option>
          ))}
        </select>
        <ChevronDown
          className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden
        />
      </div>
      <p id={ids.hint} className="text-xs text-muted-foreground">
        {speakAnswers ? "Used for the next answer read aloud." : "Turn on Speak answers to use a voice."}
      </p>
    </div>
  )
}
