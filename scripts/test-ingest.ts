import "../backend/src/env.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  createDocument,
  deleteDocument,
  getDocumentById,
  listDocuments,
  markDocumentFailed,
} from "../backend/src/db/documents.repo.js";
import { pool } from "../backend/src/db/pool.js";
import { EMBEDDING_DIMENSIONS, toPgVectorLiteral } from "../backend/src/rag/embeddings.js";
import { ingestPdfDocument } from "../backend/src/rag/index.js";

const TEST_PDFS = [
  "scripts/sample-pdfs/IT-and-Cyber-Security-Policy.pdf",
  "scripts/sample-pdfs/21_IT_Policy.pdf",
] as const;

async function main(): Promise<void> {
  try {
    // 0. Check DB connectivity
    await pool.query("SELECT 1");

    // 1. Clean up prior test PDF records for idempotent re-runs
    const targetFilenames = TEST_PDFS.map((p) => path.basename(p));
    await pool.query(`DELETE FROM documents WHERE filename = ANY($1::text[])`, [
      targetFilenames,
    ]);

    console.log("=== End-to-End Ingestion Test ===");

    // 2. Ingest both sample PDFs
    for (const relPath of TEST_PDFS) {
      const resolvedPath = path.resolve(relPath);
      const filename = path.basename(resolvedPath);
      const buffer = await readFile(resolvedPath);

      const created = await createDocument({
        filename,
        fileSizeBytes: buffer.byteLength,
      });
      assert.equal(
        created.status,
        "processing",
        `Expected initial status 'processing' for ${filename}`
      );

      const t0 = performance.now();
      const result = await ingestPdfDocument({
        documentId: created.id,
        filename,
        buffer,
      });
      const elapsedMs = performance.now() - t0;

      const fetched = await getDocumentById(created.id);
      assert.ok(fetched, `Expected getDocumentById(${created.id}) to return record`);
      assert.equal(fetched.status, "ready", `Expected status 'ready' for ${filename}`);
      assert.ok(fetched.pageCount > 0, `Expected pageCount > 0 for ${filename}`);
      assert.ok(fetched.chunkCount > 0, `Expected chunkCount > 0 for ${filename}`);
      assert.equal(fetched.pageCount, result.pageCount);
      assert.equal(fetched.chunkCount, result.chunkCount);
      assert.equal(fetched.errorMessage, null);

      console.log(
        `Ingested ${filename}: pages=${fetched.pageCount}, chunks=${fetched.chunkCount}, time=${elapsedMs.toFixed(1)} ms`
      );
    }

    // 3. Verify ON DELETE CASCADE & markDocumentFailed on a temporary dummy document
    const dummy = await createDocument({
      filename: "__cascade_dummy__.pdf",
      fileSizeBytes: 128,
    });
    const failedDummy = await markDocumentFailed(dummy.id, "Simulated failure");
    assert.ok(failedDummy);
    assert.equal(failedDummy.status, "failed");
    assert.equal(failedDummy.errorMessage, "Simulated failure");

    const zeroVector = toPgVectorLiteral(new Array<number>(EMBEDDING_DIMENSIONS).fill(0));
    await pool.query(
      `INSERT INTO document_chunks (document_id, page_number, chunk_index, content, embedding)
       VALUES ($1, 1, 0, 'Dummy cascade verification chunk', $2::vector)`,
      [dummy.id, zeroVector]
    );

    const deleted = await deleteDocument(dummy.id);
    assert.equal(deleted, true, "Expected deleteDocument(dummy.id) to return true");
    assert.equal(
      await deleteDocument(dummy.id),
      false,
      "Expected second deleteDocument(dummy.id) to return false"
    );

    const remainingDummyChunks = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM document_chunks WHERE document_id = $1`,
      [dummy.id]
    );
    assert.equal(
      Number(remainingDummyChunks.rows[0].count),
      0,
      "Expected ON DELETE CASCADE to remove dummy chunks"
    );
    console.log("ON DELETE CASCADE check: PASS (0 orphan chunks remain)");

    // 4. Direct PostgreSQL verification assertions
    const docsInRepo = await listDocuments();
    assert.ok(docsInRepo.length >= 2, "Expected at least 2 documents via listDocuments()");

    const dbDocs = await pool.query<{
      id: string;
      filename: string;
      status: string;
      page_count: number;
      chunk_count: number;
    }>(
      `SELECT id, filename, status, page_count, chunk_count
       FROM documents
       ORDER BY created_at DESC`
    );

    console.log("\n=== PostgreSQL documents table ===");
    for (const row of dbDocs.rows) {
      console.log(
        `- ${row.filename} | status=${row.status} | page_count=${row.page_count} | chunk_count=${row.chunk_count}`
      );
    }

    const countComparison = await pool.query<{
      filename: string;
      doc_chunk_count: number;
      actual_chunk_count: string;
    }>(
      `SELECT d.filename,
              d.chunk_count AS doc_chunk_count,
              COUNT(c.id)::text AS actual_chunk_count
       FROM documents d
       LEFT JOIN document_chunks c ON c.document_id = d.id
       GROUP BY d.id, d.filename, d.chunk_count`
    );

    for (const row of countComparison.rows) {
      assert.equal(
        Number(row.actual_chunk_count),
        row.doc_chunk_count,
        `Chunk count mismatch for ${row.filename}: documents.chunk_count=${row.doc_chunk_count}, actual=${row.actual_chunk_count}`
      );
    }
    console.log("Per-document chunk count match: PASS");

    const ftsNullCheck = await pool.query<{ null_count: string }>(
      `SELECT COUNT(*)::text AS null_count FROM document_chunks WHERE fts_vector IS NULL`
    );
    const nullFtsCount = Number(ftsNullCheck.rows[0].null_count);
    assert.equal(nullFtsCount, 0, `Expected 0 rows with fts_vector IS NULL, got ${nullFtsCount}`);
    console.log(`fts_vector IS NULL count: ${nullFtsCount} (PASS)`);

    const dimsCheck = await pool.query<{ min_dims: number; max_dims: number }>(
      `SELECT MIN(vector_dims(embedding)) AS min_dims,
              MAX(vector_dims(embedding)) AS max_dims
       FROM document_chunks`
    );
    const { min_dims: minDims, max_dims: maxDims } = dimsCheck.rows[0];
    assert.equal(minDims, EMBEDDING_DIMENSIONS, `Expected MIN(vector_dims)=384, got ${minDims}`);
    assert.equal(maxDims, EMBEDDING_DIMENSIONS, `Expected MAX(vector_dims)=384, got ${maxDims}`);
    console.log(`Embedding vector_dims: min=${minDims}, max=${maxDims} (PASS)`);

    console.log("\nAll end-to-end ingestion assertions PASSED.");
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("End-to-end ingestion test FAILED:", err);
  process.exit(1);
});
