# Enterprise Document Intelligence & Hybrid RAG — Retrieval & Grounding Evaluation Report

## 1. Evaluation Setup & Corpus Summary

This report benchmarks retrieval accuracy and latency across three retrieval strategies—**Vector-Only**, **FTS-Only**, and **Hybrid RRF**—over the 3-document PostgreSQL 16 (`pgvector` + native `tsvector`) corpus.

### Indexed Corpus

| Document | PDF Pages | Indexed Chunks | Domain |
| :--- | :---: | :---: | :--- |
| `IT-and-Cyber-Security-Policy.pdf` | 25 | 55 | Corporate IT & cyber security policy (SMIL) |
| `21_IT_Policy.pdf` | 33 | 104 | Academic campus IT & network policy (KTHM College) |
| `HR Policy Manual 2023 (8).pdf` | 208 | 519 | Institutional HR rules, leave, insurance, & conduct (IIMA) |
| **Total** | **266** | **678** | **3 multi-domain enterprise manuals** |

*(Note: 32 scanned/empty/legacy-garbled pages in `HR Policy Manual 2023 (8).pdf` were filtered out automatically during ingestion by `extractPdfPages`.)*

### Retrieval & Chunking Configuration
- **Chunking**: Recursive character splitter (`maxChars = 1100`, `overlapChars = 180` with word-boundary snapping and metadata header `Document: <filename> | Page: <pageNumber>`).
- **Embeddings**: Local `@huggingface/transformers` running `Xenova/bge-small-en-v1.5` (`384` dimensions, `{ pooling: "cls", normalize: true }`, BGE query prefix applied strictly to search queries). Model warmed once prior to benchmark timing (`289.7 ms` warm-up).
- **Dense Vector Branch**: `pgvector` HNSW (`vector_cosine_ops`) cosine distance (`<=>`) over `vector(384)`, `candidateLimit = 50`.
- **Full-Text Branch**: Native PostgreSQL `tsvector` (`english`) + GIN index, disjunctive `OR` `to_tsquery` with stop-word removal, exact-identifier tightening (with automatic fallback), and IDF-weighted keyword coverage + normalized `ts_rank_cd`, `candidateLimit = 50`.
- **Fusion**: Reciprocal Rank Fusion (`rrfK = 60`), returning `topK = 5`.
- **Evaluation Set**: `24` ground-truth questions verified against PostgreSQL `document_chunks`, balanced across `exact_code` (`8`), `numeric_fact` (`8`), and `semantic_paraphrase` (`8`).

---

## 2. Overall Retrieval Benchmark (`n = 24`)

| Mode | Hit@1 | Hit@3 | Hit@5 | MRR@5 | Avg Latency (ms) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Vector-Only** | 79.2% | 87.5% | 91.7% | 0.844 | 12.1 |
| **FTS-Only** | 79.2% | 87.5% | 87.5% | 0.826 | 42.4 |
| **Hybrid RRF** | **83.3%** | **91.7%** | **95.8%** | **0.885** | 49.7 |

**Key takeaway:** Hybrid RRF achieves the highest accuracy across every ranking metric—improving `Hit@5` by **+4.1 percentage points** over Vector-Only and **+8.3 percentage points** over FTS-Only, and raising `MRR@5` to **0.885** while maintaining sub-50 ms average retrieval latency.

---

## 3. Category Breakdown (`n = 8` per category)

| Category | Vector Hit@5 | Vector MRR@5 | FTS Hit@5 | FTS MRR@5 | Hybrid Hit@5 | Hybrid MRR@5 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `exact_code` | 87.5% | 0.781 | 100.0% | 1.000 | **100.0%** | **1.000** |
| `numeric_fact` | 100.0% | 0.938 | 100.0% | 1.000 | **100.0%** | **1.000** |
| `semantic_paraphrase` | 87.5% | 0.813 | 62.5% | 0.479 | **87.5%** | 0.656 |

---

## 4. Analysis & Missed-Query Notes

