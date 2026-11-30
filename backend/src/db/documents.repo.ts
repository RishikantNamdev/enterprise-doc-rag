import { DocumentSchema, type DocumentRecord } from "@rag/shared";
import { pool } from "./pool.js";

interface RawDocumentRow {
  id: string;
  filename: string;
  file_size_bytes: number;
  page_count: number;
  chunk_count: number;
  status: string;
  error_message: string | null;
  created_at: Date | string;
}

const DOCUMENT_COLUMNS = `
  id,
  filename,
  file_size_bytes,
  page_count,
  chunk_count,
  status,
  error_message,
  created_at
`;

function mapDocumentRow(row: RawDocumentRow): DocumentRecord {
  const createdAt =
    row.created_at instanceof Date
      ? row.created_at.toISOString()
      : new Date(row.created_at).toISOString();

  return DocumentSchema.parse({
    id: row.id,
    filename: row.filename,
    fileSizeBytes: Number(row.file_size_bytes),
    pageCount: Number(row.page_count),
    chunkCount: Number(row.chunk_count),
    status: row.status,
    errorMessage: row.error_message,
    createdAt,
  });
}

/**
 * Inserts a new document record with initial status `'processing'`.
 */
export async function createDocument(input: {
  filename: string;
  fileSizeBytes: number;
}): Promise<DocumentRecord> {
  const result = await pool.query<RawDocumentRow>(
    `INSERT INTO documents (filename, file_size_bytes, status)
     VALUES ($1, $2, 'processing')
     RETURNING ${DOCUMENT_COLUMNS}`,
    [input.filename, input.fileSizeBytes]
  );

  return mapDocumentRow(result.rows[0]);
}

/**
 * Lists all documents ordered newest-first.
 */
export async function listDocuments(): Promise<DocumentRecord[]> {
  const result = await pool.query<RawDocumentRow>(
    `SELECT ${DOCUMENT_COLUMNS}
     FROM documents
     ORDER BY created_at DESC`
  );

  return result.rows.map(mapDocumentRow);
}

/**
 * Fetches a single document by UUID, returning `null` if not found.
 */
export async function getDocumentById(id: string): Promise<DocumentRecord | null> {
  const result = await pool.query<RawDocumentRow>(
    `SELECT ${DOCUMENT_COLUMNS}
     FROM documents
     WHERE id = $1`,
    [id]
  );

  return result.rows[0] ? mapDocumentRow(result.rows[0]) : null;
}

/**
 * Marks a document as `'ready'` with final page and chunk counts.
 */
export async function markDocumentReady(
  id: string,
  counts: { pageCount: number; chunkCount: number }
): Promise<DocumentRecord | null> {
  const result = await pool.query<RawDocumentRow>(
    `UPDATE documents
     SET page_count = $2,
         chunk_count = $3,
         status = 'ready',
         error_message = NULL,
         updated_at = NOW()
     WHERE id = $1
     RETURNING ${DOCUMENT_COLUMNS}`,
    [id, counts.pageCount, counts.chunkCount]
  );

  return result.rows[0] ? mapDocumentRow(result.rows[0]) : null;
}

/**
 * Marks a document as `'failed'` with a diagnostic error message.
 */
export async function markDocumentFailed(
  id: string,
  errorMessage: string
): Promise<DocumentRecord | null> {
  const result = await pool.query<RawDocumentRow>(
    `UPDATE documents
     SET status = 'failed',
         error_message = $2,
         updated_at = NOW()
     WHERE id = $1
     RETURNING ${DOCUMENT_COLUMNS}`,
    [id, errorMessage]
  );

  return result.rows[0] ? mapDocumentRow(result.rows[0]) : null;
}

/**
 * Deletes a document by UUID (`ON DELETE CASCADE` removes associated chunks).
 * Returns `true` if a row was deleted.
 */
export async function deleteDocument(id: string): Promise<boolean> {
  const result = await pool.query(`DELETE FROM documents WHERE id = $1`, [id]);
  return (result.rowCount ?? 0) > 0;
}
