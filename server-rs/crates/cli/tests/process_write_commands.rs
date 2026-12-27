//! Real-process tests for Phase-2 business write commands.
//!
//! Covers `--yes` confirmation gating (exit 3, zero network, zero stdin reads),
//! `--dry-run` offline redacted plans, exact method/path/query/body, `requestId`
//! generation/replay/echo and no auto-retry, timeout/`outcome_unknown` exit 11,
//! CAS `409` -> exit 8, one-time code default suppression and `--print-code`,
//! password redaction and `204 -> data: null`.

mod support;

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use serde_json::{Value, json};
use support::{MockResponse, MockServer, TestEnv};

const ADMIN_TOKEN: &str = "adm_write_test_session_token_123456";
const BOOTSTRAP_TOKEN: &str = "bootstrap-token-for-session-write-tests";

fn write_invocations() -> Vec<Vec<&'static str>> {
    vec![
        vec![
            "sessions",
            "create",
            "--device",
            "dev_1",
            "--workspace",
            "ws_1",
        ],
        vec![
            "sessions", "prompt", "sess_1", "--device", "dev_1", "--mode", "queue", "--text",
            "hello",
        ],
        vec!["sessions", "cancel", "sess_1", "--device", "dev_1"],
        vec![
            "users",
            "create",
            "--email",
            "u@example.com",
            "--display-name",
            "User",
            "--password-stdin",
        ],
        vec!["users", "update", "usr_1", "--display-name", "New"],
        vec!["users", "delete", "usr_1"],
        vec!["devices", "rename", "dev_1", "--device-name", "Desk"],
        vec!["devices", "revoke", "dev_1"],
        vec!["devices", "delete", "dev_1"],
        vec!["mobile-devices", "revoke", "mob_1"],
        vec!["policies", "create", "--name", "Policy"],
        vec![
            "policies",
            "update",
            "pol_1",
            "--revision",
            "2",
            "--enabled",
            "false",
        ],
        vec!["policies", "delete", "pol_1", "--revision", "2"],
        vec![
            "approval-policy",
            "update",
            "--revision",
            "1",
            "--ttl-seconds",
            "600",
        ],
        vec!["pairing-codes", "create"],
        vec!["invitations", "create"],
        vec!["invitations", "revoke", "inv_1"],
    ]
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn all_17_writes_without_yes_exit_3_zero_requests_and_zero_stdin_reads() {
    let env = TestEnv::new();
    let mock = MockServer::spawn(|_| MockResponse::json(200, json!({"unexpected": true})));
    let server_url = mock.url();

    for argv in write_invocations() {
        let run = env
            .run_with(
                Some(&server_url),
                &argv,
                &[
                    ("DSH_CONNECT_TOKEN", Some(ADMIN_TOKEN)),
                    (
                        "DSH_CONNECT_PASSWORD",
                        Some("ambient-password-should-not-matter"),
                    ),
                ],
                b"unused-stdin-password",
            )
            .await;
        let envelope = run.assert_error(3);
        assert_eq!(envelope["error"]["kind"], json!("confirmation"));
        assert_eq!(envelope["error"]["code"], json!("confirmation_required"));
        assert!(envelope["error"]["requestId"].is_string(), "{envelope}");
        assert_eq!(
            envelope["error"]["details"]["requestId"],
            envelope["error"]["requestId"]
        );
    }

    // Also bare write subcommands without any other flags still exit 3 (gate first).
    for argv in [
        vec!["users", "create"],
        vec!["policies", "update"],
        vec!["sessions", "create"],
        vec!["pairing-codes", "create", "--print-code"],
    ] {
        let run = env
            .run_with(
                Some(&server_url),
                &argv,
                &[("DSH_CONNECT_TOKEN", Some(ADMIN_TOKEN))],
                &[],
            )
            .await;
        assert_eq!(run.assert_error(3)["error"]["kind"], json!("confirmation"));
    }

    // Zero stdin reads even when --password-stdin is passed and stdin is an OPEN EMPTY pipe:
    // if the process tried to read stdin it would hang and hit the 5s budget.
    let open_stdin_cases = [
        vec![
            "--server",
            server_url.as_str(),
            "users",
            "create",
            "--email",
            "u@b.com",
            "--display-name",
            "U",
            "--password-stdin",
        ],
        vec![
            "--server",
            server_url.as_str(),
            "users",
            "update",
            "usr_1",
            "--password-stdin",
        ],
    ];
    for args in open_stdin_cases {
        let run = env
            .run_with_open_stdin(
                std::time::Duration::from_secs(5),
                None,
                &args,
                &[("DSH_CONNECT_TOKEN", Some(ADMIN_TOKEN))],
            )
            .await;
        assert_eq!(
            run.assert_error(3)["error"]["code"],
            json!("confirmation_required")
        );
    }

    // No keyring file or password touched on confirmation failure.
    assert!(!env.keyring_file.exists());
    assert_eq!(
        mock.request_count(),
        0,
        "writes without --yes must send zero requests"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn yes_and_dry_run_are_mutually_exclusive_exit_2() {
    let env = TestEnv::new();
    let mock = MockServer::spawn(|_| MockResponse::json(200, json!({})));
    let run = env
        .run_with_server(
            &mock.url(),
            &["users", "delete", "usr_1", "--yes", "--dry-run"],
        )
        .await;
    assert_eq!(run.assert_error(2)["error"]["kind"], json!("usage"));
    assert_eq!(mock.request_count(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dry_run_emits_offline_redacted_plans_with_zero_requests_stdin_or_keyring() {
    let env = TestEnv::new();
    let mock = MockServer::spawn(|_| MockResponse::json(200, json!({})));
    let server_url = mock.url();
    let env_password = "env-password-that-must-never-appear-789";

    // users create --dry-run with --password-stdin and open stdin -> no stdin read!
    let run = env
        .run_with_open_stdin(
            std::time::Duration::from_secs(5),
            Some(&server_url),
            &[
                "users",
                "create",
                "--email",
                "u@example.com",
                "--display-name",
                "U",
                "--role",
                "member",
                "--password-stdin",
                "--dry-run",
            ],
            // No token at all: dry-run must not require credentials or touch keyring.
            &[],
        )
        .await;
    let value = run.assert_success();
    assert_eq!(value["command"], json!("users.create"));
    assert_eq!(value["data"]["dryRun"], json!(true));
    assert_eq!(value["data"]["method"], json!("POST"));
    assert_eq!(value["data"]["path"], json!("/v1/admin/users"));
    assert_eq!(value["data"]["body"]["password"], json!("<redacted>"));
    assert_eq!(value["data"]["body"]["email"], json!("u@example.com"));
    assert!(value["data"]["requestId"].is_string());

    // Env password never appears in dry-run stdout/stderr.
    let run_env_pw = env
        .run_with(
            Some(&server_url),
            &[
                "users",
                "create",
                "--email",
                "u@example.com",
                "--display-name",
                "U",
                "--dry-run",
            ],
            &[("DSH_CONNECT_PASSWORD", Some(env_password))],
            &[],
        )
        .await;
    let env_value = run_env_pw.assert_success();
    assert_eq!(env_value["data"]["body"]["password"], json!("<redacted>"));
    assert!(!run_env_pw.stdout_str().contains(env_password));
    assert!(!run_env_pw.stderr_str().contains(env_password));

    // Broad dry-run across other write types: exact paths/methods/bodies, zero requests.
    let samples = [
        (
            vec![
                "sessions",
                "create",
                "--device",
                "dev_1",
                "--workspace",
                "ws_1",
                "--dry-run",
            ],
            "POST",
            "/v1/sessions",
        ),
        (
            vec![
                "sessions",
                "prompt",
                "sess_1",
                "--device",
                "dev_1",
                "--mode",
                "steer",
                "--text",
                "hi",
                "--dry-run",
            ],
            "POST",
            "/v1/sessions/sess_1/prompt",
        ),
        (
            vec![
                "sessions",
                "cancel",
                "sess_1",
                "--device",
                "dev_1",
                "--dry-run",
            ],
            "POST",
            "/v1/sessions/sess_1/cancel",
        ),
        (
            vec!["users", "delete", "usr_1", "--dry-run"],
            "DELETE",
            "/v1/admin/users/usr_1",
        ),
        (
            vec![
                "devices",
                "rename",
                "dev_1",
                "--device-name",
                "X",
                "--dry-run",
            ],
            "PATCH",
            "/v1/admin/devices/dev_1",
        ),
        (
            vec![
                "policies",
                "delete",
                "pol_1",
                "--revision",
                "7",
                "--dry-run",
            ],
            "DELETE",
            "/v1/admin/policies/pol_1",
        ),
        (
            vec![
                "approval-policy",
                "update",
                "--revision",
                "3",
                "--remote-enabled",
                "false",
                "--dry-run",
            ],
            "PATCH",
            "/v1/admin/approval-policy",
        ),
        (
            vec!["pairing-codes", "create", "--dry-run"],
            "POST",
            "/v1/admin/pairing-codes",
        ),
        (
            vec!["invitations", "create", "--dry-run"],
            "POST",
            "/v1/admin/invitations",
        ),
        (
            vec!["invitations", "revoke", "inv_1", "--dry-run"],
            "POST",
            "/v1/admin/invitations/inv_1/revoke",
        ),
    ];
    for (args, method, path) in samples {
        let mut full = vec!["--server", server_url.as_str()];
        full.extend(args);
        let run = env.run(&full).await;
        let value = run.assert_success();
        assert_eq!(value["data"]["method"], json!(method));
        assert_eq!(value["data"]["path"], json!(path));
    }
    // policies delete dry-run carries revision in query.
    let pol_q = env
        .run_with_server(
            &server_url,
            &[
                "policies",
                "delete",
                "pol_1",
                "--revision",
                "7",
                "--dry-run",
            ],
        )
        .await;
    assert_eq!(
        pol_q.assert_success()["data"]["query"]["revision"],
        json!("7")
    );
    // invitations create dry-run body is {} minimum.
    let inv_dry = env
        .run_with_server(&server_url, &["invitations", "create", "--dry-run"])
        .await;
    assert_eq!(inv_dry.assert_success()["data"]["body"], json!({}));

    assert_eq!(
        mock.request_count(),
        0,
        "dry-run must never hit the network"
    );
    assert!(
        !env.keyring_file.exists(),
        "dry-run must never touch credential store"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn exact_method_path_query_body_and_204_across_all_write_endpoints() {
    let env = TestEnv::new();
    let token = ADMIN_TOKEN;
    let mock = MockServer::spawn(move |req| {
        let path = req.raw_path.as_str();
        match (req.method.as_str(), path) {
            ("POST", "/v1/sessions") => {
                MockResponse::json(200, json!({"sessionId": "sess_new", "workspaceId": "ws_1"}))
            }
            ("POST", p) if p.starts_with("/v1/sessions/") && p.ends_with("/prompt") => {
                MockResponse::json(200, json!({"status": "accepted"}))
            }
            ("POST", p) if p.starts_with("/v1/sessions/") && p.ends_with("/cancel") => {
                MockResponse::json(200, json!({"status": "cancelled"}))
            }
            ("POST", "/v1/admin/users") => {
                MockResponse::json(201, json!({"id": "usr_new", "email": "new@example.com"}))
            }
            ("PATCH", p) if p.starts_with("/v1/admin/users/") => {
                MockResponse::json(200, json!({"id": "usr_1", "displayName": "Updated"}))
            }
            ("DELETE", p) if p.starts_with("/v1/admin/users/") => MockResponse::no_content(),
            ("PATCH", p) if p.starts_with("/v1/admin/devices/") => {
                MockResponse::json(200, json!({"deviceId": "dev_1", "deviceName": "Renamed"}))
            }
            ("POST", p) if p.starts_with("/v1/admin/devices/") && p.ends_with("/revoke") => {
                MockResponse::json(200, json!({"status": "revoked"}))
            }
            ("DELETE", p) if p.starts_with("/v1/admin/devices/") => MockResponse::no_content(),
            ("POST", p) if p.starts_with("/v1/admin/mobile-devices/") && p.ends_with("/revoke") => {
                MockResponse::json(200, json!({"status": "revoked"}))
            }
            ("POST", "/v1/admin/policies") => MockResponse::json(
                201,
                json!({"policyId": "pol_new", "revision": 1, "name": "Pol"}),
            ),
            ("PATCH", "/v1/admin/policies/pol_1") => {
                MockResponse::json(200, json!({"policyId": "pol_1", "revision": 6}))
            }
            ("DELETE", "/v1/admin/policies/pol_1") => MockResponse::no_content(),
            ("PATCH", "/v1/admin/approval-policy") => MockResponse::json(
                200,
                json!({"remoteEnabled": false, "ttlSeconds": 300, "revision": 4}),
            ),
            ("POST", "/v1/admin/pairing-codes") => MockResponse::json(
                201,
                json!({"pairingId": 9, "code": "PAIR-SECRET-1", "expiresAt": "2027-01-01T00:00:00Z"}),
            ),
            ("POST", "/v1/admin/invitations") => MockResponse::json(
                201,
                json!({"invitation": {"invitationId": "inv_1", "codeSuffix": "abcd"}, "code": "DSHC-SECRET-1"}),
            ),
            ("POST", "/v1/admin/invitations/inv_1/revoke") => {
                MockResponse::json(200, json!({"invitationId": "inv_1", "status": "revoked"}))
            }
            _ => MockResponse::v1_error(404, "not_found", "unexpected mock route", false, None),
        }
    });
    let server_url = mock.url();

    macro_rules! run_ok {
        (vec![$($item:expr),* $(,)?]) => {{
            let run = env
                .run_with(
                    Some(&server_url),
                    &[$($item),*],
                    &[("DSH_CONNECT_TOKEN", Some(ADMIN_TOKEN))],
                    &[],
                )
                .await;
            run.assert_success()
        }};
    }

    // sessions create with explicit requestId
    let v = run_ok!(vec![
        "sessions",
        "create",
        "--device",
        "dev_1",
        "--workspace",
        "ws_1",
        "--request-id",
        "req_create_explicit_1",
        "--yes"
    ]);
    assert_eq!(v["data"]["requestId"], json!("req_create_explicit_1"));
    assert_eq!(v["data"]["sessionId"], json!("sess_new"));

    // sessions prompt (positional sessionId with space/unicode -> path encoded, not in body)
    let v = run_ok!(vec![
        "sessions",
        "prompt",
        "sess/1",
        "--device",
        "dev_1",
        "--mode",
        "steer",
        "--text",
        "hello",
        "--client-time-zone",
        "Asia/Shanghai",
        "--command-timeout-ms",
        "10000",
        "--yes"
    ]);
    assert!(
        v["data"]["requestId"]
            .as_str()
            .is_some_and(|id| id.starts_with("req_"))
    );

    // sessions cancel
    let v = run_ok!(vec![
        "sessions",
        "cancel",
        "sess_1",
        "--device",
        "dev_1",
        "--command-timeout-ms",
        "5000",
        "--yes"
    ]);
    assert_eq!(v["data"]["status"], json!("cancelled"));

    // users create (password via env)
    let run = env
        .run_with(
            Some(&server_url),
            &[
                "users",
                "create",
                "--email",
                "new@example.com",
                "--display-name",
                "New User",
                "--role",
                "auditor",
                "--yes",
            ],
            &[
                ("DSH_CONNECT_TOKEN", Some(token)),
                ("DSH_CONNECT_PASSWORD", Some("initial-password-1234")),
            ],
            &[],
        )
        .await;
    assert_eq!(run.assert_success()["data"]["id"], json!("usr_new"));

    // users update (without password -> body omits password)
    let v = run_ok!(vec![
        "users",
        "update",
        "usr_1",
        "--display-name",
        "Updated",
        "--status",
        "disabled",
        "--yes"
    ]);
    assert_eq!(v["data"]["displayName"], json!("Updated"));

    // users delete -> 204 data: null
    let v = run_ok!(vec!["users", "delete", "usr_1", "--yes"]);
    assert_eq!(v["data"], Value::Null);

    // devices rename / revoke / delete
    let v = run_ok!(vec![
        "devices",
        "rename",
        "dev_1",
        "--device-name",
        "Renamed",
        "--yes"
    ]);
    assert_eq!(v["data"]["deviceName"], json!("Renamed"));
    assert_eq!(
        run_ok!(vec!["devices", "revoke", "dev_1", "--yes"])["data"]["status"],
        json!("revoked")
    );
    assert_eq!(
        run_ok!(vec!["devices", "delete", "dev_1", "--yes"])["data"],
        Value::Null
    );

    // mobile-devices revoke
    assert_eq!(
        run_ok!(vec!["mobile-devices", "revoke", "mob_1", "--yes"])["data"]["status"],
        json!("revoked")
    );

    // policies create / update / delete
    let rules_json = r#"[{"deviceId":"dev_1","workspaceIds":["ws_1"],"scopes":["read"]}]"#;
    assert_eq!(
        run_ok!(vec![
            "policies",
            "create",
            "--name",
            "Pol",
            "--enabled",
            "true",
            "--member-id",
            "usr_1",
            "--rules",
            rules_json,
            "--yes"
        ])["data"]["policyId"],
        json!("pol_new")
    );
    assert_eq!(
        run_ok!(vec![
            "policies",
            "update",
            "pol_1",
            "--revision",
            "5",
            "--name",
            "Pol2",
            "--enabled",
            "false",
            "--yes"
        ])["data"]["revision"],
        json!(6)
    );
    assert_eq!(
        run_ok!(vec![
            "policies",
            "delete",
            "pol_1",
            "--revision",
            "6",
            "--yes"
        ])["data"],
        Value::Null
    );

    // approval-policy update (bare --remote-enabled means true, test false separately)
    assert_eq!(
        run_ok!(vec![
            "approval-policy",
            "update",
            "--revision",
            "3",
            "--remote-enabled",
            "false",
            "--ttl-seconds",
            "300",
            "--yes"
        ])["data"]["revision"],
        json!(4)
    );

    // pairing-codes create (default suppresses code)
    let pc = run_ok!(vec!["pairing-codes", "create", "--yes"]);
    assert_eq!(pc["data"]["pairingId"], json!(9));
    assert_eq!(pc["data"]["codePrinted"], json!(false));

    // invitations create (default body {}, suppress code) + revoke (no body)
    assert_eq!(
        run_ok!(vec!["invitations", "create", "--yes"])["data"]["invitation"]["invitationId"],
        json!("inv_1")
    );
    assert_eq!(
        run_ok!(vec!["invitations", "revoke", "inv_1", "--yes"])["data"]["status"],
        json!("revoked")
    );

    // Verify all recorded requests on the mock.
    let reqs = mock.requests();
    assert_eq!(
        reqs.len(),
        17,
        "each of the 17 confirmed writes sent exactly one request"
    );

    for req in &reqs {
        assert_eq!(
            req.header("authorization"),
            Some(format!("Bearer {token}").as_str())
        );
        assert!(
            !req.target.contains(token),
            "token must never appear in URL"
        );
    }

    let create_req = reqs
        .iter()
        .find(|r| r.raw_path == "/v1/sessions" && r.method == "POST")
        .expect("create req");
    assert_eq!(
        create_req.json_body()["requestId"],
        json!("req_create_explicit_1")
    );
    assert_eq!(create_req.json_body()["deviceId"], json!("dev_1"));
    assert_eq!(create_req.json_body()["workspaceId"], json!("ws_1"));

    let prompt_req = reqs
        .iter()
        .find(|r| r.raw_path.contains("/prompt"))
        .expect("prompt req");
    assert!(prompt_req.raw_path.starts_with("/v1/sessions/sess%2F"));
    let pb = prompt_req.json_body();
    assert_eq!(pb["deviceId"], json!("dev_1"));
    assert_eq!(pb["mode"], json!("steer"));
    assert_eq!(pb["content"], json!([{"type": "text", "text": "hello"}]));
    assert_eq!(pb["clientTimeZone"], json!("Asia/Shanghai"));
    assert_eq!(pb["timeoutMs"], json!(10000));
    assert!(
        pb.get("sessionId").is_none(),
        "sessionId must not be in prompt body"
    );

    let user_create_req = reqs
        .iter()
        .find(|r| r.raw_path == "/v1/admin/users" && r.method == "POST")
        .expect("user create");
    let ub = user_create_req.json_body();
    assert_eq!(ub["password"], json!("initial-password-1234"));
    assert_eq!(ub["role"], json!("auditor"));
    assert!(
        ub.get("requestId").is_none(),
        "non-session endpoints must not get extra body fields"
    );

    let user_upd_req = reqs
        .iter()
        .find(|r| r.method == "PATCH" && r.raw_path.starts_with("/v1/admin/users/"))
        .expect("user update");
    let uub = user_upd_req.json_body();
    assert_eq!(uub["displayName"], json!("Updated"));
    assert_eq!(uub["status"], json!("disabled"));
    assert!(
        uub.get("password").is_none(),
        "password omitted when not supplied on update"
    );

    let pol_del = reqs
        .iter()
        .find(|r| r.method == "DELETE" && r.raw_path == "/v1/admin/policies/pol_1")
        .expect("policy delete");
    assert_eq!(pol_del.decoded_query()["revision"], "6");
    assert!(
        pol_del.body.is_empty(),
        "policies delete sends no body (revision in query)"
    );

    let pol_upd = reqs
        .iter()
        .find(|r| r.method == "PATCH" && r.raw_path == "/v1/admin/policies/pol_1")
        .expect("policy update");
    assert_eq!(pol_upd.json_body()["revision"], json!(5));
    assert_eq!(pol_upd.json_body()["enabled"], json!(false));

    let ap_upd = reqs
        .iter()
        .find(|r| r.raw_path == "/v1/admin/approval-policy")
        .expect("approval update");
    assert_eq!(
        ap_upd.json_body(),
        json!({"remoteEnabled": false, "ttlSeconds": 300, "revision": 3})
    );

    let inv_create = reqs
        .iter()
        .find(|r| r.raw_path == "/v1/admin/invitations" && r.method == "POST")
        .expect("inv create");
    assert_eq!(
        inv_create.json_body(),
        json!({}),
        "invitations create body must be {{}} minimum"
    );

    let inv_revoke = reqs
        .iter()
        .find(|r| r.raw_path == "/v1/admin/invitations/inv_1/revoke")
        .expect("inv revoke");
    assert_eq!(inv_revoke.method, "POST");
    assert!(
        inv_revoke.body.is_empty(),
        "invitation revoke must send no body"
    );

    let pol_create = reqs
        .iter()
        .find(|r| r.raw_path == "/v1/admin/policies" && r.method == "POST")
        .expect("pol create");
    assert_eq!(
        pol_create.json_body()["rules"],
        json!([{"deviceId": "dev_1", "workspaceIds": ["ws_1"], "scopes": ["read"]}])
    );
    assert_eq!(pol_create.json_body()["memberIds"], json!(["usr_1"]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn session_write_request_id_replay_timeout_and_outcome_unknown_exit_11() {
    let env = TestEnv::new();
    let succeed_now = Arc::new(AtomicBool::new(false));
    let succeed_flag = Arc::clone(&succeed_now);

    let mock = MockServer::spawn(move |req| {
        let body = req.json_body();
        let rid = body["requestId"].as_str().unwrap_or("").to_owned();
        if rid == "req_outcome_unknown_1" {
            return MockResponse::v1_error(
                502,
                "outcome_unknown",
                "submission outcome uncertain",
                false,
                None,
            );
        }
        if succeed_flag.load(Ordering::SeqCst) {
            return MockResponse::json(
                200,
                json!({"sessionId": "sess_1", "status": "accepted", "requestId": rid}),
            );
        }
        if rid.starts_with("req_") {
            // For tests expecting fast server 504 vs slow timeout, branch on text content:
            let slow = body["content"][0]["text"] == "slow-timeout";
            if slow {
                return MockResponse::json(200, json!({"late": true})).with_delay(1500);
            }
            return MockResponse::v1_error(
                504,
                "command_timeout",
                "command timed out",
                true,
                Some(json!({"requestId": rid})),
            );
        }
        MockResponse::json(200, json!({"ok": true}))
    });
    let server_url = mock.url();

    // 1. Timeout with explicit --request-id: exit 11, original ID echoed in error.requestId & details.requestId,
    // body has same requestId, server saw 1 request, NO automatic retry by CLI.
    let slow_run = env
        .run_with(
            Some(&server_url),
            &[
                "--timeout-ms",
                "200",
                "sessions",
                "prompt",
                "sess_1",
                "--device",
                "dev_1",
                "--mode",
                "queue",
                "--text",
                "slow-timeout",
                "--request-id",
                "req_explicit_timeout_77",
                "--yes",
            ],
            &[("DSH_CONNECT_TOKEN", Some(BOOTSTRAP_TOKEN))],
            &[],
        )
        .await;
    let err_env = slow_run.assert_error(11);
    assert_eq!(err_env["error"]["kind"], json!("timeout"));
    assert_eq!(err_env["error"]["code"], json!("request_timeout"));
    assert_eq!(
        err_env["error"]["requestId"],
        json!("req_explicit_timeout_77")
    );
    assert_eq!(
        err_env["error"]["details"]["requestId"],
        json!("req_explicit_timeout_77")
    );
    assert_eq!(
        mock.request_count(),
        1,
        "CLI must not auto-retry timed-out prompt"
    );

    // Retry explicitly with the SAME requestId and SAME input -> body matches first attempt, succeeds.
    succeed_now.store(true, Ordering::SeqCst);
    let retry_ok = env
        .run_with(
            Some(&server_url),
            &[
                "sessions",
                "prompt",
                "sess_1",
                "--device",
                "dev_1",
                "--mode",
                "queue",
                "--text",
                "slow-timeout",
                "--request-id",
                "req_explicit_timeout_77",
                "--yes",
            ],
            &[("DSH_CONNECT_TOKEN", Some(BOOTSTRAP_TOKEN))],
            &[],
        )
        .await;
    let ok_val = retry_ok.assert_success();
    assert_eq!(
        ok_val["data"]["requestId"],
        json!("req_explicit_timeout_77")
    );
    assert_eq!(
        mock.request_count(),
        2,
        "only explicit retry produced a second request"
    );
    let reqs = mock.requests();
    assert_eq!(
        reqs[0].json_body()["requestId"],
        reqs[1].json_body()["requestId"]
    );
    assert_eq!(
        reqs[0].json_body(),
        reqs[1].json_body(),
        "same ID + same input replay"
    );

    // 2. outcome_unknown -> exit 11 and original requestId echoed, no retry.
    let outcome = env
        .run_with(
            Some(&server_url),
            &[
                "sessions",
                "prompt",
                "sess_1",
                "--device",
                "dev_1",
                "--mode",
                "queue",
                "--text",
                "x",
                "--request-id",
                "req_outcome_unknown_1",
                "--yes",
            ],
            &[("DSH_CONNECT_TOKEN", Some(BOOTSTRAP_TOKEN))],
            &[],
        )
        .await;
    let outcome_env = outcome.assert_error(11);
    assert_eq!(outcome_env["error"]["code"], json!("outcome_unknown"));
    assert_eq!(
        outcome_env["error"]["requestId"],
        json!("req_outcome_unknown_1")
    );
    assert_eq!(
        outcome_env["error"]["details"]["requestId"],
        json!("req_outcome_unknown_1")
    );
    assert_eq!(mock.request_count(), 3);

    // 3. Default generated requestId (no --request-id) echoed on server 504 timeout AND on success.
    let server_504 = MockServer::spawn(|req| {
        let rid = req.json_body()["requestId"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        MockResponse::v1_error(504, "command_timeout", "timeout", true, None)
            .with_header("X-Test-Rid", &rid)
    });
    // Body contains rid; verify body and error.requestId match.
    let gen_timeout = env
        .run_with(
            Some(&server_504.url()),
            &[
                "sessions",
                "create",
                "--device",
                "dev_1",
                "--workspace",
                "ws_1",
                "--yes",
            ],
            &[("DSH_CONNECT_TOKEN", Some(BOOTSTRAP_TOKEN))],
            &[],
        )
        .await;
    let gen_err = gen_timeout.assert_error(11);
    let gen_rid = gen_err["error"]["requestId"]
        .as_str()
        .expect("requestId str");
    assert!(gen_rid.starts_with("req_"));
    assert_eq!(
        server_504.requests()[0].json_body()["requestId"],
        json!(gen_rid)
    );

    // Also sessions cancel timeout/outcome paths and device_offline pre-submission (exit 10).
    let offline = MockServer::spawn(|_| {
        MockResponse::v1_error(
            503,
            "device_offline",
            "desktop offline",
            true,
            Some(json!({"submitted": false})),
        )
    });
    let cancel_off = env
        .run_with(
            Some(&offline.url()),
            &[
                "sessions",
                "cancel",
                "sess_1",
                "--device",
                "dev_1",
                "--request-id",
                "req_cancel_offline_1",
                "--yes",
            ],
            &[("DSH_CONNECT_TOKEN", Some(BOOTSTRAP_TOKEN))],
            &[],
        )
        .await;
    let off_env = cancel_off.assert_error(10);
    assert_eq!(off_env["error"]["kind"], json!("unavailable"));
    assert_eq!(off_env["error"]["requestId"], json!("req_cancel_offline_1"));
    assert_eq!(offline.request_count(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cas_409_maps_to_exit_8_conflict_with_no_auto_retry() {
    let env = TestEnv::new();
    let mock = MockServer::spawn(|req| {
        if req.method == "DELETE" {
            return MockResponse::v1_error(
                409,
                "conflict",
                "access policy revision conflict",
                false,
                Some(json!({"expected": 9, "actual": 4})),
            );
        }
        MockResponse::v1_error(
            409,
            "conflict",
            "approval policy revision conflict",
            false,
            Some(json!({"expected": 9, "actual": 4})),
        )
    });
    let server_url = mock.url();

    for args in [
        vec![
            "policies",
            "update",
            "pol_1",
            "--revision",
            "4",
            "--name",
            "New",
            "--yes",
        ],
        vec!["policies", "delete", "pol_1", "--revision", "4", "--yes"],
        vec![
            "approval-policy",
            "update",
            "--revision",
            "4",
            "--remote-enabled",
            "false",
            "--yes",
        ],
    ] {
        let run = env
            .run_with(
                Some(&server_url),
                &args,
                &[("DSH_CONNECT_TOKEN", Some(ADMIN_TOKEN))],
                &[],
            )
            .await;
        let env_json = run.assert_error(8);
        assert_eq!(env_json["error"]["kind"], json!("conflict"));
        assert_eq!(env_json["error"]["code"], json!("conflict"));
        assert_eq!(env_json["error"]["httpStatus"], json!(409));
        assert_eq!(env_json["error"]["details"]["expected"], json!(9));
        assert_eq!(env_json["error"]["details"]["actual"], json!(4));
        assert!(env_json["error"]["details"]["requestId"].is_string());
    }
    assert_eq!(
        mock.request_count(),
        3,
        "409 must not trigger automatic retries"
    );

    // Missing/zero --revision rejected locally (exit 2) with zero requests.
    for args in [
        vec!["policies", "update", "pol_1", "--name", "New", "--yes"],
        vec!["policies", "delete", "pol_1", "--revision", "0", "--yes"],
        vec!["approval-policy", "update", "--ttl-seconds", "600", "--yes"],
    ] {
        let run = env
            .run_with(
                Some(&server_url),
                &args,
                &[("DSH_CONNECT_TOKEN", Some(ADMIN_TOKEN))],
                &[],
            )
            .await;
        run.assert_error(2);
    }
    assert_eq!(mock.request_count(), 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_time_codes_hidden_by_default_and_printed_only_with_print_code() {
    let env = TestEnv::new();
    let pair_secret = "PAIR-SECRET-CODE-778899AABBC";
    let invite_secret = "DSHC-AAAA-BBBB-CCCC-DDDD-EEEE-FFFF";
    let pair_s = pair_secret.to_owned();
    let inv_s = invite_secret.to_owned();

    let mock = MockServer::spawn(move |req| match req.raw_path.as_str() {
        "/v1/admin/pairing-codes" => {
            if req.body.is_empty() {
                MockResponse::json(
                    201,
                    json!({
                        "pairingId": 42, "code": pair_s, "expiresAt": "2027-01-01T00:00:00Z", "serverUrl": "https://example.test"
                    }),
                )
            } else {
                MockResponse::v1_error(400, "invalid_request", "unexpected body", false, None)
            }
        }
        "/v1/admin/invitations" => MockResponse::json(
            201,
            json!({
                "invitation": {"invitationId": "inv_x", "codeSuffix": "FFFF", "status": "active"},
                "code": inv_s
            }),
        ),
        _ => MockResponse::v1_error(404, "not_found", "not found", false, None),
    });
    let server_url = mock.url();
    let token_env = &[("DSH_CONNECT_TOKEN", Some(ADMIN_TOKEN))];

    // Default pairing-codes create: NO plaintext code in stdout/stderr.
    let default_pair = env
        .run_with(
            Some(&server_url),
            &["pairing-codes", "create", "--yes"],
            token_env,
            &[],
        )
        .await;
    let dp = default_pair.assert_success();
    assert!(
        dp["data"].get("code").is_none(),
        "plaintext code must be omitted: {dp}"
    );
    assert_eq!(dp["data"]["codePrinted"], json!(false));
    assert_eq!(dp["data"]["pairingId"], json!(42));
    assert!(!default_pair.stdout_str().contains(pair_secret));
    assert!(!default_pair.stderr_str().contains(pair_secret));

    // Explicit --print-code prints code in data.code.
    let print_pair = env
        .run_with(
            Some(&server_url),
            &["pairing-codes", "create", "--yes", "--print-code"],
            token_env,
            &[],
        )
        .await;
    let pp = print_pair.assert_success();
    assert_eq!(pp["data"]["code"], json!(pair_secret));
    assert_eq!(pp["data"]["codePrinted"], json!(true));
    assert!(print_pair.stderr_str().is_empty());

    // Default invitations create: NO plaintext invitation code in stdout/stderr, body `{}`.
    let default_inv = env
        .run_with(
            Some(&server_url),
            &["invitations", "create", "--yes"],
            token_env,
            &[],
        )
        .await;
    let di = default_inv.assert_success();
    assert!(di["data"].get("code").is_none());
    assert_eq!(di["data"]["codePrinted"], json!(false));
    assert_eq!(di["data"]["invitation"]["codeSuffix"], json!("FFFF"));
    assert!(!default_inv.stdout_str().contains(invite_secret));

    // Explicit --print-code with options.
    let print_inv = env
        .run_with(
            Some(&server_url),
            &[
                "invitations",
                "create",
                "--yes",
                "--print-code",
                "--expires-in-hours",
                "24",
                "--note",
                "beta group",
            ],
            token_env,
            &[],
        )
        .await;
    let pi = print_inv.assert_success();
    assert_eq!(pi["data"]["code"], json!(invite_secret));
    assert_eq!(pi["data"]["codePrinted"], json!(true));
    assert_eq!(
        mock.requests().last().expect("last req").json_body(),
        json!({"expiresInHours": 24, "internalNote": "beta group"})
    );

    // Without --yes even with --print-code: exit 3, zero code on stdout/stderr, zero extra requests.
    let before = mock.request_count();
    let unconfirmed = env
        .run_with(
            Some(&server_url),
            &["pairing-codes", "create", "--print-code"],
            token_env,
            &[],
        )
        .await;
    assert_eq!(
        unconfirmed.assert_error(3)["error"]["code"],
        json!("confirmation_required")
    );
    assert!(!unconfirmed.stderr_str().contains(pair_secret));
    assert_eq!(mock.request_count(), before);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn adversarial_code_echo_guard_and_password_error_redaction() {
    let env = TestEnv::new();
    let secret_code = "PAIR-SECRET-NEVER-PRINT-123456";
    let secret_pw = "super-secret-user-password-ABCXYZ";

    // Server puts plaintext code in both `code` and a nested `extra` field; default suppress removes `code`,
    // and forbidden_in_output guard refuses to emit output containing `code`.
    let sneaky = MockServer::spawn(move |_| {
        MockResponse::json(
            201,
            json!({"pairingId": 1, "code": secret_code, "extraEcho": secret_code}),
        )
    });
    let run = env
        .run_with(
            Some(&sneaky.url()),
            &["pairing-codes", "create", "--yes"],
            &[("DSH_CONNECT_TOKEN", Some(ADMIN_TOKEN))],
            &[],
        )
        .await;
    assert_ne!(run.code, 0, "guard must refuse to print leaked code");
    assert!(
        run.stdout.is_empty(),
        "stdout must stay empty when code would leak"
    );
    assert!(
        !run.stderr_str().contains(secret_code),
        "code must never appear on stderr"
    );

    // Password echoed by server in 400 error message/details must be redacted in stderr JSON.
    let pw_echo_mock = MockServer::spawn(|req| {
        let pw = req.json_body()["password"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        MockResponse::v1_error(
            400,
            "invalid_request",
            &format!("echo password {pw}"),
            false,
            Some(json!({"password": pw})),
        )
    });
    let run_pw = env
        .run_with(
            Some(&pw_echo_mock.url()),
            &[
                "users",
                "create",
                "--email",
                "a@b.com",
                "--display-name",
                "A",
                "--password-stdin",
                "--yes",
            ],
            &[("DSH_CONNECT_TOKEN", Some(ADMIN_TOKEN))],
            secret_pw.as_bytes(),
        )
        .await;
    let err = run_pw.assert_error(12);
    assert_eq!(err["error"]["kind"], json!("api"));
    assert!(
        !run_pw.stderr_str().contains(secret_pw),
        "password must be redacted: {}",
        run_pw.stderr_str()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn write_role_boundaries_and_bootstrap_session_write_401_are_mapped() {
    let env = TestEnv::new();
    let mock = MockServer::spawn(|req| {
        if req.raw_path.starts_with("/v1/sessions") {
            MockResponse::v1_error(
                401,
                "unauthorized",
                "valid bootstrap bearer token required",
                false,
                None,
            )
        } else {
            MockResponse::v1_error(
                403,
                "forbidden",
                "only an owner can perform this action",
                false,
                None,
            )
        }
    });
    let server_url = mock.url();

    // Admin session token on bootstrap session write -> 401 -> exit 5 with requestId echoed.
    let run = env
        .run_with(
            Some(&server_url),
            &[
                "sessions",
                "create",
                "--device",
                "dev_1",
                "--workspace",
                "ws_1",
                "--request-id",
                "req_admin_sess_1",
                "--yes",
            ],
            &[("DSH_CONNECT_TOKEN", Some(ADMIN_TOKEN))],
            &[],
        )
        .await;
    let e1 = run.assert_error(5);
    assert_eq!(e1["error"]["kind"], json!("auth"));
    assert_eq!(e1["error"]["requestId"], json!("req_admin_sess_1"));

    // Non-owner delete user -> 403 -> exit 6.
    let run2 = env
        .run_with(
            Some(&server_url),
            &["users", "delete", "usr_2", "--yes"],
            &[("DSH_CONNECT_TOKEN", Some(ADMIN_TOKEN))],
            &[],
        )
        .await;
    assert_eq!(run2.assert_error(6)["error"]["kind"], json!("forbidden"));
}
