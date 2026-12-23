import { degrees, PDFDocument, StandardFonts } from "pdf-lib";
import * as pdfjsLib from "pdfjs-dist";
import { createWorker, type Worker as TesseractWorker } from "tesseract.js";
import defaultVendors from "@/config/vendors.json";
import {
  extractAmount,
  extractDate,
  extractInvoiceNumber,
  matchVendor,
} from "@/lib/pdfProcessor";
import { isTauriRuntime, runWindowsOcr } from "@/lib/storage";
import type {
  OcrPdfProgress,
  OcrWordBox,
  StagedScanPage,
  VendorConfig,
} from "@/types/invoice";

/** Standard US Letter dimensions in PDF points (8.5" x 11" at 72 pt/in). */
export const LETTER_WIDTH_PT = 612;
export const LETTER_HEIGHT_PT = 792;

/** Cap OCR input dimension safely below Windows OCR's MaxImageDimension (2600/4096px). */
const MAX_OCR_IMAGE_DIM = 2400;

const INVOICE_KEYWORDS = [
  "INVOICE",
  "TOTAL",
  "DATE",
  "PAGE",
  "BILL",
  "SHIP",
  "AMOUNT",
  "SUBTOTAL",
  "REMIT",
  "DUE",
  "TERMS",
  "ORDER",
];

interface CanvasOcrOutput {
  text: string;
  words: OcrWordBox[];
  confidence: number;
  engine: "windows" | "tesseract";
}

function scoreOcrQuality(text: string, confidence: number): number {
  const upper = text.toUpperCase();
  let keywordHits = 0;
  for (const kw of INVOICE_KEYWORDS) {
    if (upper.includes(kw)) keywordHits += 1;
  }
  const readableWords = (text.match(/\b[A-Za-z]{3,}\b/g) || []).length;
  return confidence + keywordHits * 12 + Math.min(readableWords, 40) * 0.5;
}

function estimateWindowsOcrConfidence(text: string, wordCount: number): number {
  const readableWords = (text.match(/\b[A-Za-z0-9]{2,}\b/g) || []).length;
  if (readableWords === 0) return 0;
  const ratio = wordCount > 0 ? Math.min(1, readableWords / wordCount) : 0.7;
  return Math.min(95, 55 + Math.min(readableWords, 30) * 1.1 + ratio * 15);
}

function loadImageElement(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to decode scanned image."));
    img.src = dataUrl;
  });
}

function renderImageToCanvas(
  img: HTMLImageElement,
  rotation: 0 | 90 | 180 | 270,
  maxDimension?: number
): HTMLCanvasElement {
  const baseW = img.naturalWidth || img.width;
  const baseH = img.naturalHeight || img.height;
  const scale =
    maxDimension && Math.max(baseW, baseH) > maxDimension
      ? maxDimension / Math.max(baseW, baseH)
      : 1;

  const drawW = Math.max(1, Math.round(baseW * scale));
  const drawH = Math.max(1, Math.round(baseH * scale));
  const swap = rotation === 90 || rotation === 270;

  const canvas = document.createElement("canvas");
  canvas.width = swap ? drawH : drawW;
  canvas.height = swap ? drawW : drawH;

  const ctx = canvas.getContext("2d");
  if (!ctx) return canvas;

  // White background avoids dark artifacts when converting transparent PNGs
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.save();
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((rotation * Math.PI) / 180);
  ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
  ctx.restore();

  return canvas;
}

function resizeCanvasIfNeeded(
  source: HTMLCanvasElement,
  maxDimension: number
): { canvas: HTMLCanvasElement; scaleX: number; scaleY: number; owned: boolean } {
  const maxSide = Math.max(source.width, source.height);
  if (maxSide <= maxDimension) {
    return { canvas: source, scaleX: 1, scaleY: 1, owned: false };
  }
  const ratio = maxDimension / maxSide;
  const resized = document.createElement("canvas");
  resized.width = Math.max(1, Math.round(source.width * ratio));
  resized.height = Math.max(1, Math.round(source.height * ratio));
  const ctx = resized.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, resized.width, resized.height);
    ctx.drawImage(source, 0, 0, resized.width, resized.height);
  }
  return {
    canvas: resized,
    scaleX: source.width / resized.width,
    scaleY: source.height / resized.height,
    owned: true,
  };
}

