import "../backend/src/env.js";
import assert from "node:assert/strict";
import { listDocuments } from "../backend/src/db/documents.repo.js";
import { pool } from "../backend/src/db/pool.js";
import {
  retrieveChunks,
  retrieveChunksWithDebug,
  type RetrievedChunk,
} from "../backend/src/rag/retriever.js";

const BENCHMARK_QUERIES = [
  "What is Format No. SMIL/IT/F0003 used for?",
  "How long can a laptop be used before replacement and what happens if it gets stolen?",
  "What is the internet leased line bandwidth at KTHM College and who manages firewall security?",
];

function formatSnippet(content: string, maxLen = 85): string {
  const withoutHeader = content.replace(/^Document: [^\n]+\n/, "");
  const singleLine = withoutHeader.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) {
    return singleLine;
  }
  return `${singleLine.slice(0, maxLen - 3)}...`;
}

function shortDocName(name: string, maxLen = 28): string {
  if (name.length <= maxLen) return name;
  return `${name.slice(0, maxLen - 3)}...`;
}

function printVectorTable(candidates: RetrievedChunk[]): void {
  console.log("\n[Vector Top-5]");
  if (candidates.length === 0) {
    console.log("  (no results)");
    return;
  }
  console.log("  rank | doc                          | page | sim      | snippet");
  for (const c of candidates.slice(0, 5)) {
    const rank = String(c.vectorRank ?? "-").padEnd(4);
    const doc = shortDocName(c.documentName).padEnd(28);
    const page = String(c.pageNumber).padEnd(4);
    const sim = (c.vectorSimilarity !== null ? c.vectorSimilarity.toFixed(4) : "-").padEnd(8);
    console.log(`  ${rank} | ${doc} | ${page} | ${sim} | ${formatSnippet(c.content)}`);
  }
}

function printFtsTable(candidates: RetrievedChunk[]): void {
  console.log("\n[FTS Top-5]");
  if (candidates.length === 0) {
    console.log("  (no results)");
    return;
  }
  console.log("  rank | doc                          | page | ftsScore | snippet");
  for (const c of candidates.slice(0, 5)) {
    const rank = String(c.ftsRank ?? "-").padEnd(4);
    const doc = shortDocName(c.documentName).padEnd(28);
    const page = String(c.pageNumber).padEnd(4);
    const fts = (c.ftsScore !== null ? c.ftsScore.toFixed(4) : "-").padEnd(8);
    console.log(`  ${rank} | ${doc} | ${page} | ${fts} | ${formatSnippet(c.content)}`);
  }
}

function printHybridTable(results: RetrievedChunk[]): void {
  console.log("\n[Hybrid RRF Top-5]");
  if (results.length === 0) {
    console.log("  (no results)");
    return;
  }
  console.log(
    "  rank | doc                          | page | vecRank | ftsRank | rrfScore | snippet"
  );
  results.slice(0, 5).forEach((c, idx) => {
    const rank = String(idx + 1).padEnd(4);
    const doc = shortDocName(c.documentName).padEnd(28);
    const page = String(c.pageNumber).padEnd(4);
    const vecRank = String(c.vectorRank ?? "-").padEnd(7);
    const ftsRank = String(c.ftsRank ?? "-").padEnd(7);
    const rrf = c.rrfScore.toFixed(5).padEnd(8);
    console.log(
      `  ${rank} | ${doc} | ${page} | ${vecRank} | ${ftsRank} | ${rrf} | ${formatSnippet(c.content)}`
    );
  });
}

async function main(): Promise<void> {
  try {
    const docs = await listDocuments();
    const readyDocs = docs.filter((d) => d.status === "ready");
    if (readyDocs.length === 0) {
      throw new Error(
        "No ready documents found in PostgreSQL. Run `npx tsx scripts/test-ingest.ts` first."
      );
    }

    const customQuery = process.argv[2];
    const queries = customQuery ? [customQuery] : BENCHMARK_QUERIES;

    for (let i = 0; i < queries.length; i++) {
      const q = queries[i];
      const debug = await retrieveChunksWithDebug({ question: q, topK: 5 });
      console.log(`\n========================================================================`);
      console.log(`Query ${i + 1}: "${q}"`);
      console.log(`sanitizedFtsQuery: ${debug.sanitizedFtsQuery ?? "null"}`);
      printVectorTable(debug.vectorCandidates);
      printFtsTable(debug.ftsCandidates);
      printHybridTable(debug.results);
    }

    console.log(`\n========================================================================`);
    console.log("=== Guardrail Assertions ===");

    // 1. Exact-identifier Hybrid RRF recall regression check (Query 1 -> Page 8 in Top-5)
    const q1Results = await retrieveChunks({
      question: BENCHMARK_QUERIES[0],
      topK: 5,
    });
    const q1HitIndex = q1Results.findIndex(
      (c) =>
        c.documentName === "IT-and-Cyber-Security-Policy.pdf" &&
        c.pageNumber === 8 &&
        c.content.includes("SMIL/IT/F0003")
    );
    assert.ok(
      q1HitIndex >= 0 && q1HitIndex < 5,
      "Expected IT-and-Cyber-Security-Policy.pdf Page 8 (SMIL/IT/F0003) in Hybrid RRF Top-5 for Query 1"
    );
    console.log(
      `Exact-identifier recall check (Query 1): PASS (IT-and-Cyber-Security-Policy.pdf Page 8 at Hybrid rank #${q1HitIndex + 1})`
    );

    // 2. documentIds filter check
    const targetDoc = readyDocs.find(
      (d) => d.filename === "IT-and-Cyber-Security-Policy.pdf"
    );
    assert.ok(
      targetDoc,
      "Expected ready document 'IT-and-Cyber-Security-Policy.pdf' for documentIds filter check"
    );

    const filteredChunks = await retrieveChunks({
      question: BENCHMARK_QUERIES[2],
      topK: 5,
      documentIds: [targetDoc.id],
    });
    assert.ok(filteredChunks.length > 0, "Expected non-empty filteredChunks");
    for (const chunk of filteredChunks) {
      assert.equal(
        chunk.documentId,
        targetDoc.id,
        `Filtered chunk leaked unexpected documentId=${chunk.documentId} (${chunk.documentName})`
      );
    }
    console.log(
      `documentIds filter check: PASS (${filteredChunks.length}/${filteredChunks.length} chunks matched ${targetDoc.filename})`
    );

    // 3. Punctuation / hostile input safety check
    const hostile1 = await retrieveChunksWithDebug({
      question: "C++ / 24x7 (email) & !!! ???",
      topK: 5,
    });
    assert.equal(hostile1.sanitizedFtsQuery, "24x7 | email");

    const hostile2 = await retrieveChunksWithDebug({
      question: "???",
      topK: 5,
    });
    assert.equal(hostile2.sanitizedFtsQuery, null);
    assert.equal(hostile2.ftsCandidates.length, 0);

    console.log(
      `Hostile input safety check: PASS (sanitized1="${hostile1.sanitizedFtsQuery}", sanitized2=${hostile2.sanitizedFtsQuery})`
    );
    console.log("\nAll retrieval debugger assertions PASSED.");
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Retrieval debugger FAILED:", err);
  process.exit(1);
});
