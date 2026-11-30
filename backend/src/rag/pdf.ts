import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getDocument, VerbosityLevel } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { TextItem, TextMarkedContent } from "pdfjs-dist/types/src/display/api.js";

export interface ExtractedPage {
  pageNumber: number;
  text: string;
}

export interface ExtractedPdf {
  pageCount: number;
  pages: ExtractedPage[];
  skippedPages: number[];
}

interface ReconstructedLine {
  text: string;
  y: number | null;
  height: number;
  explicitBlankBefore: boolean;
}

interface RawPageLines {
  pageNumber: number;
  lines: ReconstructedLine[];
}

const MIN_ALNUM_CHARS = 30;
const MAX_GARBLE_RATIO = 0.35;
const HEADER_FOOTER_WINDOW = 3;
const MIN_PAGES_FOR_BOILERPLATE = 4;
const BOILERPLATE_PAGE_RATIO = 0.4;

const require = createRequire(import.meta.url);
const pdfjsPkgDir = path.dirname(require.resolve("pdfjs-dist/package.json"));
const standardFontDataUrl = pathToFileURL(path.join(pdfjsPkgDir, "standard_fonts") + path.sep).href;
const cMapUrl = pathToFileURL(path.join(pdfjsPkgDir, "cmaps") + path.sep).href;

function isTextItem(item: TextItem | TextMarkedContent): item is TextItem {
  return "str" in item;
}

/**
 * Reconstructs ordered lines from PDF.js TextItems using Y-coordinates and `hasEOL`.
 */
function reconstructPageLines(items: Array<TextItem | TextMarkedContent>): ReconstructedLine[] {
  const lines: ReconstructedLine[] = [];
  let parts: string[] = [];
  let currentY: number | null = null;
  let currentHeight = 10;
  let prevEndX: number | null = null;
  let pendingBlankGap = false;

  const flushLine = (): void => {
    const rawText = parts.join("");
    const cleaned = cleanLine(rawText);
    parts = [];

    if (!cleaned) {
      if (lines.length > 0) {
        pendingBlankGap = true;
      }
      currentY = null;
      prevEndX = null;
      return;
    }

    lines.push({
      text: cleaned,
      y: currentY,
      height: currentHeight > 0 ? currentHeight : 10,
      explicitBlankBefore: pendingBlankGap,
    });

    pendingBlankGap = false;
    currentY = null;
    prevEndX = null;
  };

  for (const item of items) {
    if (!isTextItem(item)) {
      continue;
    }

    const str = item.str;
    const x = Number(item.transform?.[4] ?? 0);
    const y = Number(item.transform?.[5] ?? 0);
    const itemHeight =
      item.height > 0 ? item.height : Math.abs(Number(item.transform?.[3] ?? 0)) || 10;

    if (str.length === 0) {
      if (item.hasEOL) {
        flushLine();
      }
      continue;
    }

    if (currentY !== null) {
      // Allow slight baseline shift (e.g., superscripts like "1st") without breaking the line.
      const refHeight = Math.max(currentHeight, itemHeight);
      const yTolerance = Math.max(2.5, refHeight * 0.55);
      if (Math.abs(y - currentY) > yTolerance) {
        flushLine();
      }
    }

    if (currentY === null) {
      currentY = y;
      currentHeight = itemHeight;
    } else {
      currentHeight = Math.max(currentHeight, itemHeight);
    }

    if (parts.length > 0) {
      const prevChunk = parts[parts.length - 1];
      const endsWithSpace = /\s$/.test(prevChunk);
      const startsWithSpace = /^\s/.test(str);
      const startsWithTightPunct = /^[.,;:!?)\]}%]/.test(str);
      const gap = prevEndX !== null ? x - prevEndX : 0;

      if (!endsWithSpace && !startsWithSpace && !startsWithTightPunct && gap > Math.max(1.5, itemHeight * 0.15)) {
        parts.push(" ");
      }
    }

    parts.push(str);
    prevEndX = x + (item.width || 0);

    if (item.hasEOL) {
      flushLine();
    }
  }

  flushLine();
  return lines;
}

