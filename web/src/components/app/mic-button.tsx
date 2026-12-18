import { AudioLines, LoaderCircle, Mic, Square } from "lucide-react"

import { Button } from "@/components/ui/button"
import { micLabel } from "@/components/app/phase"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { useAppStore } from "@/store/app-store"

export function MicButton({ size = "default", className }: { size?: "default" | "lg"; className?: string }) {
  const phase = useAppStore((s) => s.phase)
  const ready = useAppStore((s) => s.document.status === "ready")
  const toggleVoice = useAppStore((s) => s.toggleVoice)
  const handsFree = useAppStore((s) => s.handsFree)

  const working = phase === "transcribing" || phase === "thinking"
  const listening = phase === "listening"
  const Icon = listening ? Square : phase === "speaking" ? AudioLines : working ? LoaderCircle : Mic
  const label = micLabel(phase, handsFree)

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant={listening ? "destructive" : size === "lg" ? "secondary" : "ghost"}
          aria-label={label}
          aria-pressed={listening}
          disabled={!ready || working}
          onClick={() => void toggleVoice()}
          className={cn(
            "relative shrink-0 rounded-xl active:scale-95",
            size === "lg" ? "size-16 rounded-full [&_svg:not([class*='size-'])]:size-6" : "size-10",
            listening && "bg-listening text-white hover:bg-listening/90 dark:bg-listening",
            // A ring marks hands-free mode, whatever the phase.
            handsFree && ready && "ring-2 ring-listening/70",
            className,
          )}
        >
          {listening && (
            <span className="absolute inset-0 animate-ping rounded-[inherit] bg-listening/40" aria-hidden />
          )}
          <Icon className={cn("relative", listening && "fill-current", working && "animate-spin")} aria-hidden />
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {ready ? label : "Add a document first"}
        {ready && phase === "idle" && <span className="ml-1.5 opacity-60">Space</span>}
        {ready && handsFree && phase !== "idle" && <span className="ml-1.5 opacity-60">Esc ends hands-free</span>}
      </TooltipContent>
    </Tooltip>
  )
}
