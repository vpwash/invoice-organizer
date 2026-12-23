mod scanner;
mod windows_ocr;

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::Manager;
use tauri_plugin_sql::{Migration, MigrationKind};

const GITHUB_REPO: &str = "vpwash/invoice-organizer";

#[derive(Serialize)]
struct UpdateInfo {
    current_version: String,
    latest_version: String,
    update_available: bool,
    download_url: Option<String>,
    release_url: String,
    release_notes: String,
}

#[derive(Deserialize)]
struct GitHubRelease {
    tag_name: String,
    html_url: String,
    body: Option<String>,
    assets: Vec<GitHubAsset>,
}

#[derive(Deserialize)]
struct GitHubAsset {
    name: String,
    browser_download_url: String,
}

fn parse_semver(version: &str) -> (u64, u64, u64) {
    let cleaned = version.trim().trim_start_matches(['v', 'V']);
    let core = cleaned.split(['-', '+']).next().unwrap_or(cleaned);
    let mut parts = core.split('.').map(|s| s.parse::<u64>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

/// Checks GitHub Releases for a newer version of `vpwash/invoice-organizer`.
#[tauri::command]
async fn check_for_update() -> Result<UpdateInfo, String> {
    let current_version = env!("CARGO_PKG_VERSION").to_string();
    let url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases/latest");

    let client = reqwest::Client::builder()
        .user_agent(format!("invoice-organizer/{current_version}"))
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {e}"))?;

    let resp = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("Could not reach GitHub: {e}"))?;

    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(UpdateInfo {
            current_version: current_version.clone(),
            latest_version: current_version,
            update_available: false,
            download_url: None,
            release_url: format!("https://github.com/{GITHUB_REPO}/releases"),
            release_notes: String::new(),
        });
    }

    if !resp.status().is_success() {
        return Err(format!("GitHub API returned status {}", resp.status()));
    }

    let release: GitHubRelease = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse GitHub release metadata: {e}"))?;

    let latest_clean = release.tag_name.trim_start_matches(['v', 'V']).to_string();
    let update_available = parse_semver(&latest_clean) > parse_semver(&current_version);

    // Prefer an asset named invoice-organizer.exe, otherwise any .exe asset
    let download_url = release
        .assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case("invoice-organizer.exe"))
        .or_else(|| {
            release
                .assets
                .iter()
                .find(|a| a.name.to_lowercase().ends_with(".exe"))
        })
        .map(|a| a.browser_download_url.clone());

    Ok(UpdateInfo {
        current_version,
        latest_version: latest_clean,
        update_available: update_available && download_url.is_some(),
        download_url,
        release_url: release.html_url,
        release_notes: release.body.unwrap_or_default(),
    })
}

