#![cfg(unix)]

use std::{
    ffi::OsString,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    time::Duration,
};

use reqwest::{Client, StatusCode};
use tokio::process::{Child, Command};

const TOKEN: &str = "shared-secret";
const GO_BINARY: &str = "DSH_CONNECT_GO_PREVIEW_WORKER_BINARY";
const REQUIRE_DIFFERENTIAL: &str = "DSH_CONNECT_REQUIRE_WORKER_DIFFERENTIAL";

struct WorkerProcess {
    child: Child,
    url: String,
}

#[derive(Debug, PartialEq, Eq)]
struct Snapshot {
    status: StatusCode,
    content_type: Option<String>,
    cache_control: Option<String>,
    nosniff: Option<String>,
    allow: Option<String>,
    body: Vec<u8>,
}

struct Case {
    name: &'static str,
    method: &'static str,
    path: &'static str,
    authorization: Option<&'static str>,
    extension: Option<&'static str>,
    content_type: Option<&'static str>,
    body: &'static [u8],
}

impl Case {
    fn convert(
        name: &'static str,
        authorization: Option<&'static str>,
        extension: Option<&'static str>,
        content_type: Option<&'static str>,
        body: &'static [u8],
    ) -> Self {
        Self {
            name,
            method: "POST",
            path: "/convert",
            authorization,
            extension,
            content_type,
            body,
        }
    }
}

#[tokio::test]
async fn go_and_rust_worker_http_contracts_match() {
    let go_binary = match std::env::var_os(GO_BINARY) {
        Some(path) => PathBuf::from(path),
        None if std::env::var_os(REQUIRE_DIFFERENTIAL).is_some() => {
            panic!("{GO_BINARY} is required when {REQUIRE_DIFFERENTIAL} is set")
        }
        None => {
            eprintln!("skipping Go/Rust Worker differential: set {GO_BINARY}");
            return;
        }
    };
    let rust_binary = PathBuf::from(env!("CARGO_BIN_EXE_dsh-connect-preview-worker"));
    let directory = tempfile::tempdir().expect("differential temporary directory");
    let fake_soffice = directory.path().join("fake-soffice");
    write_fake_soffice(&fake_soffice);

    let go = start_worker(&go_binary, &fake_soffice).await;
    let rust = start_worker(&rust_binary, &fake_soffice).await;
    let client = Client::builder()
        .no_proxy()
        .build()
        .expect("differential HTTP client");
    let authorized = Some("Bearer shared-secret");
    let octet_stream = Some("application/octet-stream");
    let docx = Some("docx");
    let mut cases = vec![
        Case {
            name: "health",
            method: "GET",
            path: "/healthz",
            authorization: None,
            extension: None,
            content_type: None,
            body: b"",
        },
        Case {
            name: "health head",
            method: "HEAD",
            path: "/healthz",
            authorization: None,
            extension: None,
            content_type: None,
            body: b"",
        },
        Case {
            name: "not found",
            method: "GET",
            path: "/missing",
            authorization: None,
            extension: None,
            content_type: None,
            body: b"",
        },
        Case {
            name: "convert method",
            method: "GET",
            path: "/convert",
            authorization: None,
            extension: None,
            content_type: None,
            body: b"",
        },
        Case {
            name: "health method",
            method: "POST",
            path: "/healthz",
            authorization: None,
            extension: None,
            content_type: None,
            body: b"",
        },
        Case::convert("missing token", None, docx, octet_stream, b"source"),
        Case::convert(
            "wrong token",
            Some("Bearer wrong-secret"),
            docx,
            octet_stream,
            b"source",
        ),
        Case::convert(
            "malformed authorization",
            Some("Bearer shared-secret extra"),
            docx,
            octet_stream,
            b"source",
        ),
        Case::convert("empty input", authorized, docx, octet_stream, b""),
        Case::convert(
            "oversized input",
            authorized,
            docx,
            octet_stream,
            &[b'x'; 1025],
        ),
        Case::convert(
            "wrong media type",
            authorized,
            docx,
            Some("Application/Octet-Stream"),
            b"source",
        ),
        Case::convert(
            "conversion failure",
            authorized,
            docx,
            octet_stream,
            b"fail",
        ),
        Case::convert(
            "missing output",
            authorized,
            docx,
            octet_stream,
            b"no-output",
        ),
        Case::convert("invalid PDF", authorized, docx, octet_stream, b"bad-pdf"),
        Case::convert("empty PDF", authorized, docx, octet_stream, b"empty-pdf"),
        Case::convert("timeout", authorized, docx, octet_stream, b"timeout"),
        Case::convert(
            "media type parameters",
            authorized,
            docx,
            Some("application/octet-stream; charset=binary"),
            b"source",
        ),
    ];
    for extension in ["doc", "docx", "ppt", "pptx", "xls", "xlsx"] {
        cases.push(Case::convert(
            "successful conversion",
            authorized,
            Some(extension),
            octet_stream,
            b"source",
        ));
    }
    for extension in ["", ".docx", "DOCX", "exe", "pdf"] {
        cases.push(Case::convert(
            "unsupported extension",
            authorized,
            Some(extension),
            octet_stream,
            b"source",
        ));
    }

    for case in cases {
        let go_response = snapshot(&client, &go.url, &case).await;
        let rust_response = snapshot(&client, &rust.url, &case).await;
        assert_eq!(
            go_response, rust_response,
            "differential case: {}",
            case.name
        );
    }

    stop_worker(go).await;
    stop_worker(rust).await;
}