function canvasToBytes(
  canvas: HTMLCanvasElement,
  mime: "image/jpeg" | "image/png" = "image/jpeg",
  quality = 0.9
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error("Failed to encode canvas image."));
          return;
        }
        blob
          .arrayBuffer()
          .then((buf) => resolve(new Uint8Array(buf)))
          .catch(reject);
      },
      mime,
      quality
    );
  });
}

function sanitizeWinAnsi(text: string): string {
  // pdf-lib StandardFonts.Helvetica supports WinAnsi (0x20..0x7E and basic Latin-1)
  return text.replace(/[^\x20-\x7E\xA0-\xFF]/g, " ").trim();
}

/**
 * Runs OCR on an HTML canvas, preferring native offline Windows OCR (`Windows.Media.Ocr`)
 * when running in the Tauri desktop app, with automatic fallback to Tesseract.js.
 */
async function recognizeCanvas(
  canvas: HTMLCanvasElement,
  state: {
    windowsOcrDisabled: boolean;
    tesseractWorker: TesseractWorker | null;
  }
): Promise<CanvasOcrOutput> {
  if (isTauriRuntime() && !state.windowsOcrDisabled) {
    const { canvas: ocrCanvas, scaleX, scaleY, owned } = resizeCanvasIfNeeded(
      canvas,
      MAX_OCR_IMAGE_DIM
    );
    try {
      const dataUrl = ocrCanvas.toDataURL("image/jpeg", 0.92);
      const winRes = await runWindowsOcr(dataUrl);
      const text = winRes.text.trim();
      const words: OcrWordBox[] = winRes.words.map((w) => ({
        text: w.text,
        x: w.x * scaleX,
        y: w.y * scaleY,
        width: w.width * scaleX,
        height: w.height * scaleY,
      }));
      return {
        text,
        words,
        confidence: estimateWindowsOcrConfidence(text, words.length),
        engine: "windows",
      };
    } catch {
      // Disable Windows OCR for remaining pages in this batch and fall back to Tesseract.js
      state.windowsOcrDisabled = true;
    } finally {
      if (owned) {
        ocrCanvas.width = 0;
        ocrCanvas.height = 0;
      }
    }
  }

  if (!state.tesseractWorker) {
    state.tesseractWorker = await createWorker("eng");
  }
  const { canvas: tessCanvas, scaleX, scaleY, owned } = resizeCanvasIfNeeded(
    canvas,
    MAX_OCR_IMAGE_DIM
  );
  try {
    const res = await state.tesseractWorker.recognize(
      tessCanvas,
      {},
      { text: true, blocks: true }
    );
    const words: OcrWordBox[] = (res.data.words ?? [])
      .filter((w) => w.text && w.text.trim().length > 0)
      .map((w) => ({
        text: w.text,
        x: w.bbox.x0 * scaleX,
        y: w.bbox.y0 * scaleY,
        width: Math.max(1, (w.bbox.x1 - w.bbox.x0) * scaleX),
        height: Math.max(1, (w.bbox.y1 - w.bbox.y0) * scaleY),
      }));
    return {
      text: res.data.text.trim(),
      words,
      confidence: res.data.confidence || 0,
      engine: "tesseract",
    };
  } finally {
    if (owned) {
      tessCanvas.width = 0;
      tessCanvas.height = 0;
    }
  }
}

