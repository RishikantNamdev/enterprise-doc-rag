# Enterprise Document Intelligence & Retrieval-Augmented Generation (RAG) System

**Course:** CS 706: Major Project – I  
**Institution:** Department of Computer Science & Engineering, Indore Institute of Science & Technology (IIST)  
**Batch:** 2023–2027  
**Faculty Advisor:** Prof. Mahendra Chouhan

An enterprise-grade document intelligence platform for natural-language question answering over uploaded organizational PDFs. It combines local dense semantic embeddings with PostgreSQL full-text search via Reciprocal Rank Fusion (RRF), then generates structured answers with page-level source citations and explicit hallucination abstention when evidence is insufficient.

> **Current Status:** Full-stack MVP complete and verified end-to-end — page-by-page PDF extraction & metadata-aware chunking, local 384-d BGE embeddings (`Xenova/bge-small-en-v1.5`), hybrid `pgvector` HNSW + disjunctive `OR` FTS retrieval with RRF (`k=60`), Gemini grounded Q&A (`gemini-3.5-flash-lite` primary with automatic `gemini-3.1-flash-lite` failover) with deterministic `[CHUNK_N]` page citations & abstention, Express 5 REST API, React citation-inspector UI, and a 24-question retrieval benchmark (`95.8%` Hybrid Hit@5, `0.885` MRR@5).

---

## Architecture Overview

```text
INGESTION PIPELINE
──────────────────
  PDF Upload (POST /api/documents → 202 Accepted)
       │
       ▼
  Page-by-Page Text Extraction (pdfjs-dist legacy Node ESM)
       │  • Reconstructs lines & adaptive paragraph breaks
       │  • Strips repeating boilerplate headers/footers & page numbers
       │  • Filters empty/scanned & legacy-garbled pages
       ▼
  Metadata-Aware Recursive Chunking (maxChars=1100, overlapChars=180)
       │  • Prepends `Document: <filename> | Page: <pageNumber>`
       ▼
  Local Dense Embeddings (@huggingface/transformers: Xenova/bge-small-en-v1.5, 384-d)
       │
       ▼
  PostgreSQL 16 (Atomic Transaction: documents + document_chunks)
    ├── pgvector vector(384) + HNSW (vector_cosine_ops)
    └── generated tsvector ('english') + GIN index

QUERY & CITATION PIPELINE
─────────────────────────
  User Question (React UI ──▶ POST /api/chat)
       │
       ├──────────────────────────────────────────────┐
       ▼                                              ▼
  BGE Query Embedding (384-d,                   Disjunctive ('OR') to_tsquery
  with retrieval instruction prefix)            + Exact-Code Tightening (GIN)
       │                                              │
       └──────────────────────┬───────────────────────┘
                              ▼
               Hybrid Retrieval + Reciprocal Rank Fusion (RRF, k=60)
                              │
                              ▼
               @google/genai (gemini-3.5-flash-lite / 3.1-flash-lite fallback, JSON, store: false)
                              │
                              ▼
               Deterministic [CHUNK_N] ──▶ [N] DB Citation Mapping
               (or abstained: true when evidence is insufficient)
                              │
                              ▼
               Cited Answer + Interactive Citation Inspector (React UI)
```

---

## Tech Stack

- **Frontend:** React (`^19.3.1`), TypeScript (`^5.7.3`), Vite (`^8.3.8`), Tailwind CSS v4 (`@tailwindcss/vite` `^4.3.5`, `tailwindcss` `^4.3.5`), Zod (`^3.24.2`), `@rag/shared`
- **Backend:** Node.js, Express (`^5.3.0`), TypeScript (`tsx` `^4.23.15`), `pg` (`^8.23.1`), `multer` (`^2.5.0`), `cors` (`^2.8.6`), `dotenv` (`^18.0.10`), Zod (`^3.24.2`), `@rag/shared`
- **Database:** PostgreSQL 16 (`pgvector/pgvector:pg16` via Docker Compose), `pgvector` (`vector(384)` + HNSW `vector_cosine_ops`), `pgcrypto`, native PostgreSQL `tsvector` (`english`) + GIN index
- **Document Processing & Embeddings:** `pdfjs-dist` (`^6.5.438`), `@huggingface/transformers` (`^4.3.2`) running `Xenova/bge-small-en-v1.5` locally (384 dimensions, `{ pooling: "cls", normalize: true }`)
- **Answer Generation:** `@google/genai` (`^3.6.1`) using `gemini-3.5-flash-lite` (default primary) with automatic failover on `429`/`503` to `gemini-3.1-flash-lite`
- **Tooling & Validation:** npm workspaces (`shared`, `backend`, `frontend`), TypeScript `strict: true`, Zod (`^3.24.2`) end-to-end request/response contracts

