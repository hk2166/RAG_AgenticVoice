import { useEffect } from "react"

import { ChatView } from "@/components/app/chat-view"
import { SourcePanel } from "@/components/app/source-panel"
import { TopBar } from "@/components/app/top-bar"
import { useAppStore } from "@/store/app-store"

/**
 * Full-screen layout. Source and settings on the left (a sheet on small
 * screens), the conversation filling the rest.
 */
export default function App() {
  const loadDocumentStatus = useAppStore((s) => s.loadDocumentStatus)

  useEffect(() => {
    void loadDocumentStatus()
  }, [loadDocumentStatus])

  return (
    <div className="flex h-dvh overflow-hidden bg-background">
      <aside className="hidden w-[22rem] shrink-0 border-r bg-sidebar lg:block" aria-label="Source and settings">
        <SourcePanel />
      </aside>
      <main className="relative flex min-w-0 flex-1 flex-col">
        <TopBar />
        <ChatView />
      </main>
    </div>
  )
}
