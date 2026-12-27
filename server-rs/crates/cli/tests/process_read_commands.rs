//! Exact method/path/query/header contract tests for all read-only commands.

mod support;

use std::collections::BTreeMap;

use serde_json::{Value, json};
use support::{MockResponse, MockServer, TestEnv};

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && index + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[index + 1]), hex_val(bytes[index + 2]))
        {
            out.push((hi << 4) | lo);
            index += 3;
            continue;
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8(out).expect("utf8 decoded path")
}

fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn all_read_commands_call_expected_endpoints_and_wrap_data_verbatim() {
    struct Case {
        args: Vec<String>,
        command: &'static str,
        path: &'static str,
        query: Vec<(&'static str, &'static str)>,
        server_body: Value,
        expected_data: Value,
    }

    let user = json!({
        "id": "usr_1", "email": "u@example.com", "role": "owner", "status": "active"
    });
    let auth_status_expected = json!({
        "user": user,
        "credentialSource": "env",
        "account": "default",
    });

    let sessions_body = json!({"sessions": [], "warnings": []});

    let cases = vec![
        Case {
            args: vec!["auth".into(), "status".into()],
            command: "auth.status",
            path: "/v1/admin/auth/me",
            query: vec![],
            server_body: user.clone(),
            expected_data: auth_status_expected,
        },
        Case {
            args: vec!["overview".into(), "--tz".into(), "America/New_York".into()],
            command: "overview",
            path: "/v1/admin/overview",
            query: vec![("tz", "America/New_York")],
            server_body: json!({"devices": {"total": 2}, "warnings": []}),
            expected_data: json!({"devices": {"total": 2}, "warnings": []}),
        },
        Case {
            args: vec!["users".into(), "list".into()],
            command: "users.list",
            path: "/v1/admin/users",
            query: vec![],
            server_body: json!({"users": [user]}),
            expected_data: json!({"users": [user]}),
        },
        Case {
            args: vec!["users".into(), "access-preview".into(), "usr_1".into()],
            command: "users.access-preview",
            path: "/v1/admin/users/usr_1/access-preview",
            query: vec![],
            server_body: json!({"userId": "usr_1", "policyIds": [], "desktops": []}),
            expected_data: json!({"userId": "usr_1", "policyIds": [], "desktops": []}),
        },
        Case {
            args: vec!["devices".into(), "list".into()],
            command: "devices.list",
            path: "/v1/admin/devices",
            query: vec![],
            server_body: json!({"devices": [{"deviceId": "dev_1", "hasToken": true}]}),
            expected_data: json!({"devices": [{"deviceId": "dev_1", "hasToken": true}]}),
        },
        Case {
            args: vec!["mobile-devices".into(), "list".into()],
            command: "mobile-devices.list",
            path: "/v1/admin/mobile-devices",
            query: vec![],
            server_body: json!({"devices": [{"mobileDeviceId": "mob_1"}]}),
            expected_data: json!({"devices": [{"mobileDeviceId": "mob_1"}]}),
        },
        Case {
            args: vec!["sessions".into(), "list".into()],
            command: "sessions.list",
            path: "/v1/admin/sessions",
            query: vec![],
            server_body: sessions_body.clone(),
            expected_data: sessions_body.clone(),
        },
        Case {
            args: vec!["interactions".into(), "list".into()],
            command: "interactions.list",
            path: "/v1/admin/interactions",
            query: vec![],
            server_body: json!({"interactions": []}),
            expected_data: json!({"interactions": []}),
        },
        Case {
            args: vec!["policies".into(), "list".into()],
            command: "policies.list",
            path: "/v1/admin/policies",
            query: vec![],
            server_body: json!({"policies": []}),
            expected_data: json!({"policies": []}),
        },
        Case {
            args: vec!["approval-policy".into(), "get".into()],
            command: "approval-policy.get",
            path: "/v1/admin/approval-policy",
            query: vec![],
            server_body: json!({"remoteEnabled": true, "ttlSeconds": 600, "revision": 1}),
            expected_data: json!({"remoteEnabled": true, "ttlSeconds": 600, "revision": 1}),
        },
        Case {
            args: vec!["pairing-codes".into(), "list".into()],
            command: "pairing-codes.list",
            path: "/v1/admin/pairing-codes",
            query: vec![],
            server_body: json!({"codes": [{"pairingId": 4, "state": "active"}]}),
            expected_data: json!({"codes": [{"pairingId": 4, "state": "active"}]}),
        },
        Case {
            args: vec!["invitations".into(), "list".into()],
            command: "invitations.list",
            path: "/v1/admin/invitations",
            query: vec![],
            server_body: json!({"invitations": [{"invitationId": "inv_1", "codeSuffix": "ABCD"}]}),
            expected_data: json!({"invitations": [{"invitationId": "inv_1", "codeSuffix": "ABCD"}]}),
        },
        Case {
            args: vec!["audit".into(), "list".into()],
            command: "audit.list",
            path: "/v1/admin/audit",
            query: vec![],
            server_body: json!({"entries": [], "total": 0, "limit": 100, "offset": 0}),
            expected_data: json!({"entries": [], "total": 0, "limit": 100, "offset": 0}),
        },
        Case {
            args: vec!["settings".into(), "get".into()],
            command: "settings.get",
            path: "/v1/admin/settings",
            query: vec![],
            server_body: json!({"serverUrl": "https://example.test", "databaseConnected": true}),
            expected_data: json!({"serverUrl": "https://example.test", "databaseConnected": true}),
        },
    ];

    for case in cases {
        let body = case.server_body.clone();
        let mock = MockServer::spawn(move |_| MockResponse::json(200, body.clone()));
        let token = format!("adm_read_test_token_for_{}", case.command);
        // Use canonical server URL with trailing slash to verify normalization.
        let server_arg = format!("{}/", mock.url());
        let mut full_args = vec!["--server", server_arg.as_str()];
        let arg_refs: Vec<&str> = case.args.iter().map(String::as_str).collect();
        full_args.extend(arg_refs);

        let env = TestEnv::new();
        let run = env
            .run_with(
                None,
                &full_args,
                &[("DSH_CONNECT_TOKEN", Some(&token))],
                &[],
            )
            .await;
        let value = run.assert_success();
        assert_eq!(
            value.as_object().expect("envelope object").len(),
            5,
            "envelope keys must be exactly schemaVersion/ok/command/serverUrl/data: {value}"
        );
        assert_eq!(value["command"], json!(case.command));
        assert_eq!(value["serverUrl"], json!(mock.url()));
        assert_eq!(
            value["data"], case.expected_data,
            "data for {}",
            case.command
        );

        let requests = mock.requests();
        assert_eq!(requests.len(), 1);
        let req = &requests[0];
        assert_eq!(req.method, "GET", "read command must use GET");
        assert_eq!(req.raw_path, case.path, "path for {}", case.command);
        assert_eq!(
            req.target.split_once('?').map_or("", |(_, q)| q),
            req.raw_query
        );
        assert!(req.body.is_empty(), "GET body must be empty");
        assert_eq!(
            req.header("authorization"),
            Some(format!("Bearer {token}").as_str())
        );
        assert!(
            req.header("accept")
                .is_some_and(|accept| accept.contains("application/json"))
        );
        assert!(
            !req.raw_query.contains("accessToken") && !req.target.contains(&token),
            "token must never be placed in URL/query"
        );
        let expected_query: BTreeMap<String, String> = case
            .query
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        assert_eq!(
            req.decoded_query(),
            expected_query,
            "query for {}",
            case.command
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_and_access_preview_path_and_query_percent_encoding() {
    let env = TestEnv::new();
    let token = "adm_encoding_test_token_123456";
    let user_id = "usr/空间 A?x=1&y=2#frag";
    let expected_segment_path = {
        let url = url::Url::parse("http://127.0.0.1:1").expect("url");
        let mut url = url;
        {
            let mut segments = url.path_segments_mut().expect("segments");
            segments.pop_if_empty();
            segments.push(user_id);
        }
        url.path().trim_start_matches('/').to_owned()
    };

    let mock = MockServer::spawn(|_| {
        MockResponse::json(200, json!({"userId": "ok", "entries": [], "total": 0}))
    });
    let run = env
        .run_with(
            Some(&mock.url()),
            &["users", "access-preview", "--user-id", user_id],
            &[("DSH_CONNECT_TOKEN", Some(token))],
            &[],
        )
        .await;
    run.assert_success();
    let req = mock.requests().pop().expect("request");
    assert_eq!(req.raw_query, "", "no raw ? from ID should leak into query");
    assert!(
        !req.raw_path.contains(' '),
        "path must not contain raw spaces"
    );
    assert_eq!(
        req.raw_path,
        format!("/v1/admin/users/{expected_segment_path}/access-preview")
    );
    let decoded_segment = req
        .raw_path
        .trim_start_matches("/v1/admin/users/")
        .trim_end_matches("/access-preview");
    assert_eq!(
        percent_decode(decoded_segment),
        user_id,
        "path segment round-trips"
    );

    // Audit list filters encode form values cleanly.
    let run = env
        .run_with(
            Some(&mock.url()),
            &[
                "audit",
                "list",
                "--actor",
                "user:u 1+bob",
                "--action",
                "admin.user.update",
                "--device-id",
                "dev/a&b=c",
                "--result",
                "error",
                "--from",
                "2026-12-01T00:00:00Z",
                "--to",
                "2026-12-27T23:59:59+08:00",
                "--limit",
                "25",
                "--offset",
                "50",
            ],
            &[("DSH_CONNECT_TOKEN", Some(token))],
            &[],
        )
        .await;
    run.assert_success();
    let req = mock.requests().pop().expect("audit request");
    assert_eq!(req.method, "GET");
    assert_eq!(req.raw_path, "/v1/admin/audit");
    assert!(
        !req.raw_query.contains(' '),
        "raw query must not contain unencoded spaces"
    );
    let query = req.decoded_query();
    let expected: BTreeMap<String, String> = [
        ("actor", "user:u 1+bob"),
        ("action", "admin.user.update"),
        ("deviceId", "dev/a&b=c"),
        ("result", "error"),
        ("from", "2026-12-01T00:00:00Z"),
        ("to", "2026-12-27T23:59:59+08:00"),
        ("limit", "25"),
        ("offset", "50"),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v.to_owned()))
    .collect();
    assert_eq!(query, expected);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sessions_list_filters_locally_without_sending_query_params() {
    let env = TestEnv::new();
    let server_body = json!({
        "sessions": [
            {"sessionId": "s1", "deviceId": "dev_1", "workspaceId": "ws_1", "title": "one"},
            {"sessionId": "s2", "deviceId": "dev_1", "workspaceId": "ws_2", "title": "two"},
            {"sessionId": "s3", "deviceId": "dev_2", "workspaceId": "ws_1", "title": "three"},
            {"sessionId": "s4", "deviceId": "dev_10", "workspaceId": "ws_1", "title": "ten"}
        ],
        "warnings": [
            {"deviceId": "dev_1", "code": "command_timeout"},
            {"deviceId": "dev_2", "code": "device_offline"}
        ]
    });
    let body_clone = server_body.clone();
    let mock = MockServer::spawn(move |_| MockResponse::json(200, body_clone.clone()));
    let token = "adm_sessions_filter_token_12345";

    // Exact (non-prefix) match: dev_1 must not match dev_10.
    let run = env
        .run_with(
            Some(&mock.url()),
            &[
                "sessions",
                "list",
                "--device",
                "dev_1",
                "--workspace",
                "ws_1",
            ],
            &[("DSH_CONNECT_TOKEN", Some(token))],
            &[],
        )
        .await;
    let value = run.assert_success();
    assert_eq!(
        value["data"]["sessions"],
        json!([
            {"sessionId": "s1", "deviceId": "dev_1", "workspaceId": "ws_1", "title": "one"}
        ])
    );
    let req = mock.requests().pop().expect("request");
    assert_eq!(req.raw_path, "/v1/admin/sessions");
    assert_eq!(
        req.raw_query, "",
        "local filters must not send deviceId/workspaceId query params"
    );

    // Only --workspace filter.
    let run = env
        .run_with(
            Some(&mock.url()),
            &["sessions", "list", "--workspace", "ws_2"],
            &[("DSH_CONNECT_TOKEN", Some(token))],
            &[],
        )
        .await;
    let value = run.assert_success();
    assert_eq!(
        value["data"]["sessions"].as_array().expect("array").len(),
        1
    );
    assert_eq!(value["data"]["sessions"][0]["sessionId"], json!("s2"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sessions_page_uses_bootstrap_endpoint_and_encodes_params() {
    let env = TestEnv::new();
    let bootstrap_token = "bootstrap-secret-token-for-sessions-page";
    let session_id = "sess/with space+plus?";
    let mock = MockServer::spawn(move |req| {
        if req.header("authorization") == Some(format!("Bearer {bootstrap_token}").as_str()) {
            MockResponse::json(
                200,
                json!({"items": [{"id": "m1"}], "nextCursor": "next-1"}),
            )
        } else {
            MockResponse::v1_error(
                401,
                "unauthorized",
                "valid bootstrap bearer token required",
                false,
                None,
            )
        }
    });

    // Missing --device rejected locally (exit 2) with zero requests.
    let missing_device = env
        .run_with(
            Some(&mock.url()),
            &["sessions", "page", session_id],
            &[("DSH_CONNECT_TOKEN", Some(bootstrap_token))],
            &[],
        )
        .await;
    missing_device.assert_error(2);
    assert_eq!(mock.request_count(), 0);

    // Valid bootstrap call.
    let run = env
        .run_with(
            Some(&mock.url()),
            &[
                "sessions",
                "page",
                session_id,
                "--device",
                "dev_1",
                "--cursor",
                "cursor+abc/def=",
                "--limit",
                "75",
                "--command-timeout-ms",
                "8000",
            ],
            &[("DSH_CONNECT_TOKEN", Some(bootstrap_token))],
            &[],
        )
        .await;
    let value = run.assert_success();
    assert_eq!(value["command"], json!("sessions.page"));
    assert_eq!(value["data"]["nextCursor"], json!("next-1"));
    let req = mock.requests().pop().expect("page request");
    assert_eq!(req.method, "GET");
    assert_eq!(
        percent_decode(
            req.raw_path
                .trim_start_matches("/v1/sessions/")
                .trim_end_matches("/page")
        ),
        session_id
    );
    assert_eq!(
        req.decoded_query(),
        [
            ("deviceId".to_owned(), "dev_1".to_owned()),
            ("cursor".to_owned(), "cursor+abc/def=".to_owned()),
            ("limit".to_owned(), "75".to_owned()),
            ("timeoutMs".to_owned(), "8000".to_owned()),
        ]
        .into_iter()
        .collect::<BTreeMap<_, _>>()
    );
    assert!(
        !req.raw_query.contains(session_id),
        "sessionId belongs in path, not query"
    );

    // Admin session token on bootstrap-only endpoint gets 401 -> exit 5 (`auth`).
    let run = env
        .run_with(
            Some(&mock.url()),
            &["sessions", "page", "sess_1", "--device", "dev_1"],
            &[("DSH_CONNECT_TOKEN", Some("adm_admin_session_not_bootstrap"))],
            &[],
        )
        .await;
    let envelope = run.assert_error(5);
    assert_eq!(envelope["error"]["kind"], json!("auth"));
    assert_eq!(envelope["error"]["code"], json!("unauthorized"));
    assert_eq!(envelope["error"]["httpStatus"], json!(401));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn global_flags_work_before_or_after_subcommands() {
    let env = TestEnv::new();
    let mock = MockServer::spawn(|_| MockResponse::json(200, json!({"ok": true})));
    let token = "adm_global_flag_position_12345";

    let url = mock.url();
    for args in [
        vec!["--server", url.as_str(), "--output", "json", "overview"],
        vec!["overview", "--server", url.as_str(), "--output", "json"],
    ] {
        let run = env
            .run_with(None, &args, &[("DSH_CONNECT_TOKEN", Some(token))], &[])
            .await;
        assert_eq!(run.assert_success()["data"], json!({"ok": true}));
    }
}
