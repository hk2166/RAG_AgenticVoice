import { BookOpenText } from "lucide-react"

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { Source } from "@/lib/api"

/** First few words of a passage, for the chip label. */
function preview(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 60)
}

/** Numbered chips under an answer; each opens the passage it was written from. */
export function SourceChips({ sources }: { sources: Source[] }) {
  if (sources.length === 0) return null

  return (
    <div className="flex flex-wrap items-center gap-1.5 px-1 pt-1" aria-label="Sources">
      <span className="mr-0.5 inline-flex items-center gap-1 text-xs text-muted-foreground">
        <BookOpenText className="size-3.5" aria-hidden />
        Sources
      </span>
      {sources.map((source) => (
        <Popover key={source.id}>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={`Source ${source.id}: ${preview(source.text)}`}
              className="group inline-flex h-6 max-w-56 items-center gap-1.5 rounded-full border bg-card pr-2.5 pl-0.5 text-xs text-muted-foreground shadow-xs transition hover:border-foreground/20 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none data-[state=open]:border-foreground/30 data-[state=open]:text-foreground"
            >
              <span className="grid size-5 shrink-0 place-items-center rounded-full bg-muted text-[0.6875rem] font-medium tabular-nums text-foreground">
                {source.id}
              </span>
              <span className="hidden truncate sm:inline">{preview(source.text)}</span>
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-[min(28rem,calc(100vw-2rem))] p-0">
            <div className="flex items-center justify-between gap-3 border-b px-4 py-2.5 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">
                Passage {source.id}
                {source.document && <span className="font-normal text-muted-foreground"> · {source.document}</span>}
                {source.page !== undefined && <span className="font-normal text-muted-foreground"> · page {source.page}</span>}
              </span>
              <span className="tabular-nums" title="Similarity to the search query">
                Similarity {source.score.toFixed(2)}
              </span>
            </div>
            <p className="max-h-72 overflow-y-auto px-4 py-3 text-sm leading-relaxed whitespace-pre-wrap">
              {source.text}
            </p>
          </PopoverContent>
        </Popover>
      ))}
    </div>
  )
}
