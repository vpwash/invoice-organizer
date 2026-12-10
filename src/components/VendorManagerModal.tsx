import React, { useState } from "react";
import { Building2, Plus, Trash2, X } from "lucide-react";
import type { VendorConfig } from "@/types/invoice";

interface VendorManagerModalProps {
  isOpen: boolean;
  vendors: VendorConfig[];
  vendorsFilePath: string;
  onClose: () => void;
  onAddVendor: (name: string, aliases: string[]) => Promise<void>;
  onDeleteVendor: (id: string) => Promise<void>;
}

export const VendorManagerModal: React.FC<VendorManagerModalProps> = ({
  isOpen,
  vendors,
  vendorsFilePath,
  onClose,
  onAddVendor,
  onDeleteVendor,
}) => {
  const [name, setName] = useState("");
  const [aliasesInput, setAliasesInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;

    setSaving(true);
    setError(null);
    try {
      const aliases = aliasesInput
        .split(",")
        .map((a) => a.trim())
        .filter((a) => a.length > 0);
      await onAddVendor(trimmed, aliases);
      setName("");
      setAliasesInput("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save vendor.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]">
      <div className="flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl">
        {/* Modal Header */}
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-100 text-[#0F172A]">
              <Building2 className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[#0F172A]">
                Manage Known Vendors
              </h2>
              <p
                className="max-w-md truncate text-xs text-slate-500"
                title={vendorsFilePath}
              >
                Synced with SQLite &amp; {vendorsFilePath}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Add Vendor Form */}
        <form
          onSubmit={handleSubmit}
          className="space-y-3 border-b border-slate-200 bg-[#F8FAFC] px-5 py-4"
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-slate-600">
                Company Name *
              </span>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Acme Industrial Corp"
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm text-[#0F172A] placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-100"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-slate-600">
                Aliases (comma-separated)
              </span>
              <input
                type="text"
                value={aliasesInput}
                onChange={(e) => setAliasesInput(e.target.value)}
                placeholder="e.g. Acme Corp, ACME LLC"
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm text-[#0F172A] placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-100"
              />
            </label>
          </div>

          {error && <p className="text-xs text-red-600">{error}</p>}

          <div className="flex items-center justify-between">
            <p className="text-xs text-slate-500">
              Added vendors are automatically matched on future PDFs and given
              their own subfolder.
            </p>
            <button
              type="submit"
              disabled={saving || !name.trim()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[#0F172A] px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Vendor
            </button>
          </div>
        </form>

        {/* Vendors List */}
        <div className="flex-1 overflow-auto divide-y divide-slate-100 px-5 py-2">
          {vendors.length === 0 ? (
            <p className="py-8 text-center text-xs text-slate-500">
              No vendors configured yet. Add one above to enable automatic
              matching.
            </p>
          ) : (
            vendors.map((vendor) => (
              <div
                key={vendor.id}
                className="flex items-center justify-between gap-3 py-2.5"
              >
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-[#0F172A]">
                    {vendor.name}
                  </div>
                  {vendor.aliases.length > 0 && (
                    <div className="mt-0.5 truncate text-xs text-slate-500">
                      Aliases: {vendor.aliases.join(", ")}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => onDeleteVendor(vendor.id)}
                  className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-red-50 hover:text-red-600"
                  title={`Remove ${vendor.name}`}
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
