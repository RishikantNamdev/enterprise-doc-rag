import type { ChatRequest, ChatResponse } from "@rag/shared";

export { ingestPdfDocument, type IngestInput, type IngestResult } from "./ingest.js";

export async function queryDocuments(input: ChatRequest): Promise<ChatResponse> {
  void input;
  throw new Error("queryDocuments is not implemented yet");
}
