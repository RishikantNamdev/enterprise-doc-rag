import { pool } from "../db/pool.js";
import { embedQuery, toPgVectorLiteral } from "./embeddings.js";

export type RetrievalMode = "hybrid" | "vector" | "fts";

export interface RetrieveOptions {
  question: string;
  topK?: number;
  candidateLimit?: number;
  rrfK?: number;
  documentIds?: string[];
  mode?: RetrievalMode;
}

export interface RetrievedChunk {
  chunkId: string;
  documentId: string;
  documentName: string;
  pageNumber: number;
  chunkIndex: number;
  content: string;
  vectorRank: number | null;
  vectorSimilarity: number | null;
  ftsRank: number | null;
  ftsScore: number | null;
  rrfScore: number;
}

export interface RetrievalDebugResult {
  sanitizedFtsQuery: string | null;
  vectorCandidates: RetrievedChunk[];
  ftsCandidates: RetrievedChunk[];
  results: RetrievedChunk[];
}

interface RawVectorRow {
  chunk_id: string;
  document_id: string;
  document_name: string;
  page_number: number;
  chunk_index: number;
  content: string;
  vector_similarity: number | string;
}

interface RawFtsRow {
  chunk_id: string;
  document_id: string;
  document_name: string;
  page_number: number;
  chunk_index: number;
  content: string;
  fts_score: number | string;
}

const DEFAULT_TOP_K = 5;
const DEFAULT_CANDIDATE_LIMIT = 50;
const DEFAULT_RRF_K = 60;
const MAX_FTS_TOKENS = 20;

const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "is",
  "are",
  "was",
  "were",
  "what",
  "which",
  "who",
  "whom",
  "whose",
  "how",
  "when",
  "where",
  "why",
  "do",
  "does",
  "did",
  "can",
  "could",
  "should",
  "would",
  "shall",
  "will",
  "may",
  "might",
  "must",
  "to",
  "of",
  "in",
  "on",
  "at",
  "for",
  "from",
  "by",
  "with",
  "and",
  "or",
  "not",
  "no",
  "nos",
  "be",
  "been",
  "being",
  "as",
  "it",
  "its",
  "if",
  "that",
  "this",
  "these",
  "those",
  "about",
  "into",
  "get",
  "gets",
  "got",
  "use",
  "used",
  "using",
  "also",
  "only",
  "any",
  "all",
  "more",
  "most",
  "some",
  "such",
  "than",
  "then",
  "there",
  "their",
  "they",
  "them",
  "have",
  "has",
  "had",
  "tell",
  "give",
  "show",
  "explain",
  "describe",
  "mean",
  "means",
  "many",
  "much",
  "we",
  "our",
  "you",
  "your",
  "i",
  "me",
  "my",
]);

/**
 * Extracts sanitized alphanumeric keywords (plus slash-separated policy codes like
 * `SMIL/IT/F0003` quoted for PostgreSQL `file` tokens) and joins them with ` | `
 * (disjunctive OR) so `to_tsquery('english', ...)` never fails on punctuation.
 */
export function buildDisjunctiveTsQuery(question: string): string | null {
  const tokens: string[] = [];
  const seen = new Set<string>();

  const pushToken = (tsToken: string): void => {
    if (seen.has(tsToken) || tokens.length >= MAX_FTS_TOKENS) {
      return;
    }
    seen.add(tsToken);
    tokens.push(tsToken);
  };

  // Preserve slash-delimited codes (e.g. "SMIL/IT/F0003") as quoted PostgreSQL file tokens
  // alongside their constituent sub-tokens so exact code queries match `english` tsvector.
  const compoundMatches = question.toLowerCase().match(/[a-z0-9]+(?:\/[a-z0-9]+)+/gi);
  if (compoundMatches) {
    for (const raw of compoundMatches) {
      pushToken(`'${raw.toLowerCase()}'`);
    }
  }

  const matches = question.toLowerCase().match(/[a-z0-9]+/gi);
  if (matches) {
    for (const raw of matches) {
      const token = raw.toLowerCase();
      if (token.length < 2 || STOP_WORDS.has(token)) {
        continue;
      }
      pushToken(token);
      if (tokens.length >= MAX_FTS_TOKENS) {
        break;
      }
    }
  }

  return tokens.length > 0 ? tokens.join(" | ") : null;
}

/**
 * Extracts high-specificity identifier/code tokens (slash/hyphen compound codes with digits,
 * or standalone alphanumeric tokens mixing letters and digits, excluding common ordinals).
 */
