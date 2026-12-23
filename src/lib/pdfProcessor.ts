import { invoke } from "@tauri-apps/api/core";
import Fuse from "fuse.js";
import { degrees, PDFDocument } from "pdf-lib";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { createWorker, type Worker as TesseractWorker } from "tesseract.js";
import defaultVendors from "@/config/vendors.json";
import type {
  InvoiceBoundary,
  PageAnalysis,
  PageNumberInfo,
  ProcessingProgress,
  SplitInvoiceOutput,
  VendorConfig,
  WindowsOcrResult,
} from "@/types/invoice";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const MIN_SELECTABLE_TEXT_LENGTH = 25;

const MONTH_MAP: Record<string, string> = {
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

const INVALID_INVOICE_WORDS = new Set([
  "DATE",
  "TOTAL",
  "NUMBER",
  "NO",
  "PAGE",
  "TERMS",
  "ORIGINAL",
  "BALANCE",
  "DUE",
  "PO",
  "ACCOUNT",
  "SHIP",
  "BILL",
  "TAX",
  "AMOUNT",
  "INVOICE",
  "USD",
]);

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

  const safeVendor =
    vendor.replace(/[^a-zA-Z0-9]+/g, "").slice(0, 48) || "UnknownVendor";

  const safeAmount = Number.isFinite(amount) ? amount.toFixed(2) : "0.00";
  return `${safeDate}_${safeVendor}_${safeAmount}.pdf`;
}

/**
 * Extracts a normalized YYYY-MM-DD date from invoice text.
 * Supports YYYY-MM-DD, DD-MMM-YY(YY) (e.g. 02-MAR-26), MM/DD/YYYY, MM/DD/YY, and Month DD, YYYY.
 */
