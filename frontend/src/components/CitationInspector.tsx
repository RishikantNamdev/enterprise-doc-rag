import { useEffect } from "react";
import type { Citation } from "@rag/shared";

interface CitationInspectorProps {
  citation: Citation;
  allCitations: Citation[];
  onSelectCitation: (citation: Citation) => void;
  onClose: () => void;
}

export function CitationInspector({
  citation,
  allCitations,
  onSelectCitation,
  onClose,
}: CitationInspectorProps) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  return (
    <>
      <div
        className="fixed inset-0 z-20 bg-slate-900/20 lg:hidden"
        onClick={onClose}
        aria-hidden="true"
      />

      <aside
        aria-label="Citation Inspector"
        className="fixed inset-y-0 right-0 z-30 flex w-80 max-w-[90vw] shrink-0 flex-col border-l border-slate-200 bg-white shadow-xl lg:static lg:z-auto lg:max-w-none xl:w-96 lg:shadow-none"
      >
        <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-slate-200 px-4">
          <div className="flex items-center gap-2 min-w-0">
            <span className="inline-flex h-5 min-w-5 items-center justify-center rounded bg-blue-700 px-1.5 text-[11px] font-semibold text-white tabular-nums">
              [{citation.citationIndex}]
            </span>
            <h3 className="truncate text-sm font-semibold text-slate-900">
              Source Evidence
            </h3>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close citation inspector"
            className="rounded-md p-1.5 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-slate-600"
          >
            <svg
              className="h-4 w-4"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M5 5l10 10M15 5L5 15"
              />
            </svg>
          </button>
        </header>

        <div className="flex-1 overflow-y-auto p-4 space-y-5">
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5">
            <p
              className="truncate text-sm font-semibold text-slate-900"
              title={citation.documentName}
            >
              {citation.documentName}
            </p>
            <p className="mt-1 text-xs font-medium text-slate-600 tabular-nums">
              Page {citation.pageNumber}
            </p>
          </div>

          <div>
            <p className="text-xs font-medium text-slate-500">Matched excerpt</p>
            <blockquote className="mt-2 rounded-r-lg border-l-2 border-blue-700 bg-slate-50 px-3.5 py-3 text-sm leading-relaxed text-slate-800">
              “{citation.excerpt}”
            </blockquote>
          </div>

          {allCitations.length > 1 ? (
            <div className="border-t border-slate-200 pt-4">
              <p className="text-xs font-medium text-slate-500">
                All citations in this answer ({allCitations.length})
              </p>
              <ul className="mt-2 space-y-1.5">
                {allCitations.map((item) => {
                  const isActive = item.citationIndex === citation.citationIndex;
                  return (
                    <li key={item.chunkId}>
                      <button
                        type="button"
                        onClick={() => onSelectCitation(item)}
                        className={`w-full rounded-lg border px-3 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 ${
                          isActive
                            ? "border-blue-600 bg-blue-50/70 text-slate-900"
                            : "border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 min-w-0">
                            <span
                              className={`inline-flex h-4 min-w-4 items-center justify-center rounded px-1 text-[10px] font-semibold tabular-nums ${
                                isActive
                                  ? "bg-blue-700 text-white"
                                  : "bg-slate-200 text-slate-700"
                              }`}
                            >
                              {item.citationIndex}
                            </span>
                            <span className="truncate text-xs font-medium">
                              {item.documentName}
                            </span>
                          </span>
                          <span className="shrink-0 text-[11px] text-slate-500 tabular-nums">
                            p. {item.pageNumber}
                          </span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
        </div>
      </aside>
    </>
  );
}
