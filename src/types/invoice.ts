export interface VendorConfig {
  id: string;
  name: string;
  aliases: string[];
}

export interface InvoiceRecord {
  id?: number;
  vendor: string;
  invoice_date: string; // YYYY-MM-DD
  amount: number;
  invoice_number: string | null;
  file_path: string;
  page_count: number;
  ocr_used: boolean;
  created_at?: string;
}

export interface PageNumberInfo {
  current: number;
  total: number;
}

export interface PageAnalysis {
  pageNumber: number; // 1-based source PDF page index
  text: string;
  ocrUsed: boolean;
  rotationCorrection: 0 | 90 | 180 | 270; // clockwise degrees to make page upright
  vendor: string | null;
  invoiceNumber: string | null;
  invoiceDate: string | null;
  amount: number | null;
  pageInfo: PageNumberInfo | null;
}

export interface InvoiceBoundary {
  startPage: number; // 1-based inclusive (first page in group)
  endPage: number; // 1-based inclusive (last page in group)
  pageNumbers: number[]; // ordered 1-based source PDF page indices
  pageRotations: Record<number, 0 | 90 | 180 | 270>;
  vendor: string;
  invoiceDate: string; // YYYY-MM-DD
  amount: number;
  invoiceNumber: string | null;
  ocrUsed: boolean;
}

export interface SplitInvoiceOutput extends InvoiceBoundary {
  filename: string;
  bytes: Uint8Array;
}

export interface ProcessingProgress {
  stage: "loading" | "extracting" | "ocr" | "splitting" | "saving" | "done";
  currentPage: number;
  totalPages: number;
  message: string;
}

export interface InvoiceFilters {
  search: string;
  dateFrom: string;
  dateTo: string;
  minAmount: number;
  maxAmount: number;
}

export interface UpdateInfo {
  current_version: string;
  latest_version: string;
  update_available: boolean;
  download_url: string | null;
  release_url: string;
  release_notes: string;
}

export interface ScannerDevice {
  id: string;
  name: string;
  manufacturer: string;
  has_feeder: boolean;
}

export type ScanSource = "auto" | "flatbed" | "feeder";
export type ScanColorMode = "color" | "grayscale" | "bw";

export interface ScanOptions {
  device_id: string | null;
  use_native_dialog: boolean;
  source: ScanSource;
  color_mode: ScanColorMode;
  dpi: number;
}

export interface ScannedPage {
  data_base64: string;
  mime_type: string;
  width: number;
  height: number;
  dpi: number;
}

export interface ScanResult {
  pages: ScannedPage[];
  cancelled: boolean;
  device_name: string | null;
}

export interface StagedScanPage {
  id: string;
  dataUrl: string;
  mimeType: string;
  width: number;
  height: number;
  dpi: number;
  rotation: 0 | 90 | 180 | 270;
  label: string;
}

export interface OcrPdfProgress {
  stage: "initializing" | "ocr" | "building" | "ingesting" | "done";
  currentPage: number;
  totalPages: number;
  message: string;
}

export interface ManualSplitGroup {
  id: string;
  pageNumbers: number[]; // 1-based page indices in order
  pageRotations?: Record<number, 0 | 90 | 180 | 270>;
  filename: string;
  vendor: string;
  invoiceDate: string;
  amount: number;
  invoiceNumber: string | null;
}

export interface OcrWordBox {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowsOcrResult {
  text: string;
  words: OcrWordBox[];
  image_width: number;
  image_height: number;
}


