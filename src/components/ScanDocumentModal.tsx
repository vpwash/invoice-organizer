import React, { useEffect, useId, useRef, useState } from "react";
import {
  AlertCircle,
  Building2,
  ChevronLeft,
  ChevronRight,
  ImagePlus,
  Loader2,
  RefreshCw,
  RotateCcw,
  RotateCw,
  ScanLine,
  ScanText,
  Sliders,
  Trash2,
  X,
} from "lucide-react";
import { createSearchablePdfFromImages } from "@/lib/ocrPdf";
import { processBatchedPdf } from "@/lib/pdfProcessor";
import {
  getDefaultOutputDirectory,
  isTauriRuntime,
  listScanners,
  saveSplitInvoice,
  scanDocuments,
} from "@/lib/storage";
import type {
  InvoiceRecord,
  OcrPdfProgress,
  ScanColorMode,
  ScannerDevice,
  ScanSource,
  StagedScanPage,
  VendorConfig,
} from "@/types/invoice";

interface ScanDocumentModalProps {
  isOpen: boolean;
  vendors: VendorConfig[];
  knownCompanies: string[];
  outputDir: string;
  defaultCompanyOverride: string;
  onClose: () => void;
  onIngestComplete: (savedRecords: InvoiceRecord[]) => void;
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(`Failed to read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

function measureImage(
  dataUrl: string
): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () =>
      resolve({
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
      });
    img.onerror = () => reject(new Error("Could not decode image dimensions."));
    img.src = dataUrl;
  });
}

export const ScanDocumentModal: React.FC<ScanDocumentModalProps> = ({
  isOpen,
  vendors,
  knownCompanies,
  outputDir,
  defaultCompanyOverride,
  onClose,
  onIngestComplete,
}) => {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();

  const [scanners, setScanners] = useState<ScannerDevice[]>([]);
  const [loadingScanners, setLoadingScanners] = useState(false);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");

  const [source, setSource] = useState<ScanSource>("auto");
  const [colorMode, setColorMode] = useState<ScanColorMode>("grayscale");
  const [dpi, setDpi] = useState<number>(300);

  const [pages, setPages] = useState<StagedScanPage[]>([]);
  const [autoOrient, setAutoOrient] = useState<boolean>(true);
  const [companyOverride, setCompanyOverride] = useState<string>(
    defaultCompanyOverride
  );

  const [isScanning, setIsScanning] = useState(false);
  const [isConverting, setIsConverting] = useState(false);
  const [progress, setProgress] = useState<OcrPdfProgress | null>(null);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isBusy = isScanning || isConverting;
  const inDesktopApp = isTauriRuntime();

  // Sync native <dialog> modal open/close
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [isOpen]);

  const refreshScanners = async () => {
    setLoadingScanners(true);
    setError(null);
    try {
      const found = await listScanners();
      setScanners(found);
      if (found.length > 0) {
        setSelectedDeviceId((prev) =>
          found.some((d) => d.id === prev) ? prev : found[0].id
        );
      } else {
        setSelectedDeviceId("");
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to detect WIA scanners."
      );
    } finally {
      setLoadingScanners(false);
    }
  };

  // Reset modal state and discover scanners whenever opened
  useEffect(() => {
    if (!isOpen) return;
    setPages([]);
    setError(null);
    setInfoNotice(null);
    setProgress(null);
    setCompanyOverride(defaultCompanyOverride);
    if (inDesktopApp) {
      refreshScanners();
    }
  }, [isOpen, defaultCompanyOverride, inDesktopApp]);

  const selectedDevice = scanners.find((d) => d.id === selectedDeviceId) ?? null;

  const handleAcquireScan = async (useNativeDialog: boolean) => {
    if (isBusy) return;
    setIsScanning(true);
    setError(null);
    setInfoNotice(null);

    try {
      const result = await scanDocuments({
        device_id: selectedDeviceId || null,
        use_native_dialog: useNativeDialog,
        source,
        color_mode: colorMode,
        dpi,
      });

      if (result.cancelled || result.pages.length === 0) {
        setInfoNotice("Scan was cancelled or no pages were acquired.");
        return;
      }

      const startNumber = pages.length + 1;
      const newStaged: StagedScanPage[] = result.pages.map((p, idx) => ({
        id: `scan-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
        dataUrl: `data:${p.mime_type};base64,${p.data_base64}`,
        mimeType: p.mime_type,
        width: p.width,
        height: p.height,
        dpi: p.dpi || dpi,
        rotation: 0,
        label: `Scan ${startNumber + idx}`,
      }));

      setPages((prev) => [...prev, ...newStaged]);
      setInfoNotice(
        `Acquired ${newStaged.length} ${
          newStaged.length === 1 ? "page" : "pages"
        }${result.device_name ? ` from ${result.device_name}` : ""}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to scan document.");
    } finally {
      setIsScanning(false);
    }
  };

  const handleImportImageFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || isBusy) return;
    setError(null);
    setInfoNotice(null);

    const validFiles = Array.from(fileList).filter((f) =>
      /^image\/(png|jpeg|jpg|bmp|webp)$/i.test(f.type) ||
      /\.(png|jpe?g|bmp|webp)$/i.test(f.name)
    );
    if (validFiles.length === 0) {
      setError("Select PNG, JPG, BMP, or WebP image files.");
      return;
    }

    try {
      const imported: StagedScanPage[] = [];
      for (const file of validFiles) {
        const dataUrl = await fileToDataUrl(file);
        const dims = await measureImage(dataUrl);
        imported.push({
          id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          dataUrl,
          mimeType: file.type || "image/png",
          width: dims.width,
          height: dims.height,
          dpi: 0, // Auto-estimate DPI for imported image files
          rotation: 0,
          label: file.name,
        });
      }
      setPages((prev) => [...prev, ...imported]);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load selected images."
      );
    }
  };

  const rotatePage = (id: string, delta: 90 | 270) => {
    setPages((prev) =>
      prev.map((p) =>
        p.id === id
          ? {
              ...p,
              rotation: (((p.rotation + delta) % 360) as 0 | 90 | 180 | 270),
            }
          : p
      )
    );
  };

  const movePage = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= pages.length) return;
    setPages((prev) => {
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };

  const removePage = (id: string) => {
    setPages((prev) => prev.filter((p) => p.id !== id));
  };

  const handleCreateOcrPdfAndIngest = async () => {
    if (pages.length === 0 || isBusy) return;
    setIsConverting(true);
    setError(null);
    setInfoNotice(null);

    try {
      // 1. Convert staged scanned images into a real searchable PDF with embedded OCR text
      const { pdfBytes, pageTexts } = await createSearchablePdfFromImages(
        pages,
        {
          autoOrient,
          title: "Scanned Invoice",
          onProgress: (p) => setProgress(p),
        }
      );

      // 2. Auto-ingest into the invoice organizer (split multi-invoice stacks, detect metadata, file into folders)
      setProgress({
        stage: "ingesting",
        currentPage: pages.length,
        totalPages: pages.length,
        message:
          "Detecting vendor, date, amount, and filing searchable OCR PDF...",
      });

      const targetDir = outputDir || (await getDefaultOutputDirectory());
      const splitOutputs = await processBatchedPdf(
        pdfBytes,
        vendors,
        (p) => {
          setProgress({
            stage: "ingesting",
            currentPage: p.currentPage,
            totalPages: p.totalPages || pages.length,
            message: p.message,
          });
        },
        companyOverride || undefined,
        {
          precomputedPageTexts: pageTexts,
          forceOcrUsed: true,
        }
      );

      const savedRecords: InvoiceRecord[] = [];
      for (let i = 0; i < splitOutputs.length; i++) {
        setProgress({
          stage: "ingesting",
          currentPage: i + 1,
          totalPages: splitOutputs.length,
          message: `Saving searchable OCR PDF ${splitOutputs[i].filename} (${
            i + 1
          }/${splitOutputs.length})...`,
        });
        const rec = await saveSplitInvoice(targetDir, splitOutputs[i]);
        savedRecords.push(rec);
      }

      onIngestComplete(savedRecords);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Failed to convert scanned pages into an OCR PDF."
      );
    } finally {
      setIsConverting(false);
      setProgress(null);
    }
  };

  const progressPercent =
    progress && progress.totalPages > 0
      ? Math.min(
          100,
          Math.round((progress.currentPage / progress.totalPages) * 100)
        )
      : 0;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={(e) => {
        if (isBusy) {
          e.preventDefault();
          return;
        }
        e.preventDefault();
        onClose();
      }}
      className="w-full max-w-4xl rounded-2xl bg-transparent"
    >
      {isOpen && (
        <div className="flex max-h-[88vh] w-full flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
          {/* Header */}
          <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
            <div className="flex items-center gap-3">
              <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-[#0F172A] text-white">
                <ScanLine className="h-4 w-4" />
              </div>
              <div>
                <h1
                  id={titleId}
                  className="text-sm font-semibold text-[#0F172A]"
                >
                  Scan to Searchable OCR PDF
                </h1>
                <p className="text-xs text-slate-500">
                  Scan via Windows WIA (flatbed or ADF feeder), embed OCR text,
                  and auto-file into your invoice library
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              disabled={isBusy}
              aria-label="Close scan dialog"
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <input
            ref={imageInputRef}
            type="file"
            multiple
            accept="image/png,image/jpeg,image/bmp,image/webp,.png,.jpg,.jpeg,.bmp,.webp"
            onChange={(e) => {
              handleImportImageFiles(e.target.files);
              e.target.value = "";
            }}
            className="hidden"
          />

          {/* Body */}
          <div className="flex-1 space-y-4 overflow-auto p-5">
            {/* Scanner Device & Settings Card */}
            <div className="space-y-3 rounded-xl border border-slate-200 bg-[#F8FAFC] p-4">
              <div className="flex flex-wrap items-end gap-3">
                {/* Scanner Picker */}
                <div className="min-w-[220px] flex-1">
                  <span className="mb-1 flex items-center justify-between text-xs font-medium text-slate-600">
                    <span>Windows WIA Scanner</span>
                    {selectedDevice?.has_feeder && (
                      <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 ring-1 ring-emerald-200">
                        ADF Feeder Supported
                      </span>
                    )}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <select
                      value={selectedDeviceId}
                      onChange={(e) => setSelectedDeviceId(e.target.value)}
                      disabled={loadingScanners || isBusy || scanners.length === 0}
                      className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-[#0F172A] focus:border-blue-500 focus:outline-none disabled:bg-slate-100 disabled:text-slate-400"
                    >
                      {scanners.length === 0 ? (
                        <option value="">
                          {loadingScanners
                            ? "Searching for scanners..."
                            : inDesktopApp
                            ? "No WIA scanners detected"
                            : "Desktop Windows app required for hardware scan"}
                        </option>
                      ) : (
                        scanners.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name}
                            {d.manufacturer ? ` (${d.manufacturer})` : ""}
                          </option>
                        ))
                      )}
                    </select>
                    <button
                      type="button"
                      onClick={refreshScanners}
                      disabled={loadingScanners || isBusy || !inDesktopApp}
                      title="Refresh connected scanners"
                      className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50 hover:text-[#0F172A] disabled:opacity-40"
                    >
                      <RefreshCw
                        className={`h-4 w-4 ${
                          loadingScanners ? "animate-spin text-blue-600" : ""
                        }`}
                      />
                    </button>
                  </div>
                </div>

                {/* Source */}
                <label className="w-48">
                  <span className="mb-1 block text-xs font-medium text-slate-600">
                    Paper Source
                  </span>
                  <select
                    value={source}
                    onChange={(e) => setSource(e.target.value as ScanSource)}
                    disabled={isBusy}
                    className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-[#0F172A] focus:border-blue-500 focus:outline-none"
                  >
                    <option value="auto">Auto (Feeder if loaded)</option>
                    <option value="flatbed">Flatbed Glass</option>
                    <option value="feeder">Document Feeder (ADF)</option>
                  </select>
                </label>

                {/* Color Mode */}
                <label className="w-36">
                  <span className="mb-1 block text-xs font-medium text-slate-600">
                    Color Mode
                  </span>
                  <select
                    value={colorMode}
                    onChange={(e) =>
                      setColorMode(e.target.value as ScanColorMode)
                    }
                    disabled={isBusy}
                    className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-[#0F172A] focus:border-blue-500 focus:outline-none"
                  >
                    <option value="grayscale">Grayscale</option>
                    <option value="color">Color</option>
                    <option value="bw">Black &amp; White</option>
                  </select>
                </label>

                {/* Resolution */}
                <label className="w-32">
                  <span className="mb-1 block text-xs font-medium text-slate-600">
                    Resolution
                  </span>
                  <select
                    value={dpi}
                    onChange={(e) => setDpi(Number(e.target.value))}
                    disabled={isBusy}
                    className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-[#0F172A] focus:border-blue-500 focus:outline-none"
                  >
                    <option value={150}>150 DPI (Fast)</option>
                    <option value={200}>200 DPI</option>
                    <option value={300}>300 DPI (OCR)</option>
                    <option value={600}>600 DPI (Fine)</option>
                  </select>
                </label>
              </div>

              {/* Scan Action Buttons */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/80 pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleAcquireScan(false)}
                    disabled={isBusy || !inDesktopApp || scanners.length === 0}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#0F172A] px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
                  >
                    {isScanning ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ScanLine className="h-3.5 w-3.5" />
                    )}
                    {isScanning
                      ? "Scanning..."
                      : pages.length > 0
                      ? "Scan Another Page"
                      : source === "feeder"
                      ? "Scan Feeder Stack"
                      : "Scan Now"}
                  </button>

                  <button
                    type="button"
                    onClick={() => handleAcquireScan(true)}
                    disabled={isBusy || !inDesktopApp}
                    title="Open the native Windows Scan dialog for driver-specific options"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:border-slate-300 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Sliders className="h-3.5 w-3.5 text-slate-500" />
                    Windows Scan Dialog
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => imageInputRef.current?.click()}
                  disabled={isBusy}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:border-blue-300 hover:bg-blue-50/50 hover:text-blue-700 disabled:opacity-45"
                >
                  <ImagePlus className="h-3.5 w-3.5" />
                  Import Image Files
                </button>
              </div>
            </div>

            {infoNotice && (
              <div className="rounded-lg border border-blue-200 bg-blue-50 px-3.5 py-2 text-xs text-blue-900">
                {infoNotice}
              </div>
            )}

            {error && (
              <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            {/* Staged Scanned Pages */}
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                  Scanned Pages ({pages.length})
                </h2>
                {pages.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setPages([])}
                    disabled={isBusy}
                    className="text-xs font-medium text-slate-500 hover:text-red-600 disabled:opacity-40"
                  >
                    Clear All
                  </button>
                )}
              </div>

              {pages.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-slate-200 bg-[#F8FAFC] px-6 py-7 text-center">
                  <div className="mb-2.5 flex h-11 w-11 items-center justify-center rounded-xl bg-white text-slate-400 shadow-sm ring-1 ring-slate-200">
                    <ScanText className="h-5 w-5" />
                  </div>
                  <p className="text-sm font-medium text-[#0F172A]">
                    No scanned pages yet
                  </p>
                  <p className="mt-1 max-w-md text-xs text-slate-500">
                    Click <strong>Scan Now</strong> to acquire pages from your
                    Windows WIA scanner (flatbed or ADF feeder), or use{" "}
                    <strong>Import Image Files</strong> to convert existing
                    scanned images into a searchable OCR PDF.
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
                  {pages.map((page, index) => (
                    <div
                      key={page.id}
                      className="flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-[#F8FAFC] shadow-sm"
                    >
                      <div className="flex items-center justify-between border-b border-slate-200/80 bg-white px-2.5 py-1.5">
                        <span className="truncate text-[11px] font-semibold text-[#0F172A]">
                          Page {index + 1}
                        </span>
                        <button
                          type="button"
                          onClick={() => removePage(page.id)}
                          disabled={isBusy}
                          title="Remove page"
                          className="rounded p-0.5 text-slate-400 hover:bg-red-50 hover:text-red-600 disabled:opacity-40"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      <div className="flex h-40 items-center justify-center overflow-hidden bg-slate-100/70 p-2">
                        <img
                          src={page.dataUrl}
                          alt={page.label}
                          style={{
                            transform: `rotate(${page.rotation}deg)`,
                          }}
                          className="max-h-full max-w-full rounded-sm object-contain shadow-sm transition-transform"
                        />
                      </div>

                      <div className="flex items-center justify-between border-t border-slate-200/80 bg-white px-2 py-1.5">
                        <div className="flex items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() => movePage(index, -1)}
                            disabled={index === 0 || isBusy}
                            title="Move left"
                            className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-[#0F172A] disabled:opacity-30"
                          >
                            <ChevronLeft className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => movePage(index, 1)}
                            disabled={index === pages.length - 1 || isBusy}
                            title="Move right"
                            className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-[#0F172A] disabled:opacity-30"
                          >
                            <ChevronRight className="h-3.5 w-3.5" />
                          </button>
                        </div>
                        <div className="flex items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() => rotatePage(page.id, 270)}
                            disabled={isBusy}
                            title="Rotate 90° counter-clockwise"
                            className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-[#0F172A] disabled:opacity-30"
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => rotatePage(page.id, 90)}
                            disabled={isBusy}
                            title="Rotate 90° clockwise"
                            className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-[#0F172A] disabled:opacity-30"
                          >
                            <RotateCw className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* OCR & Auto-Ingest Settings */}
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-[#F8FAFC] px-4 py-3">
              <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700">
                <input
                  type="checkbox"
                  checked={autoOrient}
                  onChange={(e) => setAutoOrient(e.target.checked)}
                  disabled={isBusy}
                  className="h-3.5 w-3.5 rounded border-slate-300 accent-blue-600"
                />
                Auto-orient sideways scans before embedding OCR text
              </label>

              <label className="flex items-center gap-1.5 text-xs font-medium text-slate-700">
                <Building2 className="h-3.5 w-3.5 text-slate-500" />
                <span>Company:</span>
                <select
                  value={companyOverride}
                  onChange={(e) => setCompanyOverride(e.target.value)}
                  disabled={isBusy}
                  className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-[#0F172A] focus:border-blue-500 focus:outline-none"
                >
                  <option value="">Auto-detect company</option>
                  {knownCompanies.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {/* Live OCR / Ingest Progress Bar */}
            {isConverting && progress && (
              <div className="space-y-2 rounded-xl border border-blue-200 bg-blue-50/70 p-3.5">
                <div className="flex items-center justify-between text-xs font-medium text-blue-950">
                  <span className="flex items-center gap-2">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-600" />
                    {progress.message}
                  </span>
                  {progress.totalPages > 0 && <span>{progressPercent}%</span>}
                </div>
                {progress.totalPages > 0 && (
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-blue-100">
                    <div
                      className="h-full rounded-full bg-blue-600 transition-all duration-300"
                      style={{ width: `${progressPercent}%` }}
                    />
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="flex items-center justify-between gap-3 border-t border-slate-200 bg-[#F8FAFC] px-5 py-3.5">
            <p className="text-xs text-slate-500">
              Produces a searchable PDF with embedded selectable OCR text and
              auto-files into your invoice folders.
            </p>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                disabled={isBusy}
                className="rounded-lg border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleCreateOcrPdfAndIngest}
                disabled={pages.length === 0 || isBusy}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#0F172A] px-4 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
              >
                {isConverting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ScanText className="h-3.5 w-3.5" />
                )}
                {isConverting
                  ? "Creating OCR PDF..."
                  : `Convert to OCR PDF & Auto-Ingest (${pages.length})`}
              </button>
            </div>
          </div>
        </div>
      )}
    </dialog>
  );
};