/// Downloads the new portable `.exe` from GitHub, swaps it with the running `.exe`,
/// and relaunches the application in place (keeping all local data portable).
#[tauri::command]
async fn install_portable_update(
    app: tauri::AppHandle,
    download_url: String,
) -> Result<(), String> {
    let current_exe = std::env::current_exe()
        .map_err(|e| format!("Failed to locate running executable: {e}"))?;
    let exe_dir = current_exe
        .parent()
        .ok_or_else(|| "Failed to resolve executable directory".to_string())?;
    let exe_name = current_exe
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Failed to resolve executable filename".to_string())?;

    let new_exe_path = exe_dir.join(format!("{exe_name}.new"));
    let old_exe_path = exe_dir.join(format!("{exe_name}.old"));

    let client = reqwest::Client::builder()
        .user_agent(format!("invoice-organizer/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {e}"))?;

    let resp = client
        .get(&download_url)
        .send()
        .await
        .map_err(|e| format!("Failed to download update: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("Download failed with status {}", resp.status()));
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed to read downloaded update: {e}"))?;

    // Verify PE header ("MZ") so we never overwrite the binary with an error page
    if bytes.len() < 1024 || &bytes[0..2] != b"MZ" {
        return Err("Downloaded file is not a valid Windows executable.".to_string());
    }

    fs::write(&new_exe_path, &bytes)
        .map_err(|e| format!("Failed to write update file '{}': {e}", new_exe_path.display()))?;

    if old_exe_path.exists() {
        let _ = fs::remove_file(&old_exe_path);
    }

    // Windows allows renaming a running .exe; swap old -> .old and .new -> current
    fs::rename(&current_exe, &old_exe_path)
        .map_err(|e| format!("Failed to stage current executable: {e}"))?;

    if let Err(e) = fs::rename(&new_exe_path, &current_exe) {
        // Roll back so the app stays intact
        let _ = fs::rename(&old_exe_path, &current_exe);
        return Err(format!("Failed to install updated executable: {e}"));
    }

    std::process::Command::new(&current_exe)
        .spawn()
        .map_err(|e| format!("Updated successfully, but failed to relaunch: {e}"))?;

    app.exit(0);
    Ok(())
}

/// Returns the default local directory where split invoice PDFs are stored.
/// In portable mode, prefers an `invoices` folder next to the executable if writable,
/// otherwise falls back to the user's Documents\Invoices directory.
#[tauri::command]
fn get_default_output_dir(app: tauri::AppHandle) -> Result<String, String> {
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let portable_dir = exe_dir.join("invoices");
            if fs::create_dir_all(&portable_dir).is_ok() {
                return Ok(portable_dir.to_string_lossy().to_string());
            }
        }
    }

    let doc_dir = app
        .path()
        .document_dir()
        .map_err(|e| format!("Failed to resolve Documents directory: {e}"))?;
    let fallback_dir = doc_dir.join("InvoiceOrganizer");
    fs::create_dir_all(&fallback_dir)
        .map_err(|e| format!("Failed to create output directory: {e}"))?;

    Ok(fallback_dir.to_string_lossy().to_string())
}

/// Ensures the target directory (and optional company subfolder) exists, prevents filename
/// collisions by appending a numeric suffix when needed, and writes the split PDF bytes to disk.
#[tauri::command]
fn save_invoice_pdf(
    output_dir: String,
    vendor_folder: Option<String>,
    filename: String,
    bytes: Vec<u8>,
) -> Result<String, String> {
    let base_dir = Path::new(&output_dir);
    let target_dir = match vendor_folder
        .as_deref()
        .map(sanitize_folder_name)
        .filter(|s| !s.is_empty())
    {
        Some(folder) => base_dir.join(folder),
        None => base_dir.to_path_buf(),
    };

    fs::create_dir_all(&target_dir)
        .map_err(|e| format!("Failed to create directory '{}': {e}", target_dir.display()))?;

    let safe_name = sanitize_filename(&filename);
    let target_path = resolve_unique_path(&target_dir, &safe_name);

    fs::write(&target_path, &bytes)
        .map_err(|e| format!("Failed to write PDF '{}': {e}", target_path.display()))?;

    Ok(target_path.to_string_lossy().to_string())
}

/// Moves an existing invoice PDF into a company subfolder under `output_dir` with a new filename.
/// Automatically creates the company subfolder if it does not exist.
#[tauri::command]
fn move_invoice_pdf(
    current_path: String,
    output_dir: String,
    vendor_folder: String,
    new_filename: String,
) -> Result<String, String> {
    let src = Path::new(&current_path);
    if !src.exists() {
        return Err(format!("Source PDF not found: '{}'", current_path));
    }

    let base_dir = Path::new(&output_dir);
    let safe_folder = sanitize_folder_name(&vendor_folder);
    let target_dir = if safe_folder.is_empty() {
        base_dir.to_path_buf()
    } else {
        base_dir.join(safe_folder)
    };

    fs::create_dir_all(&target_dir)
        .map_err(|e| format!("Failed to create company folder '{}': {e}", target_dir.display()))?;

    let safe_name = sanitize_filename(&new_filename);
    let desired_path = target_dir.join(&safe_name);
    if desired_path == src {
        return Ok(current_path);
    }

    let target_path = resolve_unique_path(&target_dir, &safe_name);

    if fs::rename(src, &target_path).is_err() {
        fs::copy(src, &target_path)
            .map_err(|e| format!("Failed to copy PDF to '{}': {e}", target_path.display()))?;
        fs::remove_file(src)
            .map_err(|e| format!("Failed to remove old PDF '{}': {e}", src.display()))?;
    }

    Ok(target_path.to_string_lossy().to_string())
}

