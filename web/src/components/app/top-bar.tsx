import { useState } from "react"
import { Menu, SquarePen, X } from "lucide-react"

import { SourcePanel } from "@/components/app/source-panel"
import { statusLine } from "@/components/app/phase"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/ui/sheet"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { selectBusy, useAppStore } from "@/store/app-store"

export function TopBar() {
  const document = useAppStore((s) => s.document)
  const phase = useAppStore((s) => s.phase)
  const hasMessages = useAppStore((s) => s.messages.length > 0)
  const busy = useAppStore(selectBusy)
  const newConversation = useAppStore((s) => s.newConversation)
  const handsFree = useAppStore((s) => s.handsFree)
  const endHandsFree = useAppStore((s) => s.endHandsFree)
  const [sourcesOpen, setSourcesOpen] = useState(false)

  const status = statusLine(document, phase, handsFree)
  const pulsing = phase !== "idle" || document.status === "indexing"
  const title = document.status === "ready" ? document.doc.name : "No document yet"

  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b px-3 sm:px-5">
      <Sheet open={sourcesOpen} onOpenChange={setSourcesOpen}>
        <SheetTrigger asChild>
          <Button variant="ghost" size="icon" className="lg:hidden" aria-label="Show source and settings">
            <Menu aria-hidden />
          </Button>
        </SheetTrigger>
        <SheetContent side="left" className="w-[22rem] p-0">
          <SheetTitle className="sr-only">Source and settings</SheetTitle>
          <SheetDescription className="sr-only">Add a document and change how answers are given.</SheetDescription>
          <SourcePanel onDone={() => setSourcesOpen(false)} />
        </SheetContent>
      </Sheet>

      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium" title={title}>
          {title}
        </p>
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground" role="status" aria-live="polite">
          <span className={cn("size-1.5 rounded-full", status.dot, pulsing && "animate-pulse")} aria-hidden />
          {status.label}
        </p>
      </div>

      {handsFree && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              onClick={endHandsFree}
              aria-label="End hands-free mode"
              className="gap-1.5 rounded-full border-listening/40 text-listening hover:text-listening"
            >
              <span className="size-1.5 animate-pulse rounded-full bg-listening" aria-hidden />
              Hands-free
              <X className="opacity-70" aria-hidden />
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            End hands-free mode <span className="ml-1.5 opacity-60">Esc</span>
          </TooltipContent>
        </Tooltip>
      )}

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            onClick={newConversation}
            disabled={!hasMessages || busy}
          >
            <SquarePen aria-hidden />
            <span className="hidden sm:inline">New chat</span>
          </Button>
        </TooltipTrigger>
        <TooltipContent>Start over. The assistant forgets this conversation.</TooltipContent>
      </Tooltip>
    </header>
  )
}
