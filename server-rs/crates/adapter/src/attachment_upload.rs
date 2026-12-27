#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum DisplayNameDecodeError {
    InvalidEscape,
    InvalidUtf8,
}

pub(crate) fn decode_display_name(raw: &str) -> Result<String, DisplayNameDecodeError> {
    let bytes = raw.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => {
                decoded.push(b' ');
                index += 1;
            }
            b'%' => {
                if index + 2 >= bytes.len() {
                    return Err(DisplayNameDecodeError::InvalidEscape);
                }
                let high =
                    hex_value(bytes[index + 1]).ok_or(DisplayNameDecodeError::InvalidEscape)?;
                let low =
                    hex_value(bytes[index + 2]).ok_or(DisplayNameDecodeError::InvalidEscape)?;
                decoded.push(high << 4 | low);
                index += 3;
            }
            byte => {
                decoded.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8(decoded).map_err(|_| DisplayNameDecodeError::InvalidUtf8)
}

fn hex_value(value: u8) -> Option<u8> {
    match value {
        b'0'..=b'9' => Some(value - b'0'),
        b'a'..=b'f' => Some(value - b'a' + 10),
        b'A'..=b'F' => Some(value - b'A' + 10),
        _ => None,
    }
}

pub(crate) fn upload_mime(bytes: &[u8], name: &str) -> String {
    let detected = sniff_mime(bytes);
    let Some(extension) = upload_extension(name) else {
        return detected.to_owned();
    };
    let Some(by_extension) = extension_mime(extension) else {
        return detected.to_owned();
    };
    if !detected.starts_with("text/")
        && !detected.starts_with("image/")
        && (!detected.starts_with("application/") || detected == "application/octet-stream")
    {
        by_extension.to_owned()
    } else {
        detected.to_owned()
    }
}

fn upload_extension(name: &str) -> Option<&str> {
    let index = name.rfind('.')?;
    if index == 0 || index + 1 == name.len() || name.len() - index > 12 {
        return None;
    }
    Some(&name[index..])
}

fn extension_mime(extension: &str) -> Option<&'static str> {
    let extension = extension.strip_prefix('.')?.to_ascii_lowercase();
    // Built-in lowercase file-extension to MIME type mapping.
    Some(match extension.as_str() {
        "ai" | "eps" | "ps" => "application/postscript",
        "apk" => "application/vnd.android.package-archive",
        "apng" => "image/apng",
        "avif" => "image/avif",
        "bin" | "com" | "exe" => "application/octet-stream",
        "bmp" => "image/bmp",
        "css" => "text/css",
        "csv" => "text/csv",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "ehtml" | "htm" | "html" | "shtml" => "text/html",
        "eml" => "message/rfc822",
        "flac" => "audio/flac",
        "gif" => "image/gif",
        "gz" => "application/gzip",
        "ico" => "image/vnd.microsoft.icon",
        "ics" => "text/calendar",
        "jfif" | "jpeg" | "jpg" | "pjp" | "pjpeg" => "image/jpeg",
        "js" | "mjs" => "text/javascript",
        "json" => "application/json",
        "m4a" => "audio/mp4",
        "mp3" => "audio/mpeg",
        "mp4" => "video/mp4",
        "oga" | "ogg" | "opus" => "audio/ogg",
        "ogv" => "video/ogg",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "rdf" => "application/rdf+xml",
        "rtf" => "application/rtf",
        "svg" => "image/svg+xml",
        "text" | "txt" => "text/plain",
        "tif" | "tiff" => "image/tiff",
        "vtt" => "text/vtt",
        "wasm" => "application/wasm",
        "wav" => "audio/wav",
        "weba" => "audio/webm",
        "webm" => "video/webm",
        "webp" => "image/webp",
        "xbl" | "xml" | "xsl" => "text/xml",
        "xbm" => "image/x-xbitmap",
        "xht" | "xhtml" => "application/xhtml+xml",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "zip" => "application/zip",
        _ => return None,
    })
}

