import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { chunkExtractedPages } from "../backend/src/rag/chunker.js";
import { extractPdfPages } from "../backend/src/rag/pdf.js";

const DEFAULT_PDF_PATH = "scripts/sample-pdfs/IT-and-Cyber-Security-Policy.pdf";
const OUTPUT_JSON_PATH = path.resolve("tmp/chunks-dump.json");

async function main(): Promise<void> {
  const inputArg = process.argv[2] ?? DEFAULT_PDF_PATH;
  const resolvedPdfPath = path.resolve(inputArg);
  const filename = path.basename(resolvedPdfPath);

  const buffer = await readFile(resolvedPdfPath);
  const extracted = await extractPdfPages(buffer);
  const chunks = chunkExtractedPages(filename, extracted.pages);

  await mkdir(path.dirname(OUTPUT_JSON_PATH), { recursive: true });
  await writeFile(
    OUTPUT_JSON_PATH,
    JSON.stringify(
      {
        filename,
        pageCount: extracted.pageCount,
        extractedPageCount: extracted.pages.length,
        skippedPages: extracted.skippedPages,
        chunkCount: chunks.length,
        chunks,
      },
      null,
      2
    ),
    "utf8"
  );

  const lengths = chunks.map((c) => c.content.length);
  const minLen = lengths.length > 0 ? Math.min(...lengths) : 0;
  const maxLen = lengths.length > 0 ? Math.max(...lengths) : 0;
  const avgLen =
    lengths.length > 0
      ? Math.round((lengths.reduce((acc, n) => acc + n, 0) / lengths.length) * 10) / 10
      : 0;

  console.log("=== PDF Chunk Inspection Summary ===");
  console.log(`Filename:             ${filename}`);
  console.log(`Total pageCount:      ${extracted.pageCount}`);
  console.log(`Extracted pages:      ${extracted.pages.length}`);
  console.log(
    `Skipped pages (${extracted.skippedPages.length}):   ${
      extracted.skippedPages.length > 0 ? extracted.skippedPages.join(", ") : "none"
    }`
  );
  console.log(`Total chunkCount:     ${chunks.length}`);
  console.log(`Chunk char lengths:   min=${minLen}, avg=${avgLen}, max=${maxLen}`);
  console.log(`JSON dump written to: ${OUTPUT_JSON_PATH}`);

  if (chunks.length > 0) {
    const firstIdx = 0;
    const midIdx = Math.floor(chunks.length / 2);
    const lateIdx = Math.max(0, Math.floor((chunks.length - 1) * 0.85));
    const sampleIndices = Array.from(new Set([firstIdx, midIdx, lateIdx]));

    console.log("\n=== Sample Chunks ===");
    for (const idx of sampleIndices) {
      const chunk = chunks[idx];
      const label =
        idx === firstIdx ? "FIRST" : idx === midIdx ? "MIDDLE" : "LATE";
      console.log(
        `\n--- [${label}] chunkIndex=${chunk.chunkIndex}, pageNumber=${chunk.pageNumber}, length=${chunk.content.length} ---`
      );
      console.log(chunk.content);
    }
  }
}

main().catch((err) => {
  console.error("Failed to inspect PDF chunks:", err);
  process.exit(1);
});
