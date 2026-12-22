import React, { useEffect, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist";
import {
  Building2,
  Calendar,
  Check,
  ChevronLeft,
  ChevronRight,
  DollarSign,
  Download,
  FileText,
  Hash,
  Loader2,
  Printer,
  Scissors,
  Trash2,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { loadLocalPdfBytes } from "@/lib/storage";
import type { InvoiceRecord } from "@/types/invoice";

const CUSTOM_COMPANY_VALUE = "__custom__";

interface PdfPreviewPaneProps {
  invoice: InvoiceRecord | null;
  knownCompanies: string[];
  onUpdateInvoice: (
    invoice: InvoiceRecord,
    updates: {
      vendor: string;
      invoiceDate: string;
      amount: number;
      invoiceNumber: string | null;
    }
  ) => Promise<void>;
  onDeleteInvoice: (invoice: InvoiceRecord) => Promise<void>;
  onSaveInvoice: (invoice: InvoiceRecord) => Promise<string | null>;
  onSplitInvoice?: (invoice: InvoiceRecord) => void;
}

export const PdfPreviewPane: React.FC<PdfPreviewPaneProps> = ({
  invoice,
  knownCompanies,
  onUpdateInvoice,
  onDeleteInvoice,
  onSaveInvoice,
  onSplitInvoice,
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [pageNum, setPageNum] = useState(1);
  const [numPages, setNumPages] = useState(0);
  const [scale, setScale] = useState(1.15);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedOption, setSelectedOption] = useState<string>("");
  const [customCompany, setCustomCompany] = useState<string>("");
  const [editDate, setEditDate] = useState<string>("");
  const [editAmount, setEditAmount] = useState<string>("");
  const [editInvoiceNumber, setEditInvoiceNumber] = useState<string>("");
  const [savingMeta, setSavingMeta] = useState(false);

  const [isPrinting, setIsPrinting] = useState(false);
  const [isSavingCopy, setIsSavingCopy] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  // Sync metadata fields and reset action states whenever the active invoice changes
  useEffect(() => {
    setConfirmingDelete(false);
    setSavedNotice(false);
    if (!invoice) {
      setSelectedOption("");
      setCustomCompany("");
      setEditDate("");
      setEditAmount("");
      setEditInvoiceNumber("");
      return;
    }
    if (knownCompanies.includes(invoice.vendor)) {
      setSelectedOption(invoice.vendor);
      setCustomCompany("");
    } else if (invoice.vendor === "Unknown Vendor") {
      setSelectedOption(CUSTOM_COMPANY_VALUE);
      setCustomCompany("");
    } else {
      setSelectedOption(CUSTOM_COMPANY_VALUE);
      setCustomCompany(invoice.vendor);
    }
    setEditDate(invoice.invoice_date);
    setEditAmount(invoice.amount.toFixed(2));
    setEditInvoiceNumber(invoice.invoice_number ?? "");
  }, [
    invoice?.id,
    invoice?.vendor,
    invoice?.invoice_date,
    invoice?.amount,
    invoice?.invoice_number,
    knownCompanies,
  ]);

  const handlePrint = async () => {
    if (!pdfDoc || isPrinting) return;
    setIsPrinting(true);
    setError(null);
    try {
      const pageImages: string[] = [];
      for (let i = 1; i <= pdfDoc.numPages; i++) {
        const page = await pdfDoc.getPage(i);
        const viewport = page.getViewport({ scale: 2.0 });
        const offscreen = document.createElement("canvas");
        offscreen.width = Math.floor(viewport.width);
        offscreen.height = Math.floor(viewport.height);
        const ctx = offscreen.getContext("2d");
        if (ctx) {
          await page.render({ canvasContext: ctx, viewport }).promise;
          pageImages.push(offscreen.toDataURL("image/png"));
        }
        offscreen.width = 0;
        offscreen.height = 0;
      }

      const iframe = document.createElement("iframe");
      iframe.style.position = "fixed";
      iframe.style.right = "0";
      iframe.style.bottom = "0";
      iframe.style.width = "0";
      iframe.style.height = "0";
      iframe.style.border = "0";
      document.body.appendChild(iframe);

      const doc = iframe.contentDocument;
      const win = iframe.contentWindow;
      if (!doc || !win) {
        iframe.remove();
        throw new Error("Unable to initialize print frame.");
      }

      const imgTags = pageImages
        .map(
          (src, idx) =>
            `<div class="page${idx < pageImages.length - 1 ? " break" : ""}"><img src="${src}" /></div>`
        )
        .join("");

      doc.open();
      doc.write(`<!doctype html><html><head><style>
        @page { margin: 0; }
        html, body { margin: 0; padding: 0; background: #fff; }
        .page { width: 100%; display: flex; justify-content: center; }
        .page.break { page-break-after: always; break-after: page; }
        img { max-width: 100%; height: auto; display: block; }
      </style></head><body>${imgTags}</body></html>`);
      doc.close();

      await new Promise<void>((resolve) => {
        const imgs = Array.from(doc.querySelectorAll("img"));
        if (imgs.length === 0) return resolve();
        let remaining = imgs.length;
        const done = () => {
          remaining -= 1;
          if (remaining <= 0) resolve();
        };
        imgs.forEach((img) => {
          if (img.complete) done();
          else {
            img.onload = done;
            img.onerror = done;
          }
        });
      });

      win.focus();
      win.print();
      setTimeout(() => iframe.remove(), 2000);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to print invoice."
      );
    } finally {
      setIsPrinting(false);
    }
  };

  const handleSaveCopy = async () => {
    if (!invoice || isSavingCopy) return;
    setIsSavingCopy(true);
    setError(null);
    try {
      const savedPath = await onSaveInvoice(invoice);
      if (savedPath) {
        setSavedNotice(true);
        setTimeout(() => setSavedNotice(false), 2500);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to save invoice copy."
      );
    } finally {
      setIsSavingCopy(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!invoice || isDeleting) return;
    setIsDeleting(true);
    setError(null);
    try {
      await onDeleteInvoice(invoice);
      setConfirmingDelete(false);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to delete invoice."
      );
    } finally {
      setIsDeleting(false);
    }
  };

  const effectiveCompany =
    selectedOption === CUSTOM_COMPANY_VALUE
      ? customCompany.trim() || invoice?.vendor || "Unknown Vendor"
      : selectedOption.trim();

  const parsedAmount = parseFloat(editAmount);
  const isMetaDirty =
    Boolean(invoice) &&
    (effectiveCompany !== invoice!.vendor ||
      editDate !== invoice!.invoice_date ||
      (Number.isFinite(parsedAmount) &&
        Math.abs(parsedAmount - invoice!.amount) > 0.001) ||
      editInvoiceNumber.trim() !== (invoice!.invoice_number ?? ""));

  const handleSaveMetadata = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!invoice || !isMetaDirty) return;
    setSavingMeta(true);
    setError(null);
    try {
      await onUpdateInvoice(invoice, {
        vendor: effectiveCompany,
        invoiceDate: editDate || invoice.invoice_date,
        amount: Number.isFinite(parsedAmount) ? parsedAmount : invoice.amount,
        invoiceNumber: editInvoiceNumber.trim() || null,
      });
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to update invoice details."
      );
    } finally {
      setSavingMeta(false);
    }
  };

  // Load local PDF bytes whenever the selected invoice changes
  useEffect(() => {
    let cancelled = false;
    let loadedDoc: pdfjsLib.PDFDocumentProxy | null = null;

    async function load() {
      if (!invoice) {
        setPdfDoc(null);
        setNumPages(0);
        setPageNum(1);
        setError(null);
        return;
      }

      setLoading(true);
      setError(null);
      try {
        const bytes = await loadLocalPdfBytes(invoice.file_path);
        const doc = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
        if (cancelled) {
          await doc.destroy();
          return;
        }
        loadedDoc = doc;
        setPdfDoc(doc);
        setNumPages(doc.numPages);
        setPageNum(1);
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : "Failed to load local PDF."
          );
          setPdfDoc(null);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    load();
    return () => {
      cancelled = true;
      if (loadedDoc) {
        loadedDoc.destroy().catch(() => {});
      }
    };
  }, [invoice?.file_path]);

  // Render the active page onto the preview canvas
  useEffect(() => {
    if (!pdfDoc || !canvasRef.current) return;
    let renderTask: pdfjsLib.RenderTask | null = null;
    let cancelled = false;

    async function renderPage() {
      try {
        const page = await pdfDoc!.getPage(pageNum);
        if (cancelled || !canvasRef.current) return;

        const viewport = page.getViewport({ scale });
        const canvas = canvasRef.current;
        const context = canvas.getContext("2d");
        if (!context) return;

        const outputScale = window.devicePixelRatio || 1;
        canvas.width = Math.floor(viewport.width * outputScale);
        canvas.height = Math.floor(viewport.height * outputScale);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        const transform =
          outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined;

        renderTask = page.render({
          canvasContext: context,
          transform,
          viewport,
        });
        await renderTask.promise;
      } catch (err) {
        if ((err as { name?: string })?.name !== "RenderingCancelledException") {
          setError("Unable to render PDF page.");
        }
      }
    }

    renderPage();
    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [pdfDoc, pageNum, scale]);

  if (!invoice) {
    return (
      <div className="flex h-full flex-col items-center justify-center rounded-xl border border-slate-200 bg-white p-8 text-center">
        <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-slate-100 text-slate-400">
          <FileText className="h-6 w-6" />
        </div>
        <h3 className="text-sm font-semibold text-[#0F172A]">
          No Invoice Selected
        </h3>
        <p className="mt-1 max-w-xs text-xs text-slate-500">
          Select any processed invoice from the table on the left to inspect its
          local PDF directly here.
        </p>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
      {/* Preview Toolbar */}
      <div className="border-b border-slate-200 bg-white px-4 py-3">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 pr-2">
            <h3 className="truncate text-sm font-semibold text-[#0F172A]">
              {invoice.vendor}
            </h3>
            <p className="truncate text-xs text-slate-500" title={invoice.file_path}>
              {invoice.file_path}
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {/* Save As Copy */}
            <button
              type="button"
              onClick={handleSaveCopy}
              disabled={isSavingCopy}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-[#F8FAFC] px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-white hover:text-[#0F172A] disabled:opacity-50"
              title="Save a copy of this invoice PDF"
            >
              {isSavingCopy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : savedNotice ? (
                <Check className="h-3.5 w-3.5 text-emerald-600" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              {savedNotice ? "Saved" : "Save"}
            </button>

            {/* Split Multi-Page Invoice PDF */}
            {onSplitInvoice && (
              <button
                type="button"
                onClick={() => onSplitInvoice(invoice)}
                disabled={!pdfDoc || numPages < 2}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-[#F8FAFC] px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700 disabled:cursor-not-allowed disabled:opacity-45"
                title={
                  numPages < 2
                    ? "Only multi-page PDFs (2+ pages) can be split"
                    : "Split this multi-page invoice into separate PDFs"
                }
              >
                <Scissors className="h-3.5 w-3.5" />
                Split
              </button>
            )}

            {/* Print Single Invoice */}
            <button
              type="button"
              onClick={handlePrint}
              disabled={!pdfDoc || isPrinting}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-[#F8FAFC] px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-white hover:text-[#0F172A] disabled:opacity-50"
              title="Print this invoice"
            >
              {isPrinting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Printer className="h-3.5 w-3.5" />
              )}
              Print
            </button>

            {/* Delete Invoice (with inline confirmation) */}
            {confirmingDelete ? (
              <div className="flex items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-2 py-1">
                <button
                  type="button"
                  onClick={handleConfirmDelete}
                  disabled={isDeleting}
                  className="text-xs font-semibold text-red-700 hover:underline disabled:opacity-50"
                >
                  {isDeleting ? "Deleting..." : "Confirm"}
                </button>
                <span className="text-red-300">|</span>
                <button
                  type="button"
                  onClick={() => setConfirmingDelete(false)}
                  disabled={isDeleting}
                  className="text-xs font-medium text-slate-600 hover:text-slate-900"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmingDelete(true)}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-[#F8FAFC] px-2.5 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:border-red-200 hover:bg-red-50 hover:text-red-600"
                title="Delete this invoice from disk and database"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Delete
              </button>
            )}

            {/* Page Navigation */}
            <div className="flex items-center rounded-lg border border-slate-200 bg-[#F8FAFC] p-0.5">
              <button
                type="button"
                onClick={() => setPageNum((p) => Math.max(1, p - 1))}
                disabled={pageNum <= 1}
                className="rounded p-1 text-slate-600 hover:bg-white hover:text-[#0F172A] disabled:opacity-40"
                title="Previous page"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="px-2 text-xs font-medium text-slate-700">
                {pageNum} / {numPages || 1}
              </span>
              <button
                type="button"
                onClick={() => setPageNum((p) => Math.min(numPages, p + 1))}
                disabled={pageNum >= numPages}
                className="rounded p-1 text-slate-600 hover:bg-white hover:text-[#0F172A] disabled:opacity-40"
                title="Next page"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>

            {/* Zoom Controls */}
            <div className="flex items-center rounded-lg border border-slate-200 bg-[#F8FAFC] p-0.5">
              <button
                type="button"
                onClick={() => setScale((s) => Math.max(0.6, +(s - 0.15).toFixed(2)))}
                className="rounded p-1 text-slate-600 hover:bg-white hover:text-[#0F172A]"
                title="Zoom out"
              >
                <ZoomOut className="h-4 w-4" />
              </button>
              <span className="w-11 text-center text-xs font-medium text-slate-700">
                {Math.round(scale * 100)}%
              </span>
              <button
                type="button"
                onClick={() => setScale((s) => Math.min(2.2, +(s + 0.15).toFixed(2)))}
                className="rounded p-1 text-slate-600 hover:bg-white hover:text-[#0F172A]"
                title="Zoom in"
              >
                <ZoomIn className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>

        {/* Invoice Metadata & Filename Editor Bar */}
        <form
          onSubmit={handleSaveMetadata}
          className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-2.5"
        >
          <div className="flex items-center gap-1.5">
            <Building2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            <select
              value={selectedOption}
              onChange={(e) => setSelectedOption(e.target.value)}
              aria-label="Company name"
              className="rounded-lg border border-slate-200 bg-[#F8FAFC] px-2 py-1 text-xs font-medium text-[#0F172A] focus:border-blue-500 focus:bg-white focus:outline-none"
            >
              {knownCompanies.map((company) => (
                <option key={company} value={company}>
                  {company}
                </option>
              ))}
              <option value={CUSTOM_COMPANY_VALUE}>+ Custom company...</option>
            </select>
          </div>

          {selectedOption === CUSTOM_COMPANY_VALUE && (
            <input
              type="text"
              value={customCompany}
              onChange={(e) => setCustomCompany(e.target.value)}
              placeholder="Enter company name..."
              className="w-40 rounded-lg border border-slate-200 bg-[#F8FAFC] px-2 py-1 text-xs text-[#0F172A] placeholder:text-slate-400 focus:border-blue-500 focus:bg-white focus:outline-none"
            />
          )}

          <label className="flex items-center gap-1" title="Invoice Date">
            <Calendar className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            <input
              type="date"
              value={editDate}
              onChange={(e) => setEditDate(e.target.value)}
              className="rounded-lg border border-slate-200 bg-[#F8FAFC] px-2 py-1 text-xs text-[#0F172A] focus:border-blue-500 focus:bg-white focus:outline-none"
            />
          </label>

          <label className="flex items-center gap-1" title="Invoice Amount">
            <DollarSign className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            <input
              type="number"
              step="0.01"
              min="0"
              value={editAmount}
              onChange={(e) => setEditAmount(e.target.value)}
              placeholder="0.00"
              className="w-24 rounded-lg border border-slate-200 bg-[#F8FAFC] px-2 py-1 text-xs tabular-nums text-[#0F172A] focus:border-blue-500 focus:bg-white focus:outline-none"
            />
          </label>

          <label className="flex items-center gap-1" title="Invoice Number">
            <Hash className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            <input
              type="text"
              value={editInvoiceNumber}
              onChange={(e) => setEditInvoiceNumber(e.target.value)}
              placeholder="Invoice #"
              className="w-28 rounded-lg border border-slate-200 bg-[#F8FAFC] px-2 py-1 text-xs text-[#0F172A] placeholder:text-slate-400 focus:border-blue-500 focus:bg-white focus:outline-none"
            />
          </label>

          <button
            type="submit"
            disabled={!isMetaDirty || savingMeta}
            className="inline-flex items-center gap-1 rounded-lg bg-[#0F172A] px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400"
            title="Update details, rename PDF file, and move into company subfolder"
          >
            {savingMeta ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Check className="h-3.5 w-3.5" />
            )}
            Apply &amp; Rename
          </button>
        </form>
      </div>

      {/* Canvas Viewport */}
      <div className="relative flex-1 overflow-auto bg-[#F8FAFC] p-6">
        {loading && (
          <div className="flex h-full items-center justify-center gap-2 text-sm text-slate-500">
            <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
            Loading PDF preview...
          </div>
        )}

        {error && !loading && (
          <div className="mx-auto max-w-md rounded-lg border border-red-200 bg-red-50 p-4 text-center text-sm text-red-700">
            {error}
          </div>
        )}

        {!loading && !error && (
          <div className="flex justify-center">
            <canvas
              ref={canvasRef}
              className="rounded-md bg-white shadow-md ring-1 ring-slate-200"
            />
          </div>
        )}
      </div>
    </div>
  );
};