---

## Repository Structure

```text
enterprise-doc-rag/
├── .agents/
│   └── skills/
│       ├── gemini-api-dev/
│       ├── postgres/
│       ├── project-contract-guard/
│       └── systematic-debugging/
├── backend/
│   ├── src/
│   │   ├── api/
│   │   │   ├── middleware/
│   │   │   │   └── error.ts         # Centralized Zod, Multer, JSON, 429/503, 500 handler
│   │   │   ├── routes/
│   │   │   │   ├── chat.ts          # POST /api/chat
│   │   │   │   └── documents.ts     # POST/GET /api/documents, DELETE /api/documents/:id
│   │   │   └── server.ts            # Express app, CORS, health, router mounts
│   │   ├── db/
│   │   │   ├── documents.repo.ts    # Parameterized PostgreSQL repository + Zod mapping
│   │   │   ├── init.sql             # LOCKED PostgreSQL + pgvector DDL
│   │   │   └── pool.ts              # pg.Pool configured from DATABASE_URL
│   │   ├── rag/
│   │   │   ├── chunker.ts           # Metadata-aware recursive chunker (1100/180)
│   │   │   ├── embeddings.ts        # Local BGE-small-en-v1.5 singleton & pgvector helper
│   │   │   ├── generator.ts         # Gemini structured JSON, 429/503 failover & [CHUNK_N] mapper
│   │   │   ├── index.ts             # ingestPdfDocument & queryDocuments entrypoints
│   │   │   ├── ingest.ts            # Transactional PDF extraction -> chunks -> DB insert
│   │   │   ├── pdf.ts               # Page-by-page pdfjs-dist extractor & boilerplate strip
│   │   │   └── retriever.ts         # Hybrid pgvector + disjunctive FTS + RRF retriever
│   │   ├── env.ts                   # Root .env loader via import.meta.url
│   │   └── index.ts                 # Server entrypoint (port 4000)
│   ├── package.json
│   └── tsconfig.json
├── docs/
│   └── evaluation-report.md         # 24-question retrieval benchmark & grounding report
├── frontend/
│   ├── src/
│   │   ├── components/
│   │   │   ├── ChatMessage.tsx      # Safe inline [N] badges, abstention cards, errors
│   │   │   ├── ChatWorkspace.tsx    # Live Q&A thread, starter prompts, textarea composer
│   │   │   ├── CitationInspector.tsx# Right-hand source excerpt & page inspector drawer
│   │   │   ├── DocumentList.tsx     # Status pills, chunk/page metadata, inline delete
│   │   │   └── DocumentUpload.tsx   # Drag-and-drop PDF uploader (<= 50 MB)
│   │   ├── lib/
│   │   │   └── api.ts               # Typed fetch client validated with @rag/shared
│   │   ├── App.tsx                  # Two-pane workspace shell + 1500ms status polling
│   │   ├── index.css                # Tailwind CSS v4 + base typography
│   │   └── main.tsx                 # React root mount
│   ├── index.html
│   ├── package.json
│   ├── tsconfig.json
│   └── vite.config.ts               # Port 5173 + /api proxy -> :4000
├── scripts/
│   ├── sample-pdfs/                 # 3 benchmark policy PDFs (266 pages total)
│   ├── debug-retrieval.ts           # Side-by-side Vector vs FTS vs Hybrid RRF debugger
│   ├── eval-results.json            # Machine-readable 24-question benchmark output
│   ├── eval-set.json                # 24 ground-truth labelled test cases
│   ├── eval.ts                      # Zero-LLM retrieval benchmark runner
│   ├── inspect-chunks.ts            # PDF extraction & chunk inspection CLI
│   ├── seed-corpus.ts               # Idempotent clean-slate corpus seeder
│   ├── test-api.ts                  # Ephemeral-port Express API end-to-end test suite
│   ├── test-chat.ts                 # Live Gemini RAG + abstention end-to-end test
│   ├── test-embeddings.ts           # Local 384-d BGE vector & cosine sanity test
│   └── test-ingest.ts               # Transactional DB ingestion & cascade test
├── shared/
│   ├── src/
│   │   ├── contracts.ts             # LOCKED Zod schemas & TS types
│   │   └── index.ts
│   ├── package.json
│   └── tsconfig.json
├── .env.example
├── AGENTS.md
├── docker-compose.yml
└── package.json
```

---

## Prerequisites & Local Setup

