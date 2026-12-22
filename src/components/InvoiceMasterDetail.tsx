import React, { useEffect, useMemo, useState } from "react";
import {
  ArrowDownCircle,
  Building2,
  Calendar,
  CheckCircle2,
  Combine,
  DollarSign,
  FileStack,
  FolderOpen,
  Loader2,
  RefreshCw,
  ScanLine,
  ScanText,
  Scissors,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import { Dropzone } from "@/components/Dropzone";
import { MergeInvoicesModal } from "@/components/MergeInvoicesModal";
import { PdfPreviewPane } from "@/components/PdfPreviewPane";
import { ScanDocumentModal } from "@/components/ScanDocumentModal";
import { SplitPdfModal } from "@/components/SplitPdfModal";
import { VendorManagerModal } from "@/components/VendorManagerModal";
import { processBatchedPdf } from "@/lib/pdfProcessor";
import {
  checkForUpdate,
  chooseOutputDirectory,
  deleteInvoice,
  deleteVendor,
  getDefaultOutputDirectory,
  installPortableUpdate,
  listInvoices,
  loadVendors,
  mergeExistingInvoices,
  saveInvoiceCopy,
  saveSplitInvoice,
  updateInvoiceMetadata,
  upsertVendor,
} from "@/lib/storage";
import type {
  InvoiceFilters,
  InvoiceRecord,
  ProcessingProgress,
  UpdateInfo,
  VendorConfig,
} from "@/types/invoice";

const CURRENCY_FMT = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

export const InvoiceMasterDetail: React.FC = () => {
  const [invoices, setInvoices] = useState<InvoiceRecord[]>([]);
  const [vendors, setVendors] = useState<VendorConfig[]>([]);
  const [vendorsFilePath, setVendorsFilePath] = useState<string>("vendors.json");
  const [isVendorModalOpen, setIsVendorModalOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [checkedIds, setCheckedIds] = useState<number[]>([]);
  const [isMergeModalOpen, setIsMergeModalOpen] = useState(false);
  const [isSplitModalOpen, setIsSplitModalOpen] = useState(false);
  const [splitTargetInvoice, setSplitTargetInvoice] =
    useState<InvoiceRecord | null>(null);
  const [isScanModalOpen, setIsScanModalOpen] = useState(false);
  const [outputDir, setOutputDir] = useState<string>("");
  const [batchCompanyOverride, setBatchCompanyOverride] = useState<string>("");
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState<ProcessingProgress | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [noticeBanner, setNoticeBanner] = useState<string | null>(null);

  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [upToDateNotice, setUpToDateNotice] = useState(false);

  const [filters, setFilters] = useState<InvoiceFilters>({
    search: "",
    dateFrom: "",
    dateTo: "",
    minAmount: 0,
    maxAmount: 50000,
  });

  // Load initial SQLite records, saved vendors, and default portable output folder
  useEffect(() => {
    async function init() {
      try {
        const [dir, rows, vendorData] = await Promise.all([
          getDefaultOutputDirectory(),
          listInvoices(),
          loadVendors(),
        ]);
        setOutputDir(dir);
        setInvoices(rows);
        setVendors(vendorData.vendors);
        setVendorsFilePath(vendorData.vendorsFilePath);
        if (rows.length > 0 && rows[0].id !== undefined) {
          setSelectedId(rows[0].id);
        }
      } catch (err) {
        setErrorBanner(
          err instanceof Error ? err.message : "Failed to initialize local database."
        );
      }
    }
    init();

    // Silently check GitHub Releases for a newer portable version on startup
    checkForUpdate()
      .then((info) => {
        if (info.update_available) setUpdateInfo(info);
      })
      .catch(() => {
        // Offline or GitHub unreachable — stay quiet on startup
      });
  }, []);

  const handleManualUpdateCheck = async () => {
    setCheckingUpdate(true);
    setUpToDateNotice(false);
    setErrorBanner(null);
    try {
      const info = await checkForUpdate();
      if (info.update_available) {
        setUpdateInfo(info);
      } else {
        setUpdateInfo(null);
        setUpToDateNotice(true);
        setTimeout(() => setUpToDateNotice(false), 3000);
      }
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "Failed to check for updates."
      );
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleInstallUpdate = async () => {
    if (!updateInfo?.download_url || installingUpdate) return;
    setInstallingUpdate(true);
    setErrorBanner(null);
    try {
      await installPortableUpdate(updateInfo.download_url);
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "Failed to install update."
      );
      setInstallingUpdate(false);
    }
  };

  const knownCompanies = useMemo(() => {
    const set = new Set<string>(vendors.map((v) => v.name));
    for (const inv of invoices) {
      if (inv.vendor && inv.vendor !== "Unknown Vendor") {
        set.add(inv.vendor);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [vendors, invoices]);

  const maxObservedAmount = useMemo(() => {
    const highest = invoices.reduce((acc, inv) => Math.max(acc, inv.amount), 0);
    return Math.max(5000, Math.ceil(highest / 500) * 500);
  }, [invoices]);

  const filteredInvoices = useMemo(() => {
    const q = filters.search.trim().toLowerCase();
    return invoices.filter((inv) => {
      if (q) {
        const haystack = `${inv.vendor} ${inv.invoice_number ?? ""} ${inv.file_path}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      if (filters.dateFrom && inv.invoice_date < filters.dateFrom) return false;
      if (filters.dateTo && inv.invoice_date > filters.dateTo) return false;
      if (inv.amount < filters.minAmount) return false;
      if (inv.amount > filters.maxAmount) return false;
      return true;
    });
  }, [invoices, filters]);

  const selectedInvoice = useMemo(
    () => invoices.find((inv) => inv.id === selectedId) ?? null,
    [invoices, selectedId]
  );

  const handleSelectFolder = async () => {
    const picked = await chooseOutputDirectory();
    if (picked) setOutputDir(picked);
  };

  const handleBatchedPdfs = async (files: File[]) => {
    if (files.length === 0) return;
    setErrorBanner(null);
    setIsProcessing(true);

    try {
      const targetDir = outputDir || (await getDefaultOutputDirectory());
      const savedRecords: InvoiceRecord[] = [];
      const multi = files.length > 1;

      for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
        const file = files[fileIdx];
        const filePrefix = multi
          ? `[File ${fileIdx + 1}/${files.length}: ${file.name}] `
          : "";

        const arrayBuffer = await file.arrayBuffer();
        const bytes = new Uint8Array(arrayBuffer);

        const splitOutputs = await processBatchedPdf(
          bytes,
          vendors,
          (p) => {
            setProgress({
              ...p,
              message: `${filePrefix}${p.message}`,
            });
          },
          batchCompanyOverride || undefined
        );

        for (let i = 0; i < splitOutputs.length; i++) {
          setProgress({
            stage: "saving",
            currentPage: i + 1,
            totalPages: splitOutputs.length,
            message: `${filePrefix}Saving ${splitOutputs[i].filename} (${i + 1}/${splitOutputs.length})...`,
          });
          const record = await saveSplitInvoice(targetDir, splitOutputs[i]);
          savedRecords.push(record);
        }
      }

      const refreshed = await listInvoices();
      setInvoices(refreshed);
      if (savedRecords[0]?.id !== undefined) {
        setSelectedId(savedRecords[0].id);
      }
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "Failed to process PDF files."
      );
    } finally {
      setIsProcessing(false);
      setProgress(null);
    }
  };

  const handleUpdateInvoice = async (
    invoice: InvoiceRecord,
    updates: {
      vendor: string;
      invoiceDate: string;
      amount: number;
      invoiceNumber: string | null;
    }
  ) => {
    setErrorBanner(null);
    const targetDir = outputDir || (await getDefaultOutputDirectory());
    const updated = await updateInvoiceMetadata(invoice, updates, targetDir);
    setInvoices((prev) =>
      prev.map((item) => (item.id === updated.id ? updated : item))
    );
    const refreshedVendors = await loadVendors();
    setVendors(refreshedVendors.vendors);
  };

  const handleAddVendor = async (name: string, aliases: string[]) => {
    const updated = await upsertVendor({ name, aliases });
    setVendors(updated);
  };

  const handleDeleteVendor = async (id: string) => {
    const updated = await deleteVendor(id);
    setVendors(updated);
  };

  const handleDeleteInvoice = async (invoice: InvoiceRecord) => {
    setErrorBanner(null);
    await deleteInvoice(invoice);
    setInvoices((prev) => {
      const idx = prev.findIndex((item) => item.id === invoice.id);
      const next = prev.filter((item) => item.id !== invoice.id);
      if (selectedId === invoice.id) {
        const fallback = next[idx] ?? next[idx - 1] ?? null;
        setSelectedId(fallback?.id ?? null);
      }
      return next;
    });
  };

  const handleSaveInvoice = async (invoice: InvoiceRecord) => {
    setErrorBanner(null);
    return saveInvoiceCopy(invoice);
  };

  const toggleChecked = (id: number) => {
    setCheckedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const checkedInvoices = useMemo(
    () =>
      checkedIds
        .map((id) => invoices.find((inv) => inv.id === id))
        .filter((inv): inv is InvoiceRecord => Boolean(inv)),
    [checkedIds, invoices]
  );

  const handleConfirmMerge = async (
    orderedInvoices: InvoiceRecord[],
    metadata: {
      vendor: string;
      invoiceDate: string;
      amount: number;
      invoiceNumber: string | null;
    }
  ) => {
    setErrorBanner(null);
    const targetDir = outputDir || (await getDefaultOutputDirectory());
    const merged = await mergeExistingInvoices(
      orderedInvoices,
      metadata,
      targetDir
    );
    const [refreshed, refreshedVendors] = await Promise.all([
      listInvoices(),
      loadVendors(),
    ]);
    setInvoices(refreshed);
    setVendors(refreshedVendors.vendors);
    setCheckedIds([]);
    if (merged.id !== undefined) {
      setSelectedId(merged.id);
    }
  };

  const openStandaloneSplit = () => {
    setSplitTargetInvoice(null);
    setIsSplitModalOpen(true);
  };

  const openInvoiceSplit = (invoice: InvoiceRecord) => {
    setSplitTargetInvoice(invoice);
    setIsSplitModalOpen(true);
  };

  const handleSplitComplete = async (result: {
    createdInvoices: InvoiceRecord[];
    exportedFolder?: string | null;
    exportedCount?: number;
  }) => {
    setErrorBanner(null);
    if (result.createdInvoices.length > 0) {
      const [refreshed, refreshedVendors] = await Promise.all([
        listInvoices(),
        loadVendors(),
      ]);
      setInvoices(refreshed);
      setVendors(refreshedVendors.vendors);
      setCheckedIds([]);
      const firstCreated = result.createdInvoices[0];
      if (firstCreated?.id !== undefined) {
        setSelectedId(firstCreated.id);
      }
      setNoticeBanner(
        `Split into ${result.createdInvoices.length} ${
          result.createdInvoices.length === 1 ? "invoice" : "invoices"
        } and saved to your library.`
      );
    } else if (result.exportedFolder && result.exportedCount) {
      setNoticeBanner(
        `Exported ${result.exportedCount} split ${
          result.exportedCount === 1 ? "PDF" : "PDFs"
        } to ${result.exportedFolder}.`
      );
    }
  };

  const handleScanIngestComplete = async (savedRecords: InvoiceRecord[]) => {
    setErrorBanner(null);
    const [refreshed, refreshedVendors] = await Promise.all([
      listInvoices(),
      loadVendors(),
    ]);
    setInvoices(refreshed);
    setVendors(refreshedVendors.vendors);
    if (savedRecords[0]?.id !== undefined) {
      setSelectedId(savedRecords[0].id);
    }
    setNoticeBanner(
      `Converted scan to searchable OCR PDF and filed ${savedRecords.length} ${
        savedRecords.length === 1 ? "invoice" : "invoices"
      }.`
    );
  };

  return (
    <div className="flex h-screen flex-col bg-[#F8FAFC] text-[#0F172A]">
      {/* Top Application Header */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-white px-6 py-3.5">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-[#0F172A] text-white">
            <FileStack className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-base font-semibold tracking-tight text-[#0F172A]">
              Invoice Organizer
            </h1>
            <p className="text-xs text-slate-500">
              Local-first batched PDF splitter, scanner &amp; indexer
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => setIsScanModalOpen(true)}
            className="flex items-center gap-1.5 rounded-lg bg-[#0F172A] px-3 py-1.5 text-xs font-medium text-white shadow-sm transition-colors hover:bg-blue-700"
            title="Scan from a Windows WIA scanner and convert to a searchable OCR PDF"
          >
            <ScanLine className="h-3.5 w-3.5" />
            Scan
          </button>

          <button
            type="button"
            onClick={openStandaloneSplit}
            className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700"
            title="Split any PDF document by pages or custom ranges"
          >
            <Scissors className="h-3.5 w-3.5 text-slate-500" />
            Split PDF
          </button>

          <label
            className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-[#F8FAFC] px-2.5 py-1.5 text-xs font-medium text-slate-700"
            title="Optional: force a company name for incoming PDFs, or leave on Auto-detect"
          >
            <Building2 className="h-3.5 w-3.5 shrink-0 text-slate-500" />
            <select
              value={batchCompanyOverride}
              onChange={(e) => setBatchCompanyOverride(e.target.value)}
              className="bg-transparent text-xs font-medium text-slate-700 focus:outline-none"
            >
              <option value="">Auto-detect company</option>
              {knownCompanies.map((company) => (
                <option key={company} value={company}>
                  {company}
                </option>
              ))}
            </select>
          </label>

          <button
            type="button"
            onClick={() => setIsVendorModalOpen(true)}
            className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-50"
            title="Add or manage known vendors in vendors.json"
          >
            <Building2 className="h-3.5 w-3.5 text-slate-500" />
            Vendors ({vendors.length})
          </button>

          <button
            type="button"
            onClick={handleSelectFolder}
            className="flex max-w-xs items-center gap-2 rounded-lg border border-slate-200 bg-[#F8FAFC] px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-100"
            title={outputDir}
          >
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-slate-500" />
            <span className="truncate">{outputDir || "Choose output folder"}</span>
          </button>

          <button
            type="button"
            onClick={handleManualUpdateCheck}
            disabled={checkingUpdate}
            className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:border-slate-300 hover:bg-slate-50 hover:text-[#0F172A] disabled:opacity-50"
            title="Check GitHub Releases for a newer version"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${checkingUpdate ? "animate-spin text-blue-600" : "text-slate-400"}`}
            />
            {upToDateNotice ? "Up to date" : "Updates"}
          </button>

          <div className="rounded-lg bg-slate-100 px-3 py-1.5 text-xs font-medium text-slate-700">
            {invoices.length} {invoices.length === 1 ? "Invoice" : "Invoices"}
          </div>
        </div>
      </header>

      {updateInfo?.update_available && (
        <div className="mx-6 mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-2.5 text-sm text-blue-950">
          <div className="flex items-center gap-2">
            <ArrowDownCircle className="h-4 w-4 shrink-0 text-blue-600" />
            <span>
              <strong>Version {updateInfo.latest_version}</strong> is available
              on GitHub{" "}
              <span className="text-xs text-blue-700">
                (current: v{updateInfo.current_version})
              </span>
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleInstallUpdate}
              disabled={installingUpdate}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1 text-xs font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-60"
            >
              {installingUpdate ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ArrowDownCircle className="h-3.5 w-3.5" />
              )}
              {installingUpdate ? "Updating & Restarting..." : "Update & Restart"}
            </button>
            <button
              type="button"
              onClick={() => setUpdateInfo(null)}
              disabled={installingUpdate}
              className="text-xs font-medium text-blue-700 hover:underline"
            >
              Later
            </button>
          </div>
        </div>
      )}

      {noticeBanner && (
        <div className="mx-6 mt-4 flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-800">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
            {noticeBanner}
          </span>
          <button
            type="button"
            onClick={() => setNoticeBanner(null)}
            className="text-xs font-semibold underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {errorBanner && (
        <div className="mx-6 mt-4 flex items-center justify-between rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-700">
          <span>{errorBanner}</span>
          <button
            type="button"
            onClick={() => setErrorBanner(null)}
            className="text-xs font-semibold underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Initial Empty State: Prominent Drag-and-Drop Dropzone */}
      {invoices.length === 0 ? (
        <main className="flex flex-1 items-center justify-center p-8">
          <Dropzone
            onFilesSelected={handleBatchedPdfs}
            isProcessing={isProcessing}
            progress={progress}
            onOpenScan={() => setIsScanModalOpen(true)}
            onOpenSplit={openStandaloneSplit}
          />
        </main>
      ) : (
        /* Master-Detail Split-Screen Workspace */
        <main className="grid min-h-0 flex-1 grid-cols-12 gap-5 p-5">
          {/* Left Pane: Dropzone, Filters & Invoice Data Table */}
          <section className="col-span-12 flex min-h-0 flex-col gap-4 lg:col-span-6 xl:col-span-5">
            <Dropzone
              compact
              onFilesSelected={handleBatchedPdfs}
              isProcessing={isProcessing}
              progress={progress}
            />

            {/* Search & Filter Card */}
            <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={filters.search}
                  onChange={(e) =>
                    setFilters((f) => ({ ...f, search: e.target.value }))
                  }
                  placeholder="Search vendor, invoice #, or filename..."
                  className="w-full rounded-lg border border-slate-200 bg-[#F8FAFC] py-2 pl-9 pr-3 text-sm text-[#0F172A] placeholder:text-slate-400 focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-100"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="block">
                  <span className="mb-1 flex items-center gap-1 text-xs font-medium text-slate-500">
                    <Calendar className="h-3 w-3" /> From Date
                  </span>
                  <input
                    type="date"
                    value={filters.dateFrom}
                    onChange={(e) =>
                      setFilters((f) => ({ ...f, dateFrom: e.target.value }))
                    }
                    className="w-full rounded-lg border border-slate-200 bg-[#F8FAFC] px-2.5 py-1.5 text-xs text-[#0F172A] focus:border-blue-500 focus:bg-white focus:outline-none"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 flex items-center gap-1 text-xs font-medium text-slate-500">
                    <Calendar className="h-3 w-3" /> To Date
                  </span>
                  <input
                    type="date"
                    value={filters.dateTo}
                    onChange={(e) =>
                      setFilters((f) => ({ ...f, dateTo: e.target.value }))
                    }
                    className="w-full rounded-lg border border-slate-200 bg-[#F8FAFC] px-2.5 py-1.5 text-xs text-[#0F172A] focus:border-blue-500 focus:bg-white focus:outline-none"
                  />
                </label>
              </div>

              {/* Amount Range Sliders */}
              <div className="space-y-1.5 pt-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="flex items-center gap-1 font-medium text-slate-500">
                    <SlidersHorizontal className="h-3 w-3" /> Amount Range
                  </span>
                  <span className="font-semibold text-[#0F172A]">
                    {CURRENCY_FMT.format(filters.minAmount)} &ndash;{" "}
                    {CURRENCY_FMT.format(filters.maxAmount)}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <input
                    type="range"
                    min={0}
                    max={maxObservedAmount}
                    step={50}
                    value={filters.minAmount}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setFilters((f) => ({
                        ...f,
                        minAmount: Math.min(val, f.maxAmount),
                      }));
                    }}
                    className="h-1.5 w-full cursor-pointer accent-blue-600"
                  />
                  <input
                    type="range"
                    min={0}
                    max={maxObservedAmount}
                    step={50}
                    value={Math.min(filters.maxAmount, maxObservedAmount)}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setFilters((f) => ({
                        ...f,
                        maxAmount: Math.max(val, f.minAmount),
                      }));
                    }}
                    className="h-1.5 w-full cursor-pointer accent-blue-600"
                  />
                </div>
              </div>
            </div>

            {/* Processed Invoices Data Table */}
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
              {checkedIds.length > 0 && (
                <div className="flex items-center justify-between border-b border-blue-100 bg-blue-50/70 px-4 py-2">
                  <span className="text-xs font-medium text-blue-900">
                    {checkedIds.length} selected
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setCheckedIds([])}
                      className="text-xs font-medium text-slate-600 hover:text-slate-900"
                    >
                      Clear
                    </button>
                    <button
                      type="button"
                      disabled={checkedIds.length < 2}
                      onClick={() => setIsMergeModalOpen(true)}
                      className="inline-flex items-center gap-1 rounded-lg bg-[#0F172A] px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
                    >
                      <Combine className="h-3.5 w-3.5" />
                      Merge Selected ({checkedIds.length})
                    </button>
                  </div>
                </div>
              )}

              <div className="overflow-auto">
                <table className="w-full border-collapse text-left text-sm">
                  <thead className="sticky top-0 z-10 border-b border-slate-200 bg-[#F8FAFC] text-xs font-semibold uppercase tracking-wider text-slate-500">
                    <tr>
                      <th className="w-9 px-3 py-3">
                        <span className="sr-only">Select</span>
                      </th>
                      <th className="px-3 py-3">Vendor</th>
                      <th className="px-3 py-3">Date</th>
                      <th className="px-4 py-3 text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredInvoices.length === 0 ? (
                      <tr>
                        <td
                          colSpan={4}
                          className="px-4 py-10 text-center text-xs text-slate-500"
                        >
                          No invoices match the current filters.
                        </td>
                      </tr>
                    ) : (
                      filteredInvoices.map((inv) => {
                        const isSelected = inv.id === selectedId;
                        const isChecked =
                          inv.id !== undefined && checkedIds.includes(inv.id);
                        return (
                          <tr
                            key={inv.id ?? inv.file_path}
                            onClick={() =>
                              inv.id !== undefined && setSelectedId(inv.id)
                            }
                            className={`cursor-pointer transition-colors ${
                              isSelected
                                ? "bg-blue-50/80 text-[#0F172A]"
                                : "hover:bg-slate-50"
                            }`}
                          >
                            <td
                              className="px-3 py-3"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <input
                                type="checkbox"
                                checked={isChecked}
                                onChange={() =>
                                  inv.id !== undefined && toggleChecked(inv.id)
                                }
                                aria-label={`Select ${inv.vendor}`}
                                className="h-3.5 w-3.5 cursor-pointer rounded border-slate-300 accent-blue-600"
                              />
                            </td>
                            <td className="px-3 py-3">
                              <div className="flex items-center gap-2">
                                <span className="font-medium text-[#0F172A]">
                                  {inv.vendor}
                                </span>
                                {inv.ocr_used && (
                                  <span
                                    title="Extracted via local OCR"
                                    className="inline-flex items-center gap-0.5 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 ring-1 ring-amber-200"
                                  >
                                    <ScanText className="h-2.5 w-2.5" /> OCR
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 text-xs text-slate-400">
                                {inv.invoice_number
                                  ? `#${inv.invoice_number} · ${inv.page_count}p`
                                  : `${inv.page_count} ${
                                      inv.page_count === 1 ? "page" : "pages"
                                    }`}
                              </div>
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 text-xs font-medium text-slate-600">
                              {inv.invoice_date}
                            </td>
                            <td className="whitespace-nowrap px-4 py-3 text-right font-semibold tabular-nums text-[#0F172A]">
                              <span className="inline-flex items-center">
                                <DollarSign className="h-3.5 w-3.5 text-slate-400" />
                                {inv.amount.toLocaleString("en-US", {
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                })}
                              </span>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          {/* Right Pane: Live PDF Preview Canvas */}
          <section className="col-span-12 min-h-0 lg:col-span-6 xl:col-span-7">
            <PdfPreviewPane
              invoice={selectedInvoice}
              knownCompanies={knownCompanies}
              onUpdateInvoice={handleUpdateInvoice}
              onDeleteInvoice={handleDeleteInvoice}
              onSaveInvoice={handleSaveInvoice}
              onSplitInvoice={openInvoiceSplit}
            />
          </section>
        </main>
      )}

      <VendorManagerModal
        isOpen={isVendorModalOpen}
        vendors={vendors}
        vendorsFilePath={vendorsFilePath}
        onClose={() => setIsVendorModalOpen(false)}
        onAddVendor={handleAddVendor}
        onDeleteVendor={handleDeleteVendor}
      />

      <MergeInvoicesModal
        isOpen={isMergeModalOpen}
        selectedInvoices={checkedInvoices}
        knownCompanies={knownCompanies}
        onClose={() => setIsMergeModalOpen(false)}
        onConfirmMerge={handleConfirmMerge}
      />

      <SplitPdfModal
        isOpen={isSplitModalOpen}
        invoice={splitTargetInvoice}
        vendors={vendors}
        outputDir={outputDir}
        onClose={() => {
          setIsSplitModalOpen(false);
          setSplitTargetInvoice(null);
        }}
        onSplitComplete={handleSplitComplete}
      />

      <ScanDocumentModal
        isOpen={isScanModalOpen}
        vendors={vendors}
        knownCompanies={knownCompanies}
        outputDir={outputDir}
        defaultCompanyOverride={batchCompanyOverride}
        onClose={() => setIsScanModalOpen(false)}
        onIngestComplete={handleScanIngestComplete}
      />
    </div>
  );
};
