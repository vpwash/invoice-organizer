use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScannerDevice {
    pub id: String,
    pub name: String,
    pub manufacturer: String,
    pub has_feeder: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanOptions {
    pub device_id: Option<String>,
    pub use_native_dialog: bool,
    /// "auto" | "flatbed" | "feeder"
    pub source: String,
    /// "color" | "grayscale" | "bw"
    pub color_mode: String,
    /// e.g. 150, 200, 300, 600
    pub dpi: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScannedPage {
    pub data_base64: String,
    pub mime_type: String,
    pub width: u32,
    pub height: u32,
    pub dpi: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanResult {
    pub pages: Vec<ScannedPage>,
    pub cancelled: bool,
    pub device_name: Option<String>,
}

/// Standard RFC 4648 base64 encoder with no external crate dependencies.
pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);

    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;

        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }

    out
}

#[cfg(target_os = "windows")]
mod imp {
    use super::*;
    use std::fs;
    use std::os::windows::process::CommandExt;
    use std::path::PathBuf;
    use std::process::Command;
    use std::time::{SystemTime, UNIX_EPOCH};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    #[derive(Deserialize)]
    struct RawDevice {
        id: String,
        name: String,
        manufacturer: Option<String>,
        has_feeder: Option<bool>,
    }

    #[derive(Deserialize)]
    struct RawScanPage {
        file: String,
        mime: String,
        width: Option<u32>,
        height: Option<u32>,
    }

    #[derive(Deserialize)]
    struct RawScanManifest {
        cancelled: Option<bool>,
        device_name: Option<String>,
        pages: Option<Vec<RawScanPage>>,
    }

    const LIST_SCANNERS_PS: &str = r#"
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Get-PropVal($props, $key, $defaultVal) {
    try {
        $p = $props.Item($key)
        if ($null -ne $p -and $null -ne $p.Value) { return $p.Value }
    } catch {}
    return $defaultVal
}

$devices = @()
try {
    $dm = New-Object -ComObject WIA.DeviceManager
    foreach ($info in $dm.DeviceInfos) {
        if ($info.Type -ne 1) { continue }
        $id = [string]$info.DeviceID
        $name = [string](Get-PropVal $info.Properties 'Name' 'WIA Scanner')
        $manufacturer = [string](Get-PropVal $info.Properties 'Manufacturer' '')
        $hasFeeder = $false
        try {
            $dev = $info.Connect()
            $caps = Get-PropVal $dev.Properties '3086' $null
            if ($null -ne $caps -and (([int]$caps -band 1) -ne 0)) {
                $hasFeeder = $true
            }
            if (-not $hasFeeder) {
                foreach ($it in $dev.Items) {
                    $cat = [string](Get-PropVal $it.Properties '4125' '')
                    $itName = [string](Get-PropVal $it.Properties '4098' '')
                    if ($cat -ieq '{FE131934-F84C-42AD-8DA4-6129CDDD7288}' -or $itName -match 'Feeder|ADF|Document') {
                        $hasFeeder = $true
                        break
                    }
                }
            }
        } catch {}

        $devices += [PSCustomObject]@{
            id = $id
            name = $name
            manufacturer = $manufacturer
            has_feeder = $hasFeeder
        }
    }
} catch {
    Write-Error $_.Exception.Message
    exit 1
}

if ($devices.Count -eq 0) {
    Write-Output '[]'
} else {
    ConvertTo-Json -InputObject @($devices) -Compress -Depth 4
}
"#;

