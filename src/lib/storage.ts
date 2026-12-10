import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { readFile } from "@tauri-apps/plugin-fs";
import Database from "@tauri-apps/plugin-sql";
import defaultVendors from "@/config/vendors.json";
import { formatInvoiceFilename } from "@/lib/pdfProcessor";
import type {
  InvoiceRecord,
  SplitInvoiceOutput,
  VendorConfig,
} from "@/types/invoice";

const DB_URL = "sqlite:invoices.db";
const BROWSER_VENDORS_KEY = "invoice-organizer-vendors-v1";

let dbInstance: Database | null = null;

function slugifyVendorId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || `vendor-${Date.now()}`;
}

function normalizeVendorList(list: VendorConfig[]): VendorConfig[] {
  const byName = new Map<string, VendorConfig>();
  for (const item of list) {
    const name = item.name?.trim();
    if (!name || name === "Unknown Vendor") continue;
    const key = name.toLowerCase();
    const aliases = Array.isArray(item.aliases)
      ? Array.from(
          new Set(item.aliases.map((a) => a.trim()).filter((a) => a.length > 0))
        )
      : [];
    const existing = byName.get(key);
    if (existing) {
      existing.aliases = Array.from(new Set([...existing.aliases, ...aliases]));
    } else {
      byName.set(key, {
        id: item.id?.trim() || slugifyVendorId(name),
        name,
        aliases,
      });
    }
  }
  return Array.from(byName.values()).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
}

// In-memory fallback for running `npm run dev` in a standard browser outside Tauri
const memoryStore: {
  invoices: InvoiceRecord[];
  blobs: Map<string, Uint8Array>;
  nextId: number;
} = {
  invoices: [],
  blobs: new Map(),
  nextId: 1,
};

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function getDb(): Promise<Database> {
  if (!dbInstance) {
    dbInstance = await Database.load(DB_URL);
  }
  return dbInstance;
}

export async function getDefaultOutputDirectory(): Promise<string> {
  if (!isTauriRuntime()) {
    return "C:\\Invoices\\LocalPreview";
  }
  return invoke<string>("get_default_output_dir");
}

export async function chooseOutputDirectory(): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  const selected = await open({
    directory: true,
    multiple: false,
    title: "Select Invoice Output Folder",
  });
  return typeof selected === "string" ? selected : null;
}

/**
 * Saves a split invoice PDF to the local Windows directory (automatically inside a company
 * subfolder when a company name is recognized) and indexes its metadata in SQLite.
 */
