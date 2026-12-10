import Fuse from "fuse.js";
import { PDFDocument } from "pdf-lib";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { createWorker, type Worker as TesseractWorker } from "tesseract.js";
import defaultVendors from "@/config/vendors.json";
import type {
  InvoiceBoundary,
  PageAnalysis,
  ProcessingProgress,
  SplitInvoiceOutput,
  VendorConfig,
} from "@/types/invoice";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const MIN_SELECTABLE_TEXT_LENGTH = 25;

/**
 * Formats a vendor name, date, and amount into the required filename:
 * YYYY-MM-DD_VendorName_Amount.pdf
 */
export function formatInvoiceFilename(
  date: string,
  vendor: string,
  amount: number
): string {
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? date
    : new Date().toISOString().slice(0, 10);

  const safeVendor = vendor
    .replace(/[^a-zA-Z0-9]+/g, "")
    .slice(0, 48) || "UnknownVendor";

  const safeAmount = Number.isFinite(amount) ? amount.toFixed(2) : "0.00";
  return `${safeDate}_${safeVendor}_${safeAmount}.pdf`;
}

/**
 * Extracts a normalized YYYY-MM-DD date from invoice text.
 */
export function extractDate(text: string): string | null {
  // 1. ISO format: 2026-03-15
  const isoMatch = text.match(/\b(20\d{2})[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])\b/);
  if (isoMatch) {
    const [, y, m, d] = isoMatch;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  // 2. US format: MM/DD/YYYY or MM-DD-YYYY
  const usMatch = text.match(/\b(0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])[-/](20\d{2})\b/);
  if (usMatch) {
    const [, m, d, y] = usMatch;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  // 3. Written month: March 15, 2026 or Mar 15, 2026
  const monthNames: Record<string, string> = {
    jan: "01", january: "01",
    feb: "02", february: "02",
    mar: "03", march: "03",
    apr: "04", april: "04",
    may: "05",
    jun: "06", june: "06",
    jul: "07", july: "07",
    aug: "08", august: "08",
    sep: "09", sept: "09", september: "09",
    oct: "10", october: "10",
    nov: "11", november: "11",
    dec: "12", december: "12",
  };

  const writtenMatch = text.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2}),?\s+(20\d{2})\b/i
  );
  if (writtenMatch) {
    const [, monthStr, day, year] = writtenMatch;
    const month = monthNames[monthStr.toLowerCase()];
    if (month) {
      return `${year}-${month}-${day.padStart(2, "0")}`;
    }
  }

  return null;
}

/**
 * Extracts the primary currency total from invoice text.
 * Prioritizes labeled totals ("Total Due", "Grand Total", "Balance Due", "Total").
 */
export function extractAmount(text: string): number | null {
  const labeledRegex =
    /(?:grand\s+total|total\s+due|amount\s+due|balance\s+due|invoice\s+total|total)\s*[:#]?\s*(?:USD\s*)?\$?\s*([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})|[0-9]+(?:\.[0-9]{2}))/gi;

  let bestLabeled: number | null = null;
  let match: RegExpExecArray | null;
  while ((match = labeledRegex.exec(text)) !== null) {
    const parsed = parseFloat(match[1].replace(/,/g, ""));
    if (Number.isFinite(parsed) && (bestLabeled === null || parsed >= bestLabeled)) {
      bestLabeled = parsed;
    }
  }
  if (bestLabeled !== null) {
    return bestLabeled;
  }

  // Fallback: largest currency figure with $ symbol
  const currencyRegex = /\$\s*([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})|[0-9]+(?:\.[0-9]{2}))/g;
  let maxCurrency: number | null = null;
  while ((match = currencyRegex.exec(text)) !== null) {
    const parsed = parseFloat(match[1].replace(/,/g, ""));
    if (Number.isFinite(parsed) && (maxCurrency === null || parsed > maxCurrency)) {
      maxCurrency = parsed;
    }
  }
  return maxCurrency;
}

/**
 * Extracts an invoice number (e.g. "INV-2026-0042", "Invoice # 10492").
 */