    const SCAN_DOCUMENTS_PS: &str = r#"
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$WIA_FORMAT_PNG = '{B96B3CAF-0728-11D3-9D7B-0000F81EF32E}'
$WIA_FORMAT_JPG = '{B96B3CAE-0728-11D3-9D7B-0000F81EF32E}'
$CAT_FLATBED = '{FB607B1F-43F3-488B-855B-FB703EC342A6}'
$CAT_FEEDER  = '{FE131934-F84C-42AD-8DA4-6129CDDD7288}'

$targetDeviceId = $env:INV_SCAN_DEVICE_ID
$useDialog      = ($env:INV_SCAN_USE_DIALOG -eq '1')
$sourceMode     = $env:INV_SCAN_SOURCE
$colorMode      = $env:INV_SCAN_COLOR
$dpi            = [int]$env:INV_SCAN_DPI
$outDir         = $env:INV_SCAN_OUT_DIR

if ($dpi -lt 75) { $dpi = 200 }
if ($dpi -gt 1200) { $dpi = 600 }

$intent = 1
$dataType = 3
switch ($colorMode) {
    'grayscale' { $intent = 2; $dataType = 2 }
    'bw'        { $intent = 4; $dataType = 0 }
    default     { $intent = 1; $dataType = 3 }
}

function Get-PropVal($props, $key, $defaultVal) {
    try {
        $p = $props.Item($key)
        if ($null -ne $p -and $null -ne $p.Value) { return $p.Value }
    } catch {}
    return $defaultVal
}

function Try-SetProp($props, $key, $val) {
    try {
        $p = $props.Item($key)
        if ($null -ne $p -and -not $p.IsReadOnly) {
            $p.Value = $val
            return $true
        }
    } catch {}
    return $false
}

function Try-SetClampedRes($props, $key, $desired) {
    try {
        $p = $props.Item($key)
        if ($null -eq $p -or $p.IsReadOnly) { return }
        $chosen = $desired
        if ($p.SubType -eq 1) {
            if ($chosen -lt $p.SubTypeMin) { $chosen = $p.SubTypeMin }
            if ($chosen -gt $p.SubTypeMax) { $chosen = $p.SubTypeMax }
        } elseif ($p.SubType -eq 2) {
            $best = $null
            $bestDiff = [int]::MaxValue
            foreach ($v in $p.SubTypeValues) {
                $diff = [Math]::Abs([int]$v - $desired)
                if ($diff -lt $bestDiff) {
                    $bestDiff = $diff
                    $best = [int]$v
                }
            }
            if ($null -ne $best) { $chosen = $best }
        }
        $p.Value = $chosen
    } catch {}
}

function Set-ExtentProp($props, $key, $desiredPx) {
    try {
        $p = $props.Item($key)
        if ($null -eq $p -or $p.IsReadOnly) { return }
        $chosen = [int]$desiredPx
        if ($p.SubType -eq 1) {
            if ($chosen -lt $p.SubTypeMin) { $chosen = [int]$p.SubTypeMin }
            if ($chosen -gt $p.SubTypeMax) { $chosen = [int]$p.SubTypeMax }
        }
        try {
            $p.Value = $chosen
        } catch {
            if ($p.SubType -eq 1) {
                $p.Value = [int]$p.SubTypeMax
            }
        }
    } catch {}
}

function Set-LetterExtent($deviceProps, $itemProps, $fallbackDpi) {
    # Request US Letter (8.5" x 11") page size (WIA_PAGE_LETTER = 0) if supported
    Try-SetProp $itemProps '3097' 0 | Out-Null
    Try-SetProp $deviceProps '3097' 0 | Out-Null

    # Read actual applied DPI after resolution clamping
    $xRes = [int](Get-PropVal $itemProps '6147' $fallbackDpi)
    $yRes = [int](Get-PropVal $itemProps '6148' $fallbackDpi)
    if ($xRes -lt 50) { $xRes = $fallbackDpi }
    if ($yRes -lt 50) { $yRes = $fallbackDpi }

    $letterW = [int][Math]::Round(8.5 * $xRes)
    $letterH = [int][Math]::Round(11.0 * $yRes)

    # Reset origin to top-left (0, 0) before setting extents
    Try-SetProp $itemProps '6149' 0 | Out-Null
    Try-SetProp $itemProps '6150' 0 | Out-Null
    Set-ExtentProp $itemProps '6151' $letterW
    Set-ExtentProp $itemProps '6152' $letterH
}

function Save-WiaImage($img, $dir, $index) {
    $fmt = [string]$img.FormatID
    $finalImg = $img
    $ext = 'png'
    $mime = 'image/png'

    if ($fmt -ieq $WIA_FORMAT_JPG) {
        $ext = 'jpg'
        $mime = 'image/jpeg'
    } elseif ($fmt -ine $WIA_FORMAT_PNG) {
        try {
            $ip = New-Object -ComObject WIA.ImageProcess
            $ip.Filters.Add($ip.FilterInfos.Item('Convert').FilterID)
            $ip.Filters.Item(1).Properties.Item('FormatID').Value = $WIA_FORMAT_PNG
            $finalImg = $ip.Apply($img)
            $ext = 'png'
            $mime = 'image/png'
        } catch {
            # Fallback to JPEG conversion if PNG filter fails
            try {
                $ip = New-Object -ComObject WIA.ImageProcess
                $ip.Filters.Add($ip.FilterInfos.Item('Convert').FilterID)
                $ip.Filters.Item(1).Properties.Item('FormatID').Value = $WIA_FORMAT_JPG
                $ip.Filters.Item(1).Properties.Item('Quality').Value = 92
                $finalImg = $ip.Apply($img)
                $ext = 'jpg'
                $mime = 'image/jpeg'
            } catch {
                $ext = [string]$img.FileExtension
                if ([string]::IsNullOrWhiteSpace($ext)) { $ext = 'bmp' }
                $mime = "image/$ext"
            }
        }
    }

    $fileName = "page_{0:D4}.{1}" -f $index, $ext
    $filePath = Join-Path $dir $fileName
    if (Test-Path $filePath) { Remove-Item -Force $filePath }
    $finalImg.SaveFile($filePath)

    return [PSCustomObject]@{
        file = $fileName
        mime = $mime
        width = [int]$finalImg.Width
        height = [int]$finalImg.Height
    }
}

$pages = @()
$deviceName = $null

if ($useDialog) {
    $dialog = New-Object -ComObject WIA.CommonDialog
    # 1 = ScannerDeviceType; AlwaysSelectDevice = $true if no device specified; UseCommonUI = $true; CancelError = $false
    $alwaysSelect = [string]::IsNullOrWhiteSpace($targetDeviceId)
    $img = $dialog.ShowAcquireImage(1, $intent, 0, $WIA_FORMAT_PNG, $alwaysSelect, $true, $false)
    if ($null -eq $img) {
        $result = [PSCustomObject]@{ cancelled = $true; device_name = $null; pages = @() }
        ConvertTo-Json -InputObject $result -Compress -Depth 4
        exit 0
    }
    $pages += Save-WiaImage $img $outDir 1
    $result = [PSCustomObject]@{ cancelled = $false; device_name = 'Windows Scan Dialog'; pages = @($pages) }
    ConvertTo-Json -InputObject $result -Compress -Depth 4
    exit 0
}

$dm = New-Object -ComObject WIA.DeviceManager
$selectedInfo = $null
foreach ($info in $dm.DeviceInfos) {
    if ($info.Type -ne 1) { continue }
    if ([string]::IsNullOrWhiteSpace($targetDeviceId) -or ([string]$info.DeviceID -eq $targetDeviceId)) {
        $selectedInfo = $info
        break
    }
}

if ($null -eq $selectedInfo) {
    Write-Error 'No WIA scanner found. Make sure your scanner is connected, powered on, and has Windows WIA drivers installed.'
    exit 1
}

$deviceName = [string](Get-PropVal $selectedInfo.Properties 'Name' 'WIA Scanner')
$device = $selectedInfo.Connect()

$useFeeder = $false
if ($sourceMode -eq 'feeder') {
    $useFeeder = $true
} elseif ($sourceMode -eq 'flatbed') {
    $useFeeder = $false
} else {
    # Auto: prefer feeder if paper is loaded (FEED_READY bit = 1)
    $status = Get-PropVal $device.Properties '3087' $null
    if ($null -ne $status -and (([int]$status -band 1) -ne 0)) {
        $useFeeder = $true
    }
}

# Pick matching child scan item (handles both WIA 1.0 single-item and WIA 2.0 Flatbed/Feeder items)
$scanItem = $null
$flatbedItem = $null
$feederItem = $null
foreach ($it in $device.Items) {
    if ($null -eq $scanItem) { $scanItem = $it }
    $cat = [string](Get-PropVal $it.Properties '4125' '')
    $itName = [string](Get-PropVal $it.Properties '4098' '')
    if ($cat -ieq $CAT_FEEDER -or $itName -match 'Feeder|ADF') {
        $feederItem = $it
    } elseif ($cat -ieq $CAT_FLATBED -or $itName -match 'Flatbed') {
        $flatbedItem = $it
    }
}

if ($useFeeder -and $null -ne $feederItem) {
    $scanItem = $feederItem
} elseif ((-not $useFeeder) -and $null -ne $flatbedItem) {
    $scanItem = $flatbedItem
}

if ($null -eq $scanItem) {
    Write-Error "Scanner '$deviceName' does not expose a scan source item."
    exit 1
}

if ($useFeeder) {
    Try-SetProp $device.Properties '3088' 1 | Out-Null
    Try-SetProp $device.Properties '3096' 1 | Out-Null
} else {
    Try-SetProp $device.Properties '3088' 2 | Out-Null
    Try-SetProp $device.Properties '3096' 1 | Out-Null
}

# Configure color mode and DPI, then set scan area to exact US Letter (8.5" x 11")
if (-not (Try-SetProp $scanItem.Properties '6146' $intent)) {
    Try-SetProp $scanItem.Properties '4104' $dataType | Out-Null
}
Try-SetClampedRes $scanItem.Properties '6147' $dpi
Try-SetClampedRes $scanItem.Properties '6148' $dpi
Set-LetterExtent $device.Properties $scanItem.Properties $dpi

$maxPages = if ($useFeeder) { 200 } else { 1 }
for ($pageIdx = 1; $pageIdx -le $maxPages; $pageIdx++) {
    $img = $null
    try {
        try {
            $img = $scanItem.Transfer($WIA_FORMAT_PNG)
        } catch {
            # Some WIA drivers reject explicit PNG transfer and require default transfer
            $hresult = $_.Exception.HResult
            if ($hresult -eq -2145320957 -or $hresult -eq -2145320954 -or $hresult -eq -2145320955) {
                throw
            }
            $img = $scanItem.Transfer()
        }
    } catch {
        $hr = $_.Exception.HResult
        $msg = $_.Exception.Message
        # WIA_ERROR_PAPER_EMPTY (0x80210003 = -2145320957), WIA_ERROR_NO_MORE_ITEMS (0x80210006 = -2145320954)
        $isEmpty = ($hr -eq -2145320957) -or ($hr -eq -2145320954) -or ($msg -match 'paper empty|no more|empty|0x80210003|0x80210006')
        if ($useFeeder -and $isEmpty -and $pages.Count -gt 0) {
            break
        }
        if ($useFeeder -and $isEmpty -and $pages.Count -eq 0) {
            Write-Error 'The document feeder is empty. Load pages into the feeder or switch to Flatbed.'
            exit 1
        }
        Write-Error "Scan failed on '$deviceName': $msg"
        exit 1
    }

    if ($null -eq $img) { break }
    $pages += Save-WiaImage $img $outDir $pageIdx

    if (-not $useFeeder) { break }

    # Check if feeder still has pages before next iteration (some drivers hang otherwise)
    $statusAfter = Get-PropVal $device.Properties '3087' $null
    if ($null -ne $statusAfter -and (([int]$statusAfter -band 1) -eq 0)) {
        break
    }
}

$result = [PSCustomObject]@{
    cancelled = $false
    device_name = $deviceName
    pages = @($pages)
}
ConvertTo-Json -InputObject $result -Compress -Depth 4
"#;

