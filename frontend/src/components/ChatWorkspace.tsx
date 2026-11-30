import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import type { Citation } from "@rag/shared";
import { ApiClientError, askQuestion } from "../lib/api.ts";
import {
  ChatMessage,
  type ActiveCitationSelection,
  type ChatTurn,
} from "./ChatMessage.tsx";
import { CitationInspector } from "./CitationInspector.tsx";

interface ChatWorkspaceProps {
  readyCount: number;
  totalChunks: number;
  isBackendOnline: boolean;
}

const STARTER_QUESTIONS = [
  "What is Format No. SMIL/IT/F0003 used for?",
  "What is the minimum and maximum password length and maximum password age for servers at SMIL?",
  "What is the internet leased line bandwidth at KTHM College and who manages firewall security?",
] as const;

function createTurnId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function ChatWorkspace({
  readyCount,
  totalChunks,
  isBackendOnline,
}: ChatWorkspaceProps) {
  const [messages, setMessages] = useState<ChatTurn[]>([]);
  const [draft, setDraft] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [activeCitation, setActiveCitation] =
    useState<ActiveCitationSelection | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, isSubmitting]);

  const submitQuestion = useCallback(
    async (rawQuestion: string, restoreOnError: boolean) => {
      const trimmed = rawQuestion.trim();
      if (!trimmed || isSubmitting || readyCount === 0) {
        return;
      }

      const userTurn: ChatTurn = {
        id: createTurnId(),
        role: "user",
        question: trimmed,
      };

      setMessages((prev) => [...prev, userTurn]);
      if (restoreOnError) {
        setDraft("");
      }
      setIsSubmitting(true);

      try {
        const res = await askQuestion({ question: trimmed, topK: 5 });
        const assistantTurn: ChatTurn = {
          id: createTurnId(),
          role: "assistant",
          answer: res.answer,
          abstained: res.abstained,
          citations: res.citations,
          latencyMs: res.latencyMs,
        };
        setMessages((prev) => [...prev, assistantTurn]);
      } catch (err) {
        const errorMessage =
          err instanceof ApiClientError
            ? err.message
            : err instanceof Error
              ? err.message
              : "Network error while contacting the RAG API.";

        const errorTurn: ChatTurn = {
          id: createTurnId(),
          role: "assistant",
          answer: "",
          abstained: false,
          citations: [],
          error: errorMessage,
        };
        setMessages((prev) => [...prev, errorTurn]);

        if (restoreOnError) {
          setDraft((current) => (current.trim().length === 0 ? trimmed : current));
        }
      } finally {
        setIsSubmitting(false);
      }
    },
    [isSubmitting, readyCount]
  );

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitQuestion(draft, true);
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submitQuestion(draft, true);
    }
  };

  const handleSelectCitation = useCallback(
    (turnId: string, citation: Citation, allCitations: Citation[]) => {
      setActiveCitation({ turnId, citation, allCitations });
    },
    []
  );

  const handleClearChat = () => {
    setMessages([]);
    setActiveCitation(null);
  };

  const isInputDisabled = readyCount === 0 || isSubmitting;

  return (
    <main className="flex flex-1 min-w-0 h-full overflow-hidden bg-slate-50">
      <div className="flex flex-1 flex-col min-w-0 h-full">
        <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-slate-200 bg-white px-6">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-900">
              Grounded Q&amp;A
            </h2>
            <p className="truncate text-xs text-slate-500 tabular-nums">
              {readyCount} ready · {totalChunks.toLocaleString()} chunks
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {!isBackendOnline ? (
              <span className="rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-medium text-rose-700">
                API Offline
              </span>
            ) : null}

            {messages.length > 0 ? (
              <button
                type="button"
                onClick={handleClearChat}
                disabled={isSubmitting}
                className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 hover:text-slate-900 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-slate-600"
              >
                Clear Chat
              </button>
            ) : null}
          </div>
        </header>

        <div className="flex-1 overflow-y-auto px-4 py-6 sm:px-6">
          {messages.length === 0 ? (
            <div className="mx-auto flex h-full max-w-2xl flex-col justify-center py-6">
              <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
                <h3 className="text-base font-semibold tracking-tight text-slate-900">
                  Ask a question across your indexed documents
                </h3>
                <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                  Answers are synthesized strictly from retrieved document passages and
                  paired with clickable page-level citations. If evidence is missing, the
                  assistant abstains.
                </p>

                <div className="mt-5">
                  <p className="text-xs font-medium text-slate-500">
                    Starter questions
                  </p>
                  <div className="mt-2.5 space-y-2">
                    {STARTER_QUESTIONS.map((question) => (
                      <button
                        key={question}
                        type="button"
                        disabled={readyCount === 0 || isSubmitting}
                        onClick={() => void submitQuestion(question, false)}
                        className="w-full rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-left text-sm text-slate-800 transition-colors hover:border-slate-300 hover:bg-slate-100/80 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-blue-600"
                      >
                        {question}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="mx-auto max-w-3xl space-y-4">
              {messages.map((turn) => (
                <ChatMessage
                  key={turn.id}
                  turn={turn}
                  activeCitation={activeCitation}
                  onSelectCitation={handleSelectCitation}
                />
              ))}

              {isSubmitting ? (
                <div className="flex justify-start">
                  <div className="inline-flex items-center gap-2.5 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-600 shadow-xs">
                    <svg
                      className="h-4 w-4 animate-spin text-blue-700"
                      viewBox="0 0 24 24"
                      fill="none"
                      aria-hidden="true"
                    >
                      <circle
                        className="opacity-25"
                        cx="12"
                        cy="12"
                        r="10"
                        stroke="currentColor"
                        strokeWidth="3"
                      />
                      <path
                        className="opacity-90"
                        fill="currentColor"
                        d="M4 12a8 8 0 018-8v3a5 5 0 00-5 5H4z"
                      />
                    </svg>
                    <span>Retrieving evidence and generating grounded answer…</span>
                  </div>
                </div>
              ) : null}

              <div ref={bottomRef} />
            </div>
          )}
        </div>

        <div className="shrink-0 border-t border-slate-200 bg-white px-4 py-3.5 sm:px-6">
          <form onSubmit={handleFormSubmit} className="mx-auto max-w-3xl">
            <div className="flex items-end gap-2.5 rounded-xl border border-slate-300 bg-white p-2 focus-within:border-blue-600 focus-within:ring-1 focus-within:ring-blue-600">
              <textarea
                rows={2}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={handleTextareaKeyDown}
                disabled={isInputDisabled}
                placeholder={
                  readyCount === 0
                    ? "Upload and index at least one PDF to ask questions."
                    : "Ask a policy or technical question (Enter to send, Shift+Enter for newline)…"
                }
                aria-label="Ask a question"
                className="min-h-[44px] max-h-36 flex-1 resize-none bg-transparent px-2 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none disabled:cursor-not-allowed disabled:text-slate-400"
              />

              <button
                type="submit"
                disabled={isInputDisabled || draft.trim().length === 0}
                className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg bg-slate-900 px-4 text-sm font-medium text-white transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
              >
                {isSubmitting ? (
                  <>
                    <svg
                      className="h-3.5 w-3.5 animate-spin"
                      viewBox="0 0 24 24"
                      fill="none"
                      aria-hidden="true"
                    >
                      <circle
                        className="opacity-25"
                        cx="12"
                        cy="12"
                        r="10"
                        stroke="currentColor"
                        strokeWidth="3"
                      />
                      <path
                        className="opacity-90"
                        fill="currentColor"
                        d="M4 12a8 8 0 018-8v3a5 5 0 00-5 5H4z"
                      />
                    </svg>
                    <span>Asking…</span>
                  </>
                ) : (
                  <span>Ask</span>
                )}
              </button>
            </div>

            {readyCount === 0 ? (
              <p className="mt-1.5 text-xs text-slate-500">
                Upload and index at least one PDF to ask questions.
              </p>
            ) : null}
          </form>
        </div>
      </div>

      {activeCitation ? (
        <CitationInspector
          citation={activeCitation.citation}
          allCitations={activeCitation.allCitations}
          onSelectCitation={(cit) =>
            setActiveCitation((prev) =>
              prev ? { ...prev, citation: cit } : null
            )
          }
          onClose={() => setActiveCitation(null)}
        />
      ) : null}
    </main>
  );
}
