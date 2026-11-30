import "../backend/src/env.js";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  createDocument,
  listDocuments,
  markDocumentFailed,
} from "../backend/src/db/documents.repo.js";
import { pool } from "../backend/src/db/pool.js";
import { ingestPdfDocument } from "../backend/src/rag/index.js";

const SAMPLE_PDFS_DIR = path.resolve("scripts/sample-pdfs");

async function main(): Promise<void> {
  const force = process.argv.includes("--force");

  try {
    await pool.query("SELECT 1");

    const entries = await readdir(SAMPLE_PDFS_DIR, { withFileTypes: true });
    const pdfFiles = entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".pdf"))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    if (pdfFiles.length === 0) {
      throw new Error(`No .pdf files found in ${SAMPLE_PDFS_DIR}`);
    }

    const existingDocs = await listDocuments();
    const readyFilenames = new Set(
      existingDocs.filter((d) => d.status === "ready").map((d) => d.filename)
    );

    console.log(
      `=== Corpus Seeder (${pdfFiles.length} PDFs, force=${force}) ===`
    );

    for (const filename of pdfFiles) {
      if (!force && readyFilenames.has(filename)) {
        const existing = existingDocs.find(
          (d) => d.filename === filename && d.status === "ready"
        );
        console.log(
          `[SKIP] ${filename} already ready (pages=${existing?.pageCount ?? "?"}, chunks=${existing?.chunkCount ?? "?"})`
        );
        continue;
      }

      // Remove any prior record(s) for this filename before re-ingesting.
      await pool.query(`DELETE FROM documents WHERE filename = $1`, [filename]);

      const filePath = path.join(SAMPLE_PDFS_DIR, filename);
      const buffer = await readFile(filePath);
      const created = await createDocument({
        filename,
        fileSizeBytes: buffer.byteLength,
      });

      const t0 = performance.now();
      try {
        const result = await ingestPdfDocument({
          documentId: created.id,
          filename,
          buffer,
        });
        const elapsedMs = performance.now() - t0;
        console.log(
          `[SEED] ${filename}: pageCount=${result.pageCount}, chunkCount=${result.chunkCount}, time=${elapsedMs.toFixed(1)} ms`
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await markDocumentFailed(created.id, message).catch(() => {});
        throw err;
      }
    }

    const totalsRes = await pool.query<{
      ready_docs: number;
      total_chunks: number;
    }>(
      `SELECT
         (SELECT COUNT(*)::int FROM documents WHERE status = 'ready') AS ready_docs,
         (SELECT COUNT(*)::int FROM document_chunks) AS total_chunks`
    );
    const { ready_docs: readyDocs, total_chunks: totalChunks } = totalsRes.rows[0];
    console.log(
      `\nCorpus totals: ${readyDocs} ready documents, ${totalChunks} total chunks.`
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Corpus seeding FAILED:", err);
  process.exit(1);
});