export async function saveSplitInvoice(
  outputDir: string,
  invoice: SplitInvoiceOutput
): Promise<InvoiceRecord> {
  const pageCount = invoice.endPage - invoice.startPage + 1;
  const recognizedCompany =
    invoice.vendor && invoice.vendor !== "Unknown Vendor"
      ? invoice.vendor.trim()
      : null;

  if (!isTauriRuntime()) {
    const filePath = recognizedCompany
      ? `${outputDir}\\${recognizedCompany}\\${invoice.filename}`
      : `${outputDir}\\${invoice.filename}`;
    memoryStore.blobs.set(filePath, invoice.bytes);
    const record: InvoiceRecord = {
      id: memoryStore.nextId++,
      vendor: invoice.vendor,
      invoice_date: invoice.invoiceDate,
      amount: invoice.amount,
      invoice_number: invoice.invoiceNumber,
      file_path: filePath,
      page_count: pageCount,
      ocr_used: invoice.ocrUsed,
      created_at: new Date().toISOString(),
    };
    memoryStore.invoices.unshift(record);
    return record;
  }

  // Save PDF bytes to disk via Tauri Rust command (creates company subfolder & unique filename)
  const savedPath = await invoke<string>("save_invoice_pdf", {
    outputDir,
    vendorFolder: recognizedCompany,
    filename: invoice.filename,
    bytes: Array.from(invoice.bytes),
  });

  // Insert metadata into local SQLite database via Tauri SQL plugin
  const db = await getDb();
  const result = await db.execute(
    `INSERT INTO invoices (vendor, invoice_date, amount, invoice_number, file_path, page_count, ocr_used)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      invoice.vendor,
      invoice.invoiceDate,
      invoice.amount,
      invoice.invoiceNumber,
      savedPath,
      pageCount,
      invoice.ocrUsed ? 1 : 0,
    ]
  );

  return {
    id: result.lastInsertId,
    vendor: invoice.vendor,
    invoice_date: invoice.invoiceDate,
    amount: invoice.amount,
    invoice_number: invoice.invoiceNumber,
    file_path: savedPath,
    page_count: pageCount,
    ocr_used: invoice.ocrUsed,
    created_at: new Date().toISOString(),
  };
}

/**
 * Updates an invoice's company name, automatically creates the company's subfolder under
 * `outputDir`, moves & renames the PDF into that subfolder, and updates SQLite.
 */
export async function updateInvoiceVendor(
  invoice: InvoiceRecord,
  newVendor: string,
  outputDir: string
): Promise<InvoiceRecord> {
  const cleanedVendor = newVendor.trim();
  if (!cleanedVendor) {
    throw new Error("Company name cannot be empty.");
  }

  const newFilename = formatInvoiceFilename(
    invoice.invoice_date,
    cleanedVendor,
    invoice.amount
  );

  if (!isTauriRuntime()) {
    const newPath = `${outputDir}\\${cleanedVendor}\\${newFilename}`;
    const existingBytes = memoryStore.blobs.get(invoice.file_path);
    if (existingBytes) {
      memoryStore.blobs.delete(invoice.file_path);
      memoryStore.blobs.set(newPath, existingBytes);
    }
    const updated: InvoiceRecord = {
      ...invoice,
      vendor: cleanedVendor,
      file_path: newPath,
    };
    const idx = memoryStore.invoices.findIndex((i) => i.id === invoice.id);
    if (idx !== -1) memoryStore.invoices[idx] = updated;
    await upsertVendor({ name: cleanedVendor });
    return updated;
  }

  const movedPath = await invoke<string>("move_invoice_pdf", {
    currentPath: invoice.file_path,
    outputDir,
    vendorFolder: cleanedVendor,
    newFilename,
  });

  if (invoice.id !== undefined) {
    const db = await getDb();
    await db.execute(
      `UPDATE invoices SET vendor = $1, file_path = $2 WHERE id = $3`,
      [cleanedVendor, movedPath, invoice.id]
    );
  }

  // Remember this company in SQLite + vendors.json so future PDFs auto-recognize it
  await upsertVendor({ name: cleanedVendor });

  return {
    ...invoice,
    vendor: cleanedVendor,
    file_path: movedPath,
  };
}

/**
 * Loads the persisted vendor list from SQLite + local portable `vendors.json`,
 * seeding from the bundled `vendors.json` on first run.
 */
export async function loadVendors(): Promise<{
  vendors: VendorConfig[];
  vendorsFilePath: string;
}> {
  if (!isTauriRuntime()) {
    let parsed: VendorConfig[] = defaultVendors;
    try {
      const raw = localStorage.getItem(BROWSER_VENDORS_KEY);
      if (raw) {
        parsed = JSON.parse(raw) as VendorConfig[];
      }
    } catch {
      parsed = defaultVendors;
    }
    return {
      vendors: normalizeVendorList(parsed),
      vendorsFilePath: "vendors.json (browser localStorage preview)",
    };
  }

  const db = await getDb();
  const [vendorsFilePath, jsonRaw, dbRows] = await Promise.all([
    invoke<string>("get_vendors_json_path"),
    invoke<string | null>("read_vendors_json"),
    db.select<Array<{ id: string; name: string; aliases: string }>>(
      `SELECT id, name, aliases FROM companies ORDER BY name ASC`
    ),
  ]);

  const fromDb: VendorConfig[] = dbRows.map((row) => {
    let aliases: string[] = [];
    try {
      const parsed = JSON.parse(row.aliases);
      if (Array.isArray(parsed)) aliases = parsed.map(String);
    } catch {
      aliases = [];
    }
    return { id: row.id, name: row.name, aliases };
  });

  let fromFile: VendorConfig[] = [];
  if (jsonRaw) {
    try {
      const parsed = JSON.parse(jsonRaw);
      if (Array.isArray(parsed)) fromFile = parsed as VendorConfig[];
    } catch {
      fromFile = [];
    }
  }

  // First run: seed with bundled defaults if neither file nor DB has entries yet
  const isFirstRun = !jsonRaw && fromDb.length === 0;
  const merged = normalizeVendorList(
    isFirstRun ? defaultVendors : [...fromFile, ...fromDb]
  );

  // Keep SQLite and local vendors.json in sync
  if (isFirstRun || fromDb.length !== merged.length || !jsonRaw) {
    await syncVendorsStore(merged);
  }

  return { vendors: merged, vendorsFilePath };
}

async function syncVendorsStore(vendors: VendorConfig[]): Promise<void> {
  if (!isTauriRuntime()) {
    localStorage.setItem(BROWSER_VENDORS_KEY, JSON.stringify(vendors, null, 2));
    return;
  }

  const db = await getDb();
  for (const v of vendors) {
    await db.execute(
      `INSERT INTO companies (id, name, aliases)
       VALUES ($1, $2, $3)
       ON CONFLICT(name) DO UPDATE SET aliases = excluded.aliases`,
      [v.id, v.name, JSON.stringify(v.aliases)]
    );
  }

  await invoke<string>("write_vendors_json", {
    content: JSON.stringify(vendors, null, 2) + "\n",
  });
}

/**
 * Adds or updates a vendor in both SQLite (`companies`) and the portable `vendors.json` file.
 */
export async function upsertVendor(input: {
  name: string;
  aliases?: string[];
}): Promise<VendorConfig[]> {
  const cleanedName = input.name.trim();
  if (!cleanedName || cleanedName === "Unknown Vendor") {
    const { vendors } = await loadVendors();
    return vendors;
  }

  const cleanedAliases = (input.aliases ?? [])
    .map((a) => a.trim())
    .filter((a) => a.length > 0 && a.toLowerCase() !== cleanedName.toLowerCase());

  const { vendors: current } = await loadVendors();
  const next = normalizeVendorList([
    ...current,
    {
      id: slugifyVendorId(cleanedName),
      name: cleanedName,
      aliases: cleanedAliases,
    },
  ]);

  await syncVendorsStore(next);
  return next;
}

/**
 * Removes a vendor from both SQLite (`companies`) and the portable `vendors.json` file.
 */
export async function deleteVendor(id: string): Promise<VendorConfig[]> {
  const { vendors: current } = await loadVendors();
  const next = current.filter((v) => v.id !== id);

  if (isTauriRuntime()) {
    const db = await getDb();
    await db.execute(`DELETE FROM companies WHERE id = $1`, [id]);
    await invoke<string>("write_vendors_json", {
      content: JSON.stringify(next, null, 2) + "\n",
    });
  } else {
    localStorage.setItem(BROWSER_VENDORS_KEY, JSON.stringify(next, null, 2));
  }

  return next;
}

/**
 * Loads all indexed invoices from the local SQLite database.
 */
export async function listInvoices(): Promise<InvoiceRecord[]> {
  if (!isTauriRuntime()) {
    return [...memoryStore.invoices];
  }

  const db = await getDb();
  const rows = await db.select<
    Array<{
      id: number;
      vendor: string;
      invoice_date: string;
      amount: number;
      invoice_number: string | null;
      file_path: string;
      page_count: number;
      ocr_used: number;
      created_at: string;
    }>
  >(
    `SELECT id, vendor, invoice_date, amount, invoice_number, file_path, page_count, ocr_used, created_at
     FROM invoices
     ORDER BY invoice_date DESC, id DESC`
  );

  return rows.map((row) => ({
    ...row,
    ocr_used: Boolean(row.ocr_used),
  }));
}

/**
 * Reads raw PDF bytes from a local file path for instant canvas preview without re-parsing.
 */
export async function loadLocalPdfBytes(filePath: string): Promise<Uint8Array> {
  if (!isTauriRuntime()) {
    const cached = memoryStore.blobs.get(filePath);
    if (!cached) {
      throw new Error(`Preview file not found in memory: ${filePath}`);
    }
    return cached;
  }

  try {
    return await readFile(filePath);
  } catch {
    // Fallback to Rust command if path is outside the default fs plugin scope
    const bytes = await invoke<number[]>("read_invoice_pdf", { filePath });
    return new Uint8Array(bytes);
  }
}

/**
 * Deletes an invoice from SQLite and removes its PDF file from disk.
 */
export async function deleteInvoice(invoice: InvoiceRecord): Promise<void> {
  if (!isTauriRuntime()) {
    memoryStore.blobs.delete(invoice.file_path);
    memoryStore.invoices = memoryStore.invoices.filter(
      (i) => i.id !== invoice.id
    );
    return;
  }

  await invoke<void>("delete_invoice_pdf", { filePath: invoice.file_path });

  if (invoice.id !== undefined) {
    const db = await getDb();
    await db.execute(`DELETE FROM invoices WHERE id = $1`, [invoice.id]);
  }
}

/**
 * Opens a native Save As dialog and saves a copy of the single invoice PDF
 * to the chosen location (or triggers a browser download in non-Tauri preview).
 */
export async function saveInvoiceCopy(
  invoice: InvoiceRecord
): Promise<string | null> {
  const defaultFilename = formatInvoiceFilename(
    invoice.invoice_date,
    invoice.vendor,
    invoice.amount
  );

  if (!isTauriRuntime()) {
    const bytes = await loadLocalPdfBytes(invoice.file_path);
    const blob = new Blob([bytes.slice().buffer as ArrayBuffer], {
      type: "application/pdf",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = defaultFilename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    return defaultFilename;
  }

  const destPath = await save({
    title: "Save Invoice PDF As",
    defaultPath: defaultFilename,
    filters: [{ name: "PDF Document", extensions: ["pdf"] }],
  });

  if (!destPath) {
    return null;
  }

  return invoke<string>("copy_invoice_pdf", {
    sourcePath: invoice.file_path,
    destPath,
  });
}