/// Sniffs a MIME type from content bytes using signature rules over the first
/// 512 bytes and text heuristics.
pub(crate) fn sniff_mime(bytes: &[u8]) -> &'static str {
    let data = &bytes[..bytes.len().min(512)];
    let first_non_ws = data
        .iter()
        .position(|byte| !matches!(byte, b'\t' | b'\n' | 0x0c | b'\r' | b' '))
        .unwrap_or(data.len());
    let trimmed = &data[first_non_ws..];
    for signature in [
        b"<!DOCTYPE HTML".as_slice(),
        b"<HTML".as_slice(),
        b"<HEAD".as_slice(),
        b"<SCRIPT".as_slice(),
        b"<IFRAME".as_slice(),
        b"<H1".as_slice(),
        b"<DIV".as_slice(),
        b"<FONT".as_slice(),
        b"<TABLE".as_slice(),
        b"<A".as_slice(),
        b"<STYLE".as_slice(),
        b"<TITLE".as_slice(),
        b"<B".as_slice(),
        b"<BODY".as_slice(),
        b"<BR".as_slice(),
        b"<P".as_slice(),
        b"<!--".as_slice(),
    ] {
        if trimmed.len() > signature.len()
            && trimmed[..signature.len()].eq_ignore_ascii_case(signature)
            && matches!(trimmed[signature.len()], b' ' | b'>')
        {
            return "text/html; charset=utf-8";
        }
    }
    if trimmed.starts_with(b"<?xml") {
        return "text/xml; charset=utf-8";
    }
    for (signature, mime) in [
        (b"%PDF-".as_slice(), "application/pdf"),
        (b"%!PS-Adobe-".as_slice(), "application/postscript"),
        (b"GIF87a".as_slice(), "image/gif"),
        (b"GIF89a".as_slice(), "image/gif"),
        (b"\x89PNG\r\n\x1a\n".as_slice(), "image/png"),
        (b"\xff\xd8\xff".as_slice(), "image/jpeg"),
        (b"\x1a\x45\xdf\xa3".as_slice(), "video/webm"),
        (b"\x1f\x8b\x08".as_slice(), "application/x-gzip"),
        (b"PK\x03\x04".as_slice(), "application/zip"),
        (
            b"Rar!\x1a\x07\x00".as_slice(),
            "application/x-rar-compressed",
        ),
        (
            b"Rar!\x1a\x07\x01\x00".as_slice(),
            "application/x-rar-compressed",
        ),
        (b"\x00asm".as_slice(), "application/wasm"),
    ] {
        if data.starts_with(signature) {
            return mime;
        }
    }
    if data.len() >= 4 && data.starts_with(b"\xfe\xff") {
        return "text/plain; charset=utf-16be";
    }
    if data.len() >= 4 && data.starts_with(b"\xff\xfe") {
        return "text/plain; charset=utf-16le";
    }
    if data.len() >= 4 && data.starts_with(b"\xef\xbb\xbf") {
        return "text/plain; charset=utf-8";
    }
    if data.starts_with(b"\x00\x00\x01\x00") || data.starts_with(b"\x00\x00\x02\x00") {
        return "image/x-icon";
    }
    if data.starts_with(b"BM") {
        return "image/bmp";
    }
    if data.len() >= 14 && data.starts_with(b"RIFF") && &data[8..14] == b"WEBPVP" {
        return "image/webp";
    }
    if data.len() >= 12 && data.starts_with(b"FORM") && &data[8..12] == b"AIFF" {
        return "audio/aiff";
    }
    if data.starts_with(b"ID3") {
        return "audio/mpeg";
    }
    if data.starts_with(b"OggS\x00") {
        return "application/ogg";
    }
    if data.starts_with(b"MThd\x00\x00\x00\x06") {
        return "audio/midi";
    }
    if data.len() >= 12 && data.starts_with(b"RIFF") && &data[8..12] == b"AVI " {
        return "video/avi";
    }
    if data.len() >= 12 && data.starts_with(b"RIFF") && &data[8..12] == b"WAVE" {
        return "audio/wave";
    }
    if is_mp4(data) {
        return "video/mp4";
    }
    if data.len() >= 36 && data[..34].iter().all(|byte| *byte == 0) && &data[34..36] == b"LP" {
        return "application/vnd.ms-fontobject";
    }
    if data.starts_with(b"\x00\x01\x00\x00") {
        return "font/ttf";
    }
    if data.starts_with(b"OTTO") {
        return "font/otf";
    }
    if data.starts_with(b"ttcf") {
        return "font/collection";
    }
    if data.starts_with(b"wOFF") {
        return "font/woff";
    }
    if data.starts_with(b"wOF2") {
        return "font/woff2";
    }
    if trimmed.iter().any(|byte| {
        *byte <= 0x08
            || *byte == 0x0b
            || (0x0e..=0x1a).contains(byte)
            || (0x1c..=0x1f).contains(byte)
    }) {
        return "application/octet-stream";
    }
    "text/plain; charset=utf-8"
}

