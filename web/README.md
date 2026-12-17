# Web app

The browser interface for Voice RAG: React, TypeScript, Vite, Tailwind and shadcn/ui.

```bash
npm install
npm run dev      # http://localhost:5173, API calls go to the backend on :8000
npm test         # store and API tests
npm run build    # writes dist/, which the backend serves
```

Start the backend first (see the repository README), since the dev server forwards
`/chat`, `/voice`, `/ingest` and `/api` to it.

## Where things live

- `src/store/app-store.ts`: all app state (document, conversation, voice phase, settings) and the actions that change it.
- `src/lib/api.ts`: typed client for the backend.
- `src/lib/audio-player.ts`: plays spoken answers and reports their loudness.
