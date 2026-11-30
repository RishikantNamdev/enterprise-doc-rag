import {
  ApiErrorSchema,
  type ChatRequest,
  type ChatResponse,
  ChatResponseSchema,
  type DocumentRecord,
  ListDocumentsResponseSchema,
  UploadDocumentResponseSchema,
} from "@rag/shared";
import { z } from "zod";

const HealthResponseSchema = z.object({
  status: z.string(),
  db: z.string(),
});

export class ApiClientError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "ApiClientError";
  }
}

async function parseErrorResponse(res: Response): Promise<ApiClientError> {
  const fallbackMessage = res.statusText || `Request failed with HTTP ${res.status}`;
  try {
    const body: unknown = await res.json();
    const parsed = ApiErrorSchema.safeParse(body);
    if (parsed.success) {
      return new ApiClientError(res.status, parsed.data.error, parsed.data.details);
    }
  } catch {
    // Non-JSON error response; fall back to HTTP status text.
  }
  return new ApiClientError(res.status, fallbackMessage);
}

async function parseJsonOrThrow<T>(
  res: Response,
  schema: { parse: (data: unknown) => T }
): Promise<T> {
  if (!res.ok) {
    throw await parseErrorResponse(res);
  }
  const json: unknown = await res.json();
  return schema.parse(json);
}

export async function checkHealth(): Promise<{ status: string; db: string }> {
  const res = await fetch("/api/health");
  return parseJsonOrThrow(res, HealthResponseSchema);
}

export async function listDocuments(): Promise<DocumentRecord[]> {
  const res = await fetch("/api/documents");
  const parsed = await parseJsonOrThrow(res, ListDocumentsResponseSchema);
  return parsed.documents;
}

export async function uploadDocument(file: File): Promise<DocumentRecord> {
  const formData = new FormData();
  formData.append("file", file);

  const res = await fetch("/api/documents", {
    method: "POST",
    body: formData,
  });
  const parsed = await parseJsonOrThrow(res, UploadDocumentResponseSchema);
  return parsed.document;
}

export async function deleteDocument(id: string): Promise<void> {
  const res = await fetch(`/api/documents/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  if (res.status === 204 || res.ok) {
    return;
  }
  throw await parseErrorResponse(res);
}

export async function askQuestion(payload: ChatRequest): Promise<ChatResponse> {
  const res = await fetch("/api/chat", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow(res, ChatResponseSchema);
}
