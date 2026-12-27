//! Real-process `auth login` / `auth status` / `auth logout` closed-loop tests.

mod support;

use std::collections::BTreeMap;

use serde_json::{Value, json};
use support::{MockResponse, MockServer, TestEnv};

const ISSUED_TOKEN: &str = "adm_issued_session_token_0123456789abcdef";
const SECOND_TOKEN: &str = "adm_second_session_token_fedcba9876543210";

fn login_response(token: &str) -> Value {
    json!({
        "token": token,
        "expiresAt": "2027-01-01T00:00:00Z",
        "user": {
            "id": "usr_owner1",
            "email": "owner@example.com",
            "displayName": "Owner",
            "role": "owner",
            "status": "active",
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-01T00:00:00Z"
        }
    })
}

fn stored_entries(env: &TestEnv) -> BTreeMap<String, BTreeMap<String, String>> {
    match std::fs::read_to_string(&env.keyring_file) {
        Ok(raw) => serde_json::from_str(&raw).expect("keyring file JSON"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
        Err(error) => panic!("read keyring file: {error}"),
    }
}

fn stored_token_for(env: &TestEnv, origin: &str, account: &str) -> Option<String> {
    stored_entries(env)
        .get("lxyapp.dsh-connect")
        .and_then(|entries| entries.get(&format!("{origin}|{account}")))
        .cloned()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn login_keyring_status_overview_logout_closed_loop() {
    let env = TestEnv::new();
    let current_token = std::sync::Arc::new(std::sync::Mutex::new(ISSUED_TOKEN.to_owned()));
    let login_password = "correct-horse-battery-staple-99";
    let expected_password = login_password.to_owned();

    let mock = MockServer::spawn(
        move |req| match (req.method.as_str(), req.raw_path.as_str()) {
            ("POST", "/v1/admin/auth/login") => {
                assert_eq!(
                    req.header("authorization"),
                    None,
                    "login must not send a bearer token"
                );
                assert!(
                    req.header("content-type")
                        .is_some_and(|ct| ct.contains("application/json"))
                );
                let body = req.json_body();
                assert_eq!(body["email"], json!("owner@example.com"));
                assert_eq!(body["password"], json!(expected_password));
                assert_eq!(
                    body.as_object().expect("body object").len(),
                    2,
                    "login body must be strict email+password"
                );
                MockResponse::json(200, login_response(ISSUED_TOKEN))
            }
            ("POST", "/v1/admin/auth/logout") => {
                let token = current_token.lock().expect("token lock").clone();
                if req.header("authorization") == Some(format!("Bearer {token}").as_str()) {
                    MockResponse::no_content()
                } else {
                    MockResponse::v1_error(401, "unauthorized", "wrong token", false, None)
                }
            }
            ("GET", "/v1/admin/auth/me") | ("GET", "/v1/admin/overview") => {
                let token = current_token.lock().expect("token lock").clone();
                if req.header("authorization") == Some(format!("Bearer {token}").as_str()) {
                    if req.raw_path.ends_with("/me") {
                        MockResponse::json(200, login_response(ISSUED_TOKEN)["user"].clone())
                    } else {
                        MockResponse::json(200, json!({"devices": {"total": 3}}))
                    }
                } else {
                    MockResponse::v1_error(401, "unauthorized", "bad session token", false, None)
                }
            }
            _ => MockResponse::v1_error(404, "not_found", "unexpected route", false, None),
        },
    );
    let server_url = mock.url();

    // 1. Missing password fails locally with exit 4 and zero requests.
    let missing_pw = env
        .run_with(
            Some(&server_url),
            &["auth", "login", "--email", "owner@example.com"],
            &[],
            &[],
        )
        .await;
    assert_eq!(
        missing_pw.assert_error(4)["error"]["code"],
        json!("missing_password")
    );
    assert_eq!(
        mock.request_count(),
        0,
        "missing password must send zero requests"
    );

    // 2. Default auth login with --password-stdin stores in keyring; stdout has NO token.
    let run = env
        .run_with(
            Some(&server_url),
            &[
                "auth",
                "login",
                "--email",
                "owner@example.com",
                "--password-stdin",
            ],
            &[],
            format!("{login_password}\n").as_bytes(),
        )
        .await;
    let value = run.assert_success();
    assert_eq!(value["command"], json!("auth.login"));
    assert_eq!(value["serverUrl"], json!(server_url));
    assert_eq!(value["data"]["credentialStored"], json!(true));
    assert_eq!(value["data"]["tokenPrinted"], json!(false));
    assert_eq!(value["data"]["credentialSource"], json!("keyring"));
    assert!(
        value["data"].get("token").is_none(),
        "token must not appear in default login data"
    );
    assert!(
        !run.stdout_str().contains(ISSUED_TOKEN) && !run.stderr_str().contains(ISSUED_TOKEN),
        "default login stdout/stderr must never leak token"
    );
    assert!(!run.stdout_str().contains(login_password));

    // Keyring file content and 0600 permissions verified.
    assert_eq!(
        stored_token_for(&env, &server_url, "default").as_deref(),
        Some(ISSUED_TOKEN)
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&env.keyring_file)
            .expect("metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "credential store file must be 0600");
    }

    // 2. auth status without env token reads keyring (credentialSource = keyring).
    let status = env.run_with_server(&server_url, &["auth", "status"]).await;
    let status_json = status.assert_success();
    assert_eq!(status_json["command"], json!("auth.status"));
    assert_eq!(status_json["data"]["credentialSource"], json!("keyring"));
    assert_eq!(status_json["data"]["user"]["id"], json!("usr_owner1"));
    assert!(!status.stdout_str().contains(ISSUED_TOKEN));

    // 3. Env token overrides keyring; credentialSource = env.
    let env_token = "adm_env_override_token_555566667777";
    let env_status = env
        .run_with(
            Some(&server_url),
            &["auth", "status"],
            &[("DSH_CONNECT_TOKEN", Some(env_token))],
            &[],
        )
        .await;
    // Server expects stored token, so env override token gets 401 -> proves env was actually sent!
    assert_eq!(
        env_status.assert_error(5)["error"]["code"],
        json!("unauthorized")
    );

    // 4. overview uses keyring token and succeeds.
    let overview = env.run_with_server(&server_url, &["overview"]).await;
    assert_eq!(
        overview.assert_success()["data"],
        json!({"devices": {"total": 3}})
    );

    // 5. logout revokes on server (204) and clears local keyring.
    let logout = env.run_with_server(&server_url, &["auth", "logout"]).await;
    let logout_json = logout.assert_success();
    assert_eq!(logout_json["command"], json!("auth.logout"));
    assert_eq!(logout_json["data"]["serverRevoked"], json!(true));
    assert_eq!(logout_json["data"]["serverStatus"], json!(204));
    assert_eq!(logout_json["data"]["clearedLocalCredential"], json!(true));
    assert_eq!(stored_token_for(&env, &server_url, "default"), None);

    // 6. Subsequent overview with no credential -> exit 4 and zero additional requests.
    let before = mock.request_count();
    let after_logout = env.run_with_server(&server_url, &["overview"]).await;
    assert_eq!(
        after_logout.assert_error(4)["error"]["code"],
        json!("missing_credential")
    );
    assert_eq!(
        mock.request_count(),
        before,
        "no requests after local credential cleared"
    );

    // Verify logout request itself was POST with Bearer token and no body.
    let requests = mock.requests();
    let logout_req = requests
        .iter()
        .find(|r| r.raw_path == "/v1/admin/auth/logout")
        .expect("logout request recorded");
    assert_eq!(logout_req.method, "POST");
    assert_eq!(
        logout_req.header("authorization"),
        Some(format!("Bearer {ISSUED_TOKEN}").as_str())
    );
    assert!(logout_req.body.is_empty(), "logout sends no request body");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn login_print_token_prints_without_storing_and_password_sources() {
    let env = TestEnv::new();
    let mock = MockServer::spawn(|req| {
        if req.raw_path != "/v1/admin/auth/login" {
            return MockResponse::v1_error(404, "not_found", "no", false, None);
        }
        let body = req.json_body();
        if body["password"] == "stdin-password-777" {
            MockResponse::json(200, login_response(SECOND_TOKEN))
        } else if body["password"] == "env-password-888" {
            MockResponse::json(200, login_response(ISSUED_TOKEN))
        } else {
            MockResponse::v1_error(
                401,
                "unauthorized",
                "invalid email or password",
                false,
                None,
            )
        }
    });
    let server_url = mock.url();

    // 1. --print-token with --password-stdin prints data.token and does NOT write keyring.
    let run = env
        .run_with(
            Some(&server_url),
            &[
                "auth",
                "login",
                "--email",
                "owner@example.com",
                "--password-stdin",
                "--print-token",
            ],
            &[],
            b"stdin-password-777\n",
        )
        .await;
    let value = run.assert_success();
    assert_eq!(
        value["data"]["token"],
        json!(SECOND_TOKEN),
        "--print-token must print token"
    );
    assert_eq!(value["data"]["credentialStored"], json!(false));
    assert_eq!(value["data"]["tokenPrinted"], json!(true));
    assert_eq!(stored_token_for(&env, &server_url, "default"), None);
    assert!(
        !env.keyring_file.exists(),
        "--print-token must not create a keyring entry/file"
    );

    // Subsequent overview without token -> exit 4, zero requests.
    let before = mock.request_count();
    let overview = env.run_with_server(&server_url, &["overview"]).await;
    assert_eq!(
        overview.assert_error(4)["error"]["code"],
        json!("missing_credential")
    );
    assert_eq!(mock.request_count(), before);

    // --print-token succeeds even when keyring file location is unwritable (inside a regular file path).
    let blocker = env.home.join("blocker-file");
    std::fs::write(&blocker, b"regular file, cannot mkdir").expect("write blocker");
    let impossible_store = blocker.join("sub").join("creds.json");
    let run = env
        .run_with(
            Some(&server_url),
            &[
                "auth",
                "login",
                "--email",
                "owner@example.com",
                "--password-stdin",
                "--print-token",
            ],
            &[(
                "DSH_CONNECT_TEST_KEYRING_FILE",
                Some(impossible_store.to_str().expect("utf8")),
            )],
            b"stdin-password-777\n",
        )
        .await;
    assert_eq!(run.assert_success()["data"]["token"], json!(SECOND_TOKEN));

    // 2. Password via DSH_CONNECT_PASSWORD (without --password-stdin) stores in keyring.
    let run = env
        .run_with(
            Some(&server_url),
            &["auth", "login", "--email", "owner@example.com"],
            &[("DSH_CONNECT_PASSWORD", Some("env-password-888"))],
            &[],
        )
        .await;
    run.assert_success();
    assert_eq!(
        stored_token_for(&env, &server_url, "default").as_deref(),
        Some(ISSUED_TOKEN)
    );

    // 3. --password-stdin takes precedence over DSH_CONNECT_PASSWORD.
    let run = env
        .run_with(
            Some(&server_url),
            &[
                "auth",
                "login",
                "--email",
                "owner@example.com",
                "--password-stdin",
                "--print-token",
            ],
            &[("DSH_CONNECT_PASSWORD", Some("wrong-decoy-env-password"))],
            b"stdin-password-777\n",
        )
        .await;
    assert_eq!(run.assert_success()["data"]["token"], json!(SECOND_TOKEN));

    // 4. Keyring store write failure (unwritable parent) returns local exit 14 and leaks no token.
    let run = env
        .run_with(
            Some(&server_url),
            &["auth", "login", "--email", "owner@example.com"],
            &[
                ("DSH_CONNECT_PASSWORD", Some("env-password-888")),
                (
                    "DSH_CONNECT_TEST_KEYRING_FILE",
                    Some(impossible_store.to_str().expect("utf8")),
                ),
            ],
            &[],
        )
        .await;
    let envelope = run.assert_error(14);
    assert_eq!(envelope["error"]["kind"], json!("local"));
    assert_eq!(
        envelope["error"]["code"],
        json!("credential_store_write_failed")
    );
    assert!(
        !run.stderr_str().contains(ISSUED_TOKEN),
        "issued token must never leak on write failure"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn account_and_origin_scope_keyring_entries() {
    let env = TestEnv::new();
    let mock = MockServer::spawn(|_| MockResponse::json(200, login_response(ISSUED_TOKEN)));
    let server_url = mock.url();

    // Login under custom account "ops".
    let run = env
        .run_with(
            Some(&server_url),
            &[
                "--account",
                "ops",
                "auth",
                "login",
                "--email",
                "owner@example.com",
            ],
            &[("DSH_CONNECT_PASSWORD", Some("pw-12345678"))],
            &[],
        )
        .await;
    run.assert_success();
    assert!(stored_token_for(&env, &server_url, "ops").is_some());

    // Default account cannot see ops token -> exit 4, zero requests to a fresh mock.
    let other_mock = MockServer::spawn(|_| MockResponse::json(200, json!({})));
    let run = env.run_with_server(&other_mock.url(), &["overview"]).await;
    assert_eq!(
        run.assert_error(4)["error"]["code"],
        json!("missing_credential")
    );

    // Same origin but default account also misses ops token.
    let before = mock.request_count();
    let run = env.run_with_server(&server_url, &["overview"]).await;
    assert_eq!(
        run.assert_error(4)["error"]["code"],
        json!("missing_credential")
    );
    assert_eq!(mock.request_count(), before);

    // --account ops finds it and calls server with stored token (server returns login-shaped JSON,
    // pass-through works for overview mock).
    let run = env
        .run_with(
            Some(&server_url),
            &["--account", "ops", "overview"],
            &[],
            &[],
        )
        .await;
    run.assert_success();
    assert_eq!(
        mock.requests()
            .last()
            .expect("request")
            .header("authorization"),
        Some(format!("Bearer {ISSUED_TOKEN}").as_str())
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn logout_401_and_500_and_network_failure_semantics() {
    // Case A: server 401 on logout -> ok:true, local cleared, serverRevoked=false, serverStatus=401.
    let env = TestEnv::new();
    let mock = MockServer::spawn(|req| match req.raw_path.as_str() {
        "/v1/admin/auth/login" => MockResponse::json(200, login_response(ISSUED_TOKEN)),
        "/v1/admin/auth/logout" => {
            MockResponse::v1_error(401, "unauthorized", "session invalid", false, None)
        }
        _ => MockResponse::json(200, json!({})),
    });
    let server_url = mock.url();
    env.run_with(
        Some(&server_url),
        &["auth", "login", "--email", "a@b.com"],
        &[("DSH_CONNECT_PASSWORD", Some("pw-12345678"))],
        &[],
    )
    .await
    .assert_success();

    let logout = env.run_with_server(&server_url, &["auth", "logout"]).await;
    let envelope = logout.assert_success();
    assert_eq!(envelope["data"]["serverRevoked"], json!(false));
    assert_eq!(envelope["data"]["serverStatus"], json!(401));
    assert_eq!(envelope["data"]["clearedLocalCredential"], json!(true));
    assert_eq!(stored_token_for(&env, &server_url, "default"), None);

    // Case B: server 500 on logout -> non-zero exit (12), stdout EMPTY,
    // error.details.clearedLocalCredential == true, AND local keyring still cleared.
    let mock500 = MockServer::spawn(|req| match req.raw_path.as_str() {
        "/v1/admin/auth/login" => MockResponse::json(200, login_response(ISSUED_TOKEN)),
        "/v1/admin/auth/logout" => MockResponse::v1_error(
            500,
            "internal_error",
            "could not revoke session",
            true,
            None,
        ),
        _ => MockResponse::json(200, json!({})),
    });
    let url500 = mock500.url();
    env.run_with(
        Some(&url500),
        &["auth", "login", "--email", "a@b.com"],
        &[("DSH_CONNECT_PASSWORD", Some("pw-12345678"))],
        &[],
    )
    .await
    .assert_success();

    let logout500 = env.run_with_server(&url500, &["auth", "logout"]).await;
    let err500 = logout500.assert_error(12);
    assert_eq!(err500["error"]["code"], json!("internal_error"));
    assert_eq!(
        err500["error"]["details"]["clearedLocalCredential"],
        json!(true)
    );
    assert_eq!(stored_token_for(&env, &url500, "default"), None);
    // Local credential is gone: overview sends zero requests and exits 4.
    let before = mock500.request_count();
    let overview = env.run_with_server(&url500, &["overview"]).await;
    overview.assert_error(4);
    assert_eq!(mock500.request_count(), before);

    // Case C: network failure on logout (server listener closed) -> non-zero exit (13 transport),
    // stdout empty, details.clearedLocalCredential == true, local keyring cleared.
    let env_net = TestEnv::new();
    let mock_net = MockServer::spawn(|_| MockResponse::json(200, login_response(ISSUED_TOKEN)));
    let url_net = mock_net.url();
    env_net
        .run_with(
            Some(&url_net),
            &["auth", "login", "--email", "a@b.com"],
            &[("DSH_CONNECT_PASSWORD", Some("pw-12345678"))],
            &[],
        )
        .await
        .assert_success();
    mock_net.close_listener().await;

    let logout_net = env_net.run_with_server(&url_net, &["auth", "logout"]).await;
    assert_ne!(
        logout_net.code, 0,
        "network failure on logout must be non-zero"
    );
    assert!(
        logout_net.stdout.is_empty(),
        "stdout must be empty on logout failure"
    );
    let err_net: Value =
        serde_json::from_str(logout_net.stderr_str().trim_end()).expect("json error");
    assert_eq!(err_net["ok"], json!(false));
    assert_eq!(
        err_net["error"]["details"]["clearedLocalCredential"],
        json!(true)
    );
    assert_eq!(stored_token_for(&env_net, &url_net, "default"), None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn logout_local_keyring_delete_failure_is_not_hidden_by_server_204() {
    let env = TestEnv::new();
    let mock = MockServer::spawn(|req| match req.raw_path.as_str() {
        "/v1/admin/auth/login" => MockResponse::json(200, login_response(ISSUED_TOKEN)),
        "/v1/admin/auth/logout" => MockResponse::no_content(),
        _ => MockResponse::json(200, json!({})),
    });
    let server_url = mock.url();
    env.run_with(
        Some(&server_url),
        &["auth", "login", "--email", "a@b.com"],
        &[("DSH_CONNECT_PASSWORD", Some("pw-12345678"))],
        &[],
    )
    .await
    .assert_success();

    // Replace keyring file path with a directory so loading/deleting fails deterministically
    // (EISDIR on read) without relying on process user UID permissions.
    std::fs::remove_file(&env.keyring_file).expect("remove store file");
    std::fs::create_dir(&env.keyring_file).expect("create dir at store path");

    let logout = env.run_with_server(&server_url, &["auth", "logout"]).await;
    let envelope = logout.assert_error(14);
    assert_eq!(envelope["error"]["kind"], json!("local"));
    assert_eq!(
        envelope["error"]["code"],
        json!("credential_store_delete_failed")
    );
    assert_eq!(
        envelope["error"]["details"]["clearedLocalCredential"],
        json!(false)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn logout_without_credential_succeeds_offline_and_env_token_logout_clears_keyring() {
    let env = TestEnv::new();
    let mock = MockServer::spawn(|req| {
        if req.raw_path == "/v1/admin/auth/logout" {
            MockResponse::no_content()
        } else {
            MockResponse::json(200, login_response(ISSUED_TOKEN))
        }
    });
    let server_url = mock.url();

    // No local credential at all -> ok:true offline, zero requests.
    let run = env.run_with_server(&server_url, &["auth", "logout"]).await;
    let value = run.assert_success();
    assert_eq!(value["data"]["serverRevoked"], json!(false));
    assert_eq!(value["data"]["hadCredential"], json!(false));
    assert_eq!(value["data"]["clearedLocalCredential"], json!(true));
    assert_eq!(mock.request_count(), 0);

    // Env token logout revokes on server AND clears any pre-existing keyring entry.
    env.run_with(
        Some(&server_url),
        &["auth", "login", "--email", "a@b.com"],
        &[("DSH_CONNECT_PASSWORD", Some("pw-12345678"))],
        &[],
    )
    .await
    .assert_success();
    assert!(stored_token_for(&env, &server_url, "default").is_some());

    let run = env
        .run_with(
            Some(&server_url),
            &["auth", "logout"],
            &[("DSH_CONNECT_TOKEN", Some("adm_env_token_for_logout_123"))],
            &[],
        )
        .await;
    assert_eq!(run.assert_success()["data"]["serverRevoked"], json!(true));
    assert_eq!(stored_token_for(&env, &server_url, "default"), None);
    assert_eq!(
        mock.requests()
            .last()
            .expect("logout req")
            .header("authorization"),
        Some("Bearer adm_env_token_for_logout_123")
    );
}