### Complementary Strengths Across Branches
1. **FTS rescues opaque identifiers where dense embeddings struggle (`exact_code`)**:
   - On `ec-01` (`"What is Format No. SMIL/IT/F0003 used for?"`), Vector-Only missed Page 8 in Top-5 entirely, whereas FTS-Only placed it at **rank #1** via exact-identifier tightening on `'smil/it/f0003'`, lifting Hybrid RRF to **rank #1**.
   - Across all 8 `exact_code` and all 8 `numeric_fact` queries, Hybrid RRF achieved **100.0% Hit@5** and **1.000 MRR@5**.
2. **Dense vectors rescue paraphrased queries where lexical overlap fails (`semantic_paraphrase`)**:
   - On `sp-02` (bringing personal laptops to work) and `sp-07` (reporting campus computing abuse), FTS-Only missed the target page in Top-5 (`0` lexical overlap with synonyms like *"bring"* or *"abusing"*), while Vector-Only ranked both **#1** and Hybrid RRF surfaced them at **#4** and **#2** respectively.
   - Conversely, on `sp-04` (running a side business without Director consent), Vector-Only missed Page 41 in Top-5 while FTS-Only hit **#1**, lifting Hybrid RRF to **#1**.

### Missed Query in Hybrid RRF (`1 / 24`)
- **`[sp-03]` (`semantic_paraphrase`)**: *"Can employees install third-party programs on their office computers without IT sign-off?"*
  - **Expected**: `IT-and-Cyber-Security-Policy.pdf`, Page `13` (which uses *"Software or updates"* and *"written approval from IT Department"* rather than *"third-party programs"* or *"sign-off"*).
  - **Observed behavior**: Vector-Only ranked Page 13 at **rank #2** (`sim`), whereas FTS-Only had **0 hits in Top-5** because `"programs"` and `"sign-off"` did not match `"software"` and `"written approval"`. In Hybrid RRF, other pages in the same policy (`pp. 6, 7, 8`) matched generic tokens (`"computers"`, `"employees"`, `"office"`) in both branches (`rrfScore` `~0.029–0.030`), pushing Page 13's single-branch Vector rank #2 score (`1 / (60 + 2) = 0.01613`) just outside Top-5.
  - **Mitigation path**: Adding a cross-encoder reranker over the top 15 RRF candidates or slightly increasing `topK` to `6–8` for broad conversational queries would surface `sp-03` cleanly without hurting exact-code precision.

---

## 5. Generation & Grounding Verification Summary

End-to-end grounded answer generation (`@google/genai` with `gemini-4-hydrogen`, `store: false`, `temperature: 0.1`, JSON structured output + deterministic `[CHUNK_N]` -> `[N]` DB citation mapping) was verified via `scripts/test-chat.ts` and `scripts/test-api.ts`:

- **Exact Policy Code (`SMIL/IT/F0003`)**: Returned grounded answer citing `IT-and-Cyber-Security-Policy.pdf` (p. 8) `[1]` (`abstained: false`).
- **Specific Numeric Policy (Server Passwords)**: Correctly extracted `8` min chars, `14` max chars, and `30` days max age citing `IT-and-Cyber-Security-Policy.pdf` (p. 12) `[1]` and (p. 22) `[2]` (`abstained: false`).
- **Cross-Document Question (KTHM Leased Line & Firewall)**: Retrieved `147 Mbps` from BSNL and System Administrator responsibility citing `21_IT_Policy.pdf` (p. 3) `[1]` (`abstained: false`).
- **Out-of-Scope Abstention (Paternity Leave over IT-only corpus)**: Returned `abstained: true` and `citations: []` without hallucinating external facts.
- **API & Schema Verification (`scripts/test-api.ts`)**: Verified HTTP `202` async upload, live status polling (`processing` -> `ready`), `DELETE /api/documents/:id` (`204`) with `ON DELETE CASCADE` (`0` orphan chunks), zero-quota `/api/chat` abstention (`200`), and clean `ApiErrorSchema` validation for `400`, `404`, and upstream `429` responses.