### Prerequisites
- **Node.js** `v20+` (with `npm`)
- **Git**
- **Docker Desktop** (required for running PostgreSQL 16 + `pgvector`; PostgreSQL does **not** need to be installed natively on Windows)

> **Windows PowerShell Note:** If `npm` is blocked by execution policy (`npm.ps1 cannot be loaded`), run once in PowerShell:  
> `Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Scope CurrentUser`

### Step-by-Step Setup (PowerShell 5.1 Compatible)

1. **Clone the repository**
   ```powershell
   git clone https://github.com/RishikantNamdev/enterprise-doc-rag.git
   cd enterprise-doc-rag
   ```

2. **Create and configure `.env`**
   ```powershell
   Copy-Item .env.example .env
   ```
   Open `.env` and set `GEMINI_API_KEY` to your Google AI Studio API key. Default settings from `.env.example`:
   - `PORT=4000`
   - `DATABASE_URL=postgresql://raguser:ragpass@localhost:5432/ragdb`
   - `GEMINI_MODEL=gemini-3.5-flash-lite`
   - `GEMINI_FALLBACK_MODEL=gemini-3.1-flash-lite`
   - `EMBEDDING_MODEL=Xenova/bge-small-en-v1.5`
   - `CORS_ORIGIN=http://localhost:5173`

3. **Install dependencies**
   ```powershell
   npm install
   ```

4. **Start PostgreSQL + `pgvector` with Docker**
   ```powershell
   npm run db:up
   ```

5. **Verify database tables and `pgvector` extension**
   ```powershell
   docker exec rag_postgres psql -U raguser -d ragdb -c "\dt" -c "SELECT extname, extversion FROM pg_extension WHERE extname = 'vector';"
   ```
   Confirm `documents` and `document_chunks` exist and the `vector` extension is active.

6. *(Optional)* **Seed the sample 3-PDF corpus**
   ```powershell
   npx tsx scripts/seed-corpus.ts
   ```
   *(First run downloads `Xenova/bge-small-en-v1.5` once into `.cache/huggingface`.)*

7. **Run backend and frontend dev servers** (in separate terminals)
   ```powershell
   npm run dev:backend
   ```
   ```powershell
   npm run dev:frontend
   ```

8. **Open the application**
   - Backend health check: `http://localhost:4000/api/health` → `{"status":"ok","db":"connected"}`
   - Frontend workspace: `http://localhost:5173` (proxies `/api` requests to `http://localhost:4000`)

---

## API Endpoints & Shared Contracts

All request inputs and response payloads are strictly typed and validated with Zod schemas exported from `@rag/shared` (`shared/src/contracts.ts`).

| Method & Path | Status | Contract / Purpose |
|---|---|---|
| `GET /api/health` | `[Implemented]` | Executes `SELECT 1` against PostgreSQL; returns `{"status":"ok","db":"connected"}` (`200`) or error (`500`). |
| `POST /api/documents` | `[Implemented]` | Accepts `.pdf` upload via `multer` (`<= 50 MB`, `%PDF-` signature check), creates `'processing'` row, triggers async ingestion, returns `202` (`UploadDocumentResponseSchema`). |
| `GET /api/documents` | `[Implemented]` | Lists uploaded documents ordered newest-first with ingestion status and page/chunk counts (`200`, `ListDocumentsResponseSchema`). |
| `DELETE /api/documents/:id` | `[Implemented]` | Validates UUID (`400` if invalid), deletes document cascading chunks (`ON DELETE CASCADE`), returns `204` (or `404` if missing). |
| `POST /api/chat` | `[Implemented]` | Validates `ChatRequestSchema`, runs Hybrid RRF retrieval + Gemini generation (`gemini-3.5-flash-lite` primary / `gemini-3.1-flash-lite` fallback on `429`/`503`), returns `200` (`ChatResponseSchema`), mapping upstream rate-limit/overload errors cleanly to `429`/`503`. |

All error responses conform to `ApiErrorSchema` (`{ error, details? }`).

---

## Retrieval Evaluation Summary

Evaluated across `24` ground-truth questions spanning `3` enterprise PDFs (`678` total chunks) in [docs/evaluation-report.md](docs/evaluation-report.md):

| Mode | Hit@1 | Hit@3 | Hit@5 | MRR@5 | Avg Latency (ms) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Vector-Only** | 79.2% | 87.5% | 91.7% | 0.844 | 12.1 |
| **FTS-Only** | 79.2% | 87.5% | 87.5% | 0.826 | 42.4 |
| **Hybrid RRF** | **83.3%** | **91.7%** | **95.8%** | **0.885** | 49.7 |

