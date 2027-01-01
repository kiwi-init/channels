pub const MAX_SIDE: u32 = 65_535;

const ORIENTATION: u32 = 0x0112;

struct Bytes<'a>(&'a [u8]);

impl Bytes<'_> {
    fn has(&self, at: usize, word: &[u8]) -> bool {
        self.0.get(at..).is_some_and(|rest| rest.starts_with(word))
    }

    fn number(&self, at: usize, length: usize, little: bool) -> Option<u32> {
        let bytes = self.0.get(at..at.checked_add(length)?)?;
        let add = |sum: u32, b: &u8| (sum << 8) | u32::from(*b);
        Some(if little {
            bytes.iter().rev().fold(0, add)
        } else {
            bytes.iter().fold(0, add)
        })
    }
}

fn is_turned(raw: &Bytes, start: usize, end: usize) -> Option<bool> {
    let little = raw.has(start, b"II");
    let list = start.checked_add(raw.number(start + 4, 4, little)? as usize)?;
    let count = raw.number(list, 2, little)? as usize;
    for i in 0..count {
        let entry = list + 2 + i * 12;
        if entry + 12 > end {
            return Some(false);
        }
        if raw.number(entry, 2, little)? == ORIENTATION {
            return Some((5..=8).contains(&raw.number(entry + 8, 2, little)?));
        }
    }
    Some(false)
}

fn jpeg(raw: &Bytes) -> Option<(u32, u32)> {
    let mut turned = false;
    let mut at = 2;
    while raw.has(at, b"\xff") {
        let marker = raw.number(at + 1, 1, false)?;
        if marker == 0xff {
            at += 1;
            continue;
        }
        if marker == 0xda {
            return None;
        }
        let length = raw.number(at + 2, 2, false)?;
        let end = at + 2 + length as usize;
        if length < 2 || end > raw.0.len() {
            return None;
        }
        if marker == 0xe1 && raw.has(at + 4, b"Exif\0\0") {
            turned = is_turned(raw, at + 10, end)?;
        }
        if matches!(marker, 0xc0..=0xcf) && !matches!(marker, 0xc4 | 0xc8 | 0xcc) {
            if length < 11 || length != 8 + 3 * raw.number(at + 9, 1, false)? {
                return None;
            }
            let (height, width) = (raw.number(at + 5, 2, false)?, raw.number(at + 7, 2, false)?);
            return Some(if turned {
                (height, width)
            } else {
                (width, height)
            });
        }
        at = end;
    }
    None
}

fn webp(raw: &Bytes) -> Option<(u32, u32)> {
    let length = raw.number(16, 4, true)?;
    if raw.has(12, b"VP8X") && length == 10 {
        return Some((raw.number(24, 3, true)? + 1, raw.number(27, 3, true)? + 1));
    }
    if raw.has(12, b"VP8L") && length >= 5 && raw.has(20, b"\x2f") {
        let bits = raw.number(21, 4, true)?;
        return (bits >> 29 == 0).then_some(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1));
    }
    if raw.has(12, b"VP8 ") && length >= 10 && raw.has(23, b"\x9d\x01\x2a") {
        return Some((
            raw.number(26, 2, true)? & 0x3fff,
            raw.number(28, 2, true)? & 0x3fff,
        ));
    }
    None
}

fn read(raw: &Bytes) -> Option<(u32, u32)> {
    if raw.has(0, b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR") {
        raw.0.get(..33)?;
        return Some((raw.number(16, 4, false)?, raw.number(20, 4, false)?));
    }
    if raw.has(0, b"GIF87a") || raw.has(0, b"GIF89a") {
        raw.0.get(..13)?;
        return Some((raw.number(6, 2, true)?, raw.number(8, 2, true)?));
    }
    if raw.has(0, b"RIFF") && raw.has(8, b"WEBP") {
        return webp(raw);
    }
    if raw.has(0, b"\xff\xd8") {
        return jpeg(raw);
    }
    None
}

pub fn picture_size(raw: &[u8]) -> Option<(u32, u32)> {
    let ok = |side: u32| (1..=MAX_SIDE).contains(&side);
    read(&Bytes(raw)).filter(|&(width, height)| ok(width) && ok(height))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, ImageFormat};
    use serde_json::Value;

    #[test]
    fn both_readers_say_the_same_of_the_same_files() {
        let files: Vec<Value> =
            serde_json::from_str(include_str!("../../vectors/picture_sizes.json")).unwrap();
        for file in &files {
            let raw = kiwi_proto::b64::from_base64(file["data"].as_str().unwrap()).unwrap();
            let want = file["size"].as_array().map(|size| {
                let side = |i: usize| size[i].as_u64().unwrap() as u32;
                (side(0), side(1))
            });
            assert_eq!(picture_size(&raw), want, "{}", file["name"]);
        }
        assert!(files.len() > 30);
    }

    #[test]
    fn a_whole_picture_says_its_size() {
        for format in [ImageFormat::Png, ImageFormat::Jpeg, ImageFormat::WebP] {
            let mut out = std::io::Cursor::new(Vec::new());
            DynamicImage::new_rgb8(30, 20)
                .write_to(&mut out, format)
                .unwrap();
            assert_eq!(
                picture_size(&out.into_inner()),
                Some((30, 20)),
                "{format:?}"
            );
        }
    }
}