    fn run_powershell(script: &str, envs: &[(&str, String)]) -> Result<String, String> {
        let mut cmd = Command::new("powershell.exe");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ]);
        for (k, v) in envs {
            cmd.env(k, v);
        }
        cmd.creation_flags(CREATE_NO_WINDOW);

        let output = cmd
            .output()
            .map_err(|e| format!("Failed to invoke Windows PowerShell for WIA scanning: {e}"))?;

        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();

        if !output.status.success() {
            let reason = if !stderr.is_empty() {
                stderr
            } else if !stdout.is_empty() {
                stdout
            } else {
                format!("PowerShell exited with status {}", output.status)
            };
            return Err(clean_ps_error(&reason));
        }

        Ok(stdout)
    }

    fn clean_ps_error(raw: &str) -> String {
        let first_line = raw
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty() && !l.starts_with("At line:") && !l.starts_with('+'))
            .unwrap_or(raw.trim());
        first_line
            .trim_start_matches("Write-Error :")
            .trim_start_matches("Write-Error:")
            .trim()
            .to_string()
    }

    fn make_temp_scan_dir() -> Result<PathBuf, String> {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "invoice-organizer-scan-{}-{}",
            std::process::id(),
            ts
        ));
        fs::create_dir_all(&dir)
            .map_err(|e| format!("Failed to create temporary scan folder: {e}"))?;
        Ok(dir)
    }

    pub fn list_scanners_sync() -> Result<Vec<ScannerDevice>, String> {
        let stdout = run_powershell(LIST_SCANNERS_PS, &[])?;
        if stdout.is_empty() {
            return Ok(Vec::new());
        }

        let raw: Vec<RawDevice> = serde_json::from_str(&stdout).map_err(|e| {
            format!("Failed to parse WIA scanner list ({e}): {stdout}")
        })?;

        Ok(raw
            .into_iter()
            .map(|d| ScannerDevice {
                id: d.id,
                name: d.name,
                manufacturer: d.manufacturer.unwrap_or_default(),
                has_feeder: d.has_feeder.unwrap_or(false),
            })
            .collect())
    }

    pub fn scan_documents_sync(options: ScanOptions) -> Result<ScanResult, String> {
        let temp_dir = make_temp_scan_dir()?;
        let envs = vec![
            (
                "INV_SCAN_DEVICE_ID",
                options.device_id.unwrap_or_default(),
            ),
            (
                "INV_SCAN_USE_DIALOG",
                if options.use_native_dialog {
                    "1".to_string()
                } else {
                    "0".to_string()
                },
            ),
            ("INV_SCAN_SOURCE", options.source.to_lowercase()),
            ("INV_SCAN_COLOR", options.color_mode.to_lowercase()),
            ("INV_SCAN_DPI", options.dpi.to_string()),
            (
                "INV_SCAN_OUT_DIR",
                temp_dir.to_string_lossy().to_string(),
            ),
        ];

        let run_result = run_powershell(SCAN_DOCUMENTS_PS, &envs);
        let output = match run_result {
            Ok(out) => out,
            Err(err) => {
                let _ = fs::remove_dir_all(&temp_dir);
                return Err(err);
            }
        };

        let manifest: RawScanManifest = match serde_json::from_str(&output) {
            Ok(m) => m,
            Err(e) => {
                let _ = fs::remove_dir_all(&temp_dir);
                return Err(format!("Failed to parse scan output ({e}): {output}"));
            }
        };

        let mut pages = Vec::new();
        for raw_page in manifest.pages.unwrap_or_default() {
            let file_path = temp_dir.join(&raw_page.file);
            match fs::read(&file_path) {
                Ok(bytes) => {
                    pages.push(ScannedPage {
                        data_base64: encode_base64(&bytes),
                        mime_type: raw_page.mime,
                        width: raw_page.width.unwrap_or(0),
                        height: raw_page.height.unwrap_or(0),
                        dpi: options.dpi,
                    });
                }
                Err(e) => {
                    let _ = fs::remove_dir_all(&temp_dir);
                    return Err(format!(
                        "Failed to read scanned image '{}': {e}",
                        file_path.display()
                    ));
                }
            }
        }

        let _ = fs::remove_dir_all(&temp_dir);

        Ok(ScanResult {
            pages,
            cancelled: manifest.cancelled.unwrap_or(false),
            device_name: manifest.device_name,
        })
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use super::*;

    pub fn list_scanners_sync() -> Result<Vec<ScannerDevice>, String> {
        Ok(Vec::new())
    }

    pub fn scan_documents_sync(_options: ScanOptions) -> Result<ScanResult, String> {
        Err(
            "Direct hardware scanning via Windows Image Acquisition (WIA) is only available on Windows. Use 'Import Image Files' below to convert scanned images to a searchable OCR PDF."
                .to_string(),
        )
    }
}

pub fn list_scanners_sync() -> Result<Vec<ScannerDevice>, String> {
    imp::list_scanners_sync()
}

pub fn scan_documents_sync(options: ScanOptions) -> Result<ScanResult, String> {
    imp::scan_documents_sync(options)
}

#[cfg(test)]
mod tests {
    use super::encode_base64;

    #[test]
    fn encodes_base64_correctly() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
        assert_eq!(encode_base64(&[0x89, 0x50, 0x4E, 0x47]), "iVBORw==");
    }
}