async function detectImageAutoOrientation(
  img: HTMLImageElement,
  baseRotation: 0 | 90 | 180 | 270,
  initial: CanvasOcrOutput,
  ocrState: {
    windowsOcrDisabled: boolean;
    tesseractWorker: TesseractWorker | null;
  }
): Promise<0 | 90 | 180 | 270> {
  const baseW = img.naturalWidth || img.width;
  const baseH = img.naturalHeight || img.height;
  const swap = baseRotation === 90 || baseRotation === 270;
  const effectiveW = swap ? baseH : baseW;
  const effectiveH = swap ? baseW : baseH;
  const isLandscape = effectiveW > effectiveH;

  const upper = initial.text.toUpperCase();
  const keywordHits = INVOICE_KEYWORDS.filter((kw) => upper.includes(kw)).length;
  if (!isLandscape && initial.confidence >= 72 && keywordHits >= 3) {
    return 0;
  }

  const zeroScore = scoreOcrQuality(initial.text, initial.confidence);
  const candidates: Array<{
    rot: 0 | 90 | 180 | 270;
    confidence: number;
    score: number;
  }> = [{ rot: 0, confidence: initial.confidence, score: zeroScore }];

  for (const extraRot of [270, 90] as const) {
    const combined = ((baseRotation + extraRot) % 360) as 0 | 90 | 180 | 270;
    const probeCanvas = renderImageToCanvas(img, combined, 1500);
    const probe = await recognizeCanvas(probeCanvas, ocrState);
    probeCanvas.width = 0;
    probeCanvas.height = 0;
    candidates.push({
      rot: extraRot,
      confidence: probe.confidence,
      score: scoreOcrQuality(probe.text, probe.confidence),
    });
  }

  const bestSoFar = candidates.reduce((a, b) => (b.score > a.score ? b : a));
  if (bestSoFar.confidence < 65) {
    const combined180 = ((baseRotation + 180) % 360) as 0 | 90 | 180 | 270;
    const probeCanvas = renderImageToCanvas(img, combined180, 1500);
    const probe = await recognizeCanvas(probeCanvas, ocrState);
    probeCanvas.width = 0;
    probeCanvas.height = 0;
    candidates.push({
      rot: 180,
      confidence: probe.confidence,
      score: scoreOcrQuality(probe.text, probe.confidence),
    });
  }

  const winner = candidates.reduce((a, b) => (b.score > a.score ? b : a));
  if (winner.rot !== 0 && winner.score > zeroScore + 10) {
    return winner.rot;
  }
  return 0;
}

/**
 * If a portrait scanner image is taller than 8.5:11 (e.g., an 8.5" x 14" Legal or A4 scan
 * of an 8.5" x 11" sheet) and the excess bottom strip has no OCR words and is mostly blank
 * white background, returns a cropped canvas trimmed to exact 8.5:11 proportions.
 */
function trimBlankTrailingLegalSpace(
  canvas: HTMLCanvasElement,
  words: OcrWordBox[]
): { canvas: HTMLCanvasElement; owned: boolean } {
  if (canvas.width <= 0 || canvas.height <= 0 || canvas.width > canvas.height) {
    return { canvas, owned: false };
  }

  const idealLetterHeight = Math.round(canvas.width * (11 / 8.5));
  if (canvas.height <= Math.round(idealLetterHeight * 1.03)) {
    return { canvas, owned: false };
  }

  // Never crop if any OCR word extends below the 11" cutoff
  const maxWordBottom = words.reduce(
    (maxY, w) => Math.max(maxY, w.y + w.height),
    0
  );
  if (maxWordBottom > idealLetterHeight * 1.01) {
    return { canvas, owned: false };
  }

  const ctx = canvas.getContext("2d");
  if (!ctx) return { canvas, owned: false };

  // Sample pixels across the trailing excess strip to confirm it is blank background
  const stripY = idealLetterHeight;
  const stripH = canvas.height - stripY;
  const imgData = ctx.getImageData(0, stripY, canvas.width, stripH).data;
  const stepX = Math.max(1, Math.floor(canvas.width / 120));
  const stepY = Math.max(1, Math.floor(stripH / 40));

  let sampled = 0;
  let bright = 0;
  for (let y = 0; y < stripH; y += stepY) {
    for (let x = 0; x < canvas.width; x += stepX) {
      const idx = (y * canvas.width + x) * 4;
      const lum =
        0.299 * imgData[idx] +
        0.587 * imgData[idx + 1] +
        0.114 * imgData[idx + 2];
      sampled += 1;
      if (lum >= 215) bright += 1;
    }
  }

  if (sampled > 0 && bright / sampled < 0.95) {
    return { canvas, owned: false };
  }

  const cropped = document.createElement("canvas");
  cropped.width = canvas.width;
  cropped.height = idealLetterHeight;
  const cctx = cropped.getContext("2d");
  if (!cctx) {
    cropped.width = 0;
    cropped.height = 0;
    return { canvas, owned: false };
  }
  cctx.fillStyle = "#ffffff";
  cctx.fillRect(0, 0, cropped.width, cropped.height);
  cctx.drawImage(
    canvas,
    0,
    0,
    cropped.width,
    cropped.height,
    0,
    0,
    cropped.width,
    cropped.height
  );

  return { canvas: cropped, owned: true };
}