export function extractInvoiceNumber(text: string): string | null {
  const match = text.match(
    /(?:invoice\s*(?:no\.?|number|#)|inv\s*[#:-]?)\s*([A-Z0-9][A-Z0-9-]{2,20})/i
  );
  return match ? match[1].toUpperCase() : null;
}

/**
 * Fuzzy-matches page text lines against the configurable known vendors list using Fuse.js.
 */
export function matchVendor(
  text: string,
  vendors: VendorConfig[] = defaultVendors
): string | null {
  const normalizedText = text.toLowerCase();

  // Fast exact substring check first for high-confidence matches
  for (const vendor of vendors) {
    if (normalizedText.includes(vendor.name.toLowerCase())) {
      return vendor.name;
    }
    for (const alias of vendor.aliases) {
      if (normalizedText.includes(alias.toLowerCase())) {
        return vendor.name;
      }
    }
  }

  // Fuzzy match line-by-line (headers are usually in the first ~25 lines)
  const fuse = new Fuse(vendors, {
    keys: ["name", "aliases"],
    threshold: 0.35,
    ignoreLocation: true,
    includeScore: true,
  });

  const candidateLines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 4 && line.length <= 80)
    .slice(0, 30);

  let bestMatch: { name: string; score: number } | null = null;
  for (const line of candidateLines) {
    const results = fuse.search(line);
    if (results.length > 0 && results[0].score !== undefined) {
      const score = results[0].score;
      if (bestMatch === null || score < bestMatch.score) {
        bestMatch = { name: results[0].item.name, score };
      }
    }
  }

  return bestMatch ? bestMatch.name : null;
}

/**
 * Renders a PDF.js page to an offscreen canvas and runs local Tesseract.js OCR.
 */
async function runPageOcr(
  page: pdfjsLib.PDFPageProxy,
  worker: TesseractWorker
): Promise<string> {
  const viewport = page.getViewport({ scale: 2.0 });
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);

  const context = canvas.getContext("2d");
  if (!context) {
    return "";
  }

  await page.render({ canvasContext: context, viewport }).promise;
  const {
    data: { text },
  } = await worker.recognize(canvas);

  // Release canvas memory
  canvas.width = 0;
  canvas.height = 0;

  return text.trim();
}

/**
 * Groups consecutive analyzed pages into logical invoice boundaries.
 * A new boundary starts when a new vendor name or a new invoice number is detected.
 */
export function detectBoundaries(pages: PageAnalysis[]): InvoiceBoundary[] {
  if (pages.length === 0) return [];

  const today = new Date().toISOString().slice(0, 10);
  const boundaries: InvoiceBoundary[] = [];

  let current: InvoiceBoundary = {
    startPage: pages[0].pageNumber,
    endPage: pages[0].pageNumber,
    vendor: pages[0].vendor ?? "Unknown Vendor",
    invoiceDate: pages[0].invoiceDate ?? today,
    amount: pages[0].amount ?? 0,
    invoiceNumber: pages[0].invoiceNumber,
    ocrUsed: pages[0].ocrUsed,
  };

  for (let i = 1; i < pages.length; i++) {
    const page = pages[i];
    const hasNewVendor =
      page.vendor !== null &&
      page.vendor !== current.vendor &&
      current.vendor !== "Unknown Vendor";
    const hasNewInvoiceNumber =
      page.invoiceNumber !== null &&
      page.invoiceNumber !== current.invoiceNumber;

    if (hasNewVendor || hasNewInvoiceNumber) {
      boundaries.push(current);
      current = {
        startPage: page.pageNumber,
        endPage: page.pageNumber,
        vendor: page.vendor ?? "Unknown Vendor",
        invoiceDate: page.invoiceDate ?? today,
        amount: page.amount ?? 0,
        invoiceNumber: page.invoiceNumber,
        ocrUsed: page.ocrUsed,
      };
    } else {
      // Continuation page of the current invoice
      current.endPage = page.pageNumber;
      current.ocrUsed = current.ocrUsed || page.ocrUsed;
      if (current.vendor === "Unknown Vendor" && page.vendor) {
        current.vendor = page.vendor;
      }
      if (!current.invoiceNumber && page.invoiceNumber) {
        current.invoiceNumber = page.invoiceNumber;
      }
      if (page.invoiceDate && current.invoiceDate === today) {
        current.invoiceDate = page.invoiceDate;
      }
      // Prefer totals found on later pages (multi-page invoices often put the grand total on the last page)
      if (page.amount !== null && page.amount > 0) {
        current.amount = page.amount;
      }
    }
  }

  boundaries.push(current);
  return boundaries;
}