Reproduce anytime (consumes zero Gemini API quota):
```powershell
npx tsx scripts/eval.ts
```

---

## Workflow & Engineering Guardrails

- **Branching Workflow:** Solo full-stack execution is performed on the `dev` branch and merged into `main` once verified.
- **Locked Files:** `shared/` (including `shared/src/contracts.ts`) and `backend/src/db/init.sql` must never be edited without explicit consensus/approval.
- **Pre-Commit Verification:** Always run `npm run typecheck` from the repo root (and `npm --workspace=frontend run build` when editing UI) before committing.
- **Mandatory Rules ([AGENTS.md](AGENTS.md) & [.agents/skills/project-contract-guard/SKILL.md](.agents/skills/project-contract-guard/SKILL.md)):**
  - Import all API schemas and TypeScript types from `@rag/shared`.
  - Use `@google/genai` (never `@google/generative-ai`) with `gemini-3.5-flash-lite` (default primary) and `gemini-3.1-flash-lite` (automatic fallback on `429`/`503`).
  - Configure `Xenova/bge-small-en-v1.5` (384 dims) with `{ pooling: "cls", normalize: true }`, applying `"Represent this sentence for searching relevant passages: "` **only** to search queries.
  - Use disjunctive (`OR`) `to_tsquery` + `<=>` cosine distance and map LLM `[CHUNK_N]` references deterministically from database records.

---

## Available Package Scripts

Defined in the root `package.json`:

| Script | Command | Description |
|---|---|---|
| `npm run db:up` | `docker compose up -d` | Starts the `rag_postgres` PostgreSQL 16 + `pgvector` container in the background. |
| `npm run db:down` | `docker compose down` | Stops and removes the running database container while preserving the `pgdata` volume. |
| `npm run db:reset` | `docker compose down -v && docker compose up -d` | Drops the `pgdata` volume and recreates the database cleanly from `backend/src/db/init.sql`. |
| `npm run dev:backend` | `npm --workspace=backend run dev` | Starts the Express backend (`tsx watch src/index.ts`) on `http://localhost:4000`. |
| `npm run dev:frontend` | `npm --workspace=frontend run dev` | Starts the Vite React dev server on `http://localhost:5173`. |
| `npm run typecheck` | `npm --workspace=shared run typecheck && npm --workspace=backend run typecheck && npm --workspace=frontend run typecheck` | Runs `tsc --noEmit` across `shared`, `backend`, and `frontend`. |

## Verification & Utility Scripts

| Script | Command | Purpose |
|---|---|---|
| `inspect-chunks.ts` | `npx tsx scripts/inspect-chunks.ts` | Extracts and chunks a PDF, dumps JSON to `tmp/chunks-dump.json`, and prints sample chunks. |
| `test-embeddings.ts` | `npx tsx scripts/test-embeddings.ts` | Verifies 384-d BGE model load, L2 norms, query-prefix separation, and `pgvector` formatting. |
| `seed-corpus.ts` | `npx tsx scripts/seed-corpus.ts` | Idempotently ingests all PDFs in `scripts/sample-pdfs/` into `rag_postgres` (`--force` re-ingests). |
| `test-ingest.ts` | `npx tsx scripts/test-ingest.ts` | End-to-end transactional ingestion, `fts_vector`, `vector_dims`, and `ON DELETE CASCADE` checks. |
| `debug-retrieval.ts` | `npx tsx scripts/debug-retrieval.ts` | Prints side-by-side Vector, FTS, and Hybrid RRF Top-5 tables + guardrail checks. |
| `test-chat.ts` | `npx tsx scripts/test-chat.ts` | Tests live Gemini grounded Q&A (`gemini-3.5-flash-lite`), citation mapping, and out-of-scope abstention. |
| `test-api.ts` | `npx tsx scripts/test-api.ts` | Boots Express on an ephemeral port and tests validation, upload polling, delete cascade, and `/api/chat`. |
| `eval.ts` | `npx tsx scripts/eval.ts` | Benchmarks Vector-Only, FTS-Only, and Hybrid RRF across 24 questions (`scripts/eval-set.json`). |

---

## Project Credits & Academic Team

- **Course:** CS 706: Major Project – I (Batch 2023–2027), Department of CSE, Indore Institute of Science & Technology (IIST)
- **Faculty Advisor:** Prof. Mahendra Chouhan
- **Team Members:**
  - **Rishikant Namdev** (`0818CS231155`)
  - **Rajat Chhaparwal** (`0818CS231149`)
  - **Prince Jatav** (`0818CS231141`)
