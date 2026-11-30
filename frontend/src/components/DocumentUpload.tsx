import { useRef, useState, type ChangeEvent, type DragEvent } from "react";
import type { DocumentRecord } from "@rag/shared";
import { ApiClientError, uploadDocument } from "../lib/api.ts";

const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024;

interface DocumentUploadProps {
  onUploaded: (document: DocumentRecord) => void;
}

export function DocumentUpload({ onUploaded }: DocumentUploadProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const resetFileInput = () => {
    if (inputRef.current) {
      inputRef.current.value = "";
    }
  };

  const handleFile = async (file: File | undefined) => {
    if (!file || isUploading) {
      return;
    }

    setErrorMessage(null);

    const lowerName = file.name.toLowerCase();
    if (!lowerName.endsWith(".pdf")) {
      setErrorMessage("Only PDF files (.pdf) are supported.");
      resetFileInput();
      return;
    }

    if (file.size === 0) {
      setErrorMessage("The selected PDF file is empty.");
      resetFileInput();
      return;
    }

    if (file.size > MAX_FILE_SIZE_BYTES) {
      setErrorMessage("File exceeds the 50 MB upload limit.");
      resetFileInput();
      return;
    }

    setIsUploading(true);
    try {
      const created = await uploadDocument(file);
      onUploaded(created);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage(
          err instanceof Error ? err.message : "Upload failed. Check backend connectivity."
        );
      }
    } finally {
      setIsUploading(false);
      resetFileInput();
    }
  };

  const handleInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    void handleFile(file);
  };

  const handleDragOver = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (!isUploading) {
      setIsDragging(true);
    }
  };

  const handleDragLeave = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    setIsDragging(false);
    if (isUploading) {
      return;
    }
    const file = event.dataTransfer.files?.[0];
    void handleFile(file);
  };

  return (
    <section aria-label="Upload PDF document" className="px-4 py-3 border-b border-slate-200">
      <input
        ref={inputRef}
        type="file"
        accept=".pdf,application/pdf"
        onChange={handleInputChange}
        disabled={isUploading}
        className="sr-only"
        aria-label="Select PDF file"
      />

      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        disabled={isUploading}
        className={`w-full rounded-lg border border-dashed px-3.5 py-4 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
          isUploading
            ? "cursor-wait border-slate-300 bg-slate-50 text-slate-500"
            : isDragging
              ? "cursor-copy border-blue-600 bg-blue-50/70 text-slate-900"
              : "cursor-pointer border-slate-300 bg-slate-50/60 hover:border-slate-400 hover:bg-slate-50 text-slate-800"
        }`}
      >
        <div className="flex items-start gap-3">
          <div
            className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border ${
              isDragging
                ? "border-blue-200 bg-blue-100 text-blue-700"
                : "border-slate-200 bg-white text-slate-600"
            }`}
          >
            {isUploading ? (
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
            ) : (
              <svg
                className="h-4 w-4"
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M10 13V4m0 0L6.5 7.5M10 4l3.5 3.5M4 13.5v1.25A1.25 1.25 0 005.25 16h9.5A1.25 1.25 0 0016 14.75V13.5"
                />
              </svg>
            )}
          </div>

          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-slate-900">
              {isUploading ? "Uploading PDF…" : "Upload PDF document"}
            </p>
            <p className="mt-0.5 text-xs text-slate-500">
              {isUploading
                ? "Queuing extraction and local embeddings"
                : "Drop a file here or click to browse (max 50 MB)"}
            </p>
          </div>
        </div>
      </button>

      {errorMessage ? (
        <div
          role="alert"
          className="mt-2.5 flex items-start justify-between gap-2 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
        >
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            className="shrink-0 font-medium text-rose-700 hover:text-rose-900 focus-visible:outline-2 focus-visible:outline-rose-600"
            aria-label="Dismiss upload error"
          >
            Dismiss
          </button>
        </div>
      ) : null}
    </section>
  );
}
