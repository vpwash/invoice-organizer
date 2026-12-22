import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist";
import {
  CheckCircle2,
  FileText,
  FileUp,
  FolderOutput,
  Layers,
  Loader2,
  RotateCw,
  Scissors,
  Sparkles,
  X,
} from "lucide-react";
import {
  extractMetadataFromPdfBytes,
  parsePageRanges,
  splitPdfByPageGroups,
} from "@/lib/ocrPdf";
import { formatInvoiceFilename } from "@/lib/pdfProcessor";
import {
  exportSplitPdfsToFolder,
  getDefaultOutputDirectory,
  loadLocalPdfBytes,
  saveSplitInvoice,
  splitExistingInvoice,
} from "@/lib/storage";
import type {
  InvoiceRecord,
  SplitInvoiceOutput,
  VendorConfig,
} from "@/types/invoice";

interface SplitPdfModalProps {
  isOpen: boolean;
  invoice: InvoiceRecord | null;
  vendors: VendorConfig[];
  outputDir: string;
  onClose: () => void;
  onSplitComplete: (result: {
    createdInvoices: InvoiceRecord[];
    exportedFolder?: string | null;
    exportedCount?: number;
  }) => void;
}

interface PageThumb {
  pageNumber: number;
  dataUrl: string;
  width: number;
  height: number;
}

const GROUP_COLORS = [
  {
    badge: "bg-blue-600 text-white",
    ring: "ring-blue-300 border-blue-300",
    bg: "bg-blue-50/40",
  },
  {
    badge: "bg-emerald-600 text-white",
    ring: "ring-emerald-300 border-emerald-300",
    bg: "bg-emerald-50/40",
  },
  {
    badge: "bg-violet-600 text-white",
    ring: "ring-violet-300 border-violet-300",
    bg: "bg-violet-50/40",
  },
  {
    badge: "bg-amber-600 text-white",
    ring: "ring-amber-300 border-amber-300",
    bg: "bg-amber-50/40",
  },
  {
    badge: "bg-rose-600 text-white",
    ring: "ring-rose-300 border-rose-300",
    bg: "bg-rose-50/40",
  },
  {
    badge: "bg-cyan-600 text-white",
    ring: "ring-cyan-300 border-cyan-300",
    bg: "bg-cyan-50/40",
  },
];

function formatPageRangeLabel(pages: number[]): string {
  if (pages.length === 0) return "";
  if (pages.length === 1) return `Page ${pages[0]}`;
  const isContiguous = pages.every((p, i) => i === 0 || p === pages[i - 1] + 1);
  if (isContiguous) {
    return `Pages ${pages[0]}–${pages[pages.length - 1]}`;
  }
  return `Pages ${pages.join(", ")}`;
}

function getBaseStem(name: string): string {
  return name.replace(/\.pdf$/i, "").replace(/[^a-zA-Z0-9_-]+/g, "_") || "split";
}