/**
 * Full ingestion pipeline:
 * 1. Reads batched PDF page-by-page using pdfjs-dist (falling back to Tesseract.js OCR).
 * 2. Extracts dates, amounts, invoice numbers, and fuzzy-matches vendors via Fuse.js.
 * 3. Detects invoice page boundaries.
 * 4. Splits the source PDF into individual PDF buffers using pdf-lib.
 */
export async function processBatchedPdf(
  pdfBytes: Uint8Array,
  vendors: VendorConfig[] = defaultVendors,
  onProgress?: (progress: ProcessingProgress) => void,
  overrideVendor?: string
): Promise<SplitInvoiceOutput[]> {
  onProgress?.({
    stage: "loading",
    currentPage: 0,
    totalPages: 0,
    message: "Loading batched PDF document...",
  });

  // pdf.js may transfer the underlying ArrayBuffer, so pass a copy
  const loadingTask = pdfjsLib.getDocument({ data: pdfBytes.slice() });
  const pdfDoc = await loadingTask.promise;
  const totalPages = pdfDoc.numPages;

  let ocrWorker: TesseractWorker | null = null;
  const pageAnalyses: PageAnalysis[] = [];

  try {
    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      onProgress?.({
        stage: "extracting",
        currentPage: pageNum,
        totalPages,
        message: `Extracting text from page ${pageNum} of ${totalPages}...`,
      });

      const page = await pdfDoc.getPage(pageNum);
      const textContent = await page.getTextContent();
      let pageText = textContent.items
        .map((item) => ("str" in item ? item.str : ""))
        .join(" ")
        .trim();

      let ocrUsed = false;
      if (pageText.length < MIN_SELECTABLE_TEXT_LENGTH) {
        onProgress?.({
          stage: "ocr",
          currentPage: pageNum,
          totalPages,
          message: `No selectable text on page ${pageNum}. Running local OCR...`,
        });

        if (!ocrWorker) {
          ocrWorker = await createWorker("eng");
        }
        pageText = await runPageOcr(page, ocrWorker);
        ocrUsed = true;
      }

      pageAnalyses.push({
        pageNumber: pageNum,
        text: pageText,
        ocrUsed,
        vendor: matchVendor(pageText, vendors),
        invoiceNumber: extractInvoiceNumber(pageText),
        invoiceDate: extractDate(pageText),
        amount: extractAmount(pageText),
      });
    }
  } finally {
    if (ocrWorker) {
      await ocrWorker.terminate();
    }
    await pdfDoc.destroy();
  }

  onProgress?.({
    stage: "splitting",
    currentPage: totalPages,
    totalPages,
    message: "Detecting invoice boundaries and splitting PDF...",
  });

  const boundaries = detectBoundaries(pageAnalyses);
  const sourcePdf = await PDFDocument.load(pdfBytes);
  const outputs: SplitInvoiceOutput[] = [];

  for (const boundary of boundaries) {
    const resolvedVendor =
      overrideVendor && overrideVendor.trim().length > 0
        ? overrideVendor.trim()
        : boundary.vendor;
    const splitDoc = await PDFDocument.create();
    const pageIndices: number[] = [];
    for (let p = boundary.startPage; p <= boundary.endPage; p++) {
      pageIndices.push(p - 1);
    }

    const copiedPages = await splitDoc.copyPages(sourcePdf, pageIndices);
    copiedPages.forEach((copiedPage) => splitDoc.addPage(copiedPage));

    const bytes = await splitDoc.save();
    const filename = formatInvoiceFilename(
      boundary.invoiceDate,
      resolvedVendor,
      boundary.amount
    );

    outputs.push({
      ...boundary,
      vendor: resolvedVendor,
      filename,
      bytes,
    });
  }

  onProgress?.({
    stage: "done",
    currentPage: totalPages,
    totalPages,
    message: `Split into ${outputs.length} invoice${outputs.length === 1 ? "" : "s"}.`,
  });

  return outputs;
}
