import { useState } from "react";
import type { DocumentRecord, DocumentStatus } from "@rag/shared";

interface DocumentListProps {
  documents: DocumentRecord[];
  isLoading: boolean;
  deletingIds: Set<string>;
  onDelete: (id: string) => Promise<void>;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  }
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

function StatusBadge({ status }: { status: DocumentStatus }) {
  if (status === "ready") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" aria-hidden="true" />
        Ready
      </span>
    );
  }

  if (status === "processing") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800">
        <span
          className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-600"
          aria-hidden="true"
        />
        Processing
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-medium text-rose-700">
      <span className="h-1.5 w-1.5 rounded-full bg-rose-600" aria-hidden="true" />
      Failed
    </span>
  );
}

export function DocumentList({
  documents,
  isLoading,
  deletingIds,
  onDelete,
}: DocumentListProps) {
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  if (isLoading) {
    return (
      <div className="space-y-2.5 p-4" aria-label="Loading documents">
        {[0, 1, 2].map((skeletonIdx) => (
          <div
            key={skeletonIdx}
            className="animate-pulse rounded-lg border border-slate-200 bg-white p-3"
          >
            <div className="h-3.5 w-3/4 rounded bg-slate-200" />
            <div className="mt-2 h-3 w-1/2 rounded bg-slate-100" />
          </div>
        ))}
      </div>
    );
  }

  if (documents.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 py-10 text-center">
        <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-400">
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
              d="M6 2.75h5.25L15.5 7v10.25A1.25 1.25 0 0114.25 18.5h-8.5A1.25 1.25 0 014.5 17.25V4A1.25 1.25 0 015.75 2.75z"
            />
            <path strokeLinecap="round" strokeLinejoin="round" d="M11 2.75V7h4.25" />
          </svg>
        </div>
        <p className="mt-3 text-sm font-medium text-slate-800">No documents indexed</p>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          Upload a PDF policy or manual above to extract pages and index vectors locally.
        </p>
      </div>
    );
  }

  return (
    <ul className="divide-y divide-slate-200" aria-label="Uploaded documents">
      {documents.map((doc) => {
        const isDeleting = deletingIds.has(doc.id);
        const isConfirming = confirmingId === doc.id;

        return (
          <li
            key={doc.id}
            className={`px-4 py-3 transition-colors ${
              isDeleting ? "bg-slate-50 opacity-60" : "bg-white hover:bg-slate-50/70"
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <p
                className="min-w-0 flex-1 truncate text-sm font-medium text-slate-900"
                title={doc.filename}
              >
                {doc.filename}
              </p>
              <StatusBadge status={doc.status} />
            </div>

            <div className="mt-1.5 flex items-center justify-between gap-2 text-xs text-slate-500 tabular-nums">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                <span>{formatFileSize(doc.fileSizeBytes)}</span>
                {doc.status === "ready" ? (
                  <>
                    <span className="text-slate-300" aria-hidden="true">
                      |
                    </span>
                    <span>{doc.pageCount} pages</span>
                    <span className="text-slate-300" aria-hidden="true">
                      |
                    </span>
                    <span>{doc.chunkCount} chunks</span>
                  </>
                ) : null}
              </div>

              {isConfirming ? (
                <div className="flex shrink-0 items-center gap-1.5">
                  <span className="text-[11px] font-medium text-slate-700">Delete?</span>
                  <button
                    type="button"
                    disabled={isDeleting}
                    onClick={() => setConfirmingId(null)}
                    className="rounded border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-slate-600"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={isDeleting}
                    onClick={() => {
                      setConfirmingId(null);
                      void onDelete(doc.id);
                    }}
                    className="rounded border border-rose-600 bg-rose-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-rose-700 focus-visible:outline-2 focus-visible:outline-rose-600"
                  >
                    {isDeleting ? "Deleting…" : "Confirm"}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={isDeleting}
                  onClick={() => setConfirmingId(doc.id)}
                  aria-label={`Delete ${doc.filename}`}
                  className="shrink-0 rounded p-1 text-slate-400 transition-colors hover:bg-rose-50 hover:text-rose-600 focus-visible:outline-2 focus-visible:outline-rose-600"
                >
                  <svg
                    className="h-3.5 w-3.5"
                    viewBox="0 0 20 20"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    aria-hidden="true"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M4.5 5.5h11M8 5.5V4a1 1 0 011-1h2a1 1 0 011 1v1.5m-5.5 0v10a1 1 0 001 1h5a1 1 0 001-1v-10"
                    />
                  </svg>
                </button>
              )}
            </div>

            {doc.status === "failed" && doc.errorMessage ? (
              <p className="mt-1.5 rounded border border-rose-200 bg-rose-50/80 px-2.5 py-1.5 text-xs text-rose-700">
                {doc.errorMessage}
              </p>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
