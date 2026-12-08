//! Rasterizes one page at a time from PDF bytes already fetched by the app.

use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicU32, Ordering},
};

use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::Pdf;
use hayro::hayro_syntax::page::Page;
use hayro::vello_cpu::color::palette::css::WHITE;
use hayro::{PixmapSettings, RenderCache, RenderSettings};
use nsh_core::prelude::*;

const HEADER_PROBE_BYTES: usize = 1024;
const MAX_PDF_BYTES: u32 = 24 * 1024 * 1024;
const MAX_RASTER_EDGE: f32 = 3072.0;
const MAX_RASTER_PIXELS: f32 = 4_000_000.0;
const INVALID_PDF: &str = "Invalid PDF";
const READER_CLOSED: &str = "PDF reader closed";

#[derive(Debug, JsObject)]
pub struct PdfPageRaster {
    pub bytes: Vec<u8>,
    pub aspect_ratio: f64,
}

#[derive(Debug, JsObject)]
pub struct PdfPageSize {
    pub width: f64,
    pub height: f64,
}

/// A private, in-memory PDF document with a single lifetime per preview.
#[class]
#[derive(Default)]
pub struct PdfReader {
    document: Option<Arc<Pdf>>,
    closed: Arc<AtomicBool>,
    page_request: Arc<AtomicU32>,
}

impl std::fmt::Debug for PdfReader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PdfReader").finish_non_exhaustive()
    }
}

#[class]
impl PdfReader {
    /// Starts an empty preview session.
    pub fn new() -> Self {
        Self::default()
    }

    /// Maximum PDF bytes admitted by either the media request or the renderer.
    pub fn max_bytes() -> u32 {
        MAX_PDF_BYTES
    }

    /// Reads the page tree and returns the count. Page contents render on demand.
    pub async fn open(this: Instance<Self>, bytes: Vec<u8>) -> Result<u32, &'static str> {
        let closed = this.with(|reader| reader.closed.clone());
        let document = run_pdf_work(move || {
            ensure_open(&closed)?;
            parse_pdf(bytes).map(Arc::new)
        })
        .await?;
        this.with_mut(|reader| {
            ensure_open(&reader.closed)?;
            let count = u32::try_from(document.pages().len()).map_err(|_| INVALID_PDF)?;
            reader.document = Some(document);
            Ok(count)
        })
    }

    /// Marks which page render is current, allowing superseded work to stop at stage boundaries.
    pub fn select_page_request(&self, request_id: u32) {
        self.page_request.store(request_id, Ordering::Relaxed);
    }

    /// Returns the rotated dimensions of a one-based page without rasterizing it.
    pub fn page_size(&self, page_number: u32) -> Result<PdfPageSize, &'static str> {
        ensure_open(&self.closed)?;
        let document = self.document.as_ref().ok_or(READER_CLOSED)?;
        let (width, height) = pdf_page(document, page_number)?.render_dimensions();
        Ok(PdfPageSize {
            width: f64::from(width),
            height: f64::from(height),
        })
    }

    /// Renders the requested one-based page to a bounded PNG.
    pub async fn render_page(
        this: Instance<Self>,
        request_id: u32,
        page_number: u32,
        pixel_width: u32,
    ) -> Result<PdfPageRaster, &'static str> {
        let (document, closed, page_request) = this.with(|reader| {
            (
                reader.document.clone(),
                reader.closed.clone(),
                reader.page_request.clone(),
            )
        });
        let document = document.ok_or(READER_CLOSED)?;
        run_pdf_work(move || {
            let ensure_current = || {
                ensure_open(&closed)?;
                if page_request.load(Ordering::Relaxed) != request_id {
                    return Err("PDF page render superseded");
                }
                Ok(())
            };
            raster_page(&document, page_number, pixel_width, ensure_current)
        })
        .await
    }

    /// Drops the document and suppresses results from work that was underway.
    pub fn close(&mut self) {
        self.closed.store(true, Ordering::Relaxed);
        self.document = None;
    }
}

fn ensure_open(closed: &AtomicBool) -> Result<(), &'static str> {
    if closed.load(Ordering::Relaxed) {
        return Err(READER_CLOSED);
    }
    Ok(())
}

async fn run_pdf_work<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, &'static str> + Send + 'static,
) -> Result<T, &'static str> {
    #[cfg(not(target_arch = "wasm32"))]
    return blocking(work).await.map_err(|_| INVALID_PDF)?;
    #[cfg(target_arch = "wasm32")]
    work()
}

fn parse_pdf(bytes: Vec<u8>) -> Result<Pdf, &'static str> {
    if bytes.len() > MAX_PDF_BYTES as usize
        || !bytes[..bytes.len().min(HEADER_PROBE_BYTES)]
            .windows(5)
            .any(|window| window == b"%PDF-")
    {
        return Err(INVALID_PDF);
    }
    let doc = Pdf::new(bytes).map_err(|_| INVALID_PDF)?;
    if doc.pages().is_empty() {
        return Err(INVALID_PDF);
    }
    Ok(doc)
}

fn pdf_page(document: &Pdf, page_number: u32) -> Result<&Page<'_>, &'static str> {
    let index = page_number.checked_sub(1).ok_or(INVALID_PDF)? as usize;
    document.pages().get(index).ok_or(INVALID_PDF)
}

fn raster_page(
    document: &Pdf,
    page_number: u32,
    pixel_width: u32,
    ensure_current: impl Fn() -> Result<(), &'static str>,
) -> Result<PdfPageRaster, &'static str> {
    ensure_current()?;
    let page = pdf_page(document, page_number)?;
    let (width, height) = page.render_dimensions();
    let scale = raster_scale(width, height, pixel_width).ok_or(INVALID_PDF)?;
    let pixmap = hayro::render(
        page,
        &RenderCache::new(),
        &InterpreterSettings::default(),
        &RenderSettings::default(),
        &PixmapSettings {
            x_scale: scale,
            y_scale: scale,
            bg_color: WHITE,
        },
    );
    ensure_current()?;
    let bytes = pixmap.into_png().map_err(|_| INVALID_PDF)?;
    ensure_current()?;
    Ok(PdfPageRaster {
        bytes,
        aspect_ratio: f64::from(width) / f64::from(height),
    })
}

#[allow(clippy::cast_precision_loss)]
fn raster_scale(width: f32, height: f32, pixel_width: u32) -> Option<f32> {
    if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
        return None;
    }
    let scale = (pixel_width as f32 / width)
        .min(MAX_RASTER_EDGE / width.max(height))
        .min((MAX_RASTER_PIXELS / (width * height)).sqrt());
    (scale.is_finite() && width * scale >= 1.0 && height * scale >= 1.0).then_some(scale)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pdf_raster_limits_large_pages_before_allocation() {
        for (width, height) in [(1024.0, 1024.0), (800.0, 4000.0), (4000.0, 800.0)] {
            let scale = raster_scale(width, height, u32::MAX).unwrap_or_default();
            assert!(scale > 0.0);
            assert!(width.max(height) * scale <= MAX_RASTER_EDGE);
            assert!((width * scale).floor() * (height * scale).floor() <= MAX_RASTER_PIXELS);
        }
        assert!(raster_scale(f32::INFINITY, 100.0, 100).is_none());
        assert!(raster_scale(200.0, 0.0, 100).is_none());
    }
}
