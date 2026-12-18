# Real-Time Voice RAG Agent

Ask questions about a document out loud and hear the answer. Upload a PDF (or paste text), press the mic, and the agent transcribes your question, finds the relevant passages, answers with Claude, and speaks the answer back.

**Pipeline:** speech-to-text (Gemini, Groq Whisper fallback) → query rewrite → local embeddings + FAISS → rerank → Claude answer → Edge-TTS

---

## Tech stack

| Layer          | Technology                                                       |
| -------------- | ---------------------------------------------------------------- |
| Backend API    | FastAPI + Uvicorn (fully async)                                  |
| Speech-to-text | Gemini 2.5 Flash, Groq `whisper-large-v3` fallback               |
| LLM            | Anthropic Claude (answer, query rewrite, rerank)                 |
| Embeddings     | fastembed (ONNX) `all-MiniLM-L6-v2`, 384 dims, no PyTorch        |
| Vector search  | FAISS `IndexFlatIP` on normalised vectors (cosine similarity)    |
| Text-to-speech | Edge-TTS, voice configurable (default `en-IN-NeerjaNeural`)      |
| Web app        | React, TypeScript, Vite, Tailwind, shadcn/ui, Zustand            |
| Voice visuals  | ElevenLabs UI Orb, Vengeance UI wave grid (three.js)             |

---

## How a question is answered

```mermaid
flowchart TD
    A([Browser mic]) -->|MediaRecorder, webm or mp4| B[POST /voice/text]
    B --> C[Gemini STT<br/>Groq Whisper fallback]
    C -->|transcript| D[POST /chat<br/>with X-Session-Id]

    subgraph RAG [app/llm/generate.py]
        D --> E[Query rewrite<br/>uses this session's recent turns<br/>to resolve 'the second one']
        E --> F[Embed query locally]
        F --> G[FAISS top 12 candidates]
        G --> H[Claude rerank<br/>keep best 5]
        H --> I[Claude answer<br/>history as real chat turns<br/>passages in document tags]
    end

    I --> J[Edge-TTS to MP3]
    J --> K([Browser plays answer])

    subgraph INGEST [app/ingestion/ingest.py]
        V([PDF upload or pasted text]) --> W[Extract text<br/>keep paragraph breaks]
        W --> X[Split into ~800-char chunks<br/>120-char overlap]
        X --> Y[Batch-embed all chunks]
        Y --> Z[(In-memory FAISS index)]
    end

    Z -.-> G
```

Design notes:

- **Conversation memory is per browser tab.** The page sends a random `X-Session-Id`. Each session keeps its last 3 question/answer pairs, so visitors never see each other's history.
- **The document is shared and in memory.** It is cleared on restart, and uploading a new one replaces it for everyone and resets all conversation history.
- **Reranking trims context.** FAISS returns 12 candidates; Claude keeps the 5 most relevant, so the answer prompt stays short and on topic.
- **Every failure has a readable message.** API errors come back as `{"error": "..."}` and the UI shows them as toasts.

---

## Project structure

```
backend/
├── app/
│   ├── main.py                    # FastAPI app, error handlers, serves web/dist
│   ├── config.py                  # All settings, overridable by env vars
│   ├── embeddings.py              # fastembed wrapper (batch + query embedding)
│   ├── ingestion/ingest.py        # PDF/text → chunks → vectors → store
│   ├── retrieval/
│   │   ├── store.py               # In-memory FAISS document store
│   │   └── retrieve.py            # rewrite → vector search → rerank
│   ├── improved_query/query_rewrite.py
│   ├── query_ranker/rerank.py
│   ├── llm/
│   │   ├── client.py              # Shared async Anthropic client
│   │   ├── memory.py              # Per-session conversation history
│   │   └── generate.py            # Answer generation
│   ├── stt/transcribe.py          # Gemini STT, Groq fallback
│   ├── tts/synthesize.py          # Edge-TTS
│   └── routes/                    # /chat, /voice, /voice/text, /ingest, ...
└── tests/                         # Offline pytest suite
web/                               # React app (see web/README.md)
├── src/store/app-store.ts         # All UI state and actions
├── src/lib/                       # API client, recorder, audio player
└── src/components/                # app/ (screens), ui/ (shadcn, ElevenLabs, Vengeance)
requirements.txt                   # Used by Render
pyproject.toml                     # Same dependencies + dev extras + pytest config
```

---

## Setup

Python 3.10 or newer (Render uses 3.11).

```bash
python -m venv venv
source venv/bin/activate        # Windows: venv\Scripts\activate
pip install -r requirements.txt
```

Create `backend/.env`:

```env
ANTHROPIC_API_KEY=your_anthropic_api_key
GEMINI_API_KEY=your_gemini_api_key
# Optional: only used if Gemini transcription fails
GROQ_API_KEY=your_groq_api_key
```

`.env` is gitignored. Never commit it.

Build the web app once (needs Node 20 or later), then run the server:

```bash
cd web && npm install && npm run build && cd ..
cd backend
uvicorn app.main:app --reload
```

Open `http://localhost:8000`. The first upload downloads the ~30 MB embedding model once.