/**
 * Appends a single US Letter (8.5" x 11" = 612 x 792 pt, or 11" x 8.5" for landscape)
 * searchable PDF page filling the full page cleanly, with every recognized OCR word
 * overlaid invisibly at its exact aligned coordinates.
 */
async function appendLetterSearchablePage(
  outputPdf: PDFDocument,
  canvas: HTMLCanvasElement,
  words: OcrWordBox[],
  fallbackText: string
): Promise<void> {
  const { canvas: drawCanvas, owned } = trimBlankTrailingLegalSpace(
    canvas,
    words
  );

  try {
    const jpegBytes = await canvasToBytes(drawCanvas, "image/jpeg", 0.9);
    const embeddedImg = await outputPdf.embedJpg(jpegBytes);

    const isLandscape = drawCanvas.width > drawCanvas.height;
    const pageW = isLandscape ? LETTER_HEIGHT_PT : LETTER_WIDTH_PT;
    const pageH = isLandscape ? LETTER_WIDTH_PT : LETTER_HEIGHT_PT;
    const page = outputPdf.addPage([pageW, pageH]);

    const pageAspect = pageW / pageH;
    const imgAspect = drawCanvas.width / drawCanvas.height;
    const aspectDiff = Math.abs(imgAspect - pageAspect) / pageAspect;

    let drawW: number;
    let drawH: number;
    let offsetX: number;
    let offsetY: number;

    if (aspectDiff <= 0.12) {
      // Standard full-page scan (Letter, A4, or minor scanner glass tolerance): fill edge-to-edge
      drawW = pageW;
      drawH = pageH;
      offsetX = 0;
      offsetY = 0;
    } else {
      // Non-Letter slip/receipt: fit proportionally and anchor cleanly at top-center
      const fitScale = Math.min(
        pageW / drawCanvas.width,
        pageH / drawCanvas.height
      );
      drawW = drawCanvas.width * fitScale;
      drawH = drawCanvas.height * fitScale;
      offsetX = (pageW - drawW) / 2;
      offsetY = pageH - drawH;
    }

    const scaleX = drawW / drawCanvas.width;
    const scaleY = drawH / drawCanvas.height;

    page.drawImage(embeddedImg, {
      x: offsetX,
      y: offsetY,
      width: drawW,
      height: drawH,
    });

    const font = await outputPdf.embedFont(StandardFonts.Helvetica);

    if (words.length > 0) {
      for (const word of words) {
        const clean = sanitizeWinAnsi(word.text);
        if (!clean) continue;

        const boxW = Math.max(2, word.width * scaleX);
        const boxH = Math.max(4, word.height * scaleY);
        let fontSize = Math.min(72, Math.max(4, boxH * 0.85));
        const measured = font.widthOfTextAtSize(clean, fontSize);
        if (measured > boxW * 1.15 && measured > 0) {
          fontSize = Math.max(4, fontSize * (boxW / measured));
        }

        const x = Math.max(0, Math.min(pageW - 2, offsetX + word.x * scaleX));
        const y = Math.max(
          0,
          Math.min(
            pageH - 2,
            offsetY + (drawCanvas.height - (word.y + word.height)) * scaleY
          )
        );

        try {
          page.drawText(clean, {
            x,
            y,
            size: fontSize,
            font,
            opacity: 0,
          });
        } catch {
          // Skip any unencodable glyph rather than failing the whole PDF
        }
      }
    } else if (fallbackText.trim().length > 0) {
      // Fallback if an OCR engine returned text without word bounding boxes
      const lines = fallbackText.split(/\r?\n/).slice(0, 75);
      let yCursor = pageH - 24;
      for (const rawLine of lines) {
        const clean = sanitizeWinAnsi(rawLine).slice(0, 140);
        if (!clean) continue;
        try {
          page.drawText(clean, {
            x: 24,
            y: Math.max(12, yCursor),
            size: 8,
            font,
            opacity: 0,
          });
        } catch {
          // Ignore unencodable characters
        }
        yCursor -= 10;
      }
    }
  } finally {
    if (owned) {
      drawCanvas.width = 0;
      drawCanvas.height = 0;
    }
  }
}

/**
 * Converts one or more scanned/imported page images into a single multi-page
 * 8.5" x 11" (US Letter) searchable PDF with an embedded invisible OCR text layer.
 * Uses native offline Windows OCR on Windows with automatic Tesseract.js fallback.
 */