fn is_mp4(data: &[u8]) -> bool {
    if data.len() < 12 || &data[4..8] != b"ftyp" {
        return false;
    }
    let box_size = u32::from_be_bytes(data[..4].try_into().expect("four bytes")) as usize;
    if box_size > data.len() || !box_size.is_multiple_of(4) {
        return false;
    }
    let mut offset = 8;
    while offset < box_size {
        if offset != 12 && data.get(offset..offset + 3) == Some(b"mp4".as_slice()) {
            return true;
        }
        offset += 4;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::{decode_display_name, sniff_mime, upload_mime};

    #[test]
    fn display_names_use_go_query_unescape() {
        assert_eq!(
            decode_display_name("my+diagram%2Bfinal.png").expect("name"),
            "my diagram+final.png"
        );
        assert_eq!(
            decode_display_name("%E6%9E%B6%E6%9E%84%20v1.png").expect("UTF-8"),
            "架构 v1.png"
        );
        for invalid in ["bad%", "bad%0", "bad%GG", "%FF"] {
            assert!(decode_display_name(invalid).is_err(), "accepted {invalid}");
        }
    }

    #[test]
    fn mime_detection_matches_go_signatures_and_extension_fallback() {
        for (bytes, expected) in [
            (b"\x89PNG\r\n\x1a\nbody".as_slice(), "image/png"),
            (b"%PDF-1.7\n".as_slice(), "application/pdf"),
            (b"PK\x03\x04rest".as_slice(), "application/zip"),
            (b"  {\"ok\":true}".as_slice(), "text/plain; charset=utf-8"),
            (b"\xffpayload".as_slice(), "text/plain; charset=utf-8"),
            (b"plain\0binary".as_slice(), "application/octet-stream"),
        ] {
            assert_eq!(sniff_mime(bytes), expected);
        }
        assert_eq!(
            upload_mime(b"plain text", "notes.md"),
            "text/plain; charset=utf-8"
        );
        assert_eq!(
            upload_mime(b"unknown", "legacy.doc"),
            "text/plain; charset=utf-8"
        );
        assert_eq!(upload_mime(b"\0binary", "legacy.doc"), "application/msword");
        assert_eq!(upload_mime(b"\0binary", "notes.txt"), "text/plain");
        assert_eq!(
            upload_mime(b"PK\x03\x04rest", "new.docx"),
            "application/zip"
        );
        assert_eq!(sniff_mime(b"\xfe\xff"), "text/plain; charset=utf-8");
        assert_eq!(sniff_mime(b"\xfe\xff\0\0"), "text/plain; charset=utf-16be");
        let mut after_limit = vec![b'a'; 512];
        after_limit.push(0);
        assert_eq!(sniff_mime(&after_limit), "text/plain; charset=utf-8");
    }
}