/// Reads a local PDF file from disk and returns its raw bytes for preview rendering.
#[tauri::command]
fn read_invoice_pdf(file_path: String) -> Result<Vec<u8>, String> {
    fs::read(&file_path)
        .map_err(|e| format!("Failed to read PDF '{}': {e}", file_path))
}

/// Deletes an invoice PDF file from disk (succeeds if the file is already absent).
#[tauri::command]
fn delete_invoice_pdf(file_path: String) -> Result<(), String> {
    let path = Path::new(&file_path);
    if path.exists() {
        fs::remove_file(path)
            .map_err(|e| format!("Failed to delete PDF '{}': {e}", file_path))?;
    }
    Ok(())
}

/// Copies an existing invoice PDF to a user-chosen destination path (Save As).
#[tauri::command]
fn copy_invoice_pdf(source_path: String, dest_path: String) -> Result<String, String> {
    let src = Path::new(&source_path);
    if !src.exists() {
        return Err(format!("Source PDF not found: '{}'", source_path));
    }
    let dst = Path::new(&dest_path);
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create destination folder '{}': {e}", parent.display()))?;
    }
    fs::copy(src, dst)
        .map_err(|e| format!("Failed to save PDF copy to '{}': {e}", dest_path))?;
    Ok(dest_path)
}

/// Saves arbitrary PDF bytes directly into a user-chosen folder with a sanitized unique filename.
#[tauri::command]
fn save_pdf_to_dir(
    output_dir: String,
    filename: String,
    bytes: Vec<u8>,
) -> Result<String, String> {
    let target_dir = Path::new(&output_dir);
    fs::create_dir_all(target_dir)
        .map_err(|e| format!("Failed to create directory '{}': {e}", target_dir.display()))?;
    let safe_name = sanitize_filename(&filename);
    let target_path = resolve_unique_path(target_dir, &safe_name);
    fs::write(&target_path, &bytes)
        .map_err(|e| format!("Failed to write PDF '{}': {e}", target_path.display()))?;
    Ok(target_path.to_string_lossy().to_string())
}

/// Lists connected Windows WIA document scanners (flatbed and ADF).
#[tauri::command]
async fn list_scanners() -> Result<Vec<scanner::ScannerDevice>, String> {
    tauri::async_runtime::spawn_blocking(scanner::list_scanners_sync)
        .await
        .map_err(|e| format!("Scanner discovery task failed: {e}"))?
}

/// Acquires one or more page images from a Windows WIA scanner (flatbed or ADF feeder).
#[tauri::command]
async fn scan_documents(options: scanner::ScanOptions) -> Result<scanner::ScanResult, String> {
    tauri::async_runtime::spawn_blocking(move || scanner::scan_documents_sync(options))
        .await
        .map_err(|e| format!("Document scan task failed: {e}"))?
}

/// Runs native offline Windows 10/11 OCR (`Windows.Media.Ocr.OcrEngine`) on a base64 image
/// and returns full text plus per-word pixel bounding boxes.
#[tauri::command]
async fn windows_ocr_image(image_base64: String) -> Result<windows_ocr::WindowsOcrResult, String> {
    tauri::async_runtime::spawn_blocking(move || windows_ocr::ocr_image_sync(image_base64))
        .await
        .map_err(|e| format!("Windows OCR task failed: {e}"))?
}

fn resolve_vendors_json_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let portable_path = exe_dir.join("vendors.json");
            if portable_path.exists() {
                return Ok(portable_path);
            }
            // Test writability by checking if we can create/open in exe_dir
            let probe = exe_dir.join(".vendors_write_test");
            if fs::write(&probe, b"").is_ok() {
                let _ = fs::remove_file(&probe);
                return Ok(portable_path);
            }
        }
    }

    let app_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data directory: {e}"))?;
    fs::create_dir_all(&app_dir)
        .map_err(|e| format!("Failed to create app data directory: {e}"))?;
    Ok(app_dir.join("vendors.json"))
}

/// Returns the local path to the editable portable `vendors.json` file.
#[tauri::command]
fn get_vendors_json_path(app: tauri::AppHandle) -> Result<String, String> {
    let path = resolve_vendors_json_path(&app)?;
    Ok(path.to_string_lossy().to_string())
}