To work on the UI with hot reload, keep the backend running and start Vite in a second terminal. It serves the app on `http://localhost:5173` and forwards API calls to port 8000:

```bash
cd web && npm run dev
```

### Run the tests

The suite fakes the embedding model and every external API, so it needs no keys or network.

```bash
pip install pytest httpx
pytest
cd web && npm test
```

---

## Configuration

Every setting can be overridden with an environment variable or a line in `backend/.env`.

| Variable            | Default              | What it does                                                |
| ------------------- | -------------------- | ----------------------------------------------------------- |
| `ANTHROPIC_API_KEY` | none, required       | Claude access                                               |
| `GEMINI_API_KEY`    | none, required       | Speech-to-text                                              |
| `GROQ_API_KEY`      | none, optional       | Speech-to-text fallback                                     |
| `LLM_MODEL`         | `claude-opus-4-8`    | Model that writes the spoken answer                         |
| `LLM_FAST_MODEL`    | same as `LLM_MODEL`  | Model for query rewrite and rerank, both on the hot path    |
| `STT_MODEL`         | `gemini-3.5-flash-lite` | Default speech-to-text model                             |
| `STT_MODELS`        | `gemini-3.5-flash-lite,gemini-3.1-flash-lite` | Gemini models offered under Preferences |
| `TTS_VOICE`         | `en-IN-NeerjaNeural` | Any Edge-TTS voice name                                     |
| `CHUNK_SIZE`        | `800`                | Characters per chunk                                        |
| `CHUNK_OVERLAP`     | `120`                | Characters shared between neighbouring chunks               |
| `RETRIEVAL_K`       | `12`                 | Candidates pulled from FAISS                                |
| `CONTEXT_CHUNKS`    | `5`                  | Chunks kept after reranking                                 |
| `HISTORY_TURNS`     | `3`                  | Question/answer pairs remembered per session                |
| `MAX_UPLOAD_MB`     | `20`                 | PDF size limit                                              |
| `MAX_AUDIO_MB`      | `10`                 | Recording size limit                                        |

Setting `LLM_FAST_MODEL` to a smaller, faster Claude model is the easiest way to cut response time, since rewrite and rerank run before every answer.

**Switching the speech model without a restart.** Preferences has a *Speech recognition* menu listing the `STT_MODELS` (plus Groq Whisper when `GROQ_API_KEY` is set). The choice is saved in the browser and used from the next recording. If the chosen model fails (Google retires models, and they return 503 at busy times), the server tries the default and then the other offered models before giving up. To offer a new Gemini model, add it to `STT_MODELS`.

---

## API reference

All errors return JSON: `{"error": "human-readable message"}`.

Send an `X-Session-Id` header (8 to 64 letters, digits, `-` or `_`) to keep a separate conversation. Requests without one share a default session.

### POST `/chat`

```bash
curl -X POST http://localhost:8000/chat \
     -H "Content-Type: application/json" \
     -H "X-Session-Id: my-session-123" \
     -d '{"message": "What is the traffic project?", "tts": false}'
```

Returns `{"question": "...", "answer": "..."}`, plus `audio_base64` (MP3) when `tts` is true. Returns 409 if no document is loaded.

### POST `/voice/text`

Transcribe a recording. Form field `audio`: webm, mp4/m4a, ogg, mp3 or wav. Optional form field `model`: one of the ids from `/api/stt-models`.

```bash
curl -X POST http://localhost:8000/voice/text -F "audio=@question.webm" -F "model=gemini-3.1-flash-lite"
```

Returns `{"question": "..."}`. Returns 422 if no speech was heard, 400 for a model that isn't offered, and 502 if every speech model failed.

### GET `/api/stt-models`

The speech recognition models the app can switch between: `{"default": "gemini-3.5-flash-lite", "models": [{"id": "...", "label": "..."}]}`.

### POST `/voice`

Full pipeline in one call: recording in, MP3 answer out.

```bash
curl -X POST http://localhost:8000/voice -F "audio=@question.webm" --output answer.mp3
```

The transcript and answer text come back URL-encoded in the `X-Transcription` and `X-Response-Text` headers.

### POST `/ingest`

```bash
curl -X POST http://localhost:8000/ingest -F "file=@resume.pdf"
```

```json
{ "status": "success", "filename": "resume.pdf", "pages": 2, "characters": 5120, "chunks": 8, "dim": 384 }
```

Scanned PDFs with no text layer are rejected with an explanation; paste the text instead.

### POST `/ingest/text`

```bash
curl -X POST http://localhost:8000/ingest/text \
     -H "Content-Type: application/json" \
     -d '{"text": "At least fifty characters of text...", "title": "Notes"}'
```

### GET `/api/document` and GET `/api/health`

`/api/document` returns `{"loaded": true, "filename": "...", ...}` for the current document. `/api/health` returns `{"status": "ok", "document_loaded": true}`.

---

## Deploying to Render

`render.yaml` deploys the app on the free plan. Its build step also builds the web app, so the Render service needs Node (pinned with `NODE_VERSION`). Set `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` and optionally `GROQ_API_KEY` in the Render dashboard. Run a single worker: the document and conversation history live in process memory.
