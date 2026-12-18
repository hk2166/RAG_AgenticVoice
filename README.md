# Real-Time Voice RAG Agent

Ask questions about a document out loud and hear the answer. Upload a PDF (or paste text), press the mic, and the agent transcribes your question, finds the relevant passages, answers with Claude, and speaks the answer back.

**Pipeline:** speech-to-text (Gemini, Groq Whisper fallback) → Claude answers, searching the document as often as it needs (local embeddings + FAISS → rerank) → Edge-TTS, sentence by sentence

---

## Tech stack

| Layer          | Technology                                                       |
| -------------- | ---------------------------------------------------------------- |
| Backend API    | FastAPI + Uvicorn (fully async)                                  |
| Speech-to-text | Gemini 2.5 Flash, Groq `whisper-large-v3` fallback               |
| LLM            | Anthropic Claude (answer with a search tool, rerank)             |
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
    C -->|transcript| D[POST /chat/stream<br/>with X-Session-Id]

    subgraph RAG [app/llm/generate.py]
        D --> I[Claude, streamed<br/>history as real chat turns<br/>has a search_document tool]
        I -->|"search_document(query)<br/>up to 4 per question"| F[Embed query locally]
        F --> G[FAISS top 12 candidates]
        G --> H[Claude rerank<br/>keep best 5]
        H -->|numbered passages| I
    end

    I -->|text as it is written| K([Browser shows answer])
    I -->|each finished sentence| J[Edge-TTS to MP3]
    J -->|one clip per sentence, in order| L([Browser queues and plays clips])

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
- **Documents belong to one browser.** The page also sends an `X-Client-Id` kept in localStorage, and the server files documents under it, so visitors never see each other's documents. Documents are saved under `DATA_DIR` and survive a restart.
- **Several documents, one question.** Each browser can keep up to `MAX_DOCUMENTS_PER_USER` documents. Answers search all of them, or only the ones switched on in the list, and every passage is labelled with its document so the assistant can say which one says what.
- **Hosts that wipe their disk are covered too.** The page keeps a copy of each source in IndexedDB. If the server is missing one (Render's free plan, for example, loses its disk when it sleeps), the page indexes that copy again without asking.
- **Claude decides what to search for.** It writes its own queries from the question and the conversation (so "the other one" becomes a real query), splits multi-part questions into several searches that run in parallel, and searches again when the first passages miss. After `MAX_SEARCHES` searches the tool is switched off and it has to answer.
- **Reranking trims context.** Each search pulls 12 FAISS candidates and Claude keeps the 5 most relevant, so tool results stay short and on topic.
- **Sources are every passage Claude read.** Passages are numbered once across all searches, and the same numbers come back as the answer's sources.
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
│   │   ├── library.py             # Per-browser documents on disk, cached in memory
│   │   ├── store.py               # FAISS index for one document
│   │   └── retrieve.py            # search_document: vector search → rerank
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
| `LLM_FAST_MODEL`    | same as `LLM_MODEL`  | Model for reranking (inside every search) and document summaries |
| `STT_MODEL`         | `gemini-3.5-flash-lite` | Default speech-to-text model                             |
| `STT_MODELS`        | `gemini-3.5-flash-lite,gemini-3.1-flash-lite` | Gemini models offered under Preferences |
| `TTS_VOICE`         | `en-IN-NeerjaNeural` | Default Edge-TTS voice; people can pick from `/api/voices`  |
| `CHUNK_SIZE`        | `800`                | Characters per chunk                                        |
| `CHUNK_OVERLAP`     | `120`                | Characters shared between neighbouring chunks               |
| `RETRIEVAL_K`       | `12`                 | Candidates pulled from FAISS                                |
| `CONTEXT_CHUNKS`    | `5`                  | Chunks kept after reranking                                 |
| `MAX_SEARCHES`      | `4`                  | Document searches Claude may run for one question           |
| `HISTORY_TURNS`     | `3`                  | Question/answer pairs remembered per session                |
| `MAX_UPLOAD_MB`     | `20`                 | Size limit for an uploaded PDF or a fetched link            |
| `MAX_AUDIO_MB`      | `10`                 | Recording size limit                                        |
| `FETCH_USER_AGENT`  | `Mozilla/5.0 (compatible; VoiceRAG/1.1)` | User-Agent for `/ingest/url`. Some sites (Wikipedia) refuse one without a contact URL or email |
| `DATA_DIR`          | `backend/data`       | Where each browser's documents are saved; empty keeps them in memory only |
| `DOCUMENT_TTL_DAYS` | `14`                 | Documents nobody has used for this long are deleted         |
| `MAX_LOADED_DOCUMENTS` | `20`              | Document indexes kept in memory; the rest reload from disk  |
| `MAX_DOCUMENTS_PER_USER` | `10`            | Documents one browser can keep                              |

Setting `LLM_FAST_MODEL` to a smaller, faster Claude model is the easiest way to cut response time, since a rerank runs inside every search.

**Switching the speech model without a restart.** Preferences has a *Speech recognition* menu listing the `STT_MODELS` (plus Groq Whisper when `GROQ_API_KEY` is set). The choice is saved in the browser and used from the next recording. If the chosen model fails (Google retires models, and they return 503 at busy times), the server tries the default and then the other offered models before giving up. To offer a new Gemini model, add it to `STT_MODELS`.

---

## API reference

All errors return JSON: `{"error": "human-readable message"}`.

Send an `X-Session-Id` header (8 to 64 letters, digits, `-` or `_`) to keep a separate conversation, and an `X-Client-Id` header in the same format to keep your own documents. Requests without them share a default session and a default set of documents.

### POST `/chat`

```bash
curl -X POST http://localhost:8000/chat \
     -H "Content-Type: application/json" \
     -H "X-Session-Id: my-session-123" \
     -d '{"message": "What is the traffic project?", "tts": false}'
```

Returns `{"question": "...", "answer": "...", "sources": [...]}`, plus `audio_base64` (MP3) when `tts` is true. Add `"documents": ["<id>", ...]` to answer from only those documents. Returns 409 if there is no document to answer from.

`sources` lists the passages the answer was written from, as `{"id": 1, "text": "...", "score": 0.62, "document": "notes.pdf"}`. `id` is the number the passage had in the prompt, `score` is its cosine similarity to the search query, and `document` names the document it came from.

### POST `/chat/stream`

The same question (including the optional `"documents"` list), with the answer streamed back as newline-delimited JSON (`application/x-ndjson`), one event per line:

```bash
curl -N -X POST http://localhost:8000/chat/stream \
     -H "Content-Type: application/json" \
     -d '{"message": "What is the traffic project?", "tts": true}'
```

| Event | When |
| --- | --- |
| `{"type": "delta", "text": "..."}` | As the answer is written |
| `{"type": "audio", "index": 0, "text": "...", "audio_base64": "..."}` | With `tts`: one MP3 per sentence, in order, as soon as it is synthesized |
| `{"type": "sources", "sources": [...]}` | Once the text is complete |
| `{"type": "done", "answer": "..."}` | Last, after every clip |
| `{"type": "error", "error": "..."}` | If the answer fails after it started |

Errors before the first event (no document, a bad API key) are ordinary JSON errors with a status code, as for `/chat`.

Add `"voice": "en-GB-OliverNeural"` to read the answer in another voice. It must be one of `/api/voices`; anything else is refused with 422 before the answer is written. Without it, `TTS_VOICE` is used.

### GET `/api/voices`

```json
{ "default": "en-IN-NeerjaNeural", "voices": [{ "id": "en-IN-NeerjaNeural", "label": "Neerja · Indian English" }, "..."] }
```

A short curated list of Edge-TTS voices. `TTS_VOICE` is always in it, even when it isn't one of the curated ones.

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
| `LLM_FAST_MODEL`    | same as `LLM_MODEL`  | Model for reranking (inside every search) and document summaries |
| `STT_MODEL`         | `gemini-3.5-flash-lite` | Default speech-to-text model                             |
| `STT_MODELS`        | `gemini-3.5-flash-lite,gemini-3.1-flash-lite` | Gemini models offered under Preferences |
| `TTS_VOICE`         | `en-IN-NeerjaNeural` | Default Edge-TTS voice; people can pick from `/api/voices`  |

Scanned PDFs with no text layer are rejected with an explanation; paste the text instead.

### POST `/ingest/text`

```bash
curl -X POST http://localhost:8000/ingest/text \
     -H "Content-Type: application/json" \
     -d '{"text": "At least fifty characters of text...", "title": "Notes"}'
```

### POST `/ingest/url`

```bash
curl -X POST http://localhost:8000/ingest/url \
     -H "Content-Type: application/json" \
     -d '{"url": "https://example.com/article"}'
```

Fetches a web page (its readable text), a plain-text file or a PDF, then indexes it like an upload. The response adds `url`, the final address after redirects. Only `http` and `https` links are fetched. Every address the host resolves to must be public: private, loopback, link-local and other reserved ranges are refused, and the connection is pinned to the address that was checked. Redirects are followed by hand (at most five) and each hop is checked again. The body is capped at `MAX_UPLOAD_MB` and the whole fetch at 30 seconds.

### GET `/api/documents` and DELETE `/api/documents/{id}`

`GET` returns `{"documents": [...]}`, newest first, for the `X-Client-Id` that asks. `DELETE` removes one and returns the remaining list, or 404 if that browser has no such document.

### GET `/api/health`

Returns `{"status": "ok"}`.

---

## Deploying to Render

`render.yaml` deploys the app on the free plan. Its build step also builds the web app, so the Render service needs Node (pinned with `NODE_VERSION`). Set `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` and optionally `GROQ_API_KEY` in the Render dashboard. Run a single worker: the document and conversation history live in process memory.
