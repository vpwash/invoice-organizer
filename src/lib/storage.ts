import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { readFile } from "@tauri-apps/plugin-fs";
import Database from "@tauri-apps/plugin-sql";
import defaultVendors from "@/config/vendors.json";
import { formatInvoiceFilename, mergePdfBuffers } from "@/lib/pdfProcessor";
import type {
  InvoiceRecord,
  ScannerDevice,
  ScanOptions,
  ScanResult,
  SplitInvoiceOutput,
  UpdateInfo,
  VendorConfig,
  WindowsOcrResult,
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
  invoice: SplitInvoiceOutput,
  options?: { skipDuplicateMerge?: boolean }
): Promise<InvoiceRecord> {
  const pageCount = invoice.pageNumbers.length;
  const recognizedCompany =
    invoice.vendor && invoice.vendor !== "Unknown Vendor"
      ? invoice.vendor.trim()
      : null;

  // If an invoice with the same invoice_number already exists, merge the new pages into it
  if (invoice.invoiceNumber && !options?.skipDuplicateMerge) {
    const existingList = await listInvoices();
    const match = existingList.find(
      (rec) =>
        rec.invoice_number &&
        rec.invoice_number.toUpperCase() === invoice.invoiceNumber!.toUpperCase()
    );
    if (match) {
      try {
        const existingBytes = await loadLocalPdfBytes(match.file_path);
        const combinedBytes = await mergePdfBuffers([existingBytes, invoice.bytes]);
        const mergedPageCount = match.page_count + pageCount;
        const mergedAmount = Math.max(match.amount, invoice.amount);
        const mergedVendor =
          match.vendor !== "Unknown Vendor" ? match.vendor : invoice.vendor;
        const mergedFilename = formatInvoiceFilename(
          match.invoice_date,
          mergedVendor,
          mergedAmount
        );
        const targetFolder =
          mergedVendor && mergedVendor !== "Unknown Vendor"
            ? mergedVendor.trim()
            : null;

        if (!isTauriRuntime()) {
          const newPath = targetFolder
            ? `${outputDir}\\${targetFolder}\\${mergedFilename}`
            : `${outputDir}\\${mergedFilename}`;
          memoryStore.blobs.delete(match.file_path);
          memoryStore.blobs.set(newPath, combinedBytes);
          const updated: InvoiceRecord = {
            ...match,
            vendor: mergedVendor,
            amount: mergedAmount,
            file_path: newPath,
            page_count: mergedPageCount,
            ocr_used: match.ocr_used || invoice.ocrUsed,
          };
          const idx = memoryStore.invoices.findIndex((i) => i.id === match.id);
          if (idx !== -1) memoryStore.invoices[idx] = updated;
          return updated;
        }

        const savedPath = await invoke<string>("save_invoice_pdf", {
          outputDir,
          vendorFolder: targetFolder,
          filename: mergedFilename,
          bytes: Array.from(combinedBytes),
        });

        if (savedPath !== match.file_path) {
          await invoke<void>("delete_invoice_pdf", { filePath: match.file_path }).catch(
            () => {}
          );
        }

        if (match.id !== undefined) {
          const db = await getDb();
          await db.execute(
            `UPDATE invoices
             SET vendor = $1, amount = $2, file_path = $3, page_count = $4, ocr_used = $5
             WHERE id = $6`,
            [
              mergedVendor,
              mergedAmount,
              savedPath,
              mergedPageCount,
              match.ocr_used || invoice.ocrUsed ? 1 : 0,
              match.id,
            ]
          );
        }

        return {
          ...match,
          vendor: mergedVendor,
          amount: mergedAmount,
          file_path: savedPath,
          page_count: mergedPageCount,
          ocr_used: match.ocr_used || invoice.ocrUsed,
        };
      } catch {
        // If existing file is missing on disk, fall through and save as a new record
      }
    }
  }

  if (!isTauriRuntime()) {
    const baseDir = recognizedCompany
      ? `${outputDir}\\${recognizedCompany}`
      : outputDir;
    let filePath = `${baseDir}\\${invoice.filename}`;
    if (memoryStore.blobs.has(filePath)) {
      const stem = invoice.filename.replace(/\.pdf$/i, "");
      let suffix = 2;
      while (memoryStore.blobs.has(`${baseDir}\\${stem}_${suffix}.pdf`)) {
        suffix += 1;
      }
      filePath = `${baseDir}\\${stem}_${suffix}.pdf`;
    }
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
 * Updates an invoice's metadata (company, date, amount, invoice number), automatically
 * creates/uses the company's subfolder under `outputDir`, moves & renames the PDF to
 * `YYYY-MM-DD_VendorName_Amount.pdf`, and updates SQLite.
 */
export async function updateInvoiceMetadata(
  invoice: InvoiceRecord,
  updates: {
    vendor: string;
    invoiceDate: string;
    amount: number;
    invoiceNumber: string | null;
  },
  outputDir: string
): Promise<InvoiceRecord> {
  const cleanedVendor = updates.vendor.trim() || "Unknown Vendor";
  const cleanedDate = /^\d{4}-\d{2}-\d{2}$/.test(updates.invoiceDate)
    ? updates.invoiceDate
    : invoice.invoice_date;
  const cleanedAmount = Number.isFinite(updates.amount)
    ? Math.max(0, updates.amount)
    : invoice.amount;
  const cleanedInvNum = updates.invoiceNumber?.trim() || null;

  const newFilename = formatInvoiceFilename(
    cleanedDate,
    cleanedVendor,
    cleanedAmount
  );
  const targetFolder =
    cleanedVendor !== "Unknown Vendor" ? cleanedVendor : "";

  if (!isTauriRuntime()) {
    const newPath = targetFolder
      ? `${outputDir}\\${targetFolder}\\${newFilename}`
      : `${outputDir}\\${newFilename}`;
    const existingBytes = memoryStore.blobs.get(invoice.file_path);
    if (existingBytes && newPath !== invoice.file_path) {
      memoryStore.blobs.delete(invoice.file_path);
      memoryStore.blobs.set(newPath, existingBytes);
    }
    const updated: InvoiceRecord = {
      ...invoice,
      vendor: cleanedVendor,
      invoice_date: cleanedDate,
      amount: cleanedAmount,
      invoice_number: cleanedInvNum,
      file_path: newPath,
    };
    const idx = memoryStore.invoices.findIndex((i) => i.id === invoice.id);
    if (idx !== -1) memoryStore.invoices[idx] = updated;
    if (targetFolder) {
      await upsertVendor({ name: cleanedVendor });
    }
    return updated;
  }

  const movedPath = await invoke<string>("move_invoice_pdf", {
    currentPath: invoice.file_path,
    outputDir,
    vendorFolder: targetFolder,
    newFilename,
  });

  if (invoice.id !== undefined) {
    const db = await getDb();
    await db.execute(
      `UPDATE invoices
       SET vendor = $1, invoice_date = $2, amount = $3, invoice_number = $4, file_path = $5
       WHERE id = $6`,
      [
        cleanedVendor,
        cleanedDate,
        cleanedAmount,
        cleanedInvNum,
        movedPath,
        invoice.id,
      ]
    );
  }

  // Remember this company in SQLite + vendors.json so future PDFs auto-recognize it
  if (targetFolder) {
    await upsertVendor({ name: cleanedVendor });
  }

  return {
    ...invoice,
    vendor: cleanedVendor,
    invoice_date: cleanedDate,
    amount: cleanedAmount,
    invoice_number: cleanedInvNum,
    file_path: movedPath,
  };
}

export async function updateInvoiceVendor(
  invoice: InvoiceRecord,
  newVendor: string,
  outputDir: string
): Promise<InvoiceRecord> {
  return updateInvoiceMetadata(
    invoice,
    {
      vendor: newVendor,
      invoiceDate: invoice.invoice_date,
      amount: invoice.amount,
      invoiceNumber: invoice.invoice_number,
    },
    outputDir
  );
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

/**
 * Manually merges 2 or more existing invoices (in the specified order) into a single
 * PDF saved in the chosen company subfolder, inserts the merged record into SQLite,
 * and deletes the original individual files and records.
 */
export async function mergeExistingInvoices(
  invoicesToMerge: InvoiceRecord[],
  metadata: {
    vendor: string;
    invoiceDate: string;
    amount: number;
    invoiceNumber: string | null;
  },
  outputDir: string
): Promise<InvoiceRecord> {
  if (invoicesToMerge.length < 2) {
    throw new Error("Select at least two invoices to merge.");
  }

  const buffers: Uint8Array[] = [];
  for (const inv of invoicesToMerge) {
    buffers.push(await loadLocalPdfBytes(inv.file_path));
  }

  const mergedBytes = await mergePdfBuffers(buffers);
  const totalPages = invoicesToMerge.reduce((sum, inv) => sum + inv.page_count, 0);
  const ocrUsed = invoicesToMerge.some((inv) => inv.ocr_used);
  const cleanedVendor = metadata.vendor.trim() || "Unknown Vendor";
  const recognizedCompany =
    cleanedVendor !== "Unknown Vendor" ? cleanedVendor : null;
  const filename = formatInvoiceFilename(
    metadata.invoiceDate,
    cleanedVendor,
    metadata.amount
  );

  // Delete originals first so the merged file can cleanly take the canonical filename
  for (const inv of invoicesToMerge) {
    await deleteInvoice(inv);
  }

  if (!isTauriRuntime()) {
    const filePath = recognizedCompany
      ? `${outputDir}\\${recognizedCompany}\\${filename}`
      : `${outputDir}\\${filename}`;
    memoryStore.blobs.set(filePath, mergedBytes);
    const record: InvoiceRecord = {
      id: memoryStore.nextId++,
      vendor: cleanedVendor,
      invoice_date: metadata.invoiceDate,
      amount: metadata.amount,
      invoice_number: metadata.invoiceNumber,
      file_path: filePath,
      page_count: totalPages,
      ocr_used: ocrUsed,
      created_at: new Date().toISOString(),
    };
    memoryStore.invoices.unshift(record);
    if (recognizedCompany) {
      await upsertVendor({ name: recognizedCompany });
    }
    return record;
  }

  const savedPath = await invoke<string>("save_invoice_pdf", {
    outputDir,
    vendorFolder: recognizedCompany,
    filename,
    bytes: Array.from(mergedBytes),
  });

  const db = await getDb();
  const result = await db.execute(
    `INSERT INTO invoices (vendor, invoice_date, amount, invoice_number, file_path, page_count, ocr_used)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      cleanedVendor,
      metadata.invoiceDate,
      metadata.amount,
      metadata.invoiceNumber,
      savedPath,
      totalPages,
      ocrUsed ? 1 : 0,
    ]
  );

  if (recognizedCompany) {
    await upsertVendor({ name: recognizedCompany });
  }

  return {
    id: result.lastInsertId,
    vendor: cleanedVendor,
    invoice_date: metadata.invoiceDate,
    amount: metadata.amount,
    invoice_number: metadata.invoiceNumber,
    file_path: savedPath,
    page_count: totalPages,
    ocr_used: ocrUsed,
    created_at: new Date().toISOString(),
  };
}

/**
 * Checks GitHub Releases (vpwash/invoice-organizer) for a newer portable .exe.
 */
export async function checkForUpdate(): Promise<UpdateInfo> {
  if (!isTauriRuntime()) {
    return {
      current_version: "1.3.1",
      latest_version: "1.3.1",
      update_available: false,
      download_url: null,
      release_url: "https://github.com/vpwash/invoice-organizer/releases",
      release_notes: "",
    };
  }
  return invoke<UpdateInfo>("check_for_update");
}

/**
 * Downloads the new portable .exe, swaps it in place, and relaunches the app.
 */
export async function installPortableUpdate(downloadUrl: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke<void>("install_portable_update", { downloadUrl });
}

/**
 * Splits an existing invoice record into multiple separate invoice PDFs and records.
 * Saves all new split invoices first before optionally removing the original invoice.
 */
export async function splitExistingInvoice(
  original: InvoiceRecord,
  splitOutputs: SplitInvoiceOutput[],
  outputDir: string,
  replaceOriginal: boolean
): Promise<InvoiceRecord[]> {
  if (splitOutputs.length === 0) {
    throw new Error("Define at least one output PDF before splitting.");
  }

  const created: InvoiceRecord[] = [];
  for (const split of splitOutputs) {
    const rec = await saveSplitInvoice(outputDir, split, {
      skipDuplicateMerge: true,
    });
    created.push(rec);
    if (split.vendor && split.vendor !== "Unknown Vendor") {
      await upsertVendor({ name: split.vendor });
    }
  }

  if (replaceOriginal) {
    await deleteInvoice(original);
  }

  return created;
}

/**
 * Exports standalone split PDFs directly to a user-chosen folder on disk (or triggers
 * browser file downloads when running outside Tauri).
 */
export async function exportSplitPdfsToFolder(
  files: Array<{ filename: string; bytes: Uint8Array }>
): Promise<{ folder: string | null; savedPaths: string[] }> {
  if (files.length === 0) {
    return { folder: null, savedPaths: [] };
  }

  if (!isTauriRuntime()) {
    const savedPaths: string[] = [];
    for (const file of files) {
      const safeName = file.filename.toLowerCase().endsWith(".pdf")
        ? file.filename
        : `${file.filename}.pdf`;
      const blob = new Blob([file.bytes.slice().buffer as ArrayBuffer], {
        type: "application/pdf",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = safeName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      savedPaths.push(safeName);
    }
    return { folder: "Downloads", savedPaths };
  }

  const chosenDir = await open({
    directory: true,
    multiple: false,
    title: "Select Folder to Save Split PDFs",
  });
  if (typeof chosenDir !== "string" || !chosenDir) {
    return { folder: null, savedPaths: [] };
  }

  const savedPaths: string[] = [];
  for (const file of files) {
    const savedPath = await invoke<string>("save_pdf_to_dir", {
      outputDir: chosenDir,
      filename: file.filename,
      bytes: Array.from(file.bytes),
    });
    savedPaths.push(savedPath);
  }

  return { folder: chosenDir, savedPaths };
}

/**
 * Lists connected Windows WIA scanners (flatbed / ADF).
 */
export async function listScanners(): Promise<ScannerDevice[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<ScannerDevice[]>("list_scanners");
}

/**
 * Acquires one or more page images from a connected Windows WIA scanner.
 */
export async function scanDocuments(options: ScanOptions): Promise<ScanResult> {
  if (!isTauriRuntime()) {
    throw new Error(
      "Physical Windows WIA scanning requires the desktop app on Windows. Use 'Import Image Files' below to test OCR PDF conversion here."
    );
  }
  return invoke<ScanResult>("scan_documents", { options });
}

/**
 * Runs native offline Windows 10/11 OCR (`Windows.Media.Ocr.OcrEngine`) on a base64 image.
 */
export async function runWindowsOcr(
  imageBase64: string
): Promise<WindowsOcrResult> {
  if (!isTauriRuntime()) {
    throw new Error("Native Windows OCR requires the Windows desktop app.");
  }
  return invoke<WindowsOcrResult>("windows_ocr_image", { imageBase64 });
}

/**
 * Formats any thrown value (including plain string rejections from Tauri IPC or workers)
 * into a readable error message.
 */
export function formatUnknownError(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  if (typeof err === "string" && err.trim().length > 0) {
    return err;
  }
  if (
    err &&
    typeof err === "object" &&
    "message" in err &&
    typeof (err as { message?: unknown }).message === "string"
  ) {
    const msg = (err as { message: string }).message.trim();
    if (msg.length > 0) return msg;
  }
  return fallback;
}


