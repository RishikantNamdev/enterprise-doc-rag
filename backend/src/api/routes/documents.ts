import path from "node:path";
import {
  ListDocumentsResponseSchema,
  UploadDocumentResponseSchema,
} from "@rag/shared";
import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import {
  createDocument,
  deleteDocument,
  listDocuments,
  markDocumentFailed,
} from "../../db/documents.repo.js";
import { ingestPdfDocument } from "../../rag/index.js";
import { sendApiError } from "../middleware/error.js";

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const PDF_MAGIC_PREFIX = "%PDF-";
const DocumentIdSchema = z.string().uuid();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
  },
});

function sanitizeFilename(originalname: string): string {
  return path
    .basename(originalname)
    .replace(/[\x00-\x1F\x7F]/g, "")
    .trim();
}

function isValidPdfUpload(filename: string, buffer: Buffer): boolean {
  if (!filename.toLowerCase().endsWith(".pdf")) {
    return false;
  }
  if (buffer.byteLength < PDF_MAGIC_PREFIX.length) {
    return false;
  }
  return buffer.subarray(0, PDF_MAGIC_PREFIX.length).toString("ascii") === PDF_MAGIC_PREFIX;
}

export const documentsRouter = Router();

documentsRouter.post("/", upload.single("file"), async (req, res) => {
  const file = req.file;
  if (!file || file.size === 0 || file.buffer.byteLength === 0) {
    sendApiError(res, 400, "A non-empty PDF file is required in field 'file'");
    return;
  }

  const filename = sanitizeFilename(file.originalname || "document.pdf");
  if (!filename || !isValidPdfUpload(filename, file.buffer)) {
    sendApiError(
      res,
      400,
      "Invalid file: upload must have a .pdf extension and valid %PDF- file signature"
    );
    return;
  }

  const doc = await createDocument({
    filename,
    fileSizeBytes: file.size,
  });

  // Run extraction, chunking, embedding, and DB persistence asynchronously.
  void ingestPdfDocument({
    documentId: doc.id,
    filename: doc.filename,
    buffer: file.buffer,
  }).catch(async (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[ingest] Document ${doc.id} (${doc.filename}) failed:`, err);
    try {
      await markDocumentFailed(doc.id, message);
    } catch (markErr) {
      // Ignore secondary DB errors (e.g., if the document was deleted mid-ingestion).
      console.error(`[ingest] Failed to mark document ${doc.id} as failed:`, markErr);
    }
  });

  const payload = UploadDocumentResponseSchema.parse({ document: doc });
  res.status(202).json(payload);
});

documentsRouter.get("/", async (_req, res) => {
  const documents = await listDocuments();
  const payload = ListDocumentsResponseSchema.parse({ documents });
  res.status(200).json(payload);
});

documentsRouter.delete("/:id", async (req, res) => {
  const parsedId = DocumentIdSchema.safeParse(req.params.id);
  if (!parsedId.success) {
    sendApiError(res, 400, "Invalid document ID (expected UUID)", parsedId.error.flatten());
    return;
  }

  const deleted = await deleteDocument(parsedId.data);
  if (!deleted) {
    sendApiError(res, 404, `Document ${parsedId.data} not found`);
    return;
  }

  res.status(204).send();
});
