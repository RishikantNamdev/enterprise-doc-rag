import "../backend/src/env.js";
import assert from "node:assert/strict";
import { ChatResponseSchema, type ChatResponse } from "@rag/shared";
import { listDocuments } from "../backend/src/db/documents.repo.js";
import { pool } from "../backend/src/db/pool.js";
import { queryDocuments } from "../backend/src/rag/index.js";

interface TestCase {
  name: string;
  question: string;
  expectAbstained: boolean;
  expectedCitation?: {
    documentName: string;
    pageNumber: number;
  };
}

const TEST_CASES: TestCase[] = [
  {
    name: "Case 1: Exact Policy Code",
    question: "What is Format No. SMIL/IT/F0003 used for?",
    expectAbstained: false,
    expectedCitation: {
      documentName: "IT-and-Cyber-Security-Policy.pdf",
      pageNumber: 8,
    },
  },
  {
    name: "Case 2: Specific Numeric Policy",
    question:
      "What is the minimum and maximum password length and maximum password age for servers at SMIL?",
    expectAbstained: false,
    expectedCitation: {
      documentName: "IT-and-Cyber-Security-Policy.pdf",
      pageNumber: 12,
    },
  },
  {
    name: "Case 3: Cross-Document Question",
    question:
      "What is the internet leased line bandwidth at KTHM College and who manages firewall security?",
    expectAbstained: false,
    expectedCitation: {
      documentName: "21_IT_Policy.pdf",
      pageNumber: 3,
    },
  },
  {
    name: "Case 4: Out-of-Scope Abstention",
    question:
      "What is the paternity leave policy and how many days of paternity leave are allowed?",
    expectAbstained: true,
  },
];

function verifyInlineMarkers(res: ChatResponse): void {
  const validIndices = new Set(res.citations.map((c) => c.citationIndex));
  const matches = res.answer.matchAll(/\[(\d+)\]/g);
  for (const match of matches) {
    const idx = Number(match[1]);
    assert.ok(
      validIndices.has(idx),
      `Answer contains inline marker [${idx}] which is missing from citations (${Array.from(validIndices).join(", ")})`
    );
  }
  assert.ok(
    !/\[CHUNK_\d+\]/i.test(res.answer),
    `Answer still contains unnormalized [CHUNK_N] marker: ${res.answer}`
  );
}

async function main(): Promise<void> {
  try {
    const docs = await listDocuments();
    const readyDocs = docs.filter((d) => d.status === "ready");
    if (readyDocs.length < 2) {
      throw new Error(
        "Expected at least 2 ready documents in PostgreSQL. Run `npx tsx scripts/test-ingest.ts` first."
      );
    }

    for (const tc of TEST_CASES) {
      console.log(`\n========================================================================`);
      console.log(`${tc.name}`);
      console.log(`Question: ${tc.question}`);

      const res = await queryDocuments({ question: tc.question, topK: 5 });
      const validated = ChatResponseSchema.parse(res);

      console.log(`abstained: ${validated.abstained}`);
      console.log(`latencyMs: ${validated.latencyMs ?? "n/a"}`);
      console.log(`answer:\n${validated.answer}`);
      console.log(`citations (${validated.citations.length}):`);
      for (const c of validated.citations) {
        console.log(`  [${c.citationIndex}] ${c.documentName} (p. ${c.pageNumber}): ${c.excerpt}`);
      }

      verifyInlineMarkers(validated);
      assert.equal(
        validated.abstained,
        tc.expectAbstained,
        `${tc.name}: expected abstained=${tc.expectAbstained}, got ${validated.abstained}`
      );

      if (tc.expectAbstained) {
        assert.equal(
          validated.citations.length,
          0,
          `${tc.name}: expected 0 citations when abstained`
        );
      } else {
        assert.ok(
          validated.citations.length >= 1,
          `${tc.name}: expected >= 1 citations`
        );
        if (tc.expectedCitation) {
          const { documentName, pageNumber } = tc.expectedCitation;
          const matched = validated.citations.some(
            (c) => c.documentName === documentName && c.pageNumber === pageNumber
          );
          assert.ok(
            matched,
            `${tc.name}: expected at least one citation for ${documentName} page ${pageNumber}`
          );
        }
      }
    }

    console.log(`\n========================================================================`);
    console.log("All 4 end-to-end RAG chat assertions PASSED.");
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("End-to-end RAG chat test FAILED:", err);
  process.exit(1);
});
