import type { ReactNode } from "react";
import type { Citation } from "@rag/shared";

export type ChatTurn =
  | {
      id: string;
      role: "user";
      question: string;
    }
  | {
      id: string;
      role: "assistant";
      answer: string;
      abstained: boolean;
      citations: Citation[];
      latencyMs?: number;
      error?: string;
    };

export interface ActiveCitationSelection {
  turnId: string;
  citation: Citation;
  allCitations: Citation[];
}

interface ChatMessageProps {
  turn: ChatTurn;
  activeCitation: ActiveCitationSelection | null;
  onSelectCitation: (
    turnId: string,
    citation: Citation,
    allCitations: Citation[]
  ) => void;
}

const CITATION_TOKEN_REGEX = /\[(\d+)\]/g;
const BULLET_LINE_REGEX = /^(?:[-*•])\s+(.*)$/;

function formatLatency(latencyMs: number): string {
  if (latencyMs >= 1000) {
    return `${(latencyMs / 1000).toFixed(1)}s`;
  }
  return `${Math.round(latencyMs)}ms`;
}

function renderInlineCitations(
  text: string,
  turnId: string,
  citations: Citation[],
  citationByIndex: Map<number, Citation>,
  activeCitation: ActiveCitationSelection | null,
  onSelectCitation: ChatMessageProps["onSelectCitation"]
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  CITATION_TOKEN_REGEX.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = CITATION_TOKEN_REGEX.exec(text)) !== null) {
    const fullMatch = match[0];
    const indexNum = Number(match[1]);
    const matchedCitation = citationByIndex.get(indexNum);

    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    if (matchedCitation) {
      const isSelected =
        activeCitation?.turnId === turnId &&
        activeCitation.citation.citationIndex === matchedCitation.citationIndex;

      nodes.push(
        <button
          key={`${turnId}-${match.index}-${indexNum}`}
          type="button"
          onClick={() => onSelectCitation(turnId, matchedCitation, citations)}
          title={`${matchedCitation.documentName} (Page ${matchedCitation.pageNumber})`}
          className={`mx-0.5 inline-flex items-center rounded border px-1.5 py-0.5 align-baseline text-[11px] font-semibold leading-none tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 ${
            isSelected
              ? "border-blue-700 bg-blue-700 text-white"
              : "border-blue-200 bg-blue-50 text-blue-700 hover:border-blue-300 hover:bg-blue-100"
          }`}
        >
          [{indexNum}]
        </button>
      );
    } else {
      nodes.push(fullMatch);
    }

    lastIndex = match.index + fullMatch.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

function renderFormattedAnswer(
  answer: string,
  turnId: string,
  citations: Citation[],
  activeCitation: ActiveCitationSelection | null,
  onSelectCitation: ChatMessageProps["onSelectCitation"]
): ReactNode[] {
  const citationByIndex = new Map<number, Citation>();
  for (const c of citations) {
    citationByIndex.set(c.citationIndex, c);
  }

  const blocks = answer.split(/\n{2,}/);
  return blocks.map((block, blockIdx) => {
    const lines = block
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (lines.length === 0) {
      return null;
    }

    const bulletLines = lines.map((line) => BULLET_LINE_REGEX.exec(line));
    const isBulletList = bulletLines.every((m) => m !== null);

    if (isBulletList) {
      return (
        <ul key={blockIdx} className="list-disc space-y-1.5 pl-5">
          {bulletLines.map((m, lineIdx) => (
            <li key={lineIdx}>
              {renderInlineCitations(
                m![1],
                turnId,
                citations,
                citationByIndex,
                activeCitation,
                onSelectCitation
              )}
            </li>
          ))}
        </ul>
      );
    }

    return (
      <p key={blockIdx}>
        {lines.map((line, lineIdx) => (
          <span key={lineIdx}>
            {lineIdx > 0 ? <br /> : null}
            {renderInlineCitations(
              line,
              turnId,
              citations,
              citationByIndex,
              activeCitation,
              onSelectCitation
            )}
          </span>
        ))}
      </p>
    );
  });
}

export function ChatMessage({
  turn,
  activeCitation,
  onSelectCitation,
}: ChatMessageProps) {
  if (turn.role === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[82%] rounded-2xl rounded-br-sm bg-slate-900 px-4 py-2.5 text-sm leading-relaxed text-white shadow-xs whitespace-pre-wrap">
          {turn.question}
        </div>
      </div>
    );
  }

  if (turn.error) {
    return (
      <div className="flex justify-start">
        <div
          role="alert"
          className="max-w-[90%] rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900 shadow-xs"
        >
          <p className="text-xs font-semibold text-rose-800">
            Unable to generate answer
          </p>
          <p className="mt-1 leading-relaxed text-rose-700">{turn.error}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex justify-start">
      <article
        className={`w-full max-w-[90%] rounded-xl border px-5 py-4 shadow-xs ${
          turn.abstained
            ? "border-amber-300 bg-amber-50/40"
            : "border-slate-200 bg-white"
        }`}
      >
        {turn.abstained ? (
          <div className="mb-2.5 inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
            <span className="h-1.5 w-1.5 rounded-full bg-amber-600" aria-hidden="true" />
            Abstained — Insufficient Evidence
          </div>
        ) : null}

        <div className="space-y-2.5 text-sm leading-relaxed text-slate-800">
          {renderFormattedAnswer(
            turn.answer,
            turn.id,
            turn.citations,
            activeCitation,
            onSelectCitation
          )}
        </div>

        {!turn.abstained && (turn.citations.length > 0 || turn.latencyMs !== undefined) ? (
          <footer className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {turn.citations.map((c) => {
                const isSelected =
                  activeCitation?.turnId === turn.id &&
                  activeCitation.citation.citationIndex === c.citationIndex;

                return (
                  <button
                    key={c.chunkId}
                    type="button"
                    onClick={() => onSelectCitation(turn.id, c, turn.citations)}
                    className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 ${
                      isSelected
                        ? "border-blue-600 bg-blue-50 font-medium text-blue-800"
                        : "border-slate-200 bg-slate-50 text-slate-700 hover:border-slate-300 hover:bg-slate-100"
                    }`}
                  >
                    <span className="font-semibold text-blue-700 tabular-nums">
                      [{c.citationIndex}]
                    </span>
                    <span className="max-w-[180px] truncate">{c.documentName}</span>
                    <span className="text-slate-400">·</span>
                    <span className="tabular-nums text-slate-600">p. {c.pageNumber}</span>
                  </button>
                );
              })}
            </div>

            {turn.latencyMs !== undefined ? (
              <span className="text-[11px] text-slate-400 tabular-nums">
                {formatLatency(turn.latencyMs)}
              </span>
            ) : null}
          </footer>
        ) : turn.abstained && turn.latencyMs !== undefined ? (
          <footer className="mt-3 flex justify-end border-t border-amber-200/70 pt-2">
            <span className="text-[11px] text-amber-700/80 tabular-nums">
              {formatLatency(turn.latencyMs)}
            </span>
          </footer>
        ) : null}
      </article>
    </div>
  );
}
