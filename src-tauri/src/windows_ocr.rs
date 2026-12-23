use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrWordBox {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WindowsOcrResult {
    pub text: String,
    pub words: Vec<OcrWordBox>,
    pub image_width: u32,
    pub image_height: u32,
}

/// Decodes a standard base64 string (optionally prefixed with `data:...;base64,`) into raw bytes.
pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let payload = match input.find("base64,") {
        Some(idx) => &input[idx + 7..],
        None => input,
    };

    let mut out = Vec::with_capacity((payload.len() * 3) / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;

    for b in payload.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            b' ' | b'\n' | b'\r' | b'\t' => continue,
            _ => return Err("Invalid base64 character in OCR image payload.".to_string()),
        };

        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }

    Ok(out)
}

#[cfg(target_os = "windows")]
mod imp {
    use super::*;
    use windows::core::HSTRING;
    use windows::Globalization::Language;
    use windows::Graphics::Imaging::{BitmapDecoder, BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};

    fn create_ocr_engine() -> Result<OcrEngine, String> {
        if let Ok(engine) = OcrEngine::TryCreateFromUserProfileLanguages() {
            return Ok(engine);
        }
        if let Ok(lang) = Language::CreateLanguage(&HSTRING::from("en-US")) {
            if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&lang) {
                return Ok(engine);
            }
        }
        if let Ok(langs) = OcrEngine::AvailableRecognizerLanguages() {
            if let Ok(count) = langs.Size() {
                for i in 0..count {
                    if let Ok(lang) = langs.GetAt(i) {
                        if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&lang) {
                            return Ok(engine);
                        }
                    }
                }
            }
        }
        Err(
            "Windows OCR is unavailable because no Windows OCR language pack is installed."
                .to_string(),
        )
    }

    pub fn ocr_image_sync(image_base64: String) -> Result<WindowsOcrResult, String> {
        let bytes = decode_base64(&image_base64)?;
        if bytes.is_empty() {
            return Err("Empty image payload passed to Windows OCR.".to_string());
        }

        let stream = InMemoryRandomAccessStream::new()
            .map_err(|e| format!("Failed to create Windows memory stream: {e}"))?;
        let out_stream = stream
            .GetOutputStreamAt(0)
            .map_err(|e| format!("Failed to open Windows output stream: {e}"))?;
        let writer = DataWriter::CreateDataWriter(&out_stream)
            .map_err(|e| format!("Failed to create Windows DataWriter: {e}"))?;

        writer
            .WriteBytes(&bytes)
            .map_err(|e| format!("Failed to write image bytes for Windows OCR: {e}"))?;
        writer
            .StoreAsync()
            .map_err(|e| format!("Failed to store image bytes: {e}"))?
            .join()
            .map_err(|e| format!("Failed to await Windows OCR image store: {e}"))?;
        writer
            .FlushAsync()
            .map_err(|e| format!("Failed to flush image bytes: {e}"))?
            .join()
            .map_err(|e| format!("Failed to await Windows OCR image flush: {e}"))?;
        let _ = writer.DetachStream();

        stream
            .Seek(0)
            .map_err(|e| format!("Failed to rewind Windows image stream: {e}"))?;

        let decoder = BitmapDecoder::CreateAsync(&stream)
            .map_err(|e| format!("Failed to create Windows BitmapDecoder: {e}"))?
            .join()
            .map_err(|e| format!("Failed to decode image for Windows OCR: {e}"))?;

        let raw_bitmap = decoder
            .GetSoftwareBitmapAsync()
            .map_err(|e| format!("Failed to read SoftwareBitmap: {e}"))?
            .join()
            .map_err(|e| format!("Failed to decode SoftwareBitmap: {e}"))?;

        let pixel_format = raw_bitmap
            .BitmapPixelFormat()
            .map_err(|e| format!("Failed to inspect bitmap pixel format: {e}"))?;
        let bitmap = if pixel_format != BitmapPixelFormat::Bgra8 {
            SoftwareBitmap::Convert(&raw_bitmap, BitmapPixelFormat::Bgra8)
                .map_err(|e| format!("Failed to convert bitmap to BGRA8 for Windows OCR: {e}"))?
        } else {
            raw_bitmap
        };

        let image_width = bitmap
            .PixelWidth()
            .map_err(|e| format!("Failed to read bitmap width: {e}"))? as u32;
        let image_height = bitmap
            .PixelHeight()
            .map_err(|e| format!("Failed to read bitmap height: {e}"))? as u32;

        let max_dim = OcrEngine::MaxImageDimension().unwrap_or(4096);
        if image_width > max_dim || image_height > max_dim {
            return Err(format!(
                "Image dimensions ({image_width}x{image_height}) exceed Windows OCR limit ({max_dim}px)."
            ));
        }

        let engine = create_ocr_engine()?;
        let ocr_result = engine
            .RecognizeAsync(&bitmap)
            .map_err(|e| format!("Failed to start Windows OCR: {e}"))?
            .join()
            .map_err(|e| format!("Windows OCR recognition failed: {e}"))?;

        let lines = ocr_result
            .Lines()
            .map_err(|e| format!("Failed to read Windows OCR lines: {e}"))?;
        let line_count = lines
            .Size()
            .map_err(|e| format!("Failed to count Windows OCR lines: {e}"))?;

        let mut line_texts = Vec::with_capacity(line_count as usize);
        let mut word_boxes = Vec::new();

        for i in 0..line_count {
            let line = lines
                .GetAt(i)
                .map_err(|e| format!("Failed to read OCR line {i}: {e}"))?;
            if let Ok(line_text) = line.Text() {
                line_texts.push(line_text.to_string());
            }

            if let Ok(words) = line.Words() {
                if let Ok(word_count) = words.Size() {
                    for j in 0..word_count {
                        if let Ok(word) = words.GetAt(j) {
                            if let (Ok(wtext), Ok(rect)) = (word.Text(), word.BoundingRect()) {
                                let cleaned = wtext.to_string();
                                if !cleaned.trim().is_empty() {
                                    word_boxes.push(OcrWordBox {
                                        text: cleaned,
                                        x: rect.X as f64,
                                        y: rect.Y as f64,
                                        width: rect.Width as f64,
                                        height: rect.Height as f64,
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }

        Ok(WindowsOcrResult {
            text: line_texts.join("\n"),
            words: word_boxes,
            image_width,
            image_height,
        })
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use super::*;

    pub fn ocr_image_sync(_image_base64: String) -> Result<WindowsOcrResult, String> {
        Err("Native Windows OCR is only available on Windows.".to_string())
    }
}

pub fn ocr_image_sync(image_base64: String) -> Result<WindowsOcrResult, String> {
    imp::ocr_image_sync(image_base64)
}

#[cfg(test)]
mod tests {
    use super::decode_base64;

    #[test]
    fn decodes_base64_and_data_url() {
        assert_eq!(decode_base64("").unwrap(), b"");
        assert_eq!(decode_base64("Zm9vYmFy").unwrap(), b"foobar");
        assert_eq!(
            decode_base64("data:image/png;base64,iVBORw==").unwrap(),
            vec![0x89, 0x50, 0x4E, 0x47]
        );
    }
}
