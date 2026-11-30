import "../backend/src/env.js";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import {
  EMBEDDING_DIMENSIONS,
  embedDocuments,
  embedQuery,
  toPgVectorLiteral,
} from "../backend/src/rag/embeddings.js";

function l2Norm(vec: number[]): number {
  let sumSq = 0;
  for (const v of vec) {
    sumSq += v * v;
  }
  return Math.sqrt(sumSq);
}

function dotProduct(a: number[], b: number[]): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

async function main(): Promise<void> {
  const snippets = [
    {
      label: "relevant (password policy)",
      text: "Passwords must have a minimum length of 8 characters, maximum 14 characters, and expire every 30 days.",
    },
    {
      label: "semiRelated (email policy)",
      text: "All email accounts have a space allocation of 2000 MB and inactive accounts are deactivated after 180 days.",
    },
    {
      label: "unrelated (laptop bag)",
      text: "The cost of a standard OEM laptop bag must not exceed Rs. 1000 without COO approval.",
    },
  ];

  const queryText = "What is the minimum password length and maximum password age?";

  // 1. Cold model load + first batch document embedding latency
  const coldStart = performance.now();
  const docVectors = await embedDocuments(snippets.map((s) => s.text));
  const coldMs = performance.now() - coldStart;

  // 2. Warm single-query latency
  const warmStart = performance.now();
  const queryVector = await embedQuery(queryText);
  const warmMs = performance.now() - warmStart;

  console.log("=== Embedding Smoke Test ===");
  console.log(`Cold load + 3-doc embed latency: ${coldMs.toFixed(1)} ms`);
  console.log(`Warm single-query latency:       ${warmMs.toFixed(1)} ms`);

  // 3. Dimension & L2 norm checks
  assert.equal(docVectors.length, 3, "Expected 3 document vectors");
  const queryNorm = l2Norm(queryVector);
  assert.equal(
    queryVector.length,
    EMBEDDING_DIMENSIONS,
    `Expected query vector length ${EMBEDDING_DIMENSIONS}`
  );
  assert.ok(
    queryNorm >= 0.999 && queryNorm <= 1.001,
    `Query L2 norm out of range [0.999, 1.001]: ${queryNorm}`
  );
  console.log(
    `Query vector: length=${queryVector.length}, L2 norm=${queryNorm.toFixed(6)}`
  );

  for (let i = 0; i < snippets.length; i++) {
    const vec = docVectors[i];
    const norm = l2Norm(vec);
    assert.equal(
      vec.length,
      EMBEDDING_DIMENSIONS,
      `Expected doc[${i}] vector length ${EMBEDDING_DIMENSIONS}`
    );
    assert.ok(
      norm >= 0.999 && norm <= 1.001,
      `doc[${i}] L2 norm out of range [0.999, 1.001]: ${norm}`
    );
    console.log(
      `Doc[${i}] (${snippets[i].label}): length=${vec.length}, L2 norm=${norm.toFixed(6)}`
    );
  }

  // 4. Cosine similarity ordering checks
  const simRelevant = dotProduct(queryVector, docVectors[0]);
  const simSemiRelated = dotProduct(queryVector, docVectors[1]);
  const simUnrelated = dotProduct(queryVector, docVectors[2]);

  console.log(`Cosine similarity (relevant):     ${simRelevant.toFixed(6)}`);
  console.log(`Cosine similarity (semiRelated):  ${simSemiRelated.toFixed(6)}`);
  console.log(`Cosine similarity (unrelated):    ${simUnrelated.toFixed(6)}`);

  assert.ok(
    simRelevant > simSemiRelated,
    `Expected sim(relevant)=${simRelevant} > sim(semiRelated)=${simSemiRelated}`
  );
  assert.ok(
    simRelevant > simUnrelated,
    `Expected sim(relevant)=${simRelevant} > sim(unrelated)=${simUnrelated}`
  );

  // 5. Query-prefix separation check
  const prefixedVec = await embedQuery("password policy");
  const [unprefixedVec] = await embedDocuments(["password policy"]);
  const maxAbsDiff = prefixedVec.reduce(
    (max, v, idx) => Math.max(max, Math.abs(v - unprefixedVec[idx])),
    0
  );
  assert.ok(
    maxAbsDiff > 1e-4,
    `Expected embedQuery and embedDocuments to differ due to BGE query prefix (maxAbsDiff=${maxAbsDiff})`
  );
  console.log(`Query-prefix separation maxAbsDiff: ${maxAbsDiff.toFixed(6)} (PASS)`);

  // 6. pgvector literal formatting check
  const pgLiteral = toPgVectorLiteral(queryVector);
  assert.ok(pgLiteral.startsWith("["), "pgvector literal must start with '['");
  assert.ok(pgLiteral.endsWith("]"), "pgvector literal must end with ']'");
  const innerParts = pgLiteral.slice(1, -1).split(",");
  assert.equal(
    innerParts.length,
    EMBEDDING_DIMENSIONS,
    `Expected ${EMBEDDING_DIMENSIONS} comma-separated numbers in pgvector literal`
  );
  for (let i = 0; i < innerParts.length; i++) {
    const parsed = Number(innerParts[i]);
    assert.ok(
      Number.isFinite(parsed),
      `pgvector literal element ${i} is not finite: ${innerParts[i]}`
    );
  }
  console.log(
    `pgvector literal check: ${innerParts.length} finite floats, prefix=${pgLiteral.slice(0, 40)}... (PASS)`
  );

  // 7. Empty input check
  const emptyDocs = await embedDocuments([]);
  assert.deepEqual(emptyDocs, [], "Expected [] for empty embedDocuments input");

  console.log("All embedding assertions PASSED.");
}

main().catch((err) => {
  console.error("Embedding smoke test FAILED:", err);
  process.exit(1);
});
