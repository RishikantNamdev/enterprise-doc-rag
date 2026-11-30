import { useCallback, useEffect, useMemo, useState } from "react";
import type { DocumentRecord } from "@rag/shared";
import { DocumentList } from "./components/DocumentList.tsx";
import { DocumentUpload } from "./components/DocumentUpload.tsx";
import {
  ApiClientError,
  checkHealth,
  deleteDocument,
  listDocuments,
} from "./lib/api.ts";

type HealthState = "checking" | "online" | "offline";

const POLL_INTERVAL_MS = 1500;

interface ChatWorkspaceSlotProps {
  documents: DocumentRecord[];
  readyCount: number;
}

function ChatWorkspaceSlot({ documents, readyCount }: ChatWorkspaceSlotProps) {
  const readyChunks = useMemo(
    () =>
      documents.reduce(
        (sum, doc) => (doc.status === "ready" ? sum + doc.chunkCount : sum),
        0
      ),
    [documents]
  );

  const readinessCopy =
    readyCount > 0
      ? `${readyCount} ${readyCount === 1 ? "document" : "documents"} indexed (${readyChunks.toLocaleString()} chunks) — Chat interface coming in Task 7B`
      : "Upload a PDF on the left to begin";

  return (
    <main className="flex-1 flex flex-col min-w-0 bg-slate-50">
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-slate-200 bg-white px-6">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-slate-900">
            Grounded Q&amp;A Workspace
          </h2>
          <p className="truncate text-xs text-slate-500 tabular-nums">
            {readinessCopy}
          </p>
        </div>

        <div className="hidden sm:flex items-center gap-2 text-xs text-slate-500">
          <span className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-medium text-slate-700">
            Hybrid Search (pgvector + FTS)
          </span>
        </div>
      </header>

      <div className="flex flex-1 items-center justify-center p-8">
        <div className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-7 shadow-xs">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-700">
            <svg
              className="h-5 w-5"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M8.5 3.75h7.25a1.5 1.5 0 011.5 1.5v7.5a1.5 1.5 0 01-1.5 1.5H10l-3.75 2.5v-2.5H4.25a1.5 1.5 0 01-1.5-1.5v-7.5a1.5 1.5 0 011.5-1.5H8.5z"
              />
            </svg>
          </div>

          <h3 className="mt-4 text-base font-semibold tracking-tight text-slate-900">
            {readyCount > 0 ? "Corpus ready for retrieval" : "No active knowledge base yet"}
          </h3>
          <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
            {readyCount > 0
              ? `${readyCount} ${readyCount === 1 ? "document is" : "documents are"} processed and indexed across ${readyChunks.toLocaleString()} chunks with 384-dim embeddings and full-text vectors.`
              : "Upload enterprise PDF manuals or policies in the left sidebar. Text extraction, recursive chunking, and local BGE embeddings run automatically."}
          </p>

          <div className="mt-5 grid grid-cols-2 gap-3 border-t border-slate-100 pt-4 text-xs">
            <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2.5">
              <p className="text-slate-500">Indexed documents</p>
              <p className="mt-0.5 text-base font-semibold text-slate-900 tabular-nums">
                {readyCount}
              </p>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2.5">
              <p className="text-slate-500">Searchable chunks</p>
              <p className="mt-0.5 text-base font-semibold text-slate-900 tabular-nums">
                {readyChunks.toLocaleString()}
              </p>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}

export function App() {
  const [documents, setDocuments] = useState<DocumentRecord[]>([]);
  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [health, setHealth] = useState<HealthState>("checking");
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [deletingIds, setDeletingIds] = useState<Set<string>>(() => new Set());

  const readyCount = useMemo(
    () => documents.filter((doc) => doc.status === "ready").length,
    [documents]
  );
  const hasProcessingDocs = useMemo(
    () => documents.some((doc) => doc.status === "processing"),
    [documents]
  );

  // Initial document fetch + one-shot backend health probe.
  useEffect(() => {
    let cancelled = false;

    void checkHealth()
      .then((res) => {
        if (!cancelled) {
          setHealth(res.status === "ok" ? "online" : "offline");
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHealth("offline");
        }
      });

    void listDocuments()
      .then((docs) => {
        if (!cancelled) {
          setDocuments(docs);
          setErrorBanner(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setErrorBanner(
            err instanceof ApiClientError || err instanceof Error
              ? err.message
              : "Failed to load documents."
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsInitialLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  // Poll every 1500ms strictly while at least one document is processing.
  useEffect(() => {
    if (!hasProcessingDocs) {
      return;
    }

    let cancelled = false;
    const intervalId = window.setInterval(() => {
      void listDocuments()
        .then((docs) => {
          if (!cancelled) {
            setDocuments(docs);
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            setErrorBanner(
              err instanceof Error ? err.message : "Failed to refresh document status."
            );
          }
        });
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [hasProcessingDocs]);

  const handleUploaded = useCallback((doc: DocumentRecord) => {
    setErrorBanner(null);
    setDocuments((prev) => [doc, ...prev.filter((item) => item.id !== doc.id)]);
  }, []);

  const handleDelete = useCallback(async (id: string) => {
    setErrorBanner(null);
    setDeletingIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });

    try {
      await deleteDocument(id);
      setDocuments((prev) => prev.filter((doc) => doc.id !== id));
    } catch (err) {
      setErrorBanner(
        err instanceof ApiClientError || err instanceof Error
          ? err.message
          : "Failed to delete document."
      );
    } finally {
      setDeletingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }, []);

  return (
    <div className="h-screen overflow-hidden flex bg-slate-50 text-slate-900">
      <aside className="w-80 lg:w-96 shrink-0 border-r border-slate-200 bg-white flex flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-slate-200 px-4">
          <div className="min-w-0">
            <h1 className="truncate text-sm font-semibold tracking-tight text-slate-900">
              Enterprise Doc RAG
            </h1>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-medium text-slate-700 tabular-nums">
              {readyCount} ready
            </span>

            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                health === "online"
                  ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                  : health === "offline"
                    ? "border-rose-200 bg-rose-50 text-rose-700"
                    : "border-slate-200 bg-slate-50 text-slate-600"
              }`}
              title={`Backend API status: ${health}`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  health === "online"
                    ? "bg-emerald-600"
                    : health === "offline"
                      ? "bg-rose-600"
                      : "bg-slate-400"
                }`}
                aria-hidden="true"
              />
              {health === "online"
                ? "Online"
                : health === "offline"
                  ? "Offline"
                  : "Checking"}
            </span>
          </div>
        </header>

        <DocumentUpload onUploaded={handleUploaded} />

        {errorBanner ? (
          <div
            role="alert"
            className="mx-4 mt-3 flex items-start justify-between gap-2 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
          >
            <span>{errorBanner}</span>
            <button
              type="button"
              onClick={() => setErrorBanner(null)}
              className="shrink-0 font-medium text-rose-700 hover:text-rose-900 focus-visible:outline-2 focus-visible:outline-rose-600"
              aria-label="Dismiss error alert"
            >
              Dismiss
            </button>
          </div>
        ) : null}

        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2 text-xs font-medium text-slate-500">
          <span>Corpus documents</span>
          <span className="tabular-nums">{documents.length}</span>
        </div>

        <div className="flex-1 overflow-y-auto flex flex-col">
          <DocumentList
            documents={documents}
            isLoading={isInitialLoading}
            deletingIds={deletingIds}
            onDelete={handleDelete}
          />
        </div>
      </aside>

      <ChatWorkspaceSlot documents={documents} readyCount={readyCount} />
    </div>
  );
}

export default App;
