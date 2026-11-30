import { GoogleGenAI } from "@google/genai";
import { ChatResponseSchema, type ChatResponse, type Citation } from "@rag/shared";
import { z } from "zod";
import type { RetrievedChunk } from "./retriever.js";

const DEFAULT_GEMINI_MODEL = "gemini-4-hydrogen";
const PLACEHOLDER_API_KEY = "your_google_ai_studio_api_key_here";
const ABSTENTION_ANSWER =
  "I could not find relevant information in the uploaded documents to answer this question.";
const TRANSIENT_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const MAX_GEMINI_ATTEMPTS = 4;

const GeminiCitationSchema = z.object({
  chunkLabel: z.string(),
  excerpt: z.string(),
});

const GeminiStructuredResponseSchema = z.object({
  answer: z.string(),
  abstained: z.boolean(),
  citations: z.array(GeminiCitationSchema),
});

const RESPONSE_JSON_SCHEMA = {
  type: "object",
  properties: {
    answer: {
      type: "string",
      description:
        "Concise, factual answer grounded strictly in the provided chunks, placing inline markers like [CHUNK_1] immediately after supported claims.",
    },
    abstained: {
      type: "boolean",
      description:
        "True ONLY when the provided chunks do not contain enough evidence to answer the question.",
    },
    citations: {
      type: "array",
      description:
        "List of cited chunks supporting the answer. Must be empty when abstained is true.",
      items: {
        type: "object",
        properties: {
          chunkLabel: {
            type: "string",
            description: "Exact label of the cited chunk, e.g. CHUNK_1.",
          },
          excerpt: {
            type: "string",
            description:
              "Short verbatim quote (at most 280 characters) from the cited chunk supporting the claim.",
          },
        },
        required: ["chunkLabel", "excerpt"],
        additionalProperties: false,
      },
    },
  },
  required: ["answer", "abstained", "citations"],
  additionalProperties: false,
};

const SYSTEM_INSTRUCTION = [
  "You are an enterprise document intelligence assistant.",
  "Answer the user's question STRICTLY and SOLELY using the provided [CHUNK_N] passages.",
  "Do NOT use outside knowledge, infer unstated numbers, or extrapolate beyond what the passages explicitly state.",
  "Write a clear, concise, factual answer and place inline citation markers like [CHUNK_1] or [CHUNK_2] (separate brackets, never combined) immediately after each claim supported by that chunk.",
  "For every chunk you cite, include an entry in `citations` with `chunkLabel` (e.g. \"CHUNK_1\") and `excerpt` (a short verbatim quote <= 280 characters copied from that chunk).",
  "If the provided passages do not contain enough evidence to answer the question (or only mention unrelated topics), set `abstained` to true, clearly state that the uploaded documents do not contain this information, and return `citations` as an empty array `[]`.",
].join("\n");

let cachedClient: GoogleGenAI | null = null;
let cachedApiKey: string | null = null;

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === PLACEHOLDER_API_KEY || apiKey.startsWith("your_")) {
    throw new Error(
      "GEMINI_API_KEY is missing or still set to a placeholder value. Set a valid Google AI Studio API key in .env."
    );
  }

  if (cachedClient && cachedApiKey === apiKey) {
    return cachedClient;
  }

  cachedApiKey = apiKey;
  cachedClient = new GoogleGenAI({ apiKey });
  return cachedClient;
}

function getGeminiModel(): string {
  const configured = process.env.GEMINI_MODEL?.trim();
  return configured && configured.length > 0 ? configured : DEFAULT_GEMINI_MODEL;
}

function formatChunksForPrompt(chunks: RetrievedChunk[]): string {
  return chunks
    .map(
      (chunk, idx) =>
        `[CHUNK_${idx + 1}]\nSource: ${chunk.documentName} (Page ${chunk.pageNumber})\n${chunk.content}`
    )
    .join("\n\n---\n\n");
}

function normalizeChunkLabel(raw: string): string {
  return raw.trim().replace(/^\[|\]$/g, "").toUpperCase();
}

function buildFallbackExcerpt(chunk: RetrievedChunk): string {
  const body = chunk.content
    .replace(/^Document: [^\n]+\n/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (body.length <= 240) {
    return body;
  }
  return `${body.slice(0, 237)}...`;
}

function sanitizeExcerpt(rawExcerpt: string, chunk: RetrievedChunk): string {
  const cleaned = rawExcerpt.replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return buildFallbackExcerpt(chunk);
  }
  if (cleaned.length <= 280) {
    return cleaned;
  }
  return `${cleaned.slice(0, 277)}...`;
}

