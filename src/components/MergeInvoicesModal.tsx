import React, { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, Combine, Loader2, X } from "lucide-react";
import type { InvoiceRecord } from "@/types/invoice";

interface MergeInvoicesModalProps {
  isOpen: boolean;
  selectedInvoices: InvoiceRecord[];
  knownCompanies: string[];
  onClose: () => void;
  onConfirmMerge: (
    orderedInvoices: InvoiceRecord[],
    metadata: {
      vendor: string;
      invoiceDate: string;
      amount: number;
      invoiceNumber: string | null;
    }
  ) => Promise<void>;
}

export const MergeInvoicesModal: React.FC<MergeInvoicesModalProps> = ({
  isOpen,
  selectedInvoices,
  knownCompanies,
  onClose,
  onConfirmMerge,
}) => {
  const [ordered, setOrdered] = useState<InvoiceRecord[]>([]);
  const [vendor, setVendor] = useState("");
  const [invoiceNumber, setInvoiceNumber] = useState("");
  const [invoiceDate, setInvoiceDate] = useState("");
  const [amount, setAmount] = useState("0.00");
  const [merging, setMerging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen || selectedInvoices.length === 0) return;
    setOrdered(selectedInvoices);
    const firstKnownVendor =
      selectedInvoices.find((i) => i.vendor !== "Unknown Vendor")?.vendor ??
      selectedInvoices[0].vendor;
    const firstInvNum =
      selectedInvoices.find((i) => i.invoice_number)?.invoice_number ?? "";
    const maxAmt = selectedInvoices.reduce(
      (max, i) => Math.max(max, i.amount),
      0
    );
    setVendor(firstKnownVendor);
    setInvoiceNumber(firstInvNum);
    setInvoiceDate(selectedInvoices[0].invoice_date);
    setAmount(maxAmt.toFixed(2));
    setError(null);
  }, [isOpen, selectedInvoices]);

  if (!isOpen) return null;

  const moveItem = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= ordered.length) return;
    const next = [...ordered];
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item);
    setOrdered(next);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (ordered.length < 2) return;
    setMerging(true);
    setError(null);
    try {
      const parsedAmount = parseFloat(amount);
      await onConfirmMerge(ordered, {
        vendor: vendor.trim() || "Unknown Vendor",
        invoiceDate: invoiceDate || new Date().toISOString().slice(0, 10),
        amount: Number.isFinite(parsedAmount) ? parsedAmount : 0,
        invoiceNumber: invoiceNumber.trim() || null,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to merge PDFs.");
    } finally {
      setMerging(false);
    }
  };

  const totalPages = ordered.reduce((sum, i) => sum + i.page_count, 0);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]">
      <div className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-100 text-[#0F172A]">
              <Combine className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[#0F172A]">
                Merge {ordered.length} Invoices ({totalPages} pages)
              </h2>
              <p className="text-xs text-slate-500">
                Arrange page order and confirm combined invoice details
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={merging}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-1 flex-col overflow-hidden">
          <div className="flex-1 space-y-4 overflow-auto px-5 py-4">
            {/* Merge Order List */}
            <div>
              <span className="mb-1.5 block text-xs font-semibold uppercase tracking-wider text-slate-500">
                Merge Order (Top = First Pages)
              </span>
              <div className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-[#F8FAFC]">
                {ordered.map((inv, index) => (
                  <div
                    key={inv.id ?? inv.file_path}
                    className="flex items-center justify-between gap-2 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-[#0F172A]">
                        {index + 1}. {inv.vendor}
                        {inv.invoice_number ? ` (#${inv.invoice_number})` : ""}
                      </div>
                      <div className="truncate text-[11px] text-slate-500">
                        {inv.invoice_date} &bull; {inv.page_count}{" "}
                        {inv.page_count === 1 ? "page" : "pages"} &bull; $
                        {inv.amount.toFixed(2)}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => moveItem(index, -1)}
                        disabled={index === 0 || merging}
                        className="rounded border border-slate-200 bg-white p-1 text-slate-600 hover:bg-slate-50 disabled:opacity-35"
                        title="Move up"
                      >
                        <ArrowUp className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => moveItem(index, 1)}
                        disabled={index === ordered.length - 1 || merging}
                        className="rounded border border-slate-200 bg-white p-1 text-slate-600 hover:bg-slate-50 disabled:opacity-35"
                        title="Move down"
                      >
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Combined Metadata */}
            <div className="grid grid-cols-2 gap-3">
              <label className="col-span-2 block">
                <span className="mb-1 block text-xs font-medium text-slate-600">
                  Company Name
                </span>
                <input
                  type="text"
                  list="merge-known-companies"
                  value={vendor}
                  onChange={(e) => setVendor(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm text-[#0F172A] focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-100"
                />
                <datalist id="merge-known-companies">
                  {knownCompanies.map((c) => (
                    <option key={c} value={c} />
                  ))}
                </datalist>
              </label>

              <label className="block">
                <span className="mb-1 block text-xs font-medium text-slate-600">
                  Invoice #
                </span>
                <input
                  type="text"
                  value={invoiceNumber}
                  onChange={(e) => setInvoiceNumber(e.target.value)}
                  placeholder="Optional"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm text-[#0F172A] focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-100"
                />
              </label>

              <label className="block">
                <span className="mb-1 block text-xs font-medium text-slate-600">
                  Invoice Date
                </span>
                <input
                  type="date"
                  value={invoiceDate}
                  onChange={(e) => setInvoiceDate(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm text-[#0F172A] focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-100"
                />
              </label>

              <label className="col-span-2 block">
                <span className="mb-1 block text-xs font-medium text-slate-600">
                  Total Amount ($)
                </span>
                <input
                  type="number"
                  step="0.01"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm text-[#0F172A] focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-100"
                />
              </label>
            </div>

            {error && <p className="text-xs text-red-600">{error}</p>}
          </div>

          {/* Footer */}
          <div className="flex items-center justify-end gap-2 border-t border-slate-200 bg-[#F8FAFC] px-5 py-3">
            <button
              type="button"
              onClick={onClose}
              disabled={merging}
              className="rounded-lg border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={merging || ordered.length < 2}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#0F172A] px-4 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {merging ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Combine className="h-3.5 w-3.5" />
              )}
              {merging ? "Merging..." : "Merge PDFs"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