export const SplitPdfModal: React.FC<SplitPdfModalProps> = ({
  isOpen,
  invoice,
  vendors,
  outputDir,
  onClose,
  onSplitComplete,
}) => {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();

  const [sourceName, setSourceName] = useState<string>("");
  const [pdfBytes, setPdfBytes] = useState<Uint8Array | null>(null);
  const [totalPages, setTotalPages] = useState<number>(0);
  const [thumbs, setThumbs] = useState<PageThumb[]>([]);
  const [loadingPdf, setLoadingPdf] = useState(false);
  const [isDraggingFile, setIsDraggingFile] = useState(false);

  // Split mode: visual cut dividers vs custom page ranges
  const [splitMode, setSplitMode] = useState<"visual" | "ranges">("visual");
  // Set of 1-based page numbers after which a cut is placed (e.g. cutAfter includes 2 -> split between 2 and 3)
  const [cutAfterPages, setCutAfterPages] = useState<number[]>([]);
  const [rangesInput, setRangesInput] = useState<string>("");
  const [pageRotations, setPageRotations] = useState<
    Record<number, 0 | 90 | 180 | 270>
  >({});
  const [customFilenames, setCustomFilenames] = useState<Record<number, string>>(
    {}
  );

  // Output behavior
  const [destination, setDestination] = useState<"library" | "folder">(
    invoice ? "library" : "folder"
  );
  const [replaceOriginal, setReplaceOriginal] = useState<boolean>(true);
  const [autoDetectMeta, setAutoDetectMeta] = useState<boolean>(true);

  const [splitting, setSplitting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  // Sync native <dialog> top-layer modal open/close state
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [isOpen]);

  // Reset state whenever modal opens or target invoice changes
  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    setStatusMessage("");
    setSplitting(false);
    setSplitMode("visual");
    setCutAfterPages([]);
    setRangesInput("");
    setPageRotations({});
    setCustomFilenames({});
    setDestination(invoice ? "library" : "folder");
    setReplaceOriginal(true);
    setAutoDetectMeta(true);

    if (!invoice) {
      setPdfBytes(null);
      setSourceName("");
      setTotalPages(0);
      setThumbs([]);
      return;
    }

    let cancelled = false;
    async function loadExistingInvoice() {
      setLoadingPdf(true);
      setThumbs([]);
      try {
        const bytes = await loadLocalPdfBytes(invoice!.file_path);
        if (cancelled) return;
        const filename =
          invoice!.file_path.split(/[/\\]/).pop() || `${invoice!.vendor}.pdf`;
        await loadPdfDocument(bytes, filename, () => cancelled);
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : "Failed to load invoice PDF."
          );
        }
      } finally {
        if (!cancelled) setLoadingPdf(false);
      }
    }
    loadExistingInvoice();

    return () => {
      cancelled = true;
    };
  }, [isOpen, invoice?.id, invoice?.file_path]);

  const loadPdfDocument = async (
    bytes: Uint8Array,
    name: string,
    isCancelled?: () => boolean
  ) => {
    setError(null);
    setLoadingPdf(true);
    setPdfBytes(bytes);
    setSourceName(name);
    setThumbs([]);
    setPageRotations({});
    setCustomFilenames({});

    let doc: pdfjsLib.PDFDocumentProxy | null = null;
    try {
      doc = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
      if (isCancelled?.()) return;

      const count = doc.numPages;
      setTotalPages(count);

      // Default to one cut in the middle for 2+ page PDFs so the user sees immediate visual splitting
      if (count >= 2) {
        const mid = Math.floor(count / 2);
        setCutAfterPages([mid]);
        setRangesInput(
          mid === 1
            ? `1, 2${count > 2 ? `-${count}` : ""}`
            : `1-${mid}, ${mid + 1}${count > mid + 1 ? `-${count}` : ""}`
        );
      } else {
        setCutAfterPages([]);
        setRangesInput("1");
      }

      const rendered: PageThumb[] = [];
      for (let pageNum = 1; pageNum <= count; pageNum++) {
        if (isCancelled?.()) return;
        const page = await doc.getPage(pageNum);
        const baseVp = page.getViewport({ scale: 1 });
        const targetWidth = 170;
        const scale = Math.min(0.8, Math.max(0.2, targetWidth / baseVp.width));
        const vp = page.getViewport({ scale });

        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.floor(vp.width));
        canvas.height = Math.max(1, Math.floor(vp.height));
        const ctx = canvas.getContext("2d");
        if (ctx) {
          await page.render({ canvasContext: ctx, viewport: vp }).promise;
          rendered.push({
            pageNumber: pageNum,
            dataUrl: canvas.toDataURL("image/jpeg", 0.8),
            width: canvas.width,
            height: canvas.height,
          });
        }
        canvas.width = 0;
        canvas.height = 0;

        if (!isCancelled?.()) {
          setThumbs([...rendered]);
        }
      }
    } catch (err) {
      if (!isCancelled?.()) {
        setError(
          err instanceof Error ? err.message : "Unable to read PDF document."
        );
        setPdfBytes(null);
        setTotalPages(0);
      }
    } finally {
      if (doc) {
        doc.destroy().catch(() => {});
      }
      if (!isCancelled?.()) {
        setLoadingPdf(false);
      }
    }
  };

  const handleFilePicked = async (file: File | null | undefined) => {
    if (!file) return;
    if (
      file.type !== "application/pdf" &&
      !file.name.toLowerCase().endsWith(".pdf")
    ) {
      setError("Please choose a valid .pdf file.");
      return;
    }
    const buf = new Uint8Array(await file.arrayBuffer());
    await loadPdfDocument(buf, file.name);
  };

  const toggleCutAfter = (pageNum: number) => {
    setCutAfterPages((prev) =>
      prev.includes(pageNum)
        ? prev.filter((p) => p !== pageNum)
        : [...prev, pageNum].sort((a, b) => a - b)
    );
  };

  const splitEveryPage = () => {
    if (totalPages < 2) return;
    const allCuts: number[] = [];
    for (let p = 1; p < totalPages; p++) allCuts.push(p);
    setCutAfterPages(allCuts);
    setSplitMode("visual");
  };

  const clearAllCuts = () => {
    setCutAfterPages([]);
    setSplitMode("visual");
  };

  const rotatePage = (pageNum: number) => {
    setPageRotations((prev) => ({
      ...prev,
      [pageNum]: (((prev[pageNum] ?? 0) + 90) % 360) as 0 | 90 | 180 | 270,
    }));
  };

  // Compute page groups from either visual dividers or custom page range syntax
  const computedSplit = useMemo(() => {
    if (totalPages === 0) {
      return { groups: [] as number[][], rangeError: null as string | null };
    }
    if (splitMode === "ranges") {
      const parsed = parsePageRanges(rangesInput, totalPages);
      return { groups: parsed.groups, rangeError: parsed.error };
    }

    const cutSet = new Set(cutAfterPages);
    const groups: number[][] = [];
    let current: number[] = [];
    for (let p = 1; p <= totalPages; p++) {
      current.push(p);
      if (cutSet.has(p) || p === totalPages) {
        groups.push(current);
        current = [];
      }
    }
    return { groups, rangeError: null as string | null };
  }, [totalPages, splitMode, cutAfterPages, rangesInput]);

  // Map each 1-based page number to its visual group index (for badge coloring)
  const pageToGroupIndex = useMemo(() => {
    const map = new Map<number, number>();
    computedSplit.groups.forEach((pages, idx) => {
      pages.forEach((p) => {
        if (!map.has(p)) map.set(p, idx);
      });
    });
    return map;
  }, [computedSplit.groups]);

  const defaultFilenameForGroup = (idx: number, pages: number[]): string => {
    const stem = getBaseStem(sourceName || invoice?.vendor || "document");
    const pageSuffix =
      pages.length === 1
        ? `p${pages[0]}`
        : `p${pages[0]}-${pages[pages.length - 1]}`;
    return `${stem}_part${idx + 1}_${pageSuffix}.pdf`;
  };

  const canConfirm =
    Boolean(pdfBytes) &&
    !loadingPdf &&
    !splitting &&
    !computedSplit.rangeError &&
    computedSplit.groups.length >= 1 &&
    (totalPages === 1 ||
      computedSplit.groups.length >= 2 ||
      Object.values(pageRotations).some((r) => r !== 0) ||
      splitMode === "ranges");

  const handleExecuteSplit = async () => {
    if (!pdfBytes || !canConfirm) return;
    setSplitting(true);
    setError(null);

    try {
      setStatusMessage(
        `Splitting PDF into ${computedSplit.groups.length} ${
          computedSplit.groups.length === 1 ? "file" : "files"
        }...`
      );

      const splitBuffers = await splitPdfByPageGroups(
        pdfBytes,
        computedSplit.groups.map((pageNumbers) => ({
          pageNumbers,
          pageRotations,
        }))
      );

      if (destination === "folder") {
        setStatusMessage("Choosing destination folder...");
        const filesToExport = splitBuffers.map((bytes, idx) => {
          const pages = computedSplit.groups[idx];
          const rawName =
            customFilenames[idx]?.trim() || defaultFilenameForGroup(idx, pages);
          return {
            filename: rawName.toLowerCase().endsWith(".pdf")
              ? rawName
              : `${rawName}.pdf`,
            bytes,
          };
        });

        const exported = await exportSplitPdfsToFolder(filesToExport);
        if (!exported.folder) {
          // User canceled folder dialog
          setSplitting(false);
          setStatusMessage("");
          return;
        }

        onSplitComplete({
          createdInvoices: [],
          exportedFolder: exported.folder,
          exportedCount: exported.savedPaths.length,
        });
        onClose();
        return;
      }

      // Save into Invoice Library (with optional per-split metadata auto-detection)
      const targetDir = outputDir || (await getDefaultOutputDirectory());
      const today = new Date().toISOString().slice(0, 10);
      const splitOutputs: SplitInvoiceOutput[] = [];

      for (let idx = 0; idx < splitBuffers.length; idx++) {
        const bytes = splitBuffers[idx];
        const pages = computedSplit.groups[idx];

        let vendor = invoice?.vendor ?? "Unknown Vendor";
        let invoiceDate = invoice?.invoice_date ?? today;
        let amount = invoice ? (idx === 0 ? invoice.amount : 0) : 0;
        let invoiceNumber: string | null = null;
        let ocrUsed = invoice?.ocr_used ?? false;

        if (autoDetectMeta) {
          setStatusMessage(
            `Detecting metadata for split ${idx + 1} of ${splitBuffers.length}...`
          );
          const meta = await extractMetadataFromPdfBytes(bytes, vendors, {
            vendor: invoice?.vendor,
            invoiceDate: invoice?.invoice_date ?? today,
            amount: 0,
          });
          vendor = meta.vendor;
          invoiceDate = meta.invoiceDate;
          amount = meta.amount;
          invoiceNumber = meta.invoiceNumber;
          ocrUsed = ocrUsed || meta.ocrUsed;
        }

        const filename = formatInvoiceFilename(invoiceDate, vendor, amount);
        const groupRotations: Record<number, 0 | 90 | 180 | 270> = {};
        pages.forEach((p) => {
          groupRotations[p] = pageRotations[p] ?? 0;
        });

        splitOutputs.push({
          startPage: pages[0],
          endPage: pages[pages.length - 1],
          pageNumbers: pages,
          pageRotations: groupRotations,
          vendor,
          invoiceDate,
          amount,
          invoiceNumber,
          ocrUsed,
          filename,
          bytes,
        });
      }

      setStatusMessage(
        `Saving ${splitOutputs.length} split invoice${
          splitOutputs.length === 1 ? "" : "s"
        } to library...`
      );

      let createdInvoices: InvoiceRecord[];
      if (invoice) {
        createdInvoices = await splitExistingInvoice(
          invoice,
          splitOutputs,
          targetDir,
          replaceOriginal
        );
      } else {
        createdInvoices = [];
        for (const split of splitOutputs) {
          const rec = await saveSplitInvoice(targetDir, split, {
            skipDuplicateMerge: true,
          });
          createdInvoices.push(rec);
        }
      }

      onSplitComplete({ createdInvoices });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to split PDF.");
    } finally {
      setSplitting(false);
      setStatusMessage("");
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={(e) => {
        if (splitting) {
          e.preventDefault();
          return;
        }
        e.preventDefault();
        onClose();
      }}
      className="w-full max-w-5xl rounded-2xl bg-transparent"
    >
      {isOpen && (
        <div className="flex max-h-[88vh] w-full flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
          {/* Header */}
          <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
            <div className="flex items-center gap-3">
              <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-[#0F172A] text-white">
                <Scissors className="h-4 w-4" />
              </div>
              <div>
                <h1
                  id={titleId}
                  className="text-sm font-semibold text-[#0F172A]"
                >
                  {invoice
                    ? `Split Invoice PDF — ${invoice.vendor}`
                    : "Split PDF Document"}
                </h1>
                <p className="text-xs text-slate-500">
                  {totalPages > 0
                    ? `${sourceName} • ${totalPages} ${
                        totalPages === 1 ? "page" : "pages"
                      }`
                    : "Choose any PDF to split visually by cut points or custom page ranges"}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              {!invoice && pdfBytes && (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={splitting}
                  className="rounded-lg border border-slate-200 bg-[#F8FAFC] px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                >
                  Choose Another PDF
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                disabled={splitting}
                aria-label="Close split dialog"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept="application/pdf,.pdf"
            onChange={(e) => {
              handleFilePicked(e.target.files?.[0]);
              e.target.value = "";
            }}
            className="hidden"
          />

          {/* Body */}
          <div className="flex-1 overflow-auto p-5">
            {!pdfBytes && !loadingPdf ? (
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDraggingFile(true);
                }}
                onDragLeave={(e) => {
                  e.preventDefault();
                  setIsDraggingFile(false);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDraggingFile(false);
                  handleFilePicked(e.dataTransfer.files?.[0]);
                }}
                onClick={() => fileInputRef.current?.click()}
                className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-16 text-center transition-colors ${
                  isDraggingFile
                    ? "border-blue-600 bg-blue-50/70"
                    : "border-slate-300 bg-[#F8FAFC] hover:border-blue-500 hover:bg-white"
                }`}
              >
                <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-white text-slate-600 shadow-sm ring-1 ring-slate-200">
                  <FileUp className="h-6 w-6" />
                </div>
                <p className="text-sm font-semibold text-[#0F172A]">
                  Drop a PDF file here, or click to browse
                </p>
                <p className="mt-1 max-w-md text-xs text-slate-500">
                  Split multi-page PDFs by clicking between page thumbnails or
                  entering exact page ranges. Save directly to a folder or import
                  into your invoice library.
                </p>
              </div>
            ) : loadingPdf && thumbs.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-3 py-16 text-sm text-slate-500">
                <Loader2 className="h-6 w-6 animate-spin text-blue-600" />
                <span>Rendering PDF page thumbnails...</span>
              </div>
            ) : (
              <div className="space-y-5">
                {/* Split Mode Controls */}
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-[#F8FAFC] px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 text-xs font-medium">
                      <button
                        type="button"
                        onClick={() => setSplitMode("visual")}
                        className={`rounded-md px-2.5 py-1 transition-colors ${
                          splitMode === "visual"
                            ? "bg-[#0F172A] text-white"
                            : "text-slate-600 hover:text-[#0F172A]"
                        }`}
                      >
                        Visual Cut Points
                      </button>
                      <button
                        type="button"
                        onClick={() => setSplitMode("ranges")}
                        className={`rounded-md px-2.5 py-1 transition-colors ${
                          splitMode === "ranges"
                            ? "bg-[#0F172A] text-white"
                            : "text-slate-600 hover:text-[#0F172A]"
                        }`}
                      >
                        Custom Page Ranges
                      </button>
                    </div>

                    {splitMode === "visual" && totalPages > 1 && (
                      <>
                        <button
                          type="button"
                          onClick={splitEveryPage}
                          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:border-slate-300 hover:bg-slate-50"
                        >
                          Split Every Page
                        </button>
                        <button
                          type="button"
                          onClick={clearAllCuts}
                          disabled={cutAfterPages.length === 0}
                          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:border-slate-300 hover:bg-slate-50 disabled:opacity-40"
                        >
                          Clear Splits
                        </button>
                      </>
                    )}
                  </div>

                  {splitMode === "ranges" && (
                    <label className="flex flex-1 items-center gap-2 sm:max-w-md">
                      <span className="shrink-0 text-xs font-medium text-slate-600">
                        Ranges:
                      </span>
                      <input
                        type="text"
                        value={rangesInput}
                        onChange={(e) => setRangesInput(e.target.value)}
                        placeholder={`e.g. 1-2, 3${totalPages > 3 ? `, 4-${totalPages}` : ""}`}
                        className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-[#0F172A] focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-100"
                      />
                    </label>
                  )}

                  <div className="text-xs font-semibold text-[#0F172A]">
                    Output: {computedSplit.groups.length}{" "}
                    {computedSplit.groups.length === 1 ? "PDF" : "PDFs"}
                  </div>
                </div>

                {computedSplit.rangeError && (
                  <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                    {computedSplit.rangeError}
                  </p>
                )}

                {/* Visual Page Thumbnail Strip with Interactive Scissor Dividers */}
                <div>
                  <p className="mb-2 text-xs text-slate-500">
                    {splitMode === "visual"
                      ? "Click the scissor buttons between pages to place or remove split cuts. Use the rotate button on any page to turn it 90° clockwise."
                      : "Preview of pages grouped by your custom ranges above. Unassigned pages will be excluded."}
                  </p>

                  <div className="flex flex-wrap items-stretch gap-y-4 rounded-xl border border-slate-200 bg-[#F8FAFC] p-4">
                    {thumbs.map((thumb, idx) => {
                      const groupIdx = pageToGroupIndex.get(thumb.pageNumber);
                      const color =
                        groupIdx !== undefined
                          ? GROUP_COLORS[groupIdx % GROUP_COLORS.length]
                          : null;
                      const rotation = pageRotations[thumb.pageNumber] ?? 0;
                      const hasCutAfter = cutAfterPages.includes(
                        thumb.pageNumber
                      );
                      const isLast = idx === thumbs.length - 1;

                      return (
                        <React.Fragment key={thumb.pageNumber}>
                          {/* Page Card */}
                          <div
                            className={`flex w-36 flex-col overflow-hidden rounded-xl border bg-white shadow-sm transition-all ${
                              color
                                ? `${color.ring} ring-1`
                                : "border-slate-200 opacity-50"
                            }`}
                          >
                            <div className="flex items-center justify-between border-b border-slate-100 px-2 py-1.5">
                              <span
                                className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                  color
                                    ? color.badge
                                    : "bg-slate-200 text-slate-600"
                                }`}
                              >
                                {groupIdx !== undefined
                                  ? `Part ${groupIdx + 1}`
                                  : "Excluded"}
                              </span>
                              <button
                                type="button"
                                onClick={() => rotatePage(thumb.pageNumber)}
                                title="Rotate page 90° clockwise"
                                className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                              >
                                <RotateCw className="h-3.5 w-3.5" />
                              </button>
                            </div>

                            <div className="flex h-40 items-center justify-center overflow-hidden bg-slate-50 p-2">
                              <img
                                src={thumb.dataUrl}
                                alt={`Page ${thumb.pageNumber}`}
                                style={{
                                  transform: `rotate(${rotation}deg)`,
                                }}
                                className="max-h-full max-w-full rounded-sm object-contain shadow-sm transition-transform"
                              />
                            </div>

                            <div className="border-t border-slate-100 py-1 text-center text-[11px] font-medium text-slate-600">
                              Page {thumb.pageNumber}
                              {rotation !== 0 ? ` (${rotation}°)` : ""}
                            </div>
                          </div>

                          {/* Interactive Split Divider between adjacent pages */}
                          {!isLast && (
                            <div className="flex w-9 flex-col items-center justify-center">
                              {splitMode === "visual" ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    toggleCutAfter(thumb.pageNumber)
                                  }
                                  title={
                                    hasCutAfter
                                      ? `Remove split after page ${thumb.pageNumber}`
                                      : `Split after page ${thumb.pageNumber}`
                                  }
                                  className={`group flex h-full w-7 flex-col items-center justify-center gap-1 rounded-lg transition-colors ${
                                    hasCutAfter
                                      ? "bg-blue-50 text-blue-700"
                                      : "text-slate-300 hover:bg-slate-100 hover:text-slate-600"
                                  }`}
                                >
                                  <span
                                    className={`w-0.5 flex-1 rounded-full ${
                                      hasCutAfter
                                        ? "bg-blue-500"
                                        : "border-l border-dashed border-slate-300 group-hover:border-slate-400"
                                    }`}
                                  />
                                  <span
                                    className={`flex h-6 w-6 items-center justify-center rounded-full border shadow-sm transition-all ${
                                      hasCutAfter
                                        ? "border-blue-600 bg-blue-600 text-white"
                                        : "border-slate-200 bg-white text-slate-400 group-hover:border-blue-400 group-hover:text-blue-600"
                                    }`}
                                  >
                                    <Scissors className="h-3 w-3" />
                                  </span>
                                  <span
                                    className={`w-0.5 flex-1 rounded-full ${
                                      hasCutAfter
                                        ? "bg-blue-500"
                                        : "border-l border-dashed border-slate-300 group-hover:border-slate-400"
                                    }`}
                                  />
                                </button>
                              ) : (
                                <div className="h-full w-3" />
                              )}
                            </div>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </div>
                </div>

                {/* Output Destination & Part Summary */}
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
                  {/* Destination Options */}
                  <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 lg:col-span-5">
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                      Save Destination
                    </h2>

                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setDestination("library")}
                        className={`flex flex-col items-start gap-1 rounded-lg border p-2.5 text-left transition-colors ${
                          destination === "library"
                            ? "border-blue-600 bg-blue-50/60 text-[#0F172A]"
                            : "border-slate-200 bg-[#F8FAFC] text-slate-600 hover:bg-slate-50"
                        }`}
                      >
                        <Layers className="h-4 w-4 text-blue-600" />
                        <span className="text-xs font-semibold">
                          Invoice Library
                        </span>
                        <span className="text-[11px] text-slate-500">
                          File into company folders &amp; DB
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() => setDestination("folder")}
                        className={`flex flex-col items-start gap-1 rounded-lg border p-2.5 text-left transition-colors ${
                          destination === "folder"
                            ? "border-blue-600 bg-blue-50/60 text-[#0F172A]"
                            : "border-slate-200 bg-[#F8FAFC] text-slate-600 hover:bg-slate-50"
                        }`}
                      >
                        <FolderOutput className="h-4 w-4 text-emerald-600" />
                        <span className="text-xs font-semibold">
                          Export to Folder
                        </span>
                        <span className="text-[11px] text-slate-500">
                          Save standalone PDF files
                        </span>
                      </button>
                    </div>

                    {destination === "library" && (
                      <div className="space-y-2 pt-1">
                        <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-700">
                          <input
                            type="checkbox"
                            checked={autoDetectMeta}
                            onChange={(e) => setAutoDetectMeta(e.target.checked)}
                            className="h-3.5 w-3.5 rounded border-slate-300 accent-blue-600"
                          />
                          <Sparkles className="h-3.5 w-3.5 text-blue-600" />
                          Auto-detect vendor, date &amp; amount per split
                        </label>

                        {invoice && (
                          <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-700">
                            <input
                              type="checkbox"
                              checked={replaceOriginal}
                              onChange={(e) =>
                                setReplaceOriginal(e.target.checked)
                              }
                              className="h-3.5 w-3.5 rounded border-slate-300 accent-blue-600"
                            />
                            Replace original {invoice.page_count}-page invoice
                            after splitting
                          </label>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Resulting Parts List */}
                  <div className="space-y-2 rounded-xl border border-slate-200 bg-white p-4 lg:col-span-7">
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                      Resulting Split PDFs ({computedSplit.groups.length})
                    </h2>
                    <div className="max-h-44 space-y-2 overflow-auto pr-1">
                      {computedSplit.groups.map((pages, idx) => {
                        const color = GROUP_COLORS[idx % GROUP_COLORS.length];
                        const defaultName = defaultFilenameForGroup(idx, pages);
                        return (
                          <div
                            key={`${idx}-${pages.join("-")}`}
                            className="flex items-center gap-2.5 rounded-lg border border-slate-100 bg-[#F8FAFC] px-3 py-2"
                          >
                            <span
                              className={`shrink-0 rounded px-2 py-0.5 text-[10px] font-semibold ${color.badge}`}
                            >
                              Part {idx + 1}
                            </span>
                            <span className="shrink-0 text-xs font-medium text-slate-700">
                              {formatPageRangeLabel(pages)}
                            </span>
                            {destination === "folder" ? (
                              <input
                                type="text"
                                value={customFilenames[idx] ?? defaultName}
                                onChange={(e) =>
                                  setCustomFilenames((prev) => ({
                                    ...prev,
                                    [idx]: e.target.value,
                                  }))
                                }
                                aria-label={`Filename for part ${idx + 1}`}
                                className="min-w-0 flex-1 rounded border border-slate-200 bg-white px-2 py-1 text-xs text-[#0F172A] focus:border-blue-500 focus:outline-none"
                              />
                            ) : (
                              <span className="min-w-0 flex-1 truncate text-right text-[11px] text-slate-500">
                                {autoDetectMeta
                                  ? "Auto-named from detected vendor/date/amount"
                                  : invoice
                                  ? `${invoice.vendor} (${pages.length}p)`
                                  : `${pages.length} ${
                                      pages.length === 1 ? "page" : "pages"
                                    }`}
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {error && (
              <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
                {error}
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="flex items-center justify-between gap-3 border-t border-slate-200 bg-[#F8FAFC] px-5 py-3.5">
            <div className="flex items-center gap-2 text-xs text-slate-600">
              {splitting && statusMessage ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-600" />
                  <span>{statusMessage}</span>
                </>
              ) : totalPages === 1 && pdfBytes ? (
                <span className="flex items-center gap-1 text-slate-500">
                  <FileText className="h-3.5 w-3.5" />
                  Single-page PDF (rotate or export as needed)
                </span>
              ) : pdfBytes && computedSplit.groups.length < 2 && splitMode === "visual" ? (
                <span className="text-slate-500">
                  Place at least one scissor cut between pages to split
                </span>
              ) : pdfBytes ? (
                <span className="flex items-center gap-1 text-emerald-700">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Ready to create {computedSplit.groups.length} PDF{" "}
                  {computedSplit.groups.length === 1 ? "file" : "files"}
                </span>
              ) : null}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                disabled={splitting}
                className="rounded-lg border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleExecuteSplit}
                disabled={!canConfirm}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#0F172A] px-4 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
              >
                {splitting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Scissors className="h-3.5 w-3.5" />
                )}
                {splitting
                  ? "Splitting..."
                  : destination === "folder"
                  ? `Export ${computedSplit.groups.length} Split PDFs`
                  : `Split & Save to Library (${computedSplit.groups.length})`}
              </button>
            </div>
          </div>
        </div>
      )}
    </dialog>
  );
};
