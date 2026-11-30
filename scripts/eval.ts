import "../backend/src/env.js";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { listDocuments } from "../backend/src/db/documents.repo.js";
import { pool } from "../backend/src/db/pool.js";
import { warmupEmbeddings } from "../backend/src/rag/embeddings.js";
import {
  retrieveChunks,
  type RetrievalMode,
  type RetrievedChunk,
} from "../backend/src/rag/retriever.js";

const EvalCategorySchema = z.enum([
  "exact_code",
  "numeric_fact",
  "semantic_paraphrase",
]);
type EvalCategory = z.infer<typeof EvalCategorySchema>;

const EvalCaseSchema = z.object({
  id: z.string(),
  category: EvalCategorySchema,
  question: z.string().min(1),
  expectedDocument: z.string().min(1),
  expectedPages: z.array(z.number().int().positive()).min(1),
  notes: z.string(),
});
const EvalSetSchema = z.array(EvalCaseSchema).min(1);

type EvalCase = z.infer<typeof EvalCaseSchema>;

interface ModeQuestionOutcome {
  id: string;
  category: EvalCategory;
  question: string;
  expectedDocument: string;
  expectedPages: number[];
  firstHitRank: number | null;
  hitAt1: boolean;
  hitAt3: boolean;
  hitAt5: boolean;
  reciprocalRank: number;
  latencyMs: number;
  topRetrieved: Array<{
    rank: number;
    documentName: string;
    pageNumber: number;
    rrfScore: number;
    vectorSimilarity: number | null;
    ftsScore: number | null;
  }>;
}

interface AggregateMetrics {
  count: number;
  hitAt1Pct: number;
  hitAt3Pct: number;
  hitAt5Pct: number;
  mrrAt5: number;
  avgLatencyMs: number;
}

const MODES: RetrievalMode[] = ["vector", "fts", "hybrid"];
const CATEGORIES: EvalCategory[] = [
  "exact_code",
  "numeric_fact",
  "semantic_paraphrase",
];
const EVAL_SET_PATH = path.resolve("scripts/eval-set.json");
const EVAL_RESULTS_PATH = path.resolve("scripts/eval-results.json");

function isHit(chunk: RetrievedChunk, item: EvalCase): boolean {
  return (
    chunk.documentName === item.expectedDocument &&
    item.expectedPages.includes(chunk.pageNumber)
  );
}

function computeAggregate(outcomes: ModeQuestionOutcome[]): AggregateMetrics {
  const count = outcomes.length;
  if (count === 0) {
    return {
      count: 0,
      hitAt1Pct: 0,
      hitAt3Pct: 0,
      hitAt5Pct: 0,
      mrrAt5: 0,
      avgLatencyMs: 0,
    };
  }

  const round1 = (n: number) => Math.round(n * 10) / 10;
  const round3 = (n: number) => Math.round(n * 1000) / 1000;

  const hit1 = outcomes.filter((o) => o.hitAt1).length;
  const hit3 = outcomes.filter((o) => o.hitAt3).length;
  const hit5 = outcomes.filter((o) => o.hitAt5).length;
  const mrr = outcomes.reduce((sum, o) => sum + o.reciprocalRank, 0) / count;
  const avgLat = outcomes.reduce((sum, o) => sum + o.latencyMs, 0) / count;

  return {
    count,
    hitAt1Pct: round1((hit1 / count) * 100),
    hitAt3Pct: round1((hit3 / count) * 100),
    hitAt5Pct: round1((hit5 / count) * 100),
    mrrAt5: round3(mrr),
    avgLatencyMs: round1(avgLat),
  };
}

function formatModeLabel(mode: RetrievalMode): string {
  if (mode === "vector") return "Vector-Only";
  if (mode === "fts") return "FTS-Only";
  return "Hybrid RRF";
}