function extractIdentifierTokens(question: string): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (tok: string): void => {
    if (!seen.has(tok) && tokens.length < MAX_FTS_TOKENS) {
      seen.add(tok);
      tokens.push(tok);
    }
  };

  const compoundMatches = question.toLowerCase().match(/[a-z0-9]+(?:[/-][a-z0-9]+)+/gi);
  if (compoundMatches) {
    for (const raw of compoundMatches) {
      const lower = raw.toLowerCase();
      if (/\d/.test(lower)) {
        pushUnique(`'${lower}'`);
      }
    }
  }

  const wordMatches = question.toLowerCase().match(/[a-z0-9]+/gi);
  if (wordMatches) {
    for (const raw of wordMatches) {
      const lower = raw.toLowerCase();
      if (
        /(?=.*[a-z])(?=.*\d)/i.test(lower) &&
        !/^\d+(st|nd|rd|th)$/i.test(lower)
      ) {
        pushUnique(lower);
      }
    }
  }

  return tokens;
}

async function queryVectorBranch(
  question: string,
  candidateLimit: number,
  rrfK: number,
  documentIds?: string[]
): Promise<RetrievedChunk[]> {
  const embedding = await embedQuery(question);
  const vectorLiteral = toPgVectorLiteral(embedding);
  const hasDocFilter = Array.isArray(documentIds) && documentIds.length > 0;

  const params: Array<string | number | string[]> = [vectorLiteral, candidateLimit];
  let docFilterClause = "";
  if (hasDocFilter) {
    params.push(documentIds);
    docFilterClause = "AND dc.document_id = ANY($3::uuid[])";
  }

  const sql = `
    SELECT
      dc.id AS chunk_id,
      dc.document_id,
      d.filename AS document_name,
      dc.page_number,
      dc.chunk_index,
      dc.content,
      1 - (dc.embedding <=> $1::vector) AS vector_similarity
    FROM document_chunks dc
    JOIN documents d ON d.id = dc.document_id
    WHERE d.status = 'ready'
      ${docFilterClause}
    ORDER BY dc.embedding <=> $1::vector ASC
    LIMIT $2
  `;

  const result = await pool.query<RawVectorRow>(sql, params);

  return result.rows.map((row, idx) => {
    const rank = idx + 1;
    return {
      chunkId: row.chunk_id,
      documentId: row.document_id,
      documentName: row.document_name,
      pageNumber: Number(row.page_number),
      chunkIndex: Number(row.chunk_index),
      content: row.content,
      vectorRank: rank,
      vectorSimilarity: Number(row.vector_similarity),
      ftsRank: null,
      ftsScore: null,
      rrfScore: 1 / (rrfK + rank),
    };
  });
}

async function executeFtsSql(
  matchTsQuery: string,
  rankTsQuery: string,
  candidateLimit: number,
  rrfK: number,
  documentIds?: string[]
): Promise<RetrievedChunk[]> {
  const rankTokens = rankTsQuery.split(" | ");
  const hasDocFilter = Array.isArray(documentIds) && documentIds.length > 0;
  const params: Array<string | number | string[]> = [
    matchTsQuery,
    rankTsQuery,
    candidateLimit,
    rankTokens,
  ];
  let docFilterClause = "";
  if (hasDocFilter) {
    params.push(documentIds);
    docFilterClause = "AND dc.document_id = ANY($5::uuid[])";
  }

  // Filter rows by `matchTsQuery` (either exact-identifier tightened or full disjunctive),
  // and rank them by IDF-weighted distinct keyword coverage + normalized cover-density.
  const sql = `
    WITH kw_idf AS (
      SELECT
        kw,
        1.0 / LN(
          2.0 + (
            SELECT COUNT(*)
            FROM document_chunks dc2
            JOIN documents d2 ON d2.id = dc2.document_id
            WHERE d2.status = 'ready'
              AND dc2.fts_vector @@ to_tsquery('english', kw)
          )
        ) AS idf
      FROM unnest($4::text[]) AS kw
    )
    SELECT
      dc.id AS chunk_id,
      dc.document_id,
      d.filename AS document_name,
      dc.page_number,
      dc.chunk_index,
      dc.content,
      (
        COALESCE(
          (
            SELECT SUM(k.idf)
            FROM kw_idf k
            WHERE dc.fts_vector @@ to_tsquery('english', k.kw)
          ),
          0
        ) + ts_rank_cd(dc.fts_vector, to_tsquery('english', $2), 32)
      ) AS fts_score
    FROM document_chunks dc
    JOIN documents d ON d.id = dc.document_id
    WHERE d.status = 'ready'
      AND dc.fts_vector @@ to_tsquery('english', $1)
      ${docFilterClause}
    ORDER BY fts_score DESC, dc.chunk_index ASC
    LIMIT $3
  `;

  const result = await pool.query<RawFtsRow>(sql, params);

  return result.rows.map((row, idx) => {
    const rank = idx + 1;
    return {
      chunkId: row.chunk_id,
      documentId: row.document_id,
      documentName: row.document_name,
      pageNumber: Number(row.page_number),
      chunkIndex: Number(row.chunk_index),
      content: row.content,
      vectorRank: null,
      vectorSimilarity: null,
      ftsRank: rank,
      ftsScore: Number(row.fts_score),
      rrfScore: 1 / (rrfK + rank),
    };
  });
}