/**
 * Normalizes horizontal whitespace and strips non-printable control characters on a single line.
 */
function cleanLine(raw: string): string {
  return raw
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u200B-\u200D\uFEFF]/g, "")
    .replace(/[ \t\u00A0]+/g, " ")
    .trim();
}

function normalizeForBoilerplate(line: string): string {
  return line
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function isStandalonePageNumberLine(line: string, isEdgeLine: boolean): boolean {
  const trimmed = line.trim();
  if (/^\d+\s*\|\s*page$/i.test(trimmed)) {
    return true;
  }
  if (/^page\s+\d+(\s*(of|\/)\s*\d+)?$/i.test(trimmed)) {
    return true;
  }
  if (/^\d+\s*(of|\/)\s*\d+$/i.test(trimmed)) {
    return true;
  }
  if (isEdgeLine && /^[-–—]?\s*\d{1,4}\s*[-–—]?$/.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * Identifies normalized lines that repeat at the top or bottom of >= 40% of pages.
 */
function findBoilerplateSets(rawPages: RawPageLines[]): {
  topBoilerplate: Set<string>;
  bottomBoilerplate: Set<string>;
} {
  const nonEmptyPages = rawPages.filter((p) => p.lines.length > 0);
  const topBoilerplate = new Set<string>();
  const bottomBoilerplate = new Set<string>();

  if (nonEmptyPages.length < MIN_PAGES_FOR_BOILERPLATE) {
    return { topBoilerplate, bottomBoilerplate };
  }

  const topCounts = new Map<string, Set<number>>();
  const bottomCounts = new Map<string, Set<number>>();

  for (const page of nonEmptyPages) {
    const topSlice = page.lines.slice(0, HEADER_FOOTER_WINDOW);
    for (const line of topSlice) {
      const norm = normalizeForBoilerplate(line.text);
      if (norm.length < 2) continue;
      let pages = topCounts.get(norm);
      if (!pages) {
        pages = new Set<number>();
        topCounts.set(norm, pages);
      }
      pages.add(page.pageNumber);
    }

    const bottomStart = Math.max(0, page.lines.length - HEADER_FOOTER_WINDOW);
    const bottomSlice = page.lines.slice(bottomStart);
    for (const line of bottomSlice) {
      const norm = normalizeForBoilerplate(line.text);
      if (norm.length < 2) continue;
      let pages = bottomCounts.get(norm);
      if (!pages) {
        pages = new Set<number>();
        bottomCounts.set(norm, pages);
      }
      pages.add(page.pageNumber);
    }
  }

  const threshold = Math.ceil(nonEmptyPages.length * BOILERPLATE_PAGE_RATIO);
  for (const [norm, pages] of topCounts) {
    if (pages.size >= threshold) {
      topBoilerplate.add(norm);
    }
  }
  for (const [norm, pages] of bottomCounts) {
    if (pages.size >= threshold) {
      bottomBoilerplate.add(norm);
    }
  }

  return { topBoilerplate, bottomBoilerplate };
}

function computeTypicalLineStep(lines: ReconstructedLine[]): number | null {
  const positiveDeltas: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    const prevY = lines[i - 1].y;
    const currY = lines[i].y;
    if (prevY === null || currY === null) continue;
    const dy = prevY - currY;
    const refHeight = Math.max(lines[i - 1].height, lines[i].height, 8);
    if (dy > 0 && dy <= refHeight * 3) {
      positiveDeltas.push(dy);
    }
  }
  if (positiveDeltas.length < 3) {
    return null;
  }
  positiveDeltas.sort((a, b) => a - b);
  return positiveDeltas[Math.floor(positiveDeltas.length * 0.4)];
}

function stripBoilerplateAndJoin(
  lines: ReconstructedLine[],
  topBoilerplate: Set<string>,
  bottomBoilerplate: Set<string>
): string {
  if (lines.length === 0) {
    return "";
  }

  const kept: ReconstructedLine[] = [];
  const total = lines.length;

  for (let i = 0; i < total; i++) {
    const line = lines[i];
    const inTopWindow = i < HEADER_FOOTER_WINDOW;
    const inBottomWindow = i >= total - HEADER_FOOTER_WINDOW;
    const isEdgeLine = i < 2 || i >= total - 2;
    const norm = normalizeForBoilerplate(line.text);

    if (isStandalonePageNumberLine(line.text, isEdgeLine)) {
      continue;
    }
    if (inTopWindow && topBoilerplate.has(norm)) {
      continue;
    }
    if (inBottomWindow && bottomBoilerplate.has(norm)) {
      continue;
    }

    kept.push(line);
  }

  if (kept.length === 0) {
    return "";
  }

  const typicalLineStep = computeTypicalLineStep(kept);
  const chunks: string[] = [kept[0].text];

  for (let i = 1; i < kept.length; i++) {
    const prev = kept[i - 1];
    const curr = kept[i];
    let isParagraphBreak = curr.explicitBlankBefore;

    if (!isParagraphBreak && prev.y !== null && curr.y !== null) {
      const dy = prev.y - curr.y;
      const refHeight = Math.max(curr.height, prev.height, 8);
      const paragraphThreshold =
        typicalLineStep !== null
          ? Math.max(typicalLineStep * 1.25, refHeight * 1.55)
          : refHeight * 1.55;

      if (dy > paragraphThreshold || dy < -refHeight * 3) {
        isParagraphBreak = true;
      }
    }

    chunks.push(isParagraphBreak ? "\n\n" : "\n");
    chunks.push(curr.text);
  }

  return chunks
    .join("")
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Checks whether a page is effectively empty/scanned (< 30 alphanumeric chars)
 * or heavily garbled from broken legacy font encodings (> 35% private-use/symbol/control garble).
 */
function shouldSkipPage(text: string): boolean {
  const alnumMatches = text.match(/[a-zA-Z0-9]/g);
  if (!alnumMatches || alnumMatches.length < MIN_ALNUM_CHARS) {
    return true;
  }

  const nonWhitespace = text.replace(/\s+/g, "");
  if (nonWhitespace.length === 0) {
    return true;
  }

  // Count private-use, control, replacement, box-drawing/symbol garble, and unmapped non-standard symbols.
  const commonSafeSymbols = /[$€£₹%+=<>±×÷°©®™§¶•◦▪▫–—]/;
  let garbleCount = 0;

  for (const ch of nonWhitespace) {
    if (
      /[\p{Co}\p{Cc}\p{Cs}\uFFFD\u2500-\u27BF]/u.test(ch) ||
      (/[\p{S}]/u.test(ch) && !commonSafeSymbols.test(ch))
    ) {
      garbleCount++;
    }
  }

  return garbleCount / nonWhitespace.length > MAX_GARBLE_RATIO;
}

/**
 * Extracts cleaned, line-reconstructed text page-by-page from a PDF buffer.
 */
export async function extractPdfPages(buffer: Buffer): Promise<ExtractedPdf> {
  const data = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const loadingTask = getDocument({
    data,
    verbosity: VerbosityLevel.ERRORS,
    standardFontDataUrl,
    cMapUrl,
    cMapPacked: true,
    useSystemFonts: false,
  });

  try {
    const doc = await loadingTask.promise;
    const pageCount = doc.numPages;
    const rawPages: RawPageLines[] = [];

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      const page = await doc.getPage(pageNumber);
      try {
        const textContent = await page.getTextContent();
        const lines = reconstructPageLines(textContent.items);
        rawPages.push({ pageNumber, lines });
      } finally {
        page.cleanup();
      }
    }

    const { topBoilerplate, bottomBoilerplate } = findBoilerplateSets(rawPages);
    const pages: ExtractedPage[] = [];
    const skippedPages: number[] = [];

    for (const rawPage of rawPages) {
      const text = stripBoilerplateAndJoin(rawPage.lines, topBoilerplate, bottomBoilerplate);
      if (shouldSkipPage(text)) {
        skippedPages.push(rawPage.pageNumber);
      } else {
        pages.push({ pageNumber: rawPage.pageNumber, text });
      }
    }

    return {
      pageCount,
      pages,
      skippedPages,
    };
  } finally {
    await loadingTask.destroy();
  }
}