export async function createSearchablePdfFromImages(
  pages: StagedScanPage[],
  options?: {
    autoOrient?: boolean;
    title?: string;
    onProgress?: (progress: OcrPdfProgress) => void;
  }
): Promise<{
  pdfBytes: Uint8Array;
  pageTexts: string[];
  engineUsed: "windows" | "tesseract";
}> {
  if (pages.length === 0) {
    throw new Error("Add or scan at least one page before creating a PDF.");
  }

  const autoOrient = options?.autoOrient ?? true;
  const pdfTitle = options?.title ?? "Scanned Invoice";
  const onProgress = options?.onProgress;

  onProgress?.({
    stage: "initializing",
    currentPage: 0,
    totalPages: pages.length,
    message: isTauriRuntime()
      ? "Starting Windows OCR engine..."
      : "Starting local OCR engine...",
  });

  const ocrState: {
    windowsOcrDisabled: boolean;
    tesseractWorker: TesseractWorker | null;
  } = {
    windowsOcrDisabled: false,
    tesseractWorker: null,
  };

  const outputPdf = await PDFDocument.create();
  outputPdf.setTitle(pdfTitle);
  outputPdf.setCreator("Invoice Organizer");

  const pageTexts: string[] = [];
  let engineUsed: "windows" | "tesseract" = isTauriRuntime()
    ? "windows"
    : "tesseract";

  try {
    for (let idx = 0; idx < pages.length; idx++) {
      const page = pages[idx];
      const pageNum = idx + 1;

      onProgress?.({
        stage: "ocr",
        currentPage: pageNum,
        totalPages: pages.length,
        message: `Running ${
          isTauriRuntime() && !ocrState.windowsOcrDisabled
            ? "Windows OCR"
            : "OCR"
        } on page ${pageNum} of ${pages.length}...`,
      });

      const img = await loadImageElement(page.dataUrl);
      let workingRotation = page.rotation;
      let canvas = renderImageToCanvas(img, workingRotation);

      let ocrResult = await recognizeCanvas(canvas, ocrState);
      engineUsed = ocrResult.engine;

      if (autoOrient) {
        const extraRot = await detectImageAutoOrientation(
          img,
          workingRotation,
          ocrResult,
          ocrState
        );
        if (extraRot !== 0) {
          canvas.width = 0;
          canvas.height = 0;
          workingRotation = ((workingRotation + extraRot) % 360) as
            | 0
            | 90
            | 180
            | 270;
          canvas = renderImageToCanvas(img, workingRotation);
          ocrResult = await recognizeCanvas(canvas, ocrState);
          engineUsed = ocrResult.engine;
        }
      }

      pageTexts.push(ocrResult.text);

      await appendLetterSearchablePage(
        outputPdf,
        canvas,
        ocrResult.words,
        ocrResult.text
      );

      canvas.width = 0;
      canvas.height = 0;
    }

    onProgress?.({
      stage: "building",
      currentPage: pages.length,
      totalPages: pages.length,
      message: 'Finalizing 8.5" x 11" searchable OCR PDF...',
    });

    const pdfBytes = await outputPdf.save();
    return { pdfBytes, pageTexts, engineUsed };
  } finally {
    if (ocrState.tesseractWorker) {
      await ocrState.tesseractWorker.terminate();
    }
  }
}

/**
 * Parses comma-separated page ranges (e.g. "1-2, 3, 4-5") into ordered arrays of 1-based page numbers.
 */
export function parsePageRanges(
  input: string,
  totalPages: number
): { groups: number[][]; error: string | null } {
  const trimmed = input.trim();
  if (!trimmed) {
    return { groups: [], error: "Enter at least one page range (e.g. 1-2, 3)." };
  }

  const parts = trimmed
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (parts.length === 0) {
    return { groups: [], error: "Enter at least one page range." };
  }

  const groups: number[][] = [];
  for (const part of parts) {
    const rangeMatch = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const start = parseInt(rangeMatch[1], 10);
      const end = parseInt(rangeMatch[2], 10);
      if (start < 1 || end < 1 || start > totalPages || end > totalPages) {
        return {
          groups: [],
          error: `Range "${part}" is out of bounds (PDF has ${totalPages} pages).`,
        };
      }
      const pages: number[] = [];
      if (start <= end) {
        for (let p = start; p <= end; p++) pages.push(p);
      } else {
        for (let p = start; p >= end; p--) pages.push(p);
      }
      groups.push(pages);
      continue;
    }

    if (/^\d+$/.test(part)) {
      const page = parseInt(part, 10);
      if (page < 1 || page > totalPages) {
        return {
          groups: [],
          error: `Page ${page} is out of bounds (PDF has ${totalPages} pages).`,
        };
      }
      groups.push([page]);
      continue;
    }

    return {
      groups: [],
      error: `Invalid page range "${part}". Use formats like "1-2, 3, 4-5".`,
    };
  }

  return { groups, error: null };
}