export function extractDate(text: string): string | null {
  // 1. ISO format: 2026-03-15
  const isoMatch = text.match(
    /\b(20\d{2})[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])\b/
  );
  if (isoMatch) {
    const [, y, m, d] = isoMatch;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  // 2. DD-MMM-YY or DD-MMM-YYYY (e.g. 02-MAR-26 from STERIS)
  const ddMmmYy = text.match(
    /\b(0?[1-9]|[12]\d|3[01])[-/\s](Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)[-/\s](\d{2}|\d{4})\b/i
  );
  if (ddMmmYy) {
    const [, day, monthStr, rawYear] = ddMmmYy;
    const month = MONTH_MAP[monthStr.toLowerCase()];
    if (month) {
      const year = rawYear.length === 2 ? `20${rawYear}` : rawYear;
      return `${year}-${month}-${day.padStart(2, "0")}`;
    }
  }

  // 3. US 4-digit year: MM/DD/YYYY or MM-DD-YYYY (e.g. 12/03/2026)
  const us4Match = text.match(
    /\b(0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])[-/](20\d{2})\b/
  );
  if (us4Match) {
    const [, m, d, y] = us4Match;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  // 4. US 2-digit year: MM/DD/YY (e.g. 12/03/26 from Henry Schein)
  const us2Match = text.match(
    /\b(0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])[-/](\d{2})\b/
  );
  if (us2Match) {
    const [, m, d, yy] = us2Match;
    return `20${yy}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  // 5. Written month: March 15, 2026
  const writtenMatch = text.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2}),?\s+(20\d{2})\b/i
  );
  if (writtenMatch) {
    const [, monthStr, day, year] = writtenMatch;
    const month = MONTH_MAP[monthStr.toLowerCase()];
    if (month) {
      return `${year}-${month}-${day.padStart(2, "0")}`;
    }
  }

  return null;
}

/**
 * Extracts the primary currency total from invoice text.
 * Prioritizes labeled totals ("Invoice Total", "Amount Due", "Invoice Balance", "Total").
 */
export function extractAmount(text: string): number | null {
  const labeledRegex =
    /(?:grand\s+total|total\s+due|amount\s+due|balance\s+due|invoice\s+total|invoice\s+balance|total)\s*[:#]?\s*(?:USD\s*)?\$?\s*([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})|[0-9]+(?:\.[0-9]{2}))/gi;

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

  // Handle vertically stacked "TOTAL\n131.78" or "131.78\nTOTAL" (e.g. STERIS OCR)
  const stackedTotal = text.match(
    /\b([0-9]{1,3}(?:,[0-9]{3})*\.[0-9]{2})\s*(?:USD)?\s*(?:\r?\n|\s)+TOTAL\b/i
  );
  if (stackedTotal) {
    const parsed = parseFloat(stackedTotal[1].replace(/,/g, ""));
    if (Number.isFinite(parsed)) return parsed;
  }

  // Fallback: largest currency figure with $ symbol
  const currencyRegex =
    /\$\s*([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})|[0-9]+(?:\.[0-9]{2}))/g;
  let maxCurrency: number | null = null;
  while ((match = currencyRegex.exec(text)) !== null) {
    const parsed = parseFloat(match[1].replace(/,/g, ""));
    if (Number.isFinite(parsed) && (maxCurrency === null || parsed > maxCurrency)) {
      maxCurrency = parsed;
    }
  }
  return maxCurrency;
}

function cleanInvoiceCandidate(raw: string): string | null {
  let token = raw.trim();
  // Fix OCR-garbled leading "I" in "INV..." (e.g. "]NV01499327", "|NV01499327", "1NV01499327")
  token = token.replace(/^[:#\-—–\s]*[1lI|\[\]!]NV/i, "INV");
  token = token.replace(/^[:#\-—–\[\]|()\s]+|[,.;:\]\s]+$/g, "");
  // If leading "I" was completely dropped before "NV" + digits (e.g. "NV01499327")
  token = token.replace(/^NV(\d{5,})/i, "INV$1");
  // Collapse single accidental OCR space inside prefixed IDs like "INVO1 499327"
  token = token.replace(/^(INV[A-Z0-9]{1,4})\s+(\d{4,10})$/i, "$1$2");
  // Fix common OCR confusion: "INVO1499327" -> "INV01499327"
  token = token.replace(/^INVO(\d)/i, "INV0$1");
  token = token.toUpperCase();

  if (token.length < 5 || token.length > 20) return null;
  if (INVALID_INVOICE_WORDS.has(token)) return null;
  // Never treat Account Numbers (e.g. ACCT-0000023679) as invoice numbers
  if (/^ACCT[-_]?/i.test(token)) return null;
  // Must contain at least 4 digits and only alphanumeric / hyphen
  if (!/^[A-Z0-9-]+$/.test(token)) return null;
  const digitCount = (token.match(/\d/g) || []).length;
  if (digitCount < 4) return null;
  // Exclude US phone numbers (e.g. 440-354-2600, 800-472-4346) or EIN/D&B (11-3136595)
  if (/^\d{3}-\d{3}-\d{4}$/.test(token)) return null;
  if (/^\d{2}-\d{7}$/.test(token)) return null;
  if (/^\d{2}-\d{3}-\d{4}$/.test(token)) return null;
  // Exclude ZIP+4 like 75230-2223 or 75267-6548
  if (/^\d{5}-\d{4}$/.test(token)) return null;

  return token;
}

/**
 * Extracts an invoice number across real-world layouts:
 * 1. Same-line: "Invoice Number: INV01499327", "Invoice Number: ]NV01499327", "Invoice #: 65520347"
 * 2. Table header with value underneath (Henry Schein):
 *    "Invoice# Invoice Date Due Date Invoice Total" -> next line "65520347 12/03/26 ..."
 * 3. Stacked INVOICE table with NUMBER box (STERIS):
 *    "INVOICE" ... "NUMBER" ... "15828704" (skipping interleaved phone/ZIP/GLN on the same OCR line)
 * 4. Two-column OCR block (Covidien):
 *    "Invoice Number:" in label column, "5879766023" a few lines below in value column.
 */
export function extractInvoiceNumber(text: string): string | null {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  // 1. Direct same-line match after "Invoice Number" / "Invoice #" / "Invoice No."
  //    Allows OCR noise like "—", "]", "|", "1" right before INV/alphanumeric value
  for (const line of lines) {
    const direct = line.match(
      /\b(?:invoice\s*(?:no\.?|number|#)|inv\.?\s*(?:no\.?|#|:))\s*[:\-—–=.\s]*([\]\[|!A-Z0-9]{1,6}\d[A-Z0-9-]{3,16}(?:\s+\d{4,10})?)/i
    );
    if (direct) {
      const candidate = cleanInvoiceCandidate(direct[1]);
      if (candidate) return candidate;
    }
  }

  // 2. Table header where value is under "Invoice#" / "Invoice #" (Henry Schein top & bottom stub)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/\binvoice\s*#/i.test(line)) {
      // Look at the next 1..3 lines for a number directly before a date (e.g. "65520347 12/03/26")
      for (let j = i + 1; j <= Math.min(i + 3, lines.length - 1); j++) {
        const nextLine = lines[j];
        if (/\b(?:account|routing)\s*number\b/i.test(nextLine)) continue;
        const beforeDate = nextLine.match(
          /\b([A-Z]{0,4}\d{5,12})\b\s*\|?\s*\d{1,2}[/-]\d{1,2}[/-]\d{2,4}/i
        );
        if (beforeDate) {
          const candidate = cleanInvoiceCandidate(beforeDate[1]);
          if (candidate) return candidate;
        }
        // Or first 6-12 digit token on the row right under "Invoice#"
        const firstToken = nextLine.match(/\b([A-Z]{0,4}\d{6,12})\b/i);
        if (firstToken) {
          const candidate = cleanInvoiceCandidate(firstToken[1]);
          if (candidate) return candidate;
        }
      }
    }
  }

  // 3. Standalone "NUMBER" box in the header (e.g. STERIS where "INVOICE" is white-on-black
  //    and often missed by OCR, while "NUMBER" and "15828704" are crisp black-on-white).
  //    Ignores qualified labels like PURCHASE ORDER NUMBER, SALES ORDER NUMBER, CUSTOMER NUMBER, etc.
  const headerText = lines.slice(0, Math.min(25, lines.length)).join("\n");
  const standaloneNumberRegex =
    /(?<!ORDER\s)(?<!PURCHASE\s)(?<!SALES\s)(?<!CUSTOMER\s)(?<!ACCOUNT\s)(?<!SERIAL\s)(?<!PART\s)(?<!PAGE\s)(?<!ITEM\s)(?<!LINE\s)(?<!PHONE\s)(?<!FAX\s)(?<!TAX\s)(?<!REFERENCE\s)(?<!TRACKING\s)\bNUMBER\b/gi;
  let numLabelMatch: RegExpExecArray | null;
  while ((numLabelMatch = standaloneNumberRegex.exec(headerText)) !== null) {
    const afterNumber = headerText.slice(
      numLabelMatch.index + numLabelMatch[0].length,
      numLabelMatch.index + numLabelMatch[0].length + 240
    );
    // Stop before subsequent table sections
    const bounded = afterNumber.split(
      /\b(?:TAX\s+REG|GLN\s*#|DATE\b|PAGE\b|BILL\s*TO|SHIP\s*TO|PURCHASE\s+ORDER)/i
    )[0];
    // Strip P.O. Box numbers if interleaved on the same OCR line
    const withoutPoBox = bounded.replace(/\bP\.?\s*O\.?\s*BOX\s+\d+\b/gi, " ");
    const tokens = withoutPoBox.match(/\b[A-Z0-9-]{6,16}\b/g) || [];
    for (const rawToken of tokens) {
      const candidate = cleanInvoiceCandidate(rawToken);
      if (candidate) return candidate;
    }
  }

  // 4. Two-column OCR block where "Invoice Number:" has no value on its line (e.g. Covidien)
  for (let i = 0; i < lines.length; i++) {
    if (/\binvoice\s*(?:number|no\.?|#)\s*:?\s*$/i.test(lines[i])) {
      for (let j = i + 1; j <= Math.min(i + 10, lines.length - 1); j++) {
        const nextLine = lines[j];
        // Skip account/routing numbers, dates, "1 of 1", and currency lines
        if (/\b(?:account|routing)\s*number\b/i.test(nextLine)) continue;
        if (/\d{1,2}[/-]\d{1,2}[/-]\d{2,4}/.test(nextLine)) continue;
        if (/\bof\b/i.test(nextLine) || /\$/.test(nextLine)) continue;
        const standalone = nextLine.match(/^([\]\[|!A-Z]{0,5}\d{5,12})$/i);
        if (standalone) {
          const candidate = cleanInvoiceCandidate(standalone[1]);
          if (candidate) return candidate;
        }
      }
    }
  }

  // 5. Fallback: explicit INV-prefixed token (including OCR-garbled ]NV / 1NV / INVO) anywhere
  const invToken = text.match(/(?:^|[\s:(\[])([\]\[|!1lI]NV[A-Z0-9-]{4,15})\b/i);
  if (invToken) {
    const candidate = cleanInvoiceCandidate(invToken[1]);
    if (candidate) return candidate;
  }

  return null;
}

/**
 * Extracts "Page X of Y" (including common OCR typos like "Page lof 2", "Page 2o0f 2").
 */
export function extractPageInfo(text: string): PageNumberInfo | null {
  const match = text.match(
    /\bpage\s*(?:number\s*:?\s*)?([0-9Il|]{1,2})\s*(?:of|o0f|0f|\/)\s*([0-9Il|]{1,2})\b/i
  );
  if (match) {
    const normalizeDigit = (s: string) =>
      parseInt(s.replace(/[Il|]/g, "1"), 10);
    const current = normalizeDigit(match[1]);
    const total = normalizeDigit(match[2]);
    if (current >= 1 && total >= current && total <= 50) {
      return { current, total };
    }
  }

  // Two-column fallback: "Page Number:" followed within a few lines by "1 of 2"
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  for (let i = 0; i < lines.length; i++) {
    if (/^page\s*(?:number)?\s*:?$/i.test(lines[i])) {
      for (let j = i + 1; j <= Math.min(i + 8, lines.length - 1); j++) {
        const m = lines[j].match(/^(\d{1,2})\s+of\s+(\d{1,2})$/i);
        if (m) {
          const current = parseInt(m[1], 10);
          const total = parseInt(m[2], 10);
          if (current >= 1 && total >= current && total <= 50) {
            return { current, total };
          }
        }
      }
    }
  }

  return null;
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
      if (alias.length >= 3 && normalizedText.includes(alias.toLowerCase())) {
        return vendor.name;
      }
    }
  }

  // Fuzzy match line-by-line (headers are usually in the first ~30 lines)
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
    .slice(0, 35);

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

function scoreOcrQuality(text: string, confidence: number): number {
  const upper = text.toUpperCase();
  let keywordHits = 0;
  for (const kw of INVOICE_KEYWORDS) {
    if (upper.includes(kw)) keywordHits += 1;
  }
  const readableWords = (text.match(/\b[A-Za-z]{3,}\b/g) || []).length;
  return confidence + keywordHits * 12 + Math.min(readableWords, 40) * 0.5;
}

interface PdfOcrSession {
  windowsOcrDisabled: boolean;
  worker: TesseractWorker | null;
}

/**
 * Renders a PDF.js page to an offscreen canvas rotated by `extraRotation` clockwise degrees
 * and runs native offline Windows OCR when available, falling back to Tesseract.js.
 */
async function recognizePageAtRotation(
  page: pdfjsLib.PDFPageProxy,
  session: PdfOcrSession,
  extraRotation: 0 | 90 | 180 | 270,
  scale: number
): Promise<{ text: string; confidence: number; score: number }> {
  const effectiveRotation = (page.rotate + extraRotation) % 360;
  const viewport = page.getViewport({ scale, rotation: effectiveRotation });
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);

  const context = canvas.getContext("2d");
  if (!context) {
    return { text: "", confidence: 0, score: 0 };
  }

  await page.render({ canvasContext: context, viewport }).promise;

  let trimmed = "";
  let confidence = 0;

  const isTauri =
    typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

  if (isTauri && !session.windowsOcrDisabled) {
    try {
      const imageBase64 = canvas.toDataURL("image/jpeg", 0.92);
      const winRes = await invoke<WindowsOcrResult>("windows_ocr_image", {
        imageBase64,
      });
      trimmed = winRes.text.trim();
      const readableWords = (trimmed.match(/\b[A-Za-z0-9]{2,}\b/g) || []).length;
      confidence =
        readableWords === 0 ? 0 : Math.min(95, 55 + Math.min(readableWords, 30) * 1.2);
      canvas.width = 0;
      canvas.height = 0;
      return {
        text: trimmed,
        confidence,
        score: scoreOcrQuality(trimmed, confidence),
      };
    } catch {
      session.windowsOcrDisabled = true;
    }
  }

  if (!session.worker) {
    session.worker = await createWorker("eng");
  }
  const {
    data: { text, confidence: tessConf },
  } = await session.worker.recognize(canvas);

  canvas.width = 0;
  canvas.height = 0;

  trimmed = text.trim();
  confidence = tessConf || 0;
  return {
    text: trimmed,
    confidence,
    score: scoreOcrQuality(trimmed, confidence),
  };
}

/**
 * Runs OCR on a scanned page and automatically detects if the page is sideways/upside-down
 * (e.g. landscape or 90° rotated scan), returning both the upright text and the clockwise
 * rotation correction (0 | 90 | 180 | 270) to apply permanently via pdf-lib.
 */
async function runAutoOrientedOcr(
  page: pdfjsLib.PDFPageProxy,
  session: PdfOcrSession
): Promise<{ text: string; rotationCorrection: 0 | 90 | 180 | 270 }> {
  const baseViewport = page.getViewport({ scale: 1.0 });
  const isLandscape = baseViewport.width > baseViewport.height;

  // Try upright (0°) first at full OCR scale
  const zeroResult = await recognizePageAtRotation(page, session, 0, 1.8);
  const zeroUpper = zeroResult.text.toUpperCase();
  const zeroKeywords = INVOICE_KEYWORDS.filter((kw) =>
    zeroUpper.includes(kw)
  ).length;

  // If portrait and clearly readable with invoice keywords, no need to test other rotations
  if (!isLandscape && zeroResult.confidence >= 72 && zeroKeywords >= 3) {
    return { text: zeroResult.text, rotationCorrection: 0 };
  }

  // Test 270° (fixes 90°-clockwise scans like STERIS) and 90° at fast scale first
  const candidates: Array<{
    rot: 0 | 90 | 180 | 270;
    text: string;
    confidence: number;
    score: number;
  }> = [{ rot: 0, ...zeroResult }];

  for (const rot of [270, 90] as const) {
    const probe = await recognizePageAtRotation(page, session, rot, 1.3);
    candidates.push({ rot, ...probe });
  }

  // Also test 180° if none of 0/270/90 scored strongly
  const bestSoFar = candidates.reduce((a, b) => (b.score > a.score ? b : a));
  if (bestSoFar.confidence < 65) {
    const probe180 = await recognizePageAtRotation(page, session, 180, 1.3);
    candidates.push({ rot: 180, ...probe180 });
  }

  const winner = candidates.reduce((a, b) => (b.score > a.score ? b : a));

  // If a rotated orientation clearly beat 0°, re-run at full 1.8x scale for crisp OCR text
  if (winner.rot !== 0 && winner.score > zeroResult.score + 10) {
    const fullRes = await recognizePageAtRotation(page, session, winner.rot, 1.8);
    return { text: fullRes.text, rotationCorrection: winner.rot };
  }

  return { text: zeroResult.text, rotationCorrection: 0 };
}

/**
 * Reconstructs line-preserved text from pdf.js text items and detects if digital text
 * is rotated sideways (90°, 180°, or 270°).
 */
function extractDigitalTextAndRotation(
  textContent: Awaited<ReturnType<pdfjsLib.PDFPageProxy["getTextContent"]>>,
  isLandscape: boolean
): { text: string; rotationCorrection: 0 | 90 | 180 | 270 } {
  const lines: string[] = [];
  let currentLine = "";
  let lastY: number | null = null;
  const angleCounts: Record<number, number> = { 0: 0, 90: 0, 180: 0, 270: 0 };

  for (const item of textContent.items) {
    if (!("str" in item) || !item.str) continue;

    // Detect text baseline angle from PDF transform matrix [a, b, c, d, tx, ty]
    if (Array.isArray(item.transform) && item.transform.length >= 6) {
      const [a, b, , , , y] = item.transform;
      const deg = ((Math.round((Math.atan2(b, a) * 180) / Math.PI / 90) * 90) + 360) % 360;
      if (deg in angleCounts) {
        angleCounts[deg] += item.str.trim().length;
      }
      if (lastY !== null && Math.abs(y - lastY) > 4) {
        if (currentLine.trim()) lines.push(currentLine.trim());
        currentLine = item.str;
      } else {
        currentLine += (currentLine ? " " : "") + item.str;
      }
      lastY = y;
    } else {
      currentLine += (currentLine ? " " : "") + item.str;
    }
  }
  if (currentLine.trim()) lines.push(currentLine.trim());

  let dominantAngle = 0;
  let maxWeight = -1;
  for (const angle of [0, 90, 180, 270]) {
    if (angleCounts[angle] > maxWeight) {
      maxWeight = angleCounts[angle];
      dominantAngle = angle;
    }
  }

  // Convert text angle to clockwise rotation correction to make it upright (0°)
  let rotationCorrection: 0 | 90 | 180 | 270 = 0;
  if (dominantAngle === 90) rotationCorrection = 90;
  else if (dominantAngle === 270) rotationCorrection = 270;
  else if (dominantAngle === 180) rotationCorrection = 180;
  else if (isLandscape && dominantAngle === 0 && maxWeight === 0) {
    rotationCorrection = 0;
  }

  return { text: lines.join("\n"), rotationCorrection };
}

/**
 * Groups analyzed pages into logical invoices:
 * - Pages sharing the same invoice number are automatically merged together and
 *   sorted by their detected page number (e.g. "Page 1 of 2" before "Page 2 of 2").
 * - Adjacent pages without an invoice number stay attached to the current invoice
 *   unless a different vendor is detected.
 */
export function detectBoundaries(pages: PageAnalysis[]): InvoiceBoundary[] {
  if (pages.length === 0) return [];

  const today = new Date().toISOString().slice(0, 10);

  interface WorkingGroup {
    pages: PageAnalysis[];
    vendor: string;
    invoiceDate: string;
    amount: number;
    invoiceNumber: string | null;
    ocrUsed: boolean;
  }

  const groups: WorkingGroup[] = [];
  const byInvoiceNumber = new Map<string, WorkingGroup>();

  for (const page of pages) {
    // 1. If this page has an invoice number we've already seen, merge into that group!
    if (page.invoiceNumber && byInvoiceNumber.has(page.invoiceNumber)) {
      const existing = byInvoiceNumber.get(page.invoiceNumber)!;
      existing.pages.push(page);
      existing.ocrUsed = existing.ocrUsed || page.ocrUsed;
      if (existing.vendor === "Unknown Vendor" && page.vendor) {
        existing.vendor = page.vendor;
      }
      if (page.invoiceDate && existing.invoiceDate === today) {
        existing.invoiceDate = page.invoiceDate;
      }
      if (page.amount !== null && page.amount > existing.amount) {
        existing.amount = page.amount;
      }
      continue;
    }

    const lastGroup = groups[groups.length - 1];
    const isContinuationWithoutNewInv =
      lastGroup &&
      !page.invoiceNumber &&
      (!page.vendor ||
        page.vendor === lastGroup.vendor ||
        lastGroup.vendor === "Unknown Vendor") &&
      !(page.pageInfo && page.pageInfo.current === 1);

    if (isContinuationWithoutNewInv) {
      lastGroup.pages.push(page);
      lastGroup.ocrUsed = lastGroup.ocrUsed || page.ocrUsed;
      if (lastGroup.vendor === "Unknown Vendor" && page.vendor) {
        lastGroup.vendor = page.vendor;
      }
      if (page.invoiceDate && lastGroup.invoiceDate === today) {
        lastGroup.invoiceDate = page.invoiceDate;
      }
      if (page.amount !== null && page.amount > 0) {
        lastGroup.amount = page.amount;
      }
    } else {
      const newGroup: WorkingGroup = {
        pages: [page],
        vendor: page.vendor ?? "Unknown Vendor",
        invoiceDate: page.invoiceDate ?? today,
        amount: page.amount ?? 0,
        invoiceNumber: page.invoiceNumber,
        ocrUsed: page.ocrUsed,
      };
      groups.push(newGroup);
      if (page.invoiceNumber) {
        byInvoiceNumber.set(page.invoiceNumber, newGroup);
      }
    }
  }

  // Sort pages within each invoice group by detected Page X of Y (fallback: source order)
  return groups.map((group) => {
    const sortedPages = [...group.pages].sort((a, b) => {
      if (a.pageInfo && b.pageInfo && a.pageInfo.current !== b.pageInfo.current) {
        return a.pageInfo.current - b.pageInfo.current;
      }
      return a.pageNumber - b.pageNumber;
    });

    const pageNumbers = sortedPages.map((p) => p.pageNumber);
    const pageRotations: Record<number, 0 | 90 | 180 | 270> = {};
    for (const p of sortedPages) {
      pageRotations[p.pageNumber] = p.rotationCorrection;
    }

    return {
      startPage: pageNumbers[0],
      endPage: pageNumbers[pageNumbers.length - 1],
      pageNumbers,
      pageRotations,
      vendor: group.vendor,
      invoiceDate: group.invoiceDate,
      amount: group.amount,
      invoiceNumber: group.invoiceNumber,
      ocrUsed: group.ocrUsed,
    };
  });
}

/**
 * Merges multiple PDF buffers in order into a single PDF buffer using pdf-lib.
 */
export async function mergePdfBuffers(
  buffers: Uint8Array[]
): Promise<Uint8Array> {
  const merged = await PDFDocument.create();
  for (const buf of buffers) {
    const src = await PDFDocument.load(buf);
    const indices = src.getPageIndices();
    const copied = await merged.copyPages(src, indices);
    copied.forEach((p) => merged.addPage(p));
  }
  return merged.save();
}

/**
 * Full ingestion pipeline:
 * 1. Reads batched PDF page-by-page using pdfjs-dist (falling back to auto-oriented Tesseract.js OCR).
 * 2. Detects sideways/landscape pages and determines upright rotation correction.
 * 3. Extracts dates, amounts, invoice numbers, page numbers, and fuzzy-matches vendors via Fuse.js.
 * 4. Groups/merges pages with matching invoice numbers sorted by page number.
 * 5. Splits/merges and permanently rotates pages upright using pdf-lib.
 */
export async function processBatchedPdf(
  pdfBytes: Uint8Array,
  vendors: VendorConfig[] = defaultVendors,
  onProgress?: (progress: ProcessingProgress) => void,
  overrideVendor?: string,
  options?: {
    precomputedPageTexts?: string[];
    forceOcrUsed?: boolean;
  }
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

  const ocrSession: PdfOcrSession = {
    windowsOcrDisabled: false,
    worker: null,
  };
  const pageAnalyses: PageAnalysis[] = [];

  try {
    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      onProgress?.({
        stage: "extracting",
        currentPage: pageNum,
        totalPages,
        message: `Extracting text from page ${pageNum} of ${totalPages}...`,
      });

      const precomputedText = options?.precomputedPageTexts?.[pageNum - 1];
      let pageText: string;
      let rotationCorrection: 0 | 90 | 180 | 270 = 0;
      let ocrUsed = Boolean(options?.forceOcrUsed);

      if (precomputedText !== undefined) {
        pageText = precomputedText;
      } else {
        const page = await pdfDoc.getPage(pageNum);
        const baseViewport = page.getViewport({ scale: 1.0 });
        const isLandscape = baseViewport.width > baseViewport.height;
        const textContent = await page.getTextContent();
        const digital = extractDigitalTextAndRotation(textContent, isLandscape);

        pageText = digital.text;
        rotationCorrection = digital.rotationCorrection;

        if (pageText.length < MIN_SELECTABLE_TEXT_LENGTH) {
          onProgress?.({
            stage: "ocr",
            currentPage: pageNum,
            totalPages,
            message: `Scanning page ${pageNum} of ${totalPages} (with auto-orientation)...`,
          });

          const ocr = await runAutoOrientedOcr(page, ocrSession);
          pageText = ocr.text;
          rotationCorrection = ocr.rotationCorrection;
          ocrUsed = true;
        }
      }

      pageAnalyses.push({
        pageNumber: pageNum,
        text: pageText,
        ocrUsed,
        rotationCorrection,
        vendor: matchVendor(pageText, vendors),
        invoiceNumber: extractInvoiceNumber(pageText),
        invoiceDate: extractDate(pageText),
        amount: extractAmount(pageText),
        pageInfo: extractPageInfo(pageText),
      });
    }
  } finally {
    if (ocrSession.worker) {
      await ocrSession.worker.terminate();
    }
    await pdfDoc.destroy();
  }

  onProgress?.({
    stage: "splitting",
    currentPage: totalPages,
    totalPages,
    message: "Merging multi-page invoices and fixing orientation...",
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
    const pageIndices = boundary.pageNumbers.map((p) => p - 1);

    const copiedPages = await splitDoc.copyPages(sourcePdf, pageIndices);
    copiedPages.forEach((copiedPage, idx) => {
      const srcPageNum = boundary.pageNumbers[idx];
      const correction = boundary.pageRotations[srcPageNum] ?? 0;
      if (correction !== 0) {
        const existingAngle = copiedPage.getRotation().angle;
        copiedPage.setRotation(degrees((existingAngle + correction) % 360));
      }
      splitDoc.addPage(copiedPage);
    });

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
    message: `Organized into ${outputs.length} invoice${outputs.length === 1 ? "" : "s"}.`,
  });

  return outputs;
}
