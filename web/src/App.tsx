import { useEffect } from "react"

import { useAppStore } from "@/store/app-store"

// Placeholder shell: the full-screen layout lands in the next change.
export default function App() {
  const document = useAppStore((s) => s.document)
  const loadDocumentStatus = useAppStore((s) => s.loadDocumentStatus)

  useEffect(() => {
    void loadDocumentStatus()
  }, [loadDocumentStatus])

  return (
    <main className="grid min-h-dvh place-items-center p-6 text-sm text-muted-foreground">
      Document: {document.status}
    </main>
  )
}
