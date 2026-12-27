//! Real-binary tests for `GET /internal/metrics` and job counters.

#![cfg(unix)]

use std::{
    net::SocketAddr, os::unix::fs::PermissionsExt, path::PathBuf, process::Stdio, time::Duration,
};

use reqwest::{Client, StatusCode};
use rustix::process::Signal;
use serde_json::Value;
use tokio::{
    io::AsyncWriteExt,
    net::TcpStream,
    process::{Child, Command},
    time::timeout,
};

const TOKEN: &str = "worker-metrics-secret";

struct WorkerProcess {
    child: Child,
    url: String,
    addr: SocketAddr,
    marker: PathBuf,
    _tempdir: tempfile::TempDir,
}

impl WorkerProcess {
    fn signal(&self, signal: Signal) {
        let pid = rustix::process::Pid::from_raw(
            i32::try_from(self.child.id().expect("child pid")).expect("pid i32"),
        )
        .expect("nonzero pid");
        rustix::process::kill_process(pid, signal).expect("send signal");
    }

    async fn force_kill(&mut self) {
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }
}

async fn spawn_worker(
    soffice_script: &str,
    concurrency: usize,
    timeout_setting: &str,
) -> WorkerProcess {
    let tempdir = tempfile::tempdir().expect("tempdir");
    let soffice = tempdir.path().join("fake-soffice");
    let marker = tempdir.path().join("soffice-ran");
    let script = soffice_script.replace("__MARKER__", &marker.to_string_lossy());
    std::fs::write(&soffice, script).expect("write fake soffice");
    std::fs::set_permissions(&soffice, std::fs::Permissions::from_mode(0o755))
        .expect("chmod fake soffice");

    let addr = available_address();
    let mut child = Command::new(env!("CARGO_BIN_EXE_dsh-connect-preview-worker"))
        .env_clear()
        .env("DSH_CONNECT_PREVIEW_WORKER_TOKEN", TOKEN)
        .env("DSH_CONNECT_PREVIEW_LISTEN_ADDR", addr.to_string())
        .env("DSH_CONNECT_PREVIEW_SOFFICE", &soffice)
        .env("DSH_CONNECT_MAX_PREVIEW_BYTES", "1048576")
        .env("DSH_CONNECT_PREVIEW_TIMEOUT", timeout_setting)
        .env("DSH_CONNECT_PREVIEW_CONCURRENCY", concurrency.to_string())
        .env("RUST_LOG", "info")
        .env("PATH", "/usr/bin:/bin")
        .env("LANG", "C.UTF-8")
        .current_dir(tempdir.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn worker binary");

    let url = format!("http://{addr}");
    let client = Client::builder().no_proxy().build().expect("health client");
    for _ in 0..250 {
        if let Some(status) = child.try_wait().expect("worker status") {
            panic!("worker exited before becoming healthy: {status}");
        }
        if let Ok(response) = client.get(format!("{url}/healthz")).send().await
            && response.status() == StatusCode::OK
        {
            return WorkerProcess {
                child,
                url,
                addr,
                marker,
                _tempdir: tempdir,
            };
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let _ = child.kill().await;
    panic!("worker did not become healthy");
}

fn available_address() -> SocketAddr {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("reserve port");
    listener.local_addr().expect("local addr")
}

fn assert_header(response: &reqwest::Response, name: &str, expected: &str) {
    assert_eq!(
        response.headers().get(name).and_then(|v| v.to_str().ok()),
        Some(expected),
        "unexpected {name} header"
    );
}

async fn fetch_metrics(client: &Client, url: &str) -> Value {
    let response = timeout(Duration::from_millis(600), async {
        client
            .get(url)
            .bearer_auth(TOKEN)
            .send()
            .await
            .expect("metrics response")
    })
    .await
    .expect("metrics endpoint must not block on conversion slots");
    assert_eq!(response.status(), StatusCode::OK);
    assert_header(&response, "cache-control", "no-store");
    response.json().await.expect("metrics json")
}

async fn wait_for_counts(client: &Client, url: &str, active: u64, queued: u64) -> Value {
    timeout(Duration::from_secs(5), async {
        loop {
            let value = fetch_metrics(client, url).await;
            let active_now = value["activeJobs"].as_u64().expect("activeJobs u64");
            let max_now = value["maxConcurrency"]
                .as_u64()
                .expect("maxConcurrency u64");
            assert!(
                active_now <= max_now,
                "activeJobs must not exceed maxConcurrency: {value}"
            );
            if active_now == active && value["queuedJobs"].as_u64() == Some(queued) {
                break value;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("counts did not reach active={active}, queued={queued}"))
}

fn convert_request(client: &Client, base: &str, body: &'static str) -> reqwest::RequestBuilder {
    client
        .post(format!("{base}/convert"))
        .bearer_auth(TOKEN)
        .header("X-DSH-Preview-Extension", "docx")
        .header("Content-Type", "application/octet-stream")
        .body(body)
}

#[tokio::test]
async fn worker_binary_internal_metrics_auth_allow_no_store_and_graceful_sigterm() {
    let mut worker = spawn_worker("#!/bin/sh\nexit 1\n", 2, "10s").await;
    let client = Client::builder().no_proxy().build().expect("client");
    let metrics_url = format!("{}/internal/metrics", worker.url);

    // Unauthorized requests are rejected before metrics are read.
    for request in [
        client.get(&metrics_url),
        client.get(&metrics_url).bearer_auth("wrong-secret"),
        client
            .get(&metrics_url)
            .header("Authorization", format!("Bearer {TOKEN} extra")),
    ] {
        let response = request.send().await.expect("401 response");
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_header(&response, "cache-control", "no-store");
        let body = response.text().await.expect("401 body");
        assert!(!body.contains(TOKEN) && !body.contains("wrong-secret"));
    }

    // 405 carries Allow: GET, HEAD and no-store.
    for request in [
        client.post(&metrics_url).bearer_auth(TOKEN),
        client.request(reqwest::Method::PUT, &metrics_url),
        client.request(reqwest::Method::DELETE, &metrics_url),
        client.request(reqwest::Method::OPTIONS, &metrics_url),
    ] {
        let response = request.send().await.expect("405 response");
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_header(&response, "allow", "GET, HEAD");
        assert_header(&response, "cache-control", "no-store");
        assert_eq!(
            response.text().await.expect("405 body"),
            "Method Not Allowed\n"
        );
    }

    // Existing route methods and health are unchanged.
    let convert_get = client
        .get(format!("{}/convert", worker.url))
        .send()
        .await
        .expect("convert GET");
    assert_eq!(convert_get.status(), StatusCode::METHOD_NOT_ALLOWED);
    assert_header(&convert_get, "allow", "POST");

    let health_post = client
        .post(format!("{}/healthz", worker.url))
        .send()
        .await
        .expect("health POST");
    assert_eq!(health_post.status(), StatusCode::METHOD_NOT_ALLOWED);
    assert_header(&health_post, "allow", "GET, HEAD");

    // Authenticated 200 returns bare JSON with no-store and real snapshot fields.
    let response = client
        .get(&metrics_url)
        .bearer_auth(TOKEN)
        .send()
        .await
        .expect("200 metrics");
    assert_eq!(response.status(), StatusCode::OK);
    assert_header(&response, "content-type", "application/json");
    assert_header(&response, "cache-control", "no-store");
    let bytes = response.bytes().await.expect("metrics body");
    let text = std::str::from_utf8(&bytes).expect("utf8 json");
    assert!(!text.contains(TOKEN), "token leaked in metrics body");
    assert!(
        !text.contains(&worker._tempdir.path().to_string_lossy().to_string()),
        "temporary path leaked in metrics body"
    );

    let value: Value = serde_json::from_slice(&bytes).expect("valid json");
    let object = value.as_object().expect("object");
    assert_eq!(object.len(), 13, "unexpected fields: {object:?}");
    for key in [
        "status",
        "workerVersion",
        "sampledAt",
        "processStartedAt",
        "uptimeSeconds",
        "cpuUsagePercent",
        "logicalCpuCount",
        "memoryRssBytes",
        "threadCount",
        "sampleWindowMs",
        "activeJobs",
        "queuedJobs",
        "maxConcurrency",
    ] {
        assert!(object.contains_key(key), "missing {key}");
    }
    assert_eq!(value["workerVersion"], env!("CARGO_PKG_VERSION"));
    assert_eq!(value["maxConcurrency"], 2);
    assert_eq!(value["activeJobs"], 0);
    assert_eq!(value["queuedJobs"], 0);
    assert!(value["logicalCpuCount"].as_u64().is_some_and(|n| n >= 1));
    assert!(value["memoryRssBytes"].as_u64().is_some_and(|n| n > 0));
    assert!(value["sampledAt"].as_str().is_some_and(|s| s.contains('T')));
    assert!(
        value["processStartedAt"]
            .as_str()
            .is_some_and(|s| s.contains('T'))
    );
    match value["status"].as_str().expect("status string") {
        "warming_up" => {
            assert_eq!(value["cpuUsagePercent"], Value::Null);
            assert_eq!(value["sampleWindowMs"], Value::Null);
        }
        "ok" => {
            assert!(
                value["cpuUsagePercent"]
                    .as_f64()
                    .is_some_and(|c| (0.0..=100.0).contains(&c))
            );
            assert!(value["sampleWindowMs"].as_u64().is_some_and(|w| w >= 1));
        }
        other => panic!("unexpected status {other}"),
    }

    // HEAD is allowed and returns empty body with no-store.
    let head = client
        .head(&metrics_url)
        .bearer_auth(TOKEN)
        .send()
        .await
        .expect("HEAD metrics");
    assert_eq!(head.status(), StatusCode::OK);
    assert_header(&head, "cache-control", "no-store");
    assert!(head.bytes().await.expect("head body").is_empty());

    // SIGTERM still exits cleanly within the shared shutdown budget with sampler active.
    worker.signal(Signal::TERM);
    let status = timeout(Duration::from_secs(8), worker.child.wait())
        .await
        .expect("worker exits within drain budget")
        .expect("wait child");
    assert!(status.success(), "expected clean exit 0, got {status}");
    worker.force_kill().await;
}

#[tokio::test]
async fn worker_binary_metrics_track_active_queue_and_recover_after_client_disconnects() {
    let script = r#"#!/bin/sh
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
if [ ! -f "$input" ]; then exit 1; fi
echo ran >> "__MARKER__"
sleep 2 &
wait $! || true
printf '%%PDF-1.7\nconverted\n' > "$outdir/source.pdf"
"#;
    let mut worker = spawn_worker(script, 1, "20s").await;
    let client = Client::builder().no_proxy().build().expect("client");
    let metrics_url = format!("{}/internal/metrics", worker.url);

    let first = {
        let client = client.clone();
        let base = worker.url.clone();
        tokio::spawn(async move { convert_request(&client, &base, "first").send().await })
    };
    timeout(Duration::from_secs(5), async {
        while !worker.marker.exists() {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("fake soffice started");
    wait_for_counts(&client, &metrics_url, 1, 0).await;

    let second = {
        let client = client.clone();
        let base = worker.url.clone();
        tokio::spawn(async move { convert_request(&client, &base, "second").send().await })
    };
    wait_for_counts(&client, &metrics_url, 1, 1).await;

    // Third request runs over a raw TCP socket so dropping the socket aborts its HTTP future.
    let mut third_stream = TcpStream::connect(worker.addr)
        .await
        .expect("connect third conversion");
    let third_head = format!(
        "POST /convert HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {TOKEN}\r\nX-DSH-Preview-Extension: docx\r\nContent-Type: application/octet-stream\r\nContent-Length: 5\r\nConnection: close\r\n\r\n"
    );
    third_stream
        .write_all(third_head.as_bytes())
        .await
        .expect("write third head");
    third_stream
        .write_all(b"third")
        .await
        .expect("write third body");

    wait_for_counts(&client, &metrics_url, 1, 2).await;

    // Disconnect queued request 2 (reqwest future drop) -> queued drops 2 -> 1, active stays 1.
    second.abort();
    let _ = second.await;
    wait_for_counts(&client, &metrics_url, 1, 1).await;

    // Disconnect raw TCP queued request 3 -> queued drops 1 -> 0, active still 1.
    drop(third_stream);
    wait_for_counts(&client, &metrics_url, 1, 0).await;

    // First conversion is unaffected by other clients' disconnects and finishes cleanly.
    let first_response = timeout(Duration::from_secs(10), first)
        .await
        .expect("first conversion finishes")
        .expect("first task")
        .expect("first HTTP response");
    assert_eq!(first_response.status(), StatusCode::OK);
    let pdf = first_response.bytes().await.expect("pdf bytes");
    assert!(pdf.starts_with(b"%PDF-"));
    let settled = wait_for_counts(&client, &metrics_url, 0, 0).await;
    assert!(settled["activeJobs"].as_u64() <= settled["maxConcurrency"].as_u64());

    // Worker continues serving new conversions after cancellations and cleanup.
    let follow_up = timeout(
        Duration::from_secs(10),
        convert_request(&client, &worker.url, "follow-up").send(),
    )
    .await
    .expect("follow-up timeout")
    .expect("follow-up response");
    assert_eq!(follow_up.status(), StatusCode::OK);
    assert!(
        follow_up
            .bytes()
            .await
            .expect("follow-up pdf")
            .starts_with(b"%PDF-")
    );
    wait_for_counts(&client, &metrics_url, 0, 0).await;

    worker.force_kill().await;
}
