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
