import type { ExtractedPage } from "./pdf.js";

export interface DocumentChunkDraft {
  pageNumber: number;
  chunkIndex: number;
  content: string;
}

export interface ChunkOptions {
  maxChars?: number;
  overlapChars?: number;
}

interface TextSegment {
  text: string;
  sepBefore: string;
}

const DEFAULT_MAX_CHARS = 1100;
const DEFAULT_OVERLAP_CHARS = 180;
const MIN_BODY_CHARS = 40;
const SEPARATORS = ["\n\n", "\n", ". ", " "] as const;

/**
 * Recursively splits text into segments <= `maxLen` while preserving the separator
 * that originally preceded each segment.
 */
function splitRecursively(
  text: string,
  maxLen: number,
  sepIndex: number,
  inheritedSepBefore: string
): TextSegment[] {
  const trimmed = text.trim();
  if (!trimmed) {
    return [];
  }

  if (trimmed.length <= maxLen) {
    return [{ text: trimmed, sepBefore: inheritedSepBefore }];
  }

  // Find the coarsest separator present in `trimmed` starting from `sepIndex`.
  let activeSepIdx = -1;
  for (let i = sepIndex; i < SEPARATORS.length; i++) {
    if (trimmed.includes(SEPARATORS[i])) {
      activeSepIdx = i;
      break;
    }
  }

  // Last resort: hard-split a single unbreakable token that exceeds `maxLen`.
  if (activeSepIdx === -1) {
    const hardSlices: TextSegment[] = [];
    for (let offset = 0; offset < trimmed.length; offset += maxLen) {
      hardSlices.push({
        text: trimmed.slice(offset, offset + maxLen),
        sepBefore: offset === 0 ? inheritedSepBefore : "",
      });
    }
    return hardSlices;
  }

  const sep = SEPARATORS[activeSepIdx];
  const rawParts = trimmed.split(sep);
  const joinSep = sep === ". " ? " " : sep;
  const segments: TextSegment[] = [];

  for (let i = 0; i < rawParts.length; i++) {
    const rawPart = rawParts[i];
    const partWithPunct = sep === ". " && i < rawParts.length - 1 ? `${rawPart}.` : rawPart;
    const partSepBefore = segments.length === 0 ? inheritedSepBefore : joinSep;

    if (!partWithPunct.trim()) {
      continue;
    }

    if (partWithPunct.trim().length <= maxLen) {
      segments.push({ text: partWithPunct.trim(), sepBefore: partSepBefore });
    } else {
      const subSegments = splitRecursively(
        partWithPunct,
        maxLen,
        activeSepIdx + 1,
        partSepBefore
      );
      segments.push(...subSegments);
    }
  }

  return segments;
}

/**
 * Extracts a trailing overlap slice of up to `overlapChars` from `text`,
 * snapped forward to a clean word boundary.
 */
function extractWordBoundedOverlap(text: string, overlapChars: number): string {
  if (overlapChars <= 0 || text.length === 0) {
    return "";
  }

  if (text.length <= overlapChars) {
    return text.trim();
  }

  const startIdx = text.length - overlapChars;
  const slice = text.slice(startIdx);

  // If the slice already starts right after whitespace, it is on a word boundary.
  if (/\s/.test(text[startIdx - 1])) {
    return slice.trimStart();
  }

  // Otherwise advance past the partial leading word to the next whitespace boundary.
  const boundaryMatch = /\s+/.exec(slice);
  if (!boundaryMatch) {
    return "";
  }

  return slice.slice(boundaryMatch.index + boundaryMatch[0].length).trimStart();
}

/**
 * Splits a single page's text into body chunks respecting `bodyBudget` and `overlapChars`.
 */
function chunkPageBody(pageText: string, bodyBudget: number, overlapChars: number): string[] {
  const normalized = pageText.trim();
  if (normalized.length < MIN_BODY_CHARS) {
    return [];
  }

  if (normalized.length <= bodyBudget) {
    return [normalized];
  }

  // Reserve room for overlap + separator so every chunk is guaranteed <= bodyBudget.
  const maxSegmentLen = Math.max(80, bodyBudget - overlapChars - 2);
  const segments = splitRecursively(normalized, maxSegmentLen, 0, "");

  if (segments.length === 0) {
    return [];
  }

  const bodies: string[] = [];
  let segCursor = 0;
  let pendingOverlap = "";

  while (segCursor < segments.length) {
    let current = pendingOverlap;

    while (segCursor < segments.length) {
      const seg = segments[segCursor];
      const joiner = current.length === 0 ? "" : seg.sepBefore || " ";
      const candidateLen = current.length + joiner.length + seg.text.length;

      if (candidateLen <= bodyBudget) {
        current = current.length === 0 ? seg.text : `${current}${joiner}${seg.text}`;
        segCursor++;
      } else if (current.length === 0) {
        // Fallback safety if a segment still exceeded budget; force progress.
        current = seg.text.slice(0, bodyBudget);
        segCursor++;
        break;
      } else {
        break;
      }
    }

    const trimmedCurrent = current.trim();
    if (trimmedCurrent.length > 0) {
      bodies.push(trimmedCurrent);
    }

    if (segCursor < segments.length) {
      pendingOverlap = extractWordBoundedOverlap(trimmedCurrent, overlapChars);
    }
  }

  return bodies;
}

/**
 * Chunks extracted PDF pages recursively with overlap and prepends a metadata header
 * (`Document: <filename> | Page: <pageNumber>\n`) accounted for inside `maxChars`.
 */
export function chunkExtractedPages(
  filename: string,
  pages: ExtractedPage[],
  options?: ChunkOptions
): DocumentChunkDraft[] {
  const maxChars = options?.maxChars ?? DEFAULT_MAX_CHARS;
  const requestedOverlap = options?.overlapChars ?? DEFAULT_OVERLAP_CHARS;

  const chunks: DocumentChunkDraft[] = [];
  let chunkIndex = 0;

  for (const page of pages) {
    const header = `Document: ${filename} | Page: ${page.pageNumber}\n`;
    const bodyBudget = maxChars - header.length;

    if (bodyBudget < MIN_BODY_CHARS) {
      throw new Error(
        `maxChars (${maxChars}) is too small for metadata header length (${header.length})`
      );
    }

    const effectiveOverlap = Math.max(
      0,
      Math.min(requestedOverlap, Math.floor(bodyBudget * 0.4))
    );

    const bodies = chunkPageBody(page.text, bodyBudget, effectiveOverlap);

    for (const body of bodies) {
      if (body.length < MIN_BODY_CHARS) {
        continue;
      }

      chunks.push({
        pageNumber: page.pageNumber,
        chunkIndex,
        content: `${header}${body}`,
      });
      chunkIndex++;
    }
  }

  return chunks;
}