/// Reads the local `vendors.json` file if it exists on disk.
#[tauri::command]
fn read_vendors_json(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let path = resolve_vendors_json_path(&app)?;
    if !path.exists() {
        return Ok(None);
    }
    let content = fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read '{}': {e}", path.display()))?;
    Ok(Some(content))
}

/// Writes the updated vendors list to the local `vendors.json` file and returns its path.
#[tauri::command]
fn write_vendors_json(app: tauri::AppHandle, content: String) -> Result<String, String> {
    let path = resolve_vendors_json_path(&app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create directory '{}': {e}", parent.display()))?;
    }
    fs::write(&path, content)
        .map_err(|e| format!("Failed to write '{}': {e}", path.display()))?;
    Ok(path.to_string_lossy().to_string())
}

fn sanitize_folder_name(name: &str) -> String {
    let invalid_chars: &[char] = &['<', '>', ':', '"', '/', '\\', '|', '?', '*'];
    let cleaned: String = name
        .chars()
        .map(|c| if invalid_chars.contains(&c) || c.is_control() { '_' } else { c })
        .collect();
    cleaned.trim().trim_matches('.').to_string()
}

fn sanitize_filename(name: &str) -> String {
    let invalid_chars: &[char] = &['<', '>', ':', '"', '/', '\\', '|', '?', '*'];
    let cleaned: String = name
        .chars()
        .map(|c| if invalid_chars.contains(&c) || c.is_control() { '_' } else { c })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "invoice.pdf".to_string()
    } else if trimmed.to_lowercase().ends_with(".pdf") {
        trimmed.to_string()
    } else {
        format!("{trimmed}.pdf")
    }
}

fn resolve_unique_path(dir: &Path, filename: &str) -> PathBuf {
    let initial = dir.join(filename);
    if !initial.exists() {
        return initial;
    }

    let stem = Path::new(filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("invoice");
    let ext = Path::new(filename)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("pdf");

    for index in 2..=9999 {
        let candidate = dir.join(format!("{stem}_{index}.{ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }

    dir.join(format!("{stem}_copy.{ext}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let migrations = vec![
        Migration {
            version: 1,
            description: "create_invoices_table",
            sql: "
            CREATE TABLE IF NOT EXISTS invoices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                vendor TEXT NOT NULL,
                invoice_date TEXT NOT NULL,
                amount REAL NOT NULL DEFAULT 0.0,
                invoice_number TEXT,
                file_path TEXT NOT NULL UNIQUE,
                page_count INTEGER NOT NULL DEFAULT 1,
                ocr_used INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE INDEX IF NOT EXISTS idx_invoices_vendor ON invoices(vendor);
            CREATE INDEX IF NOT EXISTS idx_invoices_date ON invoices(invoice_date);
            CREATE INDEX IF NOT EXISTS idx_invoices_amount ON invoices(amount);
        ",
            kind: MigrationKind::Up,
        },
        Migration {
            version: 2,
            description: "create_companies_table",
            sql: "
            CREATE TABLE IF NOT EXISTS companies (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL UNIQUE,
                aliases TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
        ",
            kind: MigrationKind::Up,
        },
    ];

    tauri::Builder::default()
        .setup(|_| {
            // Clean up leftover `.exe.old` from a previous portable self-update
            if let Ok(current_exe) = std::env::current_exe() {
                if let (Some(dir), Some(name)) = (
                    current_exe.parent(),
                    current_exe.file_name().and_then(|n| n.to_str()),
                ) {
                    let old_exe = dir.join(format!("{name}.old"));
                    if old_exe.exists() {
                        let _ = fs::remove_file(old_exe);
                    }
                }
            }
            Ok(())
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(
            tauri_plugin_sql::Builder::default()
                .add_migrations("sqlite:invoices.db", migrations)
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            get_default_output_dir,
            save_invoice_pdf,
            move_invoice_pdf,
            read_invoice_pdf,
            delete_invoice_pdf,
            copy_invoice_pdf,
            save_pdf_to_dir,
            list_scanners,
            scan_documents,
            windows_ocr_image,
            get_vendors_json_path,
            read_vendors_json,
            write_vendors_json,
            check_for_update,
            install_portable_update
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
