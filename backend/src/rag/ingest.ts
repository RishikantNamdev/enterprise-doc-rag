import { pool } from "../db/pool.js";
import { chunkExtractedPages } from "./chunker.js";
import { embedDocuments, toPgVectorLiteral } from "./embeddings.js";
import { extractPdfPages } from "./pdf.js";

export interface IngestInput {
  documentId: string;
  filename: string;
  buffer: Buffer;
}

export interface IngestResult {
  pageCount: number;
  chunkCount: number;
}

const INSERT_BATCH_SIZE = 50;

/**
 * Extracts text from a PDF buffer, chunks pages with metadata headers, embeds chunks
 * locally, and persists chunks + ready status atomically in a single PostgreSQL transaction.
 */
export async function ingestPdfDocument(input: IngestInput): Promise<IngestResult> {
  const extracted = await extractPdfPages(input.buffer);
  const chunks = chunkExtractedPages(input.filename, extracted.pages);

  if (chunks.length === 0) {
    throw new Error("No extractable text found in PDF (the file may be scanned or empty).");
  }

  const embeddings = await embedDocuments(chunks.map((c) => c.content));
  if (embeddings.length !== chunks.length) {
    throw new Error(
      `Embedding count mismatch: expected ${chunks.length}, got ${embeddings.length}`
    );
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Clear any prior chunks for idempotent retries on the same documentId.
    await client.query(`DELETE FROM document_chunks WHERE document_id = $1`, [
      input.documentId,
    ]);

    for (let offset = 0; offset < chunks.length; offset += INSERT_BATCH_SIZE) {
      const batch = chunks.slice(offset, offset + INSERT_BATCH_SIZE);
      const placeholders: string[] = [];
      const values: Array<string | number> = [];

      for (let i = 0; i < batch.length; i++) {
        const chunk = batch[i];
        const base = i * 5;
        placeholders.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::vector)`
        );
        values.push(
          input.documentId,
          chunk.pageNumber,
          chunk.chunkIndex,
          chunk.content,
          toPgVectorLiteral(embeddings[offset + i])
        );
      }

      await client.query(
        `INSERT INTO document_chunks (document_id, page_number, chunk_index, content, embedding)
         VALUES ${placeholders.join(", ")}`,
        values
      );
    }

    const updateResult = await client.query<{ id: string }>(
      `UPDATE documents
       SET page_count = $2,
           chunk_count = $3,
           status = 'ready',
           error_message = NULL,
           updated_at = NOW()
       WHERE id = $1
       RETURNING id`,
      [input.documentId, extracted.pageCount, chunks.length]
    );

    if ((updateResult.rowCount ?? 0) === 0) {
      throw new Error(`Document ${input.documentId} not found during ingestion commit.`);
    }

    await client.query("COMMIT");

    return {
      pageCount: extracted.pageCount,
      chunkCount: chunks.length,
    };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Preserve the original failure when rollback also errors.
    }
    throw err;
  } finally {
    client.release();
  }
}
