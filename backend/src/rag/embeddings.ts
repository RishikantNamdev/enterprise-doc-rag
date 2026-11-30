import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  env,
  pipeline,
  type FeatureExtractionPipeline,
  type Tensor,
} from "@huggingface/transformers";

export const EMBEDDING_DIMENSIONS = 384;
export const BGE_QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";

const DEFAULT_EMBEDDING_MODEL = "Xenova/bge-small-en-v1.5";
const CACHE_DIR = fileURLToPath(new URL("../../../.cache/huggingface", import.meta.url));

let extractorPromise: Promise<FeatureExtractionPipeline> | null = null;
let cachedModelId: string | null = null;

function getEmbeddingModelId(): string {
  const configured = process.env.EMBEDDING_MODEL?.trim();
  return configured && configured.length > 0 ? configured : DEFAULT_EMBEDDING_MODEL;
}

function configureCacheDir(): void {
  mkdirSync(CACHE_DIR, { recursive: true });
  env.useFSCache = true;
  env.cacheDir = CACHE_DIR;
}

/**
 * Lazily loads the Hugging Face feature-extraction pipeline once and caches
 * the in-flight promise so concurrent callers share a single initialization.
 */
function getExtractor(): Promise<FeatureExtractionPipeline> {
  const modelId = getEmbeddingModelId();

  if (extractorPromise && cachedModelId === modelId) {
    return extractorPromise;
  }

  configureCacheDir();
  cachedModelId = modelId;

  const loading = pipeline("feature-extraction", modelId).catch((err) => {
    if (extractorPromise === loading) {
      extractorPromise = null;
      cachedModelId = null;
    }
    throw err;
  });

  extractorPromise = loading;
  return loading;
}

function validateEmbedding(vector: unknown, label = "embedding"): number[] {
  if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
    const actualLen = Array.isArray(vector) ? vector.length : typeof vector;
    throw new Error(
      `Invalid ${label}: expected ${EMBEDDING_DIMENSIONS} dimensions, got ${actualLen}`
    );
  }

  for (let i = 0; i < vector.length; i++) {
    const value = vector[i];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`Invalid ${label}: non-finite value at index ${i}`);
    }
  }

  return vector as number[];
}

function tensorToBatchVectors(tensor: Tensor, expectedBatchSize: number): number[][] {
  try {
    const raw = tensor.tolist();
    if (!Array.isArray(raw)) {
      throw new Error("Unexpected embedding tensor output: expected array");
    }

    const rows: unknown[] =
      expectedBatchSize === 1 && typeof raw[0] === "number" ? [raw] : raw;

    if (rows.length !== expectedBatchSize) {
      throw new Error(
        `Embedding batch size mismatch: expected ${expectedBatchSize}, got ${rows.length}`
      );
    }

    return rows.map((row, idx) => validateEmbedding(row, `document[${idx}]`));
  } finally {
    tensor.dispose();
  }
}

/**
 * Pre-loads the local embedding model into memory.
 */
export async function warmupEmbeddings(): Promise<void> {
  await getExtractor();
}

/**
 * Embeds document chunks in batches using CLS pooling and L2 normalization.
 * Never prepends the BGE query instruction prefix.
 */
export async function embedDocuments(texts: string[], batchSize = 16): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }

  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error(`Invalid batchSize: ${batchSize}. Must be a positive integer.`);
  }

  const extractor = await getExtractor();
  const results: number[][] = [];

  for (let offset = 0; offset < texts.length; offset += batchSize) {
    const batch = texts.slice(offset, offset + batchSize);
    const output = await extractor(batch, { pooling: "cls", normalize: true });
    const vectors = tensorToBatchVectors(output, batch.length);
    results.push(...vectors);
  }

  return results;
}

/**
 * Embeds a search query with the BGE retrieval prefix, CLS pooling, and L2 normalization.
 */
export async function embedQuery(query: string): Promise<number[]> {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    throw new Error("Cannot embed an empty query");
  }

  const extractor = await getExtractor();
  const prefixedQuery = `${BGE_QUERY_PREFIX}${trimmed}`;
  const output = await extractor([prefixedQuery], { pooling: "cls", normalize: true });
  const [vector] = tensorToBatchVectors(output, 1);
  return validateEmbedding(vector, "query");
}

/**
 * Formats a validated 384-dimensional embedding into a pgvector SQL literal (`[v1,v2,...]`).
 */
export function toPgVectorLiteral(embedding: number[]): string {
  const valid = validateEmbedding(embedding, "pgvector");
  return `[${valid.join(",")}]`;
}
