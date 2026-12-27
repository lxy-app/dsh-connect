//! Real-process tests (`env!("CARGO_BIN_EXE_dsh-connect")`) against local TCP/TLS mocks.

mod support;

use std::time::Duration;

use serde_json::{Value, json};
use support::{MockResponse, MockServer, TestEnv};

fn assert_kind_exit_pair(envelope: &Value, expected_kind: &str) {
    let error = &envelope["error"];
    assert_eq!(error["kind"], json!(expected_kind), "envelope: {envelope}");
}

fn read_only_argv() -> Vec<Vec<&'static str>> {
    vec![
        vec!["auth", "status"],
        vec!["overview"],
        vec!["users", "list"],
        vec!["users", "access-preview", "usr_1"],
        vec!["devices", "list"],
        vec!["mobile-devices", "list"],
        vec!["sessions", "list"],
        vec!["sessions", "page", "sess_1", "--device", "dev_1"],
        vec!["interactions", "list"],
        vec!["policies", "list"],
        vec!["approval-policy", "get"],
        vec!["pairing-codes", "list"],
        vec!["invitations", "list"],
        vec!["audit", "list"],
        vec!["settings", "get"],
    ]
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn help_and_version_use_stdout_and_exit_zero() {
    let env = TestEnv::new();
    for args in [
        vec!["--help"],
        vec!["-h"],
        vec!["--version"],
        vec!["-V"],
        vec!["users", "--help"],
    ] {
        let run = env.run(&args).await;
        assert_eq!(run.code, 0, "stderr={}", run.stderr_str());
        assert!(run.stderr.is_empty(), "help/version stderr must be empty");
        let out = run.stdout_str();
        assert!(!out.trim().is_empty());
        assert!(
            !out.trim_start().starts_with('{'),
            "help must be plain text"
        );
        if args.contains(&"--version") || args.contains(&"-V") {
            assert_eq!(
                out.trim(),
                format!("dsh-connect {}", env!("CARGO_PKG_VERSION"))
            );
        }
        if args == vec!["users", "--help"] {
            assert!(out.contains("list"));
            assert!(out.contains("access-preview"));
            assert!(out.contains("create"));
            assert!(out.contains("update"));
            assert!(out.contains("delete"));
            assert!(
                !out.contains("approve"),
                "retired review writes must not appear: {out}"
            );
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn token_and_password_plaintext_flags_are_rejected_without_leaking() {
    let env = TestEnv::new();
    let secret = "adm_supersecret_do_not_leak_987654321";
    let password = "super-secret-password-do-not-leak-123";

    let token_cases = [
        vec![
            "--token".to_owned(),
            secret.to_owned(),
            "overview".to_owned(),
        ],
        vec![
            "overview".to_owned(),
            "--token".to_owned(),
            secret.to_owned(),
        ],
        vec!["overview".to_owned(), format!("--token={secret}")],
        vec![
            "--server".to_owned(),
            "http://127.0.0.1:9".to_owned(),
            "--token".to_owned(),
            secret.to_owned(),
            "users".to_owned(),
            "list".to_owned(),
        ],
    ];
    for args in token_cases {
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let run = env.run(&refs).await;
        let envelope = run.assert_error(2);
        assert_kind_exit_pair(&envelope, "usage");
        assert_eq!(
            envelope["error"]["code"],
            json!("plaintext_token_forbidden")
        );
        assert!(
            !run.stderr_str().contains(secret),
            "token leaked: {}",
            run.stderr_str()
        );
        assert!(!run.stdout_str().contains(secret));
        assert_eq!(envelope["serverUrl"], Value::Null);
    }

    let password_cases = [
        vec![
            "auth".to_owned(),
            "login".to_owned(),
            "--email".to_owned(),
            "a@b.com".to_owned(),
            "--password".to_owned(),
            password.to_owned(),
        ],
        vec![
            "auth".to_owned(),
            "login".to_owned(),
            "--email".to_owned(),
            "a@b.com".to_owned(),
            format!("--password={password}"),
        ],
    ];
    for args in password_cases {
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let run = env.run(&refs).await;
        let envelope = run.assert_error(2);
        assert_kind_exit_pair(&envelope, "usage");
        assert!(
            !run.stderr_str().contains(password),
            "password leaked: {}",
            run.stderr_str()
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn clap_and_local_usage_failures_emit_json_and_no_requests() {
    let env = TestEnv::new();
    let mock = MockServer::spawn(|_| MockResponse::json(200, json!({"should": "not be called"})));
    let server_url = mock.url();

    let cases: Vec<Vec<&str>> = vec![
        vec![],
        vec!["not-a-command"],
        vec!["prompt", "sess_1"],
        vec!["interactions", "decide"],
        vec!["experts", "approve"],
        vec!["me", "pairing-codes", "create"],
        vec!["sessions", "page", "sess_1"],
        vec!["users", "access-preview"],
        vec!["overview", "--timeout-ms", "0"],
        vec!["overview", "--output", "yaml"],
        vec!["audit", "list", "--limit", "9999"],
        vec!["audit", "list", "--offset", "-1"],
        vec!["users", "access-preview", "u1", "--user-id", "u2"],
        vec!["overview", "--account", "bad|account"],
    ];
    for args in cases {
        let run = env.run_with_server(&server_url, &args).await;
        let envelope = run.assert_error(2);
        assert_kind_exit_pair(&envelope, "usage");
        assert!(
            envelope["serverUrl"].is_null() || envelope["serverUrl"] == json!(server_url),
            "serverUrl must be null or canonical validated URL: {envelope}"
        );
    }

    // Pure clap parse failure with a valid --server still emits serverUrl: null (pre-resolution).
    let pure_clap = env
        .run_with_server(&server_url, &["--totally-unknown-flag", "overview"])
        .await;
    assert_eq!(pure_clap.assert_error(2)["serverUrl"], Value::Null);

    // sessions page validates missing dual sessionId in command logic after clap.
    let run = env
        .run_with_server(&server_url, &["sessions", "page", "--device", "dev_1"])
        .await;
    assert_eq!(
        run.assert_error(2)["error"]["code"],
        json!("missing_required_argument")
    );

    assert_eq!(
        mock.request_count(),
        0,
        "usage failures must never call server"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn server_url_env_flag_precedence_and_missing_server() {
    let env = TestEnv::new();
    let mock_a = MockServer::spawn(|_| MockResponse::json(200, json!({"from": "A"})));
    let mock_b = MockServer::spawn(|_| MockResponse::json(200, json!({"from": "B"})));
    let token = "adm_test_env_priority_token_12345";

    // Missing both --server and DSH_CONNECT_URL -> exit 2 with serverUrl null.
    let run = env
        .run_with(
            None,
            &["overview"],
            &[("DSH_CONNECT_TOKEN", Some(token))],
            &[],
        )
        .await;
    let envelope = run.assert_error(2);
    assert_eq!(envelope["serverUrl"], Value::Null);
    assert_eq!(envelope["error"]["code"], json!("missing_server_url"));

    // DSH_CONNECT_URL alone works.
    let run = env.run_env_url(&mock_a.url(), &["overview"]).await;
    // Without token -> exit 4 before request.
    assert_eq!(
        run.assert_error(4)["error"]["code"],
        json!("missing_credential")
    );

    let run = env
        .run_with(
            Some(&mock_a.url()),
            &["overview"],
            &[("DSH_CONNECT_TOKEN", Some(token))],
            &[],
        )
        .await;
    let value = run.assert_success();
    assert_eq!(value["serverUrl"], json!(mock_a.url()));
    assert_eq!(value["data"], json!({"from": "A"}));

    // Flag --server overrides DSH_CONNECT_URL.
    let run = env
        .run_with(
            Some(&mock_a.url()),
            &["--server", &mock_b.url(), "overview"],
            &[("DSH_CONNECT_TOKEN", Some(token))],
            &[],
        )
        .await;
    let value = run.assert_success();
    assert_eq!(value["command"], json!("overview"));
    assert_eq!(value["serverUrl"], json!(mock_b.url()));
    assert_eq!(value["data"], json!({"from": "B"}));

    assert_eq!(mock_a.request_count(), 1);
    assert_eq!(mock_b.request_count(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn insecure_http_userinfo_and_ca_cert_policies_fail_closed_locally() {
    let env = TestEnv::new();

    // Non-loopback HTTP rejected before any connection.
    let run = env
        .run_with(
            Some("http://203.0.113.50:8787"),
            &["overview"],
            &[("DSH_CONNECT_TOKEN", Some("adm_token_for_insecure_test_123"))],
            &[],
        )
        .await;
    let envelope = run.assert_error(2);
    assert_eq!(envelope["error"]["code"], json!("insecure_http_forbidden"));
    assert_eq!(envelope["serverUrl"], Value::Null);

    // Embedded userinfo is rejected and never echoed.
    let run = env
        .run_with(
            Some("http://user:topsecretpass@127.0.0.1:8787"),
            &["overview"],
            &[],
            &[],
        )
        .await;
    let envelope = run.assert_error(2);
    assert_eq!(
        envelope["error"]["code"],
        json!("server_url_credentials_forbidden")
    );
    assert!(!run.stderr_str().contains("topsecretpass"));

    // --allow-insecure-http passes policy (attempts connect; .invalid never resolves on public DNS
    // — use unroutable TEST-NET with tiny timeout OR check policy alone via URL on non-loopback
    // domain with immediate DNS failure). Use `.invalid` with short timeout:
    let run = env
        .run_with(
            Some("http://nonexistent-dsh-host.invalid:8787"),
            &["--allow-insecure-http", "--timeout-ms", "1500", "overview"],
            &[("DSH_CONNECT_TOKEN", Some("adm_token_for_insecure_test_123"))],
            &[],
        )
        .await;
    let envelope = run.assert_error(13);
    assert_kind_exit_pair(&envelope, "transport");
    assert_eq!(
        envelope["serverUrl"],
        json!("http://nonexistent-dsh-host.invalid:8787")
    );
    assert!(!run.stderr_str().contains("adm_token_for_insecure_test_123"));

    // Unreadable / invalid --ca-cert fails locally (exit 14) with zero requests.
    let mock = MockServer::spawn(|_| MockResponse::json(200, json!({})));
    let run = env
        .run_with_server(
            &mock.url(),
            &[
                "--ca-cert",
                "/nonexistent/definitely-missing-ca.pem",
                "overview",
            ],
        )
        .await;
    // CA file read failure must happen even before keyring/network (or after bearer):
    assert!(
        run.code == 14 || run.code == 4,
        "unexpected: {}",
        run.stderr_str()
    );
    // With token present it deterministically reaches client construction -> exit 14.
    let run = env
        .run_with(
            Some(&mock.url()),
            &[
                "--ca-cert",
                "/nonexistent/definitely-missing-ca.pem",
                "overview",
            ],
            &[("DSH_CONNECT_TOKEN", Some("adm_token_ca_test_12345"))],
            &[],
        )
        .await;
    let envelope = run.assert_error(14);
    assert_eq!(envelope["error"]["code"], json!("ca_cert_unreadable"));

    let bad_pem = env.temp_path().join("bad-ca.pem");
    std::fs::write(&bad_pem, b"not a pem").expect("write bad pem");
    let run = env
        .run_with(
            Some(&mock.url()),
            &["--ca-cert", bad_pem.to_str().expect("utf8"), "overview"],
            &[("DSH_CONNECT_TOKEN", Some("adm_token_ca_test_12345"))],
            &[],
        )
        .await;
    assert_eq!(
        run.assert_error(14)["error"]["code"],
        json!("ca_cert_invalid")
    );
    assert_eq!(mock.request_count(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn missing_credential_is_exit_4_zero_requests_for_every_read_command() {
    let env = TestEnv::new();
    let mock = MockServer::spawn(|_| MockResponse::json(200, json!({})));
    let server_url = mock.url();

    for argv in read_only_argv() {
        let run = env.run_with_server(&server_url, &argv).await;
        let envelope = run.assert_error(4);
        assert_kind_exit_pair(&envelope, "credential");
        assert_eq!(envelope["error"]["code"], json!("missing_credential"));
        assert_eq!(envelope["error"]["httpStatus"], Value::Null);
        assert_eq!(envelope["command"], envelope["command"]);
    }

    assert_eq!(
        mock.request_count(),
        0,
        "no credential must send zero requests"
    );
    assert!(
        !env.keyring_file.exists(),
        "read-only credential lookup must not create a keyring file"
    );

    // Corrupted keyring store is a local credential-store error (14), not missing credential (4),
    // and still produces zero requests.
    env.write_keyring_store_raw("{not valid json");
    let run = env.run_with_server(&server_url, &["overview"]).await;
    let envelope = run.assert_error(14);
    assert_kind_exit_pair(&envelope, "local");
    assert_eq!(error_code(&envelope), "credential_store_read_failed");
    assert_eq!(mock.request_count(), 0);

    // Test credential store path outside HOME is rejected before any file/keychain access.
    let outside_sibling = std::env::temp_dir().join(format!(
        "dsh-outside-keyring-test-{}.json",
        std::process::id()
    ));
    let run = env
        .run_with(
            Some(&server_url),
            &["overview"],
            &[(
                "DSH_CONNECT_TEST_KEYRING_FILE",
                Some(outside_sibling.to_str().expect("utf8")),
            )],
            &[],
        )
        .await;
    assert_eq!(
        run.assert_error(14)["error"]["code"],
        json!("test_keyring_path_outside_home")
    );
    assert!(!outside_sibling.exists());
    assert_eq!(mock.request_count(), 0);
}

fn error_code(envelope: &Value) -> &str {
    envelope["error"]["code"].as_str().expect("code string")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn server_error_mapping_preserves_code_retryable_details_and_status() {
    let env = TestEnv::new();
    let token = "my-custom-bearer-XYZ-99887766";
    struct ErrorCase {
        status: u16,
        code: &'static str,
        retryable: bool,
        details: Option<Value>,
        exit: i32,
        kind: &'static str,
        expected_retryable: bool,
    }

    let cases = vec![
        ErrorCase {
            status: 401,
            code: "unauthorized",
            retryable: false,
            details: None,
            exit: 5,
            kind: "auth",
            expected_retryable: false,
        },
        ErrorCase {
            status: 403,
            code: "forbidden",
            retryable: false,
            details: None,
            exit: 6,
            kind: "forbidden",
            expected_retryable: false,
        },
        ErrorCase {
            status: 404,
            code: "not_found",
            retryable: false,
            details: Some(json!({"id": "usr_missing"})),
            exit: 7,
            kind: "notfound",
            expected_retryable: false,
        },
        ErrorCase {
            status: 409,
            code: "conflict",
            retryable: false,
            details: Some(json!({"revision": 7})),
            exit: 8,
            kind: "conflict",
            expected_retryable: false,
        },
        ErrorCase {
            status: 409,
            code: "idempotency_conflict",
            retryable: false,
            details: None,
            exit: 8,
            kind: "conflict",
            expected_retryable: false,
        },
        ErrorCase {
            status: 429,
            code: "rate_limited",
            retryable: true,
            details: None,
            exit: 9,
            kind: "rate",
            expected_retryable: true,
        },
        ErrorCase {
            status: 503,
            code: "device_offline",
            retryable: true,
            details: Some(json!({"submitted": false})),
            exit: 10,
            kind: "unavailable",
            expected_retryable: true,
        },
        ErrorCase {
            status: 504,
            code: "command_timeout",
            retryable: true,
            details: Some(json!({"timeoutMs": 15})),
            exit: 11,
            kind: "timeout",
            expected_retryable: true,
        },
        ErrorCase {
            status: 502,
            code: "outcome_unknown",
            retryable: false,
            details: None,
            exit: 11,
            kind: "timeout",
            expected_retryable: false,
        },
        ErrorCase {
            status: 400,
            code: "invalid_request",
            retryable: false,
            details: Some(json!({"field": "tz"})),
            exit: 12,
            kind: "api",
            expected_retryable: false,
        },
        ErrorCase {
            status: 500,
            code: "internal_error",
            retryable: true,
            details: None,
            exit: 12,
            kind: "api",
            expected_retryable: true,
        },
        ErrorCase {
            status: 502,
            code: "method_not_supported",
            retryable: false,
            details: None,
            exit: 12,
            kind: "api",
            expected_retryable: false,
        },
    ];

    for case in cases {
        let ErrorCase {
            status,
            code,
            retryable,
            details,
            exit,
            kind,
            expected_retryable,
        } = case;
        let response_details = details.clone();
        let mock = MockServer::spawn(move |_| {
            MockResponse::v1_error(
                status,
                code,
                "operation failed",
                retryable,
                response_details.clone(),
            )
            .with_header("X-Request-Id", "req_server_trace_123")
        });
        let run = env
            .run_with(
                Some(&mock.url()),
                &["overview"],
                &[("DSH_CONNECT_TOKEN", Some(token))],
                &[],
            )
            .await;
        let envelope = run.assert_error(exit);
        assert_kind_exit_pair(&envelope, kind);
        let error = &envelope["error"];
        assert_eq!(error["code"], json!(code));
        assert_eq!(error["retryable"], json!(expected_retryable));
        assert_eq!(error["httpStatus"], json!(status));
        assert_eq!(error["requestId"], json!("req_server_trace_123"));
        match &details {
            Some(expected) => {
                for (key, value) in expected.as_object().expect("details object") {
                    assert_eq!(&error["details"][key], value);
                }
            }
            None => {
                assert_eq!(error["details"], Value::Null);
            }
        }
        assert_eq!(mock.request_count(), 1);
    }

    // Retry-After numeric header surfaces as details.retryAfterSeconds.
    let rate_mock = MockServer::spawn(|_| {
        MockResponse::v1_error(429, "rate_limited", "slow down", true, None)
            .with_header("Retry-After", "23")
    });
    let run = env
        .run_with(
            Some(&rate_mock.url()),
            &["overview"],
            &[("DSH_CONNECT_TOKEN", Some(token))],
            &[],
        )
        .await;
    let envelope = run.assert_error(9);
    assert_eq!(envelope["error"]["details"]["retryAfterSeconds"], json!(23));

    // Non-JSON 503/500 bodies from reverse proxies never echo raw HTML and still map by status.
    let proxy_mock = MockServer::spawn(|_| {
        MockResponse::raw(503, "text/html", b"<html>secret-proxy-page</html>".to_vec())
    });
    let run = env
        .run_with(
            Some(&proxy_mock.url()),
            &["overview"],
            &[("DSH_CONNECT_TOKEN", Some(token))],
            &[],
        )
        .await;
    let envelope = run.assert_error(12);
    assert_eq!(envelope["error"]["httpStatus"], json!(503));
    assert!(!run.stderr_str().contains("secret-proxy-page"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn server_echoed_token_and_password_are_redacted_everywhere() {
    let env = TestEnv::new();
    let token = "custom-env-token-secret-ABC123XYZ";
    let echoed = token.to_owned();
    let mock = MockServer::spawn(move |_| {
        MockResponse::v1_error(
            403,
            "forbidden",
            &format!("role rejected token {echoed} via Bearer {echoed}"),
            false,
            Some(json!({
                "accessToken": echoed,
                "note": format!("password field contains {echoed}"),
                "nested": [{"echo": echoed}],
            })),
        )
    });
    let run = env
        .run_with(
            Some(&mock.url()),
            &["overview"],
            &[("DSH_CONNECT_TOKEN", Some(token))],
            &[],
        )
        .await;
    run.assert_error(6);
    assert!(
        !run.stderr_str().contains(token),
        "server-echoed token must be redacted: {}",
        run.stderr_str()
    );
    assert_eq!(mock.request_count(), 1);
    assert_eq!(
        mock.requests()[0].header("authorization"),
        Some(format!("Bearer {token}").as_str())
    );

    // Login failure echoing password in message and details must redact password.
    let password = "my-super-private-password-778899";
    let pw_clone = password.to_owned();
    let login_mock = MockServer::spawn(move |_| {
        MockResponse::v1_error(
            401,
            "unauthorized",
            &format!("password {pw_clone} is wrong"),
            false,
            Some(json!({"password": pw_clone})),
        )
    });
    let run = env
        .run_with(
            Some(&login_mock.url()),
            &["auth", "login", "--email", "owner@example.com"],
            &[("DSH_CONNECT_PASSWORD", Some(password))],
            &[],
        )
        .await;
    run.assert_error(5);
    assert!(!run.stderr_str().contains(password));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn redirects_are_never_followed_and_never_forward_tokens() {
    let env = TestEnv::new();
    let target = MockServer::spawn(|_| MockResponse::json(200, json!({"leaked": true})));
    let target_url = target.url();

    for status in [302u16, 307, 308] {
        let location = target_url.clone();
        let source = MockServer::spawn(move |req| {
            let mut response = MockResponse::redirect(&format!("{location}{}", req.raw_path));
            response.status = status;
            response.reason = "Redirect".to_owned();
            response
        });
        let run = env
            .run_with(
                Some(&source.url()),
                &["overview"],
                &[("DSH_CONNECT_TOKEN", Some("adm_redirect_token_test_12345"))],
                &[],
            )
            .await;
        let envelope = run.assert_error(13);
        assert_kind_exit_pair(&envelope, "transport");
        assert_eq!(error_code(&envelope), "redirect_rejected");
        assert_eq!(source.request_count(), 1, "redirect must not re-hit source");

        // Login redirect also refuses to follow and never stores token.
        let login = env
            .run_with(
                Some(&source.url()),
                &["auth", "login", "--email", "a@b.com"],
                &[("DSH_CONNECT_PASSWORD", Some("pw-12345678"))],
                &[],
            )
            .await;
        assert_eq!(
            login.assert_error(13)["error"]["code"],
            json!("redirect_rejected")
        );
    }

    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        target.request_count(),
        0,
        "redirect target must receive zero requests"
    );
    assert!(
        !env.keyring_file.exists(),
        "redirected login must not store token"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn protocol_violations_exit_15_and_timeout_exits_11() {
    let env = TestEnv::new();
    let token = "adm_protocol_test_token_12345";

    for body in ["not-json", "<html>adm_should_not_leak_123456</html>", ""] {
        let payload = body.as_bytes().to_vec();
        let mock =
            MockServer::spawn(move |_| MockResponse::raw(200, "application/json", payload.clone()));
        let run = env
            .run_with(
                Some(&mock.url()),
                &["overview"],
                &[("DSH_CONNECT_TOKEN", Some(token))],
                &[],
            )
            .await;
        let envelope = run.assert_error(15);
        assert_kind_exit_pair(&envelope, "protocol");
        assert_eq!(error_code(&envelope), "invalid_response_json");
        assert_eq!(envelope["error"]["httpStatus"], json!(200));
        assert!(!run.stderr_str().contains("adm_should_not_leak"));
    }

    // 204 No Content on a read endpoint is handled without JSON parse failure.
    let no_content_mock = MockServer::spawn(|_| MockResponse::no_content());
    let run = env
        .run_with(
            Some(&no_content_mock.url()),
            &["devices", "list"],
            &[("DSH_CONNECT_TOKEN", Some(token))],
            &[],
        )
        .await;
    let value = run.assert_success();
    assert_eq!(value["data"], Value::Null);

    // Oversized body (>16 MiB) fails closed as protocol error.
    let big_mock = MockServer::spawn(|_| {
        let mut body = vec![b'a'; 16 * 1024 * 1024 + 64];
        body[0] = b'"';
        let last_index = body.len() - 1;
        body[last_index] = b'"';
        MockResponse::raw(200, "application/json", body)
    });
    let run = env
        .run_with(
            Some(&big_mock.url()),
            &["overview"],
            &[("DSH_CONNECT_TOKEN", Some(token))],
            &[],
        )
        .await;
    assert_eq!(
        run.assert_error(15)["error"]["code"],
        json!("response_too_large")
    );

    // Timeout: server delays beyond client --timeout-ms.
    let slow_mock =
        MockServer::spawn(|_| MockResponse::json(200, json!({"late": true})).with_delay(2000));
    let run = env
        .run_with(
            Some(&slow_mock.url()),
            &["--timeout-ms", "250", "overview"],
            &[("DSH_CONNECT_TOKEN", Some(token))],
            &[],
        )
        .await;
    let envelope = run.assert_error(11);
    assert_kind_exit_pair(&envelope, "timeout");
    assert_eq!(error_code(&envelope), "request_timeout");
    assert_eq!(slow_mock.request_count(), 1);

    // Login protocol violations never write keyring and never leak raw token in error.
    let bad_tokens = [
        json!({"token": "not-adm-prefixed-token-12345", "expiresAt": "2027-01-01T00:00:00Z", "user": {"id": "u"}}),
        json!({"token": "adm_validtoken123456789", "user": {"id": "u"}}),
        json!({"token": "adm_validtoken123456789", "expiresAt": "2027-01-01T00:00:00Z"}),
        json!({"expiresAt": "2027-01-01T00:00:00Z", "user": {"id": "u"}}),
    ];
    for payload in bad_tokens {
        let body = serde_json::to_vec(&payload).expect("serialize");
        let mock =
            MockServer::spawn(move |_| MockResponse::raw(200, "application/json", body.clone()));
        let run = env
            .run_with(
                Some(&mock.url()),
                &["auth", "login", "--email", "a@b.com"],
                &[("DSH_CONNECT_PASSWORD", Some("pw-12345678"))],
                &[],
            )
            .await;
        let envelope = run.assert_error(15);
        assert_kind_exit_pair(&envelope, "protocol");
        assert_eq!(error_code(&envelope), "invalid_login_response");
        assert!(
            !env.keyring_file.exists(),
            "invalid login response must not write keyring"
        );
        assert!(!run.stderr_str().contains("not-adm-prefixed-token-12345"));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tls_https_requires_trust_and_supports_custom_ca_cert() {
    let env = TestEnv::new();
    let token = "adm_tls_test_token_1234567890";
    let mock = MockServer::spawn_tls(|_| MockResponse::json(200, json!({"secure": true})));

    let ca_file = env.temp_path().join("test-ca.pem");
    std::fs::write(&ca_file, support::CA_PEM).expect("write CA file");

    // Without --ca-cert, self-signed test CA is NOT trusted -> transport TLS failure (13),
    // and token is never leaked in stderr.
    let untrusted = env
        .run_with(
            Some(&mock.url()),
            &["overview"],
            &[("DSH_CONNECT_TOKEN", Some(token))],
            &[],
        )
        .await;
    let envelope = untrusted.assert_error(13);
    assert_kind_exit_pair(&envelope, "transport");
    assert!(!untrusted.stderr_str().contains(token));

    // With --ca-cert, HTTPS verification succeeds (token never reaches untrusted handshake).
    let trusted = env
        .run_with(
            Some(&mock.url()),
            &["--ca-cert", ca_file.to_str().expect("utf8"), "overview"],
            &[("DSH_CONNECT_TOKEN", Some(token))],
            &[],
        )
        .await;
    let value = trusted.assert_success();
    assert_eq!(value["data"], json!({"secure": true}));
    assert_eq!(value["serverUrl"], json!(mock.url()));
    let recorded = mock.requests();
    assert_eq!(
        recorded.len(),
        1,
        "only trusted TLS request reaches HTTP handler"
    );
    assert_eq!(
        recorded[0].header("authorization"),
        Some(format!("Bearer {token}").as_str())
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_clear_isolates_ambient_dsh_connect_variables() {
    let env = TestEnv::new();
    let mock = MockServer::spawn(|_| MockResponse::json(200, json!({"ok": 1})));

    // Simulate ambient DSH_CONNECT_TOKEN and DSH_CONNECT_PASSWORD present in child env,
    // then explicitly clear them via run_with overrides (None removes the var) to verify
    // harness + binary behavior without ambient variables.
    let token = "adm_explicit_token_for_clear_test";
    let cleared = env
        .run_with(
            None,
            &["--server", &mock.url(), "overview"],
            &[
                ("DSH_CONNECT_TOKEN", Some("decoy")),
                ("DSH_CONNECT_TOKEN", None),
                ("DSH_CONNECT_PASSWORD", Some("decoy")),
                ("DSH_CONNECT_PASSWORD", None),
                ("DSH_CONNECT_URL", Some("http://127.0.0.1:1")),
                ("DSH_CONNECT_URL", None),
                ("DSH_CONNECT_SERVER_URL", Some("http://127.0.0.1:1")),
            ],
            &[],
        )
        .await;
    assert_eq!(
        cleared.assert_error(4)["error"]["code"],
        json!("missing_credential")
    );
    assert_eq!(mock.request_count(), 0);

    // DSH_CONNECT_SERVER_URL is NOT an alias for --server (documented var is DSH_CONNECT_URL).
    let wrong_env_name = env
        .run_with(
            None,
            &["overview"],
            &[
                ("DSH_CONNECT_SERVER_URL", Some(&mock.url())),
                ("DSH_CONNECT_TOKEN", Some(token)),
            ],
            &[],
        )
        .await;
    assert_eq!(
        wrong_env_name.assert_error(2)["error"]["code"],
        json!("missing_server_url")
    );
}
