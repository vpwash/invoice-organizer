import React, { useRef, useState } from "react";
import { FileUp, Loader2, ScanLine, Scissors, Sparkles } from "lucide-react";
import type { ProcessingProgress } from "@/types/invoice";

interface DropzoneProps {
  onFilesSelected: (files: File[]) => void;
  isProcessing: boolean;
  progress: ProcessingProgress | null;
  compact?: boolean;
  onOpenScan?: () => void;
  onOpenSplit?: () => void;
}

export const Dropzone: React.FC<DropzoneProps> = ({
  onFilesSelected,
  isProcessing,
  progress,
  compact = false,
  onOpenScan,
  onOpenSplit,
}) => {
  const [isDragging, setIsDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (!isProcessing) setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (isProcessing) return;

    const pdfFiles = Array.from(e.dataTransfer.files).filter(
      (f) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf")
    );
    if (pdfFiles.length > 0) {
      onFilesSelected(pdfFiles);
    }
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const pdfFiles = Array.from(e.target.files ?? []).filter(
      (f) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf")
    );
    if (pdfFiles.length > 0) {
      onFilesSelected(pdfFiles);
      e.target.value = "";
    }
  };

  if (compact) {
    return (
      <div
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onClick={() => !isProcessing && inputRef.current?.click()}
        className={`flex cursor-pointer items-center justify-between rounded-lg border border-dashed px-4 py-2.5 transition-colors ${
          isDragging
            ? "border-blue-600 bg-blue-50"
            : "border-slate-300 bg-white hover:border-slate-400 hover:bg-slate-50"
        } ${isProcessing ? "pointer-events-none opacity-75" : ""}`}
      >
        <input
          ref={inputRef}
          type="file"
          multiple
          accept="application/pdf,.pdf"
          onChange={handleInputChange}
          className="hidden"
        />
        <div className="flex items-center gap-2.5 text-sm">
          {isProcessing ? (
            <Loader2 className="h-4 w-4 animate-spin text-blue-600" />
          ) : (
            <FileUp className="h-4 w-4 text-slate-500" />
          )}
          <span className="font-medium text-slate-700">
            {isProcessing && progress
              ? progress.message
              : "Drop one or more PDFs here or click to browse"}
          </span>
        </div>
        {!isProcessing && (
          <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600">
            .PDF
          </span>
        )}
      </div>
    );
  }

  return (
    <div
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onClick={() => !isProcessing && inputRef.current?.click()}
      className={`group flex w-full max-w-2xl cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed bg-white px-8 py-14 text-center shadow-sm transition-all ${
        isDragging
          ? "border-blue-600 bg-blue-50/60 ring-4 ring-blue-100"
          : "border-slate-300 hover:border-blue-500 hover:shadow-md"
      } ${isProcessing ? "pointer-events-none" : ""}`}
    >
      <input
        ref={inputRef}
        type="file"
        multiple
        accept="application/pdf,.pdf"
        onChange={handleInputChange}
        className="hidden"
      />

      <div className="mb-5 flex h-16 w-16 items-center justify-center rounded-2xl bg-slate-100 text-slate-700 transition-colors group-hover:bg-blue-50 group-hover:text-blue-600">
        {isProcessing ? (
          <Loader2 className="h-8 w-8 animate-spin text-blue-600" />
        ) : (
          <FileUp className="h-8 w-8" />
        )}
      </div>

      {isProcessing && progress ? (
        <div className="w-full max-w-md space-y-3">
          <h2 className="text-lg font-semibold text-[#0F172A]">
            Processing Batched PDF
          </h2>
          <p className="text-sm text-slate-600">{progress.message}</p>
          {progress.totalPages > 0 && (
            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
              <div
                className="h-full rounded-full bg-blue-600 transition-all duration-300"
                style={{
                  width: `${Math.min(
                    100,
                    Math.round((progress.currentPage / progress.totalPages) * 100)
                  )}%`,
                }}
              />
            </div>
          )}
        </div>
      ) : (
        <>
          <h2 className="text-xl font-semibold tracking-tight text-[#0F172A]">
            Drop your PDF invoices here
          </h2>
          <p className="mt-2 max-w-md text-sm text-slate-500">
            Drop one or multiple PDFs at once. Automatically corrects sideways
            pages, runs local OCR when needed, matches vendors, merges
            multi-page invoices, and saves into company subfolders.
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
            <span className="inline-flex items-center gap-2 rounded-lg bg-[#0F172A] px-4 py-2.5 text-sm font-medium text-white shadow-sm transition-colors group-hover:bg-blue-700">
              <Sparkles className="h-4 w-4" />
              Select PDF Files
            </span>
            {onOpenScan && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenScan();
                }}
                className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 shadow-sm transition-colors hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700"
              >
                <ScanLine className="h-4 w-4" />
                Scan Document
              </button>
            )}
            {onOpenSplit && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenSplit();
                }}
                className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 shadow-sm transition-colors hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700"
              >
                <Scissors className="h-4 w-4" />
                Split PDF
              </button>
            )}
          </div>
          <p className="mt-4 text-xs text-slate-400">
            100% local-first processing &bull; Files never leave your machine
          </p>
        </>
      )}
    </div>
  );
};