function stripChunkMarkers(text: string): string {
  return text
    .replace(/\[(?:\s*CHUNK_\d+\s*,?\s*)+\]/gi, "")
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function rewriteInlineMarkers(
  answer: string,
  labelToIndex: Map<string, number>
): string {
  return answer
    .replace(/\[((?:\s*CHUNK_\d+\s*,?\s*)+)\]/gi, (_fullMatch, inner: string) => {
      const labels = inner.match(/CHUNK_\d+/gi) ?? [];
      const mapped = labels
        .map((lbl) => labelToIndex.get(lbl.toUpperCase()))
        .filter((idx): idx is number => idx !== undefined);
      const unique = Array.from(new Set(mapped));
      return unique.map((idx) => `[${idx}]`).join("");
    })
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function getRetryDelayMs(err: unknown, attempt: number): number | null {
  if (typeof err !== "object" || err === null) {
    return null;
  }

  const record = err as {
    status?: number;
    statusCode?: number;
    message?: string;
    headers?: Headers;
  };
  const status = record.status ?? record.statusCode;
  if (status === undefined || !TRANSIENT_STATUS_CODES.has(status)) {
    return null;
  }

  // Fail fast on daily quota exhaustion instead of sleeping or retrying needlessly.
  if (
    status === 429 &&
    typeof record.message === "string" &&
    /per day|daily|RPD|retry in \d+h/i.test(record.message)
  ) {
    return null;
  }

  const retryAfterRaw =
    record.headers && typeof record.headers.get === "function"
      ? record.headers.get("retry-after")
      : null;
  const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : Number.NaN;
  if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    return Math.min(retryAfterSec * 1000, 15000);
  }

  return Math.min(2000 * 2 ** (attempt - 1), 15000);
}

async function createInteractionWithRetry(
  client: GoogleGenAI,
  params: Parameters<GoogleGenAI["interactions"]["create"]>[0]
) {
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_GEMINI_ATTEMPTS; attempt++) {
    try {
      return await client.interactions.create({ ...params, stream: false });
    } catch (err) {
      lastError = err;
      const delayMs = attempt < MAX_GEMINI_ATTEMPTS ? getRetryDelayMs(err, attempt) : null;
      if (delayMs === null) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  throw lastError;
}

/**
 * Generates a strictly grounded answer with deterministic DB-backed `[N]` citations
 * from retrieved chunks, or abstains cleanly if evidence is insufficient.
 */
export async function generateGroundedAnswer(input: {
  question: string;
  chunks: RetrievedChunk[];
}): Promise<Omit<ChatResponse, "latencyMs">> {
  if (input.chunks.length === 0) {
    return ChatResponseSchema.parse({
      answer: ABSTENTION_ANSWER,
      abstained: true,
      citations: [],
    });
  }

  const client = getGeminiClient();
  const model = getGeminiModel();
  const chunkByLabel = new Map<string, RetrievedChunk>();
  input.chunks.forEach((chunk, idx) => {
    chunkByLabel.set(`CHUNK_${idx + 1}`, chunk);
  });

  const userPrompt = [
    `Question: ${input.question.trim()}`,
    "",
    "Retrieved Document Chunks:",
    formatChunksForPrompt(input.chunks),
  ].join("\n");

  const interaction = await createInteractionWithRetry(client, {
    model,
    system_instruction: SYSTEM_INSTRUCTION,
    input: userPrompt,
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema: RESPONSE_JSON_SCHEMA,
    },
    generation_config: {
      temperature: 0.1,
    },
    store: false,
  });

  const rawText = interaction.output_text?.trim();
  if (!rawText) {
    throw new Error("Gemini returned an empty response payload.");
  }

  const jsonPayload = rawText.replace(/^```json\s*/i, "").replace(/\s*```$/i, "").trim();
  const parsed = GeminiStructuredResponseSchema.parse(JSON.parse(jsonPayload));

  if (parsed.abstained) {
    const cleanAnswer = stripChunkMarkers(parsed.answer) || ABSTENTION_ANSWER;
    return ChatResponseSchema.parse({
      answer: cleanAnswer,
      abstained: true,
      citations: [],
    });
  }

  const seenChunkIds = new Set<string>();
  const orderedEntries: Array<{ label: string; chunk: RetrievedChunk; excerpt: string }> = [];

  for (const rawCit of parsed.citations) {
    const label = normalizeChunkLabel(rawCit.chunkLabel);
    const chunk = chunkByLabel.get(label);
    if (!chunk || seenChunkIds.has(chunk.chunkId)) {
      continue;
    }
    seenChunkIds.add(chunk.chunkId);
    orderedEntries.push({
      label,
      chunk,
      excerpt: sanitizeExcerpt(rawCit.excerpt, chunk),
    });
  }

  // Also capture any valid inline [CHUNK_k] markers in the answer omitted from `citations`.
  const inlineMatches = parsed.answer.match(/CHUNK_\d+/gi) ?? [];
  for (const rawLabel of inlineMatches) {
    const label = rawLabel.toUpperCase();
    const chunk = chunkByLabel.get(label);
    if (!chunk || seenChunkIds.has(chunk.chunkId)) {
      continue;
    }
    seenChunkIds.add(chunk.chunkId);
    orderedEntries.push({
      label,
      chunk,
      excerpt: buildFallbackExcerpt(chunk),
    });
  }

  // Zero-hallucination fallback: never emit an uncited non-abstained answer.
  if (orderedEntries.length === 0) {
    return ChatResponseSchema.parse({
      answer: ABSTENTION_ANSWER,
      abstained: true,
      citations: [],
    });
  }

  const labelToIndex = new Map<string, number>();
  const citations: Citation[] = orderedEntries.map((entry, idx) => {
    const citationIndex = idx + 1;
    labelToIndex.set(entry.label, citationIndex);
    // Also map all labels pointing to the same deduplicated chunkId just in case.
    for (const [candidateLabel, candidateChunk] of chunkByLabel) {
      if (candidateChunk.chunkId === entry.chunk.chunkId) {
        labelToIndex.set(candidateLabel, citationIndex);
      }
    }

    return {
      citationIndex,
      chunkId: entry.chunk.chunkId,
      documentId: entry.chunk.documentId,
      documentName: entry.chunk.documentName,
      pageNumber: entry.chunk.pageNumber,
      excerpt: entry.excerpt,
    };
  });

  const normalizedAnswer = rewriteInlineMarkers(parsed.answer, labelToIndex);
  if (!normalizedAnswer) {
    return ChatResponseSchema.parse({
      answer: ABSTENTION_ANSWER,
      abstained: true,
      citations: [],
    });
  }

  return ChatResponseSchema.parse({
    answer: normalizedAnswer,
    abstained: false,
    citations,
  });
}