async fn snapshot(client: &Client, base: &str, case: &Case) -> Snapshot {
    let mut request = client.request(
        case.method.parse().expect("request method"),
        format!("{base}{}", case.path),
    );
    if let Some(authorization) = case.authorization {
        request = request.header("Authorization", authorization);
    }
    if let Some(extension) = case.extension {
        request = request.header("X-DSH-Preview-Extension", extension);
    }
    if let Some(content_type) = case.content_type {
        request = request.header("Content-Type", content_type);
    }
    let response = request
        .body(case.body)
        .send()
        .await
        .expect("differential response");
    let status = response.status();
    let headers = response.headers().clone();
    let body = response
        .bytes()
        .await
        .expect("differential response body")
        .to_vec();
    Snapshot {
        status,
        content_type: header(&headers, "Content-Type"),
        cache_control: header(&headers, "Cache-Control"),
        nosniff: header(&headers, "X-Content-Type-Options"),
        allow: header(&headers, "Allow"),
        body,
    }
}

fn header(headers: &reqwest::header::HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

async fn start_worker(binary: &Path, fake_soffice: &Path) -> WorkerProcess {
    let address = available_address();
    let mut child = Command::new(binary);
    child
        .env_clear()
        .env("DSH_CONNECT_PREVIEW_WORKER_TOKEN", TOKEN)
        .env("DECOY_SECRET", "must-not-reach-converter")
        .env("DSH_CONNECT_PREVIEW_LISTEN_ADDR", address.to_string())
        .env("DSH_CONNECT_MAX_PREVIEW_BYTES", "1024")
        .env("DSH_CONNECT_PREVIEW_TIMEOUT", "500ms")
        .env("DSH_CONNECT_PREVIEW_CONCURRENCY", "1")
        .env("DSH_CONNECT_PREVIEW_SOFFICE", fake_soffice)
        .env(
            "PATH",
            std::env::var_os("PATH").unwrap_or_else(|| OsString::from("/usr/bin:/bin")),
        )
        .env("LANG", "C.UTF-8")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let mut child = child.spawn().expect("start Worker binary");
    let url = format!("http://{address}");
    let client = Client::builder().no_proxy().build().expect("health client");
    for _ in 0..100 {
        if let Some(status) = child.try_wait().expect("Worker process status") {
            panic!("Worker exited before becoming healthy: {status}");
        }
        if let Ok(response) = client.get(format!("{url}/healthz")).send().await
            && response.status() == StatusCode::OK
        {
            return WorkerProcess { child, url };
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let _ = child.kill().await;
    panic!("Worker did not become healthy");
}

async fn stop_worker(mut worker: WorkerProcess) {
    let _ = worker.child.kill().await;
}

fn available_address() -> std::net::SocketAddr {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("reserve Worker port");
    listener.local_addr().expect("Worker port")
}

fn write_fake_soffice(path: &Path) {
    std::fs::write(
        path,
        r#"#!/bin/sh
set -eu
outdir=
input=
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--outdir" ]; then
    shift
    outdir=$1
  else
    input=$1
  fi
  shift
done
case "$input" in
  "$outdir"/source.doc|"$outdir"/source.docx|"$outdir"/source.ppt|"$outdir"/source.pptx|"$outdir"/source.xls|"$outdir"/source.xlsx) ;;
  *) exit 1 ;;
esac
if [ "${DSH_CONNECT_PREVIEW_WORKER_TOKEN+x}" = x ] || [ "${DECOY_SECRET+x}" = x ]; then
  exit 1
fi
if [ "${HOME:-}" != "$outdir/profile" ] || [ ! -d "$HOME" ] || [ "${TMPDIR:-}" != "$outdir" ]; then
  exit 1
fi
mode=
IFS= read -r mode < "$input" || true
case "$mode" in
  timeout) /bin/sleep 2 ;;
  fail) exit 1 ;;
  no-output) exit 0 ;;
  bad-pdf) printf 'not-a-pdf\n' > "$outdir/source.pdf"; exit 0 ;;
  empty-pdf) : > "$outdir/source.pdf"; exit 0 ;;
esac
printf '%%PDF-1.7\nconverted\n' > "$outdir/source.pdf"
"#,
    )
    .expect("write fake soffice");
    let mut permissions = std::fs::metadata(path)
        .expect("fake soffice metadata")
        .permissions();
    permissions.set_mode(0o700);
    std::fs::set_permissions(path, permissions).expect("fake soffice permissions");
}
