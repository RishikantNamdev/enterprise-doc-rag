import { performance } from "node:perf_hooks";
import {
  ChatRequestSchema,
  ChatResponseSchema,
  type ChatRequest,
  type ChatResponse,
} from "@rag/shared";
import { generateGroundedAnswer } from "./generator.js";
import { retrieveChunks } from "./retriever.js";

export { ingestPdfDocument, type IngestInput, type IngestResult } from "./ingest.js";

/**
 * Validates a chat request, runs hybrid retrieval, generates a grounded Gemini
 * response with deterministic DB citations, and returns a validated `ChatResponse`.
 */
export async function queryDocuments(input: ChatRequest): Promise<ChatResponse> {
  const parsed = ChatRequestSchema.parse(input);
  const start = performance.now();

  const chunks = await retrieveChunks({
    question: parsed.question,
    topK: parsed.topK,
    documentIds: parsed.documentIds,
    mode: "hybrid",
  });

  const generated = await generateGroundedAnswer({
    question: parsed.question,
    chunks,
  });

  return ChatResponseSchema.parse({
    ...generated,
    latencyMs: Math.round(performance.now() - start),
  });
}