async function main(): Promise<void> {
  try {
    const rawJson = await readFile(EVAL_SET_PATH, "utf8");
    const evalCases = EvalSetSchema.parse(JSON.parse(rawJson));

    // Verify all expected documents are present and 'ready' in PostgreSQL.
    const docs = await listDocuments();
    const readyDocsByName = new Map(
      docs.filter((d) => d.status === "ready").map((d) => [d.filename, d])
    );

    const requiredDocNames = Array.from(
      new Set(evalCases.map((c) => c.expectedDocument))
    );
    const missingDocs = requiredDocNames.filter((name) => !readyDocsByName.has(name));
    if (missingDocs.length > 0) {
      throw new Error(
        `Missing required ready documents in PostgreSQL: ${missingDocs.join(", ")}. Ingest all 3 sample PDFs before running eval.`
      );
    }

    const corpusStats = requiredDocNames.map((name) => {
      const d = readyDocsByName.get(name)!;
      return {
        id: d.id,
        filename: d.filename,
        pageCount: d.pageCount,
        chunkCount: d.chunkCount,
      };
    });

    // Warm up local BGE embedding pipeline before timing retrieval queries.
    const warmStart = performance.now();
    await warmupEmbeddings();
    const warmupMs = Math.round((performance.now() - warmStart) * 10) / 10;

    const outcomesByMode: Record<RetrievalMode, ModeQuestionOutcome[]> = {
      vector: [],
      fts: [],
      hybrid: [],
    };

    for (const mode of MODES) {
      for (const item of evalCases) {
        const start = performance.now();
        const retrieved = await retrieveChunks({
          question: item.question,
          topK: 5,
          mode,
        });
        const latencyMs = Math.round((performance.now() - start) * 10) / 10;

        const hitIdx = retrieved.findIndex((chunk) => isHit(chunk, item));
        const firstHitRank = hitIdx >= 0 ? hitIdx + 1 : null;

        outcomesByMode[mode].push({
          id: item.id,
          category: item.category,
          question: item.question,
          expectedDocument: item.expectedDocument,
          expectedPages: item.expectedPages,
          firstHitRank,
          hitAt1: firstHitRank !== null && firstHitRank <= 1,
          hitAt3: firstHitRank !== null && firstHitRank <= 3,
          hitAt5: firstHitRank !== null && firstHitRank <= 5,
          reciprocalRank: firstHitRank !== null ? 1 / firstHitRank : 0,
          latencyMs,
          topRetrieved: retrieved.map((c, idx) => ({
            rank: idx + 1,
            documentName: c.documentName,
            pageNumber: c.pageNumber,
            rrfScore: Math.round(c.rrfScore * 100000) / 100000,
            vectorSimilarity:
              c.vectorSimilarity !== null
                ? Math.round(c.vectorSimilarity * 10000) / 10000
                : null,
            ftsScore:
              c.ftsScore !== null ? Math.round(c.ftsScore * 10000) / 10000 : null,
          })),
        });
      }
    }

    const overallMetrics: Record<RetrievalMode, AggregateMetrics> = {
      vector: computeAggregate(outcomesByMode.vector),
      fts: computeAggregate(outcomesByMode.fts),
      hybrid: computeAggregate(outcomesByMode.hybrid),
    };

    const categoryMetrics: Record<
      EvalCategory,
      Record<RetrievalMode, AggregateMetrics>
    > = {
      exact_code: {
        vector: computeAggregate(
          outcomesByMode.vector.filter((o) => o.category === "exact_code")
        ),
        fts: computeAggregate(
          outcomesByMode.fts.filter((o) => o.category === "exact_code")
        ),
        hybrid: computeAggregate(
          outcomesByMode.hybrid.filter((o) => o.category === "exact_code")
        ),
      },
      numeric_fact: {
        vector: computeAggregate(
          outcomesByMode.vector.filter((o) => o.category === "numeric_fact")
        ),
        fts: computeAggregate(
          outcomesByMode.fts.filter((o) => o.category === "numeric_fact")
        ),
        hybrid: computeAggregate(
          outcomesByMode.hybrid.filter((o) => o.category === "numeric_fact")
        ),
      },
      semantic_paraphrase: {
        vector: computeAggregate(
          outcomesByMode.vector.filter((o) => o.category === "semantic_paraphrase")
        ),
        fts: computeAggregate(
          outcomesByMode.fts.filter((o) => o.category === "semantic_paraphrase")
        ),
        hybrid: computeAggregate(
          outcomesByMode.hybrid.filter((o) => o.category === "semantic_paraphrase")
        ),
      },
    };

    const hybridMisses = outcomesByMode.hybrid.filter((o) => !o.hitAt5);

    const resultsPayload = {
      generatedAt: new Date().toISOString(),
      questionCount: evalCases.length,
      warmupMs,
      corpus: corpusStats,
      overall: overallMetrics,
      byCategory: categoryMetrics,
      hybridMisses,
      outcomesByMode,
    };

    await writeFile(
      EVAL_RESULTS_PATH,
      JSON.stringify(resultsPayload, null, 2),
      "utf8"
    );

    console.log(`Corpus: ${corpusStats.length} documents, ${corpusStats.reduce((s, d) => s + d.chunkCount, 0)} chunks (embedding warmup: ${warmupMs} ms)\n`);

    console.log("### Overall Retrieval Benchmark (n = " + evalCases.length + ")\n");
    console.log("| Mode | Hit@1 | Hit@3 | Hit@5 | MRR@5 | Avg Latency (ms) |");
    console.log("| :--- | :---: | :---: | :---: | :---: | :---: |");
    for (const mode of MODES) {
      const m = overallMetrics[mode];
      console.log(
        `| ${formatModeLabel(mode)} | ${m.hitAt1Pct.toFixed(1)}% | ${m.hitAt3Pct.toFixed(1)}% | ${m.hitAt5Pct.toFixed(1)}% | ${m.mrrAt5.toFixed(3)} | ${m.avgLatencyMs.toFixed(1)} |`
      );
    }

    console.log("\n### Category Breakdown (Hit@5 / MRR@5)\n");
    console.log("| Category (n=8) | Vector Hit@5 | Vector MRR@5 | FTS Hit@5 | FTS MRR@5 | Hybrid Hit@5 | Hybrid MRR@5 |");
    console.log("| :--- | :---: | :---: | :---: | :---: | :---: | :---: |");
    for (const cat of CATEGORIES) {
      const v = categoryMetrics[cat].vector;
      const f = categoryMetrics[cat].fts;
      const h = categoryMetrics[cat].hybrid;
      console.log(
        `| ${cat} | ${v.hitAt5Pct.toFixed(1)}% | ${v.mrrAt5.toFixed(3)} | ${f.hitAt5Pct.toFixed(1)}% | ${f.mrrAt5.toFixed(3)} | ${h.hitAt5Pct.toFixed(1)}% | ${h.mrrAt5.toFixed(3)} |`
      );
    }

    console.log(`\n### Hybrid RRF Misses (Hit@5 = false): ${hybridMisses.length}\n`);
    if (hybridMisses.length === 0) {
      console.log("None — 100% Hit@5 in Hybrid RRF mode.");
    } else {
      for (const miss of hybridMisses) {
        const vecMatch = outcomesByMode.vector.find((o) => o.id === miss.id);
        const ftsMatch = outcomesByMode.fts.find((o) => o.id === miss.id);
        const topGot = miss.topRetrieved
          .map((t) => `${t.documentName} p.${t.pageNumber}`)
          .join(", ");
        console.log(
          `- [${miss.id}] (${miss.category}) "${miss.question}" | expected: ${miss.expectedDocument} p.${miss.expectedPages.join(",")} | vectorRank=${vecMatch?.firstHitRank ?? "miss"}, ftsRank=${ftsMatch?.firstHitRank ?? "miss"} | hybridTop5=[${topGot}]`
        );
      }
    }

    console.log(`\nResults written to ${EVAL_RESULTS_PATH}`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Evaluation benchmark FAILED:", err);
  process.exit(1);
});
