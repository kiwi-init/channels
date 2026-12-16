//! Shrinking an image that is over the send limit (attach.ts / fit-image.ts): the largest
//! side is capped at 4096 px, then the image is scaled down until its WebP fits the limit.
//! The `image` crate only encodes lossless WebP, so the steps are pixel scaling, not quality.

use image::codecs::webp::WebPEncoder;
use image::{ExtendedColorType, GenericImageView, imageops::FilterType};

const MAX_SIDE: u32 = 4096;

/// The WebP bytes of `raw` scaled to fit `limit`, or None when it isn't an image that fits.
pub fn shrink_to_webp(raw: &[u8], limit: usize) -> Option<Vec<u8>> {
    let img = image::load_from_memory(raw).ok()?;
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return None;
    }
    let mut scale = (MAX_SIDE as f64 / w.max(h) as f64).min(1.0);
    for _ in 0..40 {
        let nw = ((w as f64 * scale).round() as u32).max(1);
        let nh = ((h as f64 * scale).round() as u32).max(1);
        let small = img.resize_exact(nw, nh, FilterType::Triangle).to_rgba8();
        let mut out = Vec::new();
        WebPEncoder::new_lossless(&mut out)
            .encode(small.as_raw(), nw, nh, ExtendedColorType::Rgba8)
            .ok()?;
        if out.len() <= limit {
            return Some(out);
        }
        if nw == 1 && nh == 1 {
            return None;
        }
        scale *= 0.8;
    }
    None
}
