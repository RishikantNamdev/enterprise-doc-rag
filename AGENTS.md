# Enterprise Document Intelligence & RAG System — Agent Guardrails

## Locked Tech Stack
- **Monorepo**: npm workspaces (`shared`, `backend`, `frontend`) with TypeScript (`strict: true`).
- **Database**: PostgreSQL 16 (`pgvector/pgvector:pg16`) with `pgvector` (`vector(384)` + HNSW `vector_cosine_ops`) and native PostgreSQL `tsvector` (`english`) + GIN index.
- **Embeddings**: `@huggingface/transformers` running `Xenova/bge-small-en-v1.5` locally (384 dimensions).
- **LLM**: `@google/genai` SDK using `gemini-3.5-flash-lite` (default primary) with automatic failover to `gemini-3.1-flash-lite` (configurable via `GEMINI_MODEL` / `GEMINI_FALLBACK_MODEL`; never `@google/generative-ai`).
- **Backend**: Node.js + Express + TypeScript (`tsx`), `pg`, `multer`, `pdfjs-dist`, `zod`, `cors`, `dotenv`.
- **Frontend**: Vite + React + TypeScript + Tailwind CSS v4 (`@tailwindcss/vite`), `zod`.

## Folder Ownership & Branching (Solo Full-Stack Execution)
- **LOCKED (never edit without explicit user approval in the prompt)**:
  - `/shared/` (including `shared/src/contracts.ts`)
  - `/backend/src/db/init.sql`
- **Solo Developer (Rishikant)** works on the `dev` branch and may edit:
  - `/backend/src/rag/`
  - `/backend/src/api/`
  - `/backend/src/db/` (excluding the locked `init.sql`)
  - `/frontend/`
  - `/scripts/`

Do not modify locked files without explicit user approval in the prompt.

## Mandatory Engineering Rules
1. **Shared Contracts**: Always import API request/response schemas and TypeScript types from `@rag/shared`. Never duplicate or invent contract types or field names.
2. **Zod Validation**: Validate all Express request inputs and API outputs using the Zod schemas from `@rag/shared`.
3. **Gemini SDK & Model**: Always use `@google/genai` with `gemini-3.5-flash-lite` as default primary and `gemini-3.1-flash-lite` as automatic fallback (configurable via `GEMINI_MODEL` / `GEMINI_FALLBACK_MODEL`; never the legacy `@google/generative-ai` package or deprecated `gemini-2.5-*`/`2.0-*`/`1.5-*` models).
4. **Embedding Configuration**:
   - Model: `Xenova/bge-small-en-v1.5` (384 dimensions).
   - Extraction options: `{ pooling: "cls", normalize: true }`.
   - Query prefix: Prepend `"Represent this sentence for searching relevant passages: "` **ONLY** to search queries — never to document chunks during ingestion.
5. **Hybrid Retrieval & Citations**:
   - Use disjunctive (`OR`) `to_tsquery` for full-text search alongside `<=>` cosine distance on `vector(384)`.
   - Map LLM citations deterministically from DB records via `[CHUNK_N]` IDs.
6. **Verification**: Always run `npm run typecheck` from the repo root before finishing any task.