async function queryFtsBranch(
  question: string,
  sanitizedFtsQuery: string | null,
  candidateLimit: number,
  rrfK: number,
  documentIds?: string[]
): Promise<RetrievedChunk[]> {
  if (sanitizedFtsQuery === null) {
    return [];
  }

  const identifierTokens = extractIdentifierTokens(question);
  if (identifierTokens.length > 0) {
    const identifierQuery = identifierTokens.join(" | ");
    const tightened = await executeFtsSql(
      identifierQuery,
      sanitizedFtsQuery,
      candidateLimit,
      rrfK,
      documentIds
    );
    if (tightened.length > 0) {
      return tightened;
    }
  }

  return executeFtsSql(
    sanitizedFtsQuery,
    sanitizedFtsQuery,
    candidateLimit,
    rrfK,
    documentIds
  );
}

function fuseWithRrf(
  vectorCandidates: RetrievedChunk[],
  ftsCandidates: RetrievedChunk[],
  rrfK: number,
  topK: number
): RetrievedChunk[] {
  const merged = new Map<string, RetrievedChunk>();

  for (const cand of vectorCandidates) {
    merged.set(cand.chunkId, { ...cand });
  }

  for (const cand of ftsCandidates) {
    const existing = merged.get(cand.chunkId);
    const ftsContribution = cand.ftsRank !== null ? 1 / (rrfK + cand.ftsRank) : 0;

    if (existing) {
      existing.ftsRank = cand.ftsRank;
      existing.ftsScore = cand.ftsScore;
      existing.rrfScore += ftsContribution;
    } else {
      merged.set(cand.chunkId, { ...cand });
    }
  }

  return Array.from(merged.values())
    .sort((a, b) => {
      if (b.rrfScore !== a.rrfScore) {
        return b.rrfScore - a.rrfScore;
      }
      const ftsRankDiff =
        (a.ftsRank ?? Number.POSITIVE_INFINITY) - (b.ftsRank ?? Number.POSITIVE_INFINITY);
      if (ftsRankDiff !== 0) {
        return ftsRankDiff;
      }
      const simDiff = (b.vectorSimilarity ?? -1) - (a.vectorSimilarity ?? -1);
      if (simDiff !== 0) {
        return simDiff;
      }
      const ftsDiff = (b.ftsScore ?? -1) - (a.ftsScore ?? -1);
      if (ftsDiff !== 0) {
        return ftsDiff;
      }
      return a.chunkIndex - b.chunkIndex;
    })
    .slice(0, topK);
}

/**
 * Retrieves top-K chunks along with intermediate Vector and FTS candidate lists
 * for side-by-side diagnostics and RRF inspection.
 */
export async function retrieveChunksWithDebug(
  options: RetrieveOptions
): Promise<RetrievalDebugResult> {
  const trimmedQuestion = options.question.trim();
  const topK = options.topK ?? DEFAULT_TOP_K;
  const candidateLimit = Math.max(options.candidateLimit ?? DEFAULT_CANDIDATE_LIMIT, topK);
  const rrfK = options.rrfK ?? DEFAULT_RRF_K;
  const mode: RetrievalMode = options.mode ?? "hybrid";
  const sanitizedFtsQuery = buildDisjunctiveTsQuery(trimmedQuestion);

  if (trimmedQuestion.length === 0 || topK <= 0) {
    return {
      sanitizedFtsQuery,
      vectorCandidates: [],
      ftsCandidates: [],
      results: [],
    };
  }

  if (mode === "vector") {
    const vectorCandidates = await queryVectorBranch(
      trimmedQuestion,
      candidateLimit,
      rrfK,
      options.documentIds
    );
    return {
      sanitizedFtsQuery,
      vectorCandidates,
      ftsCandidates: [],
      results: vectorCandidates.slice(0, topK),
    };
  }

  if (mode === "fts") {
    const ftsCandidates = await queryFtsBranch(
      trimmedQuestion,
      sanitizedFtsQuery,
      candidateLimit,
      rrfK,
      options.documentIds
    );
    return {
      sanitizedFtsQuery,
      vectorCandidates: [],
      ftsCandidates,
      results: ftsCandidates.slice(0, topK),
    };
  }

  const [vectorCandidates, ftsCandidates] = await Promise.all([
    queryVectorBranch(trimmedQuestion, candidateLimit, rrfK, options.documentIds),
    queryFtsBranch(
      trimmedQuestion,
      sanitizedFtsQuery,
      candidateLimit,
      rrfK,
      options.documentIds
    ),
  ]);

  const results = fuseWithRrf(vectorCandidates, ftsCandidates, rrfK, topK);

  return {
    sanitizedFtsQuery,
    vectorCandidates,
    ftsCandidates,
    results,
  };
}

/**
 * Executes hybrid/vector/fts retrieval and returns the ranked top-K chunks.
 */
export async function retrieveChunks(options: RetrieveOptions): Promise<RetrievedChunk[]> {
  const debugResult = await retrieveChunksWithDebug(options);
  return debugResult.results;
}
