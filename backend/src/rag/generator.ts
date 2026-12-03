import { GoogleGenAI } from "@google/genai";
import { ChatResponseSchema, type ChatResponse, type Citation } from "@rag/shared";
import { z } from "zod";
import type { RetrievedChunk } from "./retriever.js";

const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_GEMINI_FALLBACK_MODEL = "gemini-3.1-flash-lite";
const PLACEHOLDER_API_KEY = "your_google_ai_studio_api_key_here";
const ABSTENTION_ANSWER =
  "I could not find relevant information in the uploaded documents to answer this question.";
const TRANSIENT_SERVER_STATUS_CODES = new Set([500, 502, 503, 504]);
const TRANSIENT_RETRY_DELAY_MS = 1000;
const MAX_ATTEMPTS_PER_MODEL = 2;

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
  cachedClient = new GoogleGenAI({
    apiKey,
    httpOptions: {
      retryOptions: { attempts: 1 },
    },
  });
  return cachedClient;
}

function getModelsToTry(): string[] {
  const primaryModel =
    (process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL;
  const fallbackModel =
    process.env.GEMINI_FALLBACK_MODEL !== undefined
      ? process.env.GEMINI_FALLBACK_MODEL.trim()
      : DEFAULT_GEMINI_FALLBACK_MODEL;

  const models = [primaryModel];
  if (fallbackModel.length > 0 && fallbackModel !== primaryModel) {
    models.push(fallbackModel);
  }
  return models;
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

function extractErrorStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) {
    return undefined;
  }
  const record = err as { status?: unknown; statusCode?: unknown };
  if (typeof record.status === "number") {
    return record.status;
  }
  if (typeof record.statusCode === "number") {
    return record.statusCode;
  }
  return undefined;
}

function isFailoverEligibleError(err: unknown): boolean {
  const status = extractErrorStatus(err);
  if (status === 429 || status === 503) {
    return true;
  }

  if (err instanceof Error) {
    if (err.name === "RateLimitError" || err.name === "ServiceUnavailableError") {
      return true;
    }
    if (
      /rate limit|too_many_requests|service_unavailable|overloaded|high demand/i.test(
        err.message
      )
    ) {
      return true;
    }
  }

  return false;
}

async function createInteractionWithRetry(
  client: GoogleGenAI,
  params: Parameters<GoogleGenAI["interactions"]["create"]>[0]
) {
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_MODEL; attempt++) {
    try {
      return await client.interactions.create(
        { ...params, stream: false },
        { retries: { strategy: "none" } }
      );
    } catch (err) {
      lastError = err;
      const status = extractErrorStatus(err);

      // 0 retries on 429 so failover to the fallback model happens immediately.
      if (status === 429 || (err instanceof Error && err.name === "RateLimitError")) {
        throw err;
      }

      const canRetryTransient =
        attempt < MAX_ATTEMPTS_PER_MODEL &&
        status !== undefined &&
        TRANSIENT_SERVER_STATUS_CODES.has(status);

      if (!canRetryTransient) {
        throw err;
      }

      await new Promise((resolve) => setTimeout(resolve, TRANSIENT_RETRY_DELAY_MS));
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
  const modelsToTry = getModelsToTry();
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

  let interaction: Awaited<ReturnType<typeof createInteractionWithRetry>> | undefined;
  let lastError: unknown;

  for (let i = 0; i < modelsToTry.length; i++) {
    const model = modelsToTry[i];
    try {
      interaction = await createInteractionWithRetry(client, {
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
      break;
    } catch (err) {
      lastError = err;
      const nextModel = modelsToTry[i + 1];
      if (!nextModel || !isFailoverEligibleError(err)) {
        throw err;
      }
      const status = extractErrorStatus(err) ?? "unknown";
      console.warn(
        `[gemini] ${model} failed (status=${status}); failing over to ${nextModel}`
      );
    }
  }

  if (!interaction) {
    throw lastError ?? new Error("Gemini request failed across all configured models.");
  }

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