/**
 * Splits a source PDF into multiple PDF buffers according to explicit 1-based page groups
 * and optional per-page clockwise rotation adjustments.
 */
export async function splitPdfByPageGroups(
  pdfBytes: Uint8Array,
  groups: Array<{
    pageNumbers: number[];
    pageRotations?: Record<number, 0 | 90 | 180 | 270>;
  }>
): Promise<Uint8Array[]> {
  const sourcePdf = await PDFDocument.load(pdfBytes);
  const totalPages = sourcePdf.getPageCount();
  const outputs: Uint8Array[] = [];

  for (const group of groups) {
    if (group.pageNumbers.length === 0) continue;
    const validIndices = group.pageNumbers
      .filter((p) => p >= 1 && p <= totalPages)
      .map((p) => p - 1);
    if (validIndices.length === 0) continue;

    const splitDoc = await PDFDocument.create();
    const copied = await splitDoc.copyPages(sourcePdf, validIndices);
    copied.forEach((page, i) => {
      const srcPageNum = group.pageNumbers[i];
      const extraRotation = group.pageRotations?.[srcPageNum] ?? 0;
      if (extraRotation !== 0) {
        const existingAngle = page.getRotation().angle;
        page.setRotation(degrees((existingAngle + extraRotation) % 360));
      }
      splitDoc.addPage(page);
    });

    outputs.push(await splitDoc.save());
  }

  return outputs;
}

/**
 * Extracts invoice metadata (vendor, date, amount, invoice #) from a split PDF buffer
 * using embedded PDF text, falling back to Windows OCR / Tesseract OCR if needed.
 */
export async function extractMetadataFromPdfBytes(
  pdfBytes: Uint8Array,
  vendors: VendorConfig[] = defaultVendors,
  fallback?: {
    vendor?: string;
    invoiceDate?: string;
    amount?: number;
  }
): Promise<{
  vendor: string;
  invoiceDate: string;
  amount: number;
  invoiceNumber: string | null;
  ocrUsed: boolean;
}> {
  const doc = await pdfjsLib.getDocument({ data: pdfBytes.slice() }).promise;
  const ocrState: {
    windowsOcrDisabled: boolean;
    tesseractWorker: TesseractWorker | null;
  } = {
    windowsOcrDisabled: false,
    tesseractWorker: null,
  };
  const pageTexts: string[] = [];
  let ocrUsed = false;

  try {
    for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
      const page = await doc.getPage(pageNum);
      const content = await page.getTextContent();
      const text = content.items
        .map((item) => ("str" in item ? item.str : ""))
        .join(" ")
        .trim();

      if (text.length >= 25) {
        pageTexts.push(text);
      } else {
        const viewport = page.getViewport({ scale: 1.6 });
        const canvas = document.createElement("canvas");
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        const ctx = canvas.getContext("2d");
        if (ctx) {
          await page.render({ canvasContext: ctx, viewport }).promise;
          const res = await recognizeCanvas(canvas, ocrState);
          pageTexts.push(res.text);
          ocrUsed = true;
        }
        canvas.width = 0;
        canvas.height = 0;
      }
    }
  } finally {
    if (ocrState.tesseractWorker) {
      await ocrState.tesseractWorker.terminate();
    }
    await doc.destroy();
  }

  const combined = pageTexts.join("\n");
  const today = new Date().toISOString().slice(0, 10);

  return {
    vendor:
      matchVendor(combined, vendors) ?? fallback?.vendor ?? "Unknown Vendor",
    invoiceDate:
      extractDate(combined) ?? fallback?.invoiceDate ?? today,
    amount:
      extractAmount(combined) ?? fallback?.amount ?? 0,
    invoiceNumber: extractInvoiceNumber(combined),
    ocrUsed,
  };
}
