use std::time::{SystemTime, UNIX_EPOCH};

use axum::{
    body::Body,
    http::{
        HeaderMap, Method, StatusCode,
        header::{
            ACCEPT_RANGES, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_RANGE,
            CONTENT_TYPE, ETAG, IF_MATCH, IF_MODIFIED_SINCE, IF_NONE_MATCH, IF_RANGE,
            IF_UNMODIFIED_SINCE, LAST_MODIFIED, RANGE,
        },
    },
    response::Response,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct ByteRange {
    start: u64,
    length: u64,
}

impl ByteRange {
    fn content_range(self, size: u64) -> String {
        format!(
            "bytes {}-{}/{}",
            self.start,
            i128::from(self.start) + i128::from(self.length) - 1,
            size
        )
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RangeError {
    Invalid,
    NoOverlap,
}

/// Apply the http.ServeContent conditions used by the Go attachment baseline.
pub(crate) fn serve_bytes(
    method: &Method,
    request: &HeaderMap,
    bytes: Vec<u8>,
    modified: Option<SystemTime>,
    mut headers: HeaderMap,
) -> Response {
    let modified = modified.filter(|value| *value != UNIX_EPOCH);
    if let Some(modified) = modified
        && let Ok(value) = httpdate::fmt_http_date(modified).parse()
    {
        headers.insert(LAST_MODIFIED, value);
    }
    let etag = response_etag(&headers);
    if let Some(status) = precondition_failure(method, request, modified, &etag) {
        if status == StatusCode::NOT_MODIFIED {
            headers.remove(CONTENT_TYPE);
            headers.remove(CONTENT_LENGTH);
            headers.remove(CONTENT_ENCODING);
            if !etag.is_empty() {
                headers.remove(LAST_MODIFIED);
            }
        }
        return response(status, Vec::new(), headers, method);
    }

    let range = request.get(RANGE).and_then(|value| value.to_str().ok());
    let range = range.filter(|_| if_range_allows(request, modified, &etag));
    let ranges = match range.map(|value| parse_ranges(value, bytes.len() as u64)) {
        Some(Ok(ranges)) => ranges,
        Some(Err(RangeError::NoOverlap)) if bytes.is_empty() => Vec::new(),
        Some(Err(error)) => return range_error(error, bytes.len() as u64, headers, method),
        None => Vec::new(),
    };
    let ranges = if ranges
        .iter()
        .fold(0_u64, |sum, range| sum.saturating_add(range.length))
        > bytes.len() as u64
    {
        Vec::new()
    } else {
        ranges
    };

    headers.insert(ACCEPT_RANGES, "bytes".parse().expect("Accept-Ranges"));
    match ranges.as_slice() {
        [] => {
            insert_content_length(&mut headers, bytes.len());
            response(StatusCode::OK, bytes, headers, method)
        }
        [range] => {
            let start = range.start as usize;
            let end = start + range.length as usize;
            headers.insert(
                CONTENT_RANGE,
                range
                    .content_range(bytes.len() as u64)
                    .parse()
                    .expect("Content-Range"),
            );
            insert_content_length(&mut headers, range.length as usize);
            response(
                StatusCode::PARTIAL_CONTENT,
                bytes[start..end].to_vec(),
                headers,
                method,
            )
        }
        _ => {
            let content_type = headers
                .get(CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .unwrap_or("application/octet-stream")
                .to_owned();
            let boundary = format!(
                "dsh-connect-{}",
                etag.trim_matches(|character| character == '"'
                    || character == 'W'
                    || character == '/')
            );
            let body = multipart_ranges(&bytes, &ranges, &content_type, &boundary);
            headers.insert(
                CONTENT_TYPE,
                format!("multipart/byteranges; boundary={boundary}")
                    .parse()
                    .expect("multipart Content-Type"),
            );
            insert_content_length(&mut headers, body.len());
            response(StatusCode::PARTIAL_CONTENT, body, headers, method)
        }
    }
}

fn precondition_failure(
    method: &Method,
    request: &HeaderMap,
    modified: Option<SystemTime>,
    etag: &str,
) -> Option<StatusCode> {
    let if_match = header(request, IF_MATCH).filter(|value| !value.is_empty());
    if let Some(value) = if_match {
        if !etag_list_matches(value, etag, false) {
            return Some(StatusCode::PRECONDITION_FAILED);
        }
    } else if let (Some(value), Some(modified)) = (
        header(request, IF_UNMODIFIED_SINCE).filter(|value| !value.is_empty()),
        modified,
    ) && let Ok(date) = httpdate::parse_http_date(value)
        && unix_seconds(modified) > unix_seconds(date)
    {
        return Some(StatusCode::PRECONDITION_FAILED);
    }

    let if_none_match = header(request, IF_NONE_MATCH).filter(|value| !value.is_empty());
    if let Some(value) = if_none_match {
        if etag_list_matches(value, etag, true) {
            return Some(if method == Method::GET || method == Method::HEAD {
                StatusCode::NOT_MODIFIED
            } else {
                StatusCode::PRECONDITION_FAILED
            });
        }
    } else if let (Some(value), Some(modified)) = (
        header(request, IF_MODIFIED_SINCE).filter(|value| !value.is_empty()),
        modified,
    ) && (method == Method::GET || method == Method::HEAD)
        && let Ok(date) = httpdate::parse_http_date(value)
        && unix_seconds(modified) <= unix_seconds(date)
    {
        return Some(StatusCode::NOT_MODIFIED);
    }
    None
}

fn if_range_allows(request: &HeaderMap, modified: Option<SystemTime>, etag: &str) -> bool {
    let Some(value) = header(request, IF_RANGE).filter(|value| !value.is_empty()) else {
        return true;
    };
    if let Some((candidate, _)) = scan_etag(value) {
        return candidate == etag && candidate.starts_with('"');
    }
    modified
        .zip(httpdate::parse_http_date(value).ok())
        .is_some_and(|(modified, date)| unix_seconds(modified) == unix_seconds(date))
}

fn etag_list_matches(value: &str, etag: &str, weak: bool) -> bool {
    let mut remaining = value;
    loop {
        remaining = trim_http_whitespace(remaining);
        if remaining.is_empty() {
            return false;
        }
        if let Some(rest) = remaining.strip_prefix(',') {
            remaining = rest;
            continue;
        }
        if remaining.starts_with('*') {
            return true;
        }
        let Some((candidate, rest)) = scan_etag(remaining) else {
            return false;
        };
        let matches = if weak {
            candidate.strip_prefix("W/").unwrap_or(candidate)
                == etag.strip_prefix("W/").unwrap_or(etag)
        } else {
            candidate == etag && candidate.starts_with('"')
        };
        if matches {
            return true;
        }
        remaining = rest;
    }
}

fn scan_etag(value: &str) -> Option<(&str, &str)> {
    let value = trim_http_whitespace(value);
    let start = if value.starts_with("W/") { 2 } else { 0 };
    if value.as_bytes().get(start) != Some(&b'"') {
        return None;
    }
    for (index, character) in value.char_indices().skip(start + 1) {
        if character == '"' {
            return Some((&value[..=index], &value[index + 1..]));
        }
        let code = character as u32;
        if code != 0x21 && !(0x23..=0x7e).contains(&code) && code < 0x80 {
            return None;
        }
    }
    None
}

fn trim_http_whitespace(value: &str) -> &str {
    value.trim_matches([' ', '\t', '\r', '\n'])
}

fn parse_ranges(value: &str, size: u64) -> Result<Vec<ByteRange>, RangeError> {
    let Some(value) = value.strip_prefix("bytes=") else {
        return Err(RangeError::Invalid);
    };
    let mut ranges = Vec::new();
    let mut no_overlap = false;
    for item in value.split(',') {
        let item = item.trim();
        if item.is_empty() {
            continue;
        }
        let Some((start, end)) = item.split_once('-') else {
            return Err(RangeError::Invalid);
        };
        let (start, end) = (start.trim(), end.trim());
        if start.is_empty() {
            if end.is_empty() || end.starts_with('-') {
                return Err(RangeError::Invalid);
            }
            let length = end
                .parse::<u64>()
                .map_err(|_| RangeError::Invalid)?
                .min(size);
            ranges.push(ByteRange {
                start: size - length,
                length,
            });
            continue;
        }
        let start = start.parse::<u64>().map_err(|_| RangeError::Invalid)?;
        if start >= size {
            no_overlap = true;
            continue;
        }
        let length = if end.is_empty() {
            size - start
        } else {
            let end = end.parse::<u64>().map_err(|_| RangeError::Invalid)?;
            if end < start {
                return Err(RangeError::Invalid);
            }
            end.min(size - 1) - start + 1
        };
        ranges.push(ByteRange { start, length });
    }
    if no_overlap && ranges.is_empty() {
        return Err(RangeError::NoOverlap);
    }
    Ok(ranges)
}

fn multipart_ranges(
    bytes: &[u8],
    ranges: &[ByteRange],
    content_type: &str,
    boundary: &str,
) -> Vec<u8> {
    let mut body = Vec::new();
    for (index, range) in ranges.iter().enumerate() {
        let prefix = if index == 0 { "" } else { "\r\n" };
        body.extend_from_slice(
            format!(
                "{prefix}--{boundary}\r\nContent-Range: {}\r\nContent-Type: {content_type}\r\n\r\n",
                range.content_range(bytes.len() as u64)
            )
            .as_bytes(),
        );
        let start = range.start as usize;
        body.extend_from_slice(&bytes[start..start + range.length as usize]);
    }
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

fn range_error(error: RangeError, size: u64, mut headers: HeaderMap, method: &Method) -> Response {
    headers.remove(CACHE_CONTROL);
    headers.remove(CONTENT_ENCODING);
    headers.remove(ETAG);
    headers.remove(LAST_MODIFIED);
    headers.remove(CONTENT_LENGTH);
    headers.insert(
        CONTENT_TYPE,
        "text/plain; charset=utf-8"
            .parse()
            .expect("error Content-Type"),
    );
    if error == RangeError::NoOverlap {
        headers.insert(
            CONTENT_RANGE,
            format!("bytes */{size}")
                .parse()
                .expect("error Content-Range"),
        );
    }
    let text = match error {
        RangeError::Invalid => "invalid range\n",
        RangeError::NoOverlap => "invalid range: failed to overlap\n",
    };
    insert_content_length(&mut headers, text.len());
    response(
        StatusCode::RANGE_NOT_SATISFIABLE,
        text.as_bytes().to_vec(),
        headers,
        method,
    )
}

fn response_etag(headers: &HeaderMap) -> String {
    headers
        .get(ETAG)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned()
}

fn header(headers: &HeaderMap, name: impl axum::http::header::AsHeaderName) -> Option<&str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

fn unix_seconds(value: SystemTime) -> i64 {
    match value.duration_since(UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_secs()).unwrap_or(i64::MAX),
        Err(error) => -i64::try_from(error.duration().as_secs()).unwrap_or(i64::MAX),
    }
}

fn insert_content_length(headers: &mut HeaderMap, length: usize) {
    headers.insert(
        CONTENT_LENGTH,
        length.to_string().parse().expect("Content-Length"),
    );
}

fn response(
    status: StatusCode,
    body: Vec<u8>,
    mut headers: HeaderMap,
    method: &Method,
) -> Response {
    if status == StatusCode::PRECONDITION_FAILED && method == Method::GET {
        headers.insert(CONTENT_LENGTH, "0".parse().expect("empty Content-Length"));
    }
    let mut response = Response::new(
        if matches!(
            status,
            StatusCode::NOT_MODIFIED | StatusCode::PRECONDITION_FAILED
        ) {
            // Keep Axum from adding an exact-zero Content-Length before it strips
            // HEAD bodies; Go omits that header on 304 and HEAD 412 responses.
            Body::from_stream(futures_util::stream::empty::<
                Result<axum::body::Bytes, std::convert::Infallible>,
            >())
        } else if method == Method::HEAD {
            Body::empty()
        } else {
            Body::from(body)
        },
    );
    *response.status_mut() = status;
    *response.headers_mut() = headers;
    response
}

#[cfg(test)]
mod tests {
    use axum::http::{
        HeaderMap, Method, StatusCode,
        header::{CACHE_CONTROL, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, ETAG},
    };
    use http_body_util::BodyExt;
    use std::time::{Duration, UNIX_EPOCH};

    use super::serve_bytes;

    fn headers() -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, "image/png".parse().expect("type"));
        headers.insert(ETAG, "\"digest\"".parse().expect("etag"));
        headers.insert(CACHE_CONTROL, "private".parse().expect("cache"));
        headers
    }

    async fn body(response: axum::response::Response) -> Vec<u8> {
        response
            .into_body()
            .collect()
            .await
            .expect("body")
            .to_bytes()
            .to_vec()
    }

    #[tokio::test]
    async fn etag_revalidation_and_head_match_serve_content() {
        let mut request = HeaderMap::new();
        request.insert("If-None-Match", "W/\"digest\"".parse().expect("header"));
        let response = serve_bytes(&Method::GET, &request, b"content".to_vec(), None, headers());
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
        assert!(response.headers().contains_key(ETAG));
        assert!(!response.headers().contains_key(CONTENT_TYPE));
        assert!(body(response).await.is_empty());

        for candidate in ["\"digest\"", "*", "\"other\", \"digest\""] {
            request.insert("If-None-Match", candidate.parse().expect("header"));
            let response =
                serve_bytes(&Method::GET, &request, b"content".to_vec(), None, headers());
            assert_eq!(response.status(), StatusCode::NOT_MODIFIED, "{candidate}");
        }
        for candidate in ["garbage, \"digest\"", "W/ \"digest\""] {
            request.insert("If-None-Match", candidate.parse().expect("header"));
            let response =
                serve_bytes(&Method::GET, &request, b"content".to_vec(), None, headers());
            assert_eq!(response.status(), StatusCode::OK, "{candidate}");
        }
        let mut quoted_comma_headers = headers();
        quoted_comma_headers.insert(ETAG, "\"a,b\"".parse().expect("etag"));
        request.insert("If-None-Match", "\"a,b\"".parse().expect("header"));
        let response = serve_bytes(
            &Method::GET,
            &request,
            b"content".to_vec(),
            None,
            quoted_comma_headers,
        );
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);

        let response = serve_bytes(
            &Method::HEAD,
            &HeaderMap::new(),
            b"content".to_vec(),
            None,
            headers(),
        );
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[CONTENT_LENGTH], "7");
        assert!(body(response).await.is_empty());
    }

    #[tokio::test]
    async fn single_multiple_and_invalid_ranges_are_bounded() {
        let mut request = HeaderMap::new();
        request.insert("Range", "bytes=1-3".parse().expect("Range"));
        let response = serve_bytes(
            &Method::GET,
            &request,
            b"0123456789".to_vec(),
            None,
            headers(),
        );
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[CONTENT_RANGE], "bytes 1-3/10");
        assert_eq!(body(response).await, b"123");

        request.insert("Range", "bytes=0-1,4-5".parse().expect("Range"));
        let response = serve_bytes(
            &Method::GET,
            &request,
            b"0123456789".to_vec(),
            None,
            headers(),
        );
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert!(
            response.headers()[CONTENT_TYPE]
                .to_str()
                .expect("multipart")
                .starts_with("multipart/byteranges; boundary=")
        );
        let multipart = body(response).await;
        assert!(multipart.windows(2).any(|window| window == b"01"));
        assert!(multipart.windows(2).any(|window| window == b"45"));

        request.insert("Range", "bytes=99-100".parse().expect("Range"));
        let response = serve_bytes(
            &Method::GET,
            &request,
            b"0123456789".to_vec(),
            None,
            headers(),
        );
        assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(response.headers()[CONTENT_RANGE], "bytes */10");
        assert!(!response.headers().contains_key(ETAG));
        assert!(!response.headers().contains_key(CACHE_CONTROL));

        request.insert("Range", "bytes=-0".parse().expect("Range"));
        let response = serve_bytes(
            &Method::GET,
            &request,
            b"0123456789".to_vec(),
            None,
            headers(),
        );
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[CONTENT_RANGE], "bytes 10-9/10");
        assert_eq!(response.headers()[CONTENT_LENGTH], "0");
        assert!(body(response).await.is_empty());

        request.insert("Range", "bytes=0-".parse().expect("Range"));
        let response = serve_bytes(&Method::GET, &request, Vec::new(), None, headers());
        assert_eq!(response.status(), StatusCode::OK);
        assert!(body(response).await.is_empty());

        request.insert("Range", "bytes=-0".parse().expect("Range"));
        let response = serve_bytes(&Method::GET, &request, Vec::new(), None, headers());
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[CONTENT_RANGE], "bytes 0--1/0");
    }

    #[tokio::test]
    async fn match_modified_and_range_preconditions_are_ordered() {
        let modified = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let mut request = HeaderMap::new();
        request.insert("If-Match", "\"other\"".parse().expect("If-Match"));
        let response = serve_bytes(
            &Method::GET,
            &request,
            b"content".to_vec(),
            Some(modified),
            headers(),
        );
        assert_eq!(response.status(), StatusCode::PRECONDITION_FAILED);

        request.insert("If-Match", "W/\"digest\"".parse().expect("If-Match"));
        let response = serve_bytes(
            &Method::GET,
            &request,
            b"content".to_vec(),
            Some(modified),
            headers(),
        );
        assert_eq!(response.status(), StatusCode::PRECONDITION_FAILED);

        request.insert("If-Match", "\"digest\"".parse().expect("If-Match"));
        request.insert("Range", "bytes=1-2".parse().expect("Range"));
        request.insert("If-Range", "\"other\"".parse().expect("If-Range"));
        let response = serve_bytes(
            &Method::GET,
            &request,
            b"content".to_vec(),
            Some(modified),
            headers(),
        );
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(body(response).await, b"content");

        request.insert("If-Range", "\"digest\"".parse().expect("If-Range"));
        let response = serve_bytes(
            &Method::GET,
            &request,
            b"content".to_vec(),
            Some(modified),
            headers(),
        );
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(body(response).await, b"on");

        let mut request = HeaderMap::new();
        request.insert(
            "If-Modified-Since",
            httpdate::fmt_http_date(modified)
                .parse()
                .expect("If-Modified-Since"),
        );
        let response = serve_bytes(
            &Method::GET,
            &request,
            b"content".to_vec(),
            Some(modified),
            headers(),
        );
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
    }
}
