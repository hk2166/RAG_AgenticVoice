import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { followSystemTheme } from "@/lib/theme"
import App from "./App.tsx"
import "./index.css"

followSystemTheme()

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TooltipProvider delayDuration={300}>
      <App />
      <Toaster position="bottom-right" closeButton />
    </TooltipProvider>
  </StrictMode>,
)
