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
import type {
  OcrPdfProgress,
  StagedScanPage,
  VendorConfig,
} from "@/types/invoice";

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

function scoreOcrQuality(text: string, confidence: number): number {
  const upper = text.toUpperCase();
  let keywordHits = 0;
  for (const kw of INVOICE_KEYWORDS) {
    if (upper.includes(kw)) keywordHits += 1;
  }
  const readableWords = (text.match(/\b[A-Za-z]{3,}\b/g) || []).length;
  return confidence + keywordHits * 12 + Math.min(readableWords, 40) * 0.5;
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

function canvasToBytes(
  canvas: HTMLCanvasElement,
  mime: "image/jpeg" | "image/png" = "image/jpeg",
  quality = 0.92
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

function resolveEffectiveDpi(page: StagedScanPage, width: number): number {
  if (Number.isFinite(page.dpi) && page.dpi >= 75 && page.dpi <= 1200) {
    return Math.round(page.dpi);
  }
  // Estimate DPI assuming standard 8.5" page width for imported images without DPI metadata
  const estimated = Math.round(width / 8.5);
  return Math.min(300, Math.max(150, estimated));
}

async function detectImageAutoOrientation(
  img: HTMLImageElement,
  baseRotation: 0 | 90 | 180 | 270,
  worker: TesseractWorker,
  initialText: string,
  initialConfidence: number
): Promise<0 | 90 | 180 | 270> {
  const baseW = img.naturalWidth || img.width;
  const baseH = img.naturalHeight || img.height;
  const swap = baseRotation === 90 || baseRotation === 270;
  const effectiveW = swap ? baseH : baseW;
  const effectiveH = swap ? baseW : baseH;
  const isLandscape = effectiveW > effectiveH;

  const upper = initialText.toUpperCase();
  const keywordHits = INVOICE_KEYWORDS.filter((kw) => upper.includes(kw)).length;
  if (!isLandscape && initialConfidence >= 72 && keywordHits >= 3) {
    return 0;
  }

  const zeroScore = scoreOcrQuality(initialText, initialConfidence);
  const candidates: Array<{
    rot: 0 | 90 | 180 | 270;
    confidence: number;
    score: number;
  }> = [{ rot: 0, confidence: initialConfidence, score: zeroScore }];

  for (const extraRot of [270, 90] as const) {
    const combined = ((baseRotation + extraRot) % 360) as 0 | 90 | 180 | 270;
    const probeCanvas = renderImageToCanvas(img, combined, 1500);
    const probe = await worker.recognize(probeCanvas);
    probeCanvas.width = 0;
    probeCanvas.height = 0;
    const text = probe.data.text.trim();
    const conf = probe.data.confidence || 0;
    candidates.push({
      rot: extraRot,
      confidence: conf,
      score: scoreOcrQuality(text, conf),
    });
  }

  const bestSoFar = candidates.reduce((a, b) => (b.score > a.score ? b : a));
  if (bestSoFar.confidence < 65) {
    const combined180 = ((baseRotation + 180) % 360) as 0 | 90 | 180 | 270;
    const probeCanvas = renderImageToCanvas(img, combined180, 1500);
    const probe = await worker.recognize(probeCanvas);
    probeCanvas.width = 0;
    probeCanvas.height = 0;
    const text = probe.data.text.trim();
    const conf = probe.data.confidence || 0;
    candidates.push({
      rot: 180,
      confidence: conf,
      score: scoreOcrQuality(text, conf),
    });
  }

  const winner = candidates.reduce((a, b) => (b.score > a.score ? b : a));
  if (winner.rot !== 0 && winner.score > zeroScore + 10) {
    return winner.rot;
  }
  return 0;
}

/**
 * Fallback searchable PDF page builder using pdf-lib: embeds the scanned image and draws
 * invisible OCR text at each recognized word's bounding box so the PDF remains selectable/searchable.
 */
async function appendFallbackSearchablePage(
  outputPdf: PDFDocument,
  canvas: HTMLCanvasElement,
  dpi: number,
  words: Array<{
    text: string;
    bbox: { x0: number; y0: number; x1: number; y1: number };
  }>
): Promise<void> {
  const jpegBytes = await canvasToBytes(canvas, "image/jpeg", 0.92);
  const embeddedImg = await outputPdf.embedJpg(jpegBytes);
  const pxToPt = 72 / dpi;
  const pageW = Math.max(72, canvas.width * pxToPt);
  const pageH = Math.max(72, canvas.height * pxToPt);

  const page = outputPdf.addPage([pageW, pageH]);
  page.drawImage(embeddedImg, {
    x: 0,
    y: 0,
    width: pageW,
    height: pageH,
  });

  if (words.length > 0) {
    const font = await outputPdf.embedFont(StandardFonts.Helvetica);
    for (const word of words) {
      const clean = sanitizeWinAnsi(word.text);
      if (!clean) continue;
      const boxH = Math.max(4, (word.bbox.y1 - word.bbox.y0) * pxToPt);
      const boxW = Math.max(2, (word.bbox.x1 - word.bbox.x0) * pxToPt);
      let fontSize = Math.min(72, Math.max(4, boxH * 0.85));
      const measured = font.widthOfTextAtSize(clean, fontSize);
      if (measured > boxW * 1.15 && measured > 0) {
        fontSize = Math.max(4, fontSize * (boxW / measured));
      }
      const x = Math.max(0, word.bbox.x0 * pxToPt);
      const y = Math.max(0, pageH - word.bbox.y1 * pxToPt);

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
  }
}

/**
 * Converts one or more scanned/imported page images into a single multi-page
 * searchable PDF with an embedded invisible OCR text layer.
 * Uses Tesseract.js native TessPDFRenderer when available, with an automatic
 * pdf-lib invisible-text-layer fallback.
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
    message: "Starting local OCR engine...",
  });

  const worker = await createWorker("eng");
  const outputPdf = await PDFDocument.create();
  outputPdf.setTitle(pdfTitle);
  outputPdf.setCreator("Invoice Organizer");

  const pageTexts: string[] = [];

  try {
    for (let idx = 0; idx < pages.length; idx++) {
      const page = pages[idx];
      const pageNum = idx + 1;

      onProgress?.({
        stage: "ocr",
        currentPage: pageNum,
        totalPages: pages.length,
        message: `Running OCR & building searchable page ${pageNum} of ${pages.length}...`,
      });

      const img = await loadImageElement(page.dataUrl);
      let workingRotation = page.rotation;
      let canvas = renderImageToCanvas(img, workingRotation);
      const effectiveDpi = resolveEffectiveDpi(page, canvas.width);

      await worker.setParameters({
        user_defined_dpi: String(effectiveDpi),
      });

      let recognition = await worker.recognize(
        canvas,
        { pdfTitle },
        { text: true, blocks: true, pdf: true }
      );

      if (autoOrient) {
        const extraRot = await detectImageAutoOrientation(
          img,
          workingRotation,
          worker,
          recognition.data.text.trim(),
          recognition.data.confidence || 0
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
          const orientedDpi = resolveEffectiveDpi(page, canvas.width);
          await worker.setParameters({
            user_defined_dpi: String(orientedDpi),
          });
          recognition = await worker.recognize(
            canvas,
            { pdfTitle },
            { text: true, blocks: true, pdf: true }
          );
        }
      }

      pageTexts.push(recognition.data.text.trim());

      // Prefer Tesseract's native searchable PDF output; fall back to pdf-lib word overlay if unavailable
      let appendedNative = false;
      const rawPdf = recognition.data.pdf;
      if (rawPdf && rawPdf.length > 0) {
        try {
          const singlePdf = await PDFDocument.load(new Uint8Array(rawPdf));
          const copiedPages = await outputPdf.copyPages(
            singlePdf,
            singlePdf.getPageIndices()
          );
          copiedPages.forEach((p) => outputPdf.addPage(p));
          appendedNative = copiedPages.length > 0;
        } catch {
          appendedNative = false;
        }
      }

      if (!appendedNative) {
        const words = (recognition.data.words ?? []).map((w) => ({
          text: w.text,
          bbox: w.bbox,
        }));
        await appendFallbackSearchablePage(
          outputPdf,
          canvas,
          effectiveDpi,
          words
        );
      }

      canvas.width = 0;
      canvas.height = 0;
    }

    onProgress?.({
      stage: "building",
      currentPage: pages.length,
      totalPages: pages.length,
      message: "Finalizing searchable OCR PDF...",
    });

    const pdfBytes = await outputPdf.save();
    return { pdfBytes, pageTexts };
  } finally {
    await worker.terminate();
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
 * using embedded PDF text, falling back to Tesseract OCR if the split has no text layer.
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
  let ocrWorker: TesseractWorker | null = null;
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
        if (!ocrWorker) {
          ocrWorker = await createWorker("eng");
        }
        const viewport = page.getViewport({ scale: 1.6 });
        const canvas = document.createElement("canvas");
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        const ctx = canvas.getContext("2d");
        if (ctx) {
          await page.render({ canvasContext: ctx, viewport }).promise;
          const res = await ocrWorker.recognize(canvas);
          pageTexts.push(res.data.text.trim());
          ocrUsed = true;
        }
        canvas.width = 0;
        canvas.height = 0;
      }
    }
  } finally {
    if (ocrWorker) await ocrWorker.terminate();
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
