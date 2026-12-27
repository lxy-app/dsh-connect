use std::{
    env,
    net::TcpListener as StdTcpListener,
    process::{Child, Command, Stdio},
    time::Duration,
};

use dsh_connect_app::device_token_hash;
use dsh_connect_infrastructure::postgres::PgDatabase;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sha2::Digest;
use sqlx::postgres::PgConnectOptions;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

mod support;
use support::{TestDatabase, configured_postgres};

type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
const PNG_BYTES: &[u8] = b"\x89PNG\r\n\x1a\n";
const PDF_BYTES: &[u8] = b"%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n";

#[tokio::test]
async fn go_rust_black_box_differential_and_go_rollback() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let go_binary = env::var("DSH_CONNECT_GO_SERVER_BINARY").ok();
    let rust_binary = env::var("DSH_CONNECT_RUST_SERVER_BINARY").ok();
    let (Some(go_binary), Some(rust_binary)) = (go_binary, rust_binary) else {
        if env::var("DSH_CONNECT_REQUIRE_DIFFERENTIAL").as_deref() == Ok("1") {
            panic!("Go/Rust differential requires both Server binaries");
        }
        eprintln!("Go/Rust differential skipped; set both Server binary paths");
        return;
    };
    let go_db = prepare_database(&base).await;
    let rust_db = prepare_database(&base).await;
    let mut go = ServerProcess::start(&go_db, &go_binary, false).await;
    let mut rust = ServerProcess::start(&rust_db, &rust_binary, true).await;
    let http = reqwest::Client::new();
    let go_login = login(&http, &go.url).await;
    let rust_login = login(&http, &rust.url).await;
    assert_eq!(go_login["user"], rust_login["user"]);
    let go_access = go_login["accessToken"]
        .as_str()
        .expect("Go access")
        .to_owned();
    let rust_access = rust_login["accessToken"]
        .as_str()
        .expect("Rust access")
        .to_owned();
    let rust_refresh = rust_login["refreshToken"]
        .as_str()
        .expect("Rust refresh")
        .to_owned();
    let mut go_connector = connector(&go.url).await;
    let mut rust_connector = connector(&rust.url).await;
    let mut device_projections = Vec::new();
    let mut device_errors = Vec::new();
    for (base, access) in [(&go.url, &go_access), (&rust.url, &rust_access)] {
        let response = http
            .get(format!("{base}/v1/devices"))
            .bearer_auth(access)
            .send()
            .await
            .expect("Mobile token must not read bootstrap devices");
        assert_eq!(response.status(), 401);
        let error = response.json::<Value>().await.expect("unauthorized JSON");
        assert_eq!(error["error"]["code"], "unauthorized");
        device_errors.push(error);

        let response = http
            .get(format!("{base}/v1/devices"))
            .bearer_auth("differential-only")
            .send()
            .await
            .expect("bootstrap devices");
        assert_eq!(response.status(), 200);
        let mut body = response_json(response).await;
        let devices = body["devices"].as_array().expect("devices");
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0]["deviceId"], "dev-diff");
        assert_eq!(devices[0]["status"], "online");
        assert_eq!(devices[0]["workspaces"][0]["path"], "/workspace");
        assert!(devices[0].get("hasToken").is_none());
        for device in body["devices"].as_array_mut().expect("devices") {
            for key in ["createdAt", "updatedAt", "lastSeenAt"] {
                assert!(device[key].is_string(), "missing {key}");
                device[key] = Value::String("<timestamp>".to_owned());
            }
        }
        device_projections.push(body);
    }
    assert_eq!(device_projections[0], device_projections[1]);
    assert_eq!(device_errors[0], device_errors[1]);
    for (base, access) in [(&go.url, &go_access), (&rust.url, &rust_access)] {
        let response = http
            .get(format!("{base}/v1/mobile/access"))
            .bearer_auth(access)
            .send()
            .await
            .expect("mobile access overview");
        assert_eq!(response.status(), 200);
        let body = response_json(response).await;
        assert_eq!(body["desktops"].as_array().expect("desktops").len(), 1);
        assert_eq!(body["desktops"][0]["deviceId"], "dev-diff");
        assert_eq!(body["desktops"][0]["online"], true);
        assert!(!body.to_string().contains("/workspace"));
    }
    for (base, access) in [(&go.url, &go_access), (&rust.url, &rust_access)] {
        let response = http
            .get(format!("{base}/v1/mobile/devices"))
            .bearer_auth(access)
            .send()
            .await
            .expect("owned mobile devices");
        assert_eq!(response.status(), 200);
        let body = response_json(response).await;
        assert_eq!(body["devices"].as_array().expect("devices").len(), 1);
        assert_eq!(body["devices"][0]["deviceId"], "dev-diff");
        assert_eq!(body["devices"][0]["deviceName"], "Diff");
        assert_eq!(body["devices"][0]["online"], true);
        assert_eq!(body["devices"][0]["visibleWorkspaceCount"], 1);
        assert_eq!(body["devices"][0]["totalWorkspaceCount"], 1);
        assert!(body["devices"][0]["lastSeenAt"].is_string());
        assert!(!body.to_string().contains("/workspace"));
    }
    let go_audience = control_request(
        &mut go_connector,
        "req-audience-diff",
        "interaction.audience",
        json!({"workspaceId": "ws-1"}),
    )
    .await;
    let rust_audience = control_request(
        &mut rust_connector,
        "req-audience-diff",
        "interaction.audience",
        json!({"workspaceId": "ws-1"}),
    )
    .await;
    assert_eq!(go_audience, rust_audience);
    assert_eq!(go_audience["result"]["watching"], true);
    assert_eq!(go_audience["result"]["ttlMs"], 600000);

    let grants = json!({
        "workspaces": [{"id":"ws-1","name":"Workspace","path":"/workspace"}],
        "scopes": ["read","prompt","approve","cancel"]
    });
    let go_grants = normalize_control_device(
        control_request(
            &mut go_connector,
            "req-grants-diff",
            "pair.updateGrants",
            grants.clone(),
        )
        .await,
    );
    let rust_grants = normalize_control_device(
        control_request(
            &mut rust_connector,
            "req-grants-diff",
            "pair.updateGrants",
            grants,
        )
        .await,
    );
    assert_eq!(go_grants, rust_grants);
    assert!(go_grants["result"].get("hasToken").is_none());

    let new_member = json!({
        "email": "web-member@example.test",
        "displayName": "Web Member",
        "password": "web-member-password",
        "role": "member"
    });
    let mut created_members = Vec::new();
    for base in [&go.url, &rust.url] {
        let response = http
            .post(format!("{base}/v1/admin/users"))
            .bearer_auth("differential-only")
            .json(&new_member)
            .send()
            .await
            .expect("create member");
        assert_eq!(response.status(), 201);
        let mut body = response.json::<Value>().await.expect("created member JSON");
        assert_eq!(body["email"], "web-member@example.test");
        assert_eq!(body["role"], "member");
        assert!(body.get("passwordHash").is_none());
        for key in ["id", "createdAt", "updatedAt"] {
            assert!(body[key].is_string());
            body[key] = Value::String("<normalized>".to_owned());
        }
        created_members.push(body);
    }
    assert_eq!(created_members[0], created_members[1]);

    let mut member_logins = Vec::new();
    for base in [&go.url, &rust.url] {
        let response = http
            .post(format!("{base}/v1/admin/auth/login"))
            .json(&json!({"email": "web-member@example.test", "password": "web-member-password"}))
            .send()
            .await
            .expect("member admin login");
        assert_eq!(response.status(), 200);
        let mut body = response_json(response).await;
        assert_eq!(body["user"]["role"], "member");
        assert_eq!(body["user"]["status"], "active");
        body["token"] = Value::String("<token>".to_owned());
        body["expiresAt"] = Value::String("<expiresAt>".to_owned());
        for key in ["id", "createdAt", "updatedAt", "lastLoginAt"] {
            if body["user"].get(key).is_some() {
                body["user"][key] = Value::String("<normalized>".to_owned());
            }
        }
        member_logins.push(body);
    }
    assert_eq!(member_logins[0], member_logins[1]);

    let bootstrap_list_path = "/v1/sessions?deviceId=dev-diff&workspaceId=ws-1&timeoutMs=2000";
    let go_list = spawn_get(&http, &go.url, bootstrap_list_path, "differential-only");
    let rust_list = spawn_get(&http, &rust.url, bootstrap_list_path, "differential-only");
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_read_commands(&go_command, &rust_command, "session.list");
    respond_result(&mut go_connector, &go_command, json!({"sessions": []})).await;
    respond_result(&mut rust_connector, &rust_command, json!({"sessions": []})).await;
    let go_response = response_json(
        go_list
            .await
            .expect("Go bootstrap list task")
            .expect("Go bootstrap list"),
    )
    .await;
    let rust_response = response_json(
        rust_list
            .await
            .expect("Rust bootstrap list task")
            .expect("Rust bootstrap list"),
    )
    .await;
    assert_eq!(go_response, rust_response);

    let bootstrap_create = json!({
        "requestId": "req-bootstrap-diff-create",
        "deviceId": "dev-diff",
        "workspaceId": "ws-1",
        "timeoutMs": 2000
    });
    let go_create = spawn_json_post(
        &http,
        &go.url,
        "/v1/sessions",
        "differential-only",
        &bootstrap_create,
    );
    let rust_create = spawn_json_post(
        &http,
        &rust.url,
        "/v1/sessions",
        "differential-only",
        &bootstrap_create,
    );
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_eq!(go_command, rust_command, "bootstrap create commands differ");
    assert_eq!(go_command["method"], "session.create");
    let create_result = json!({"sessionId": "ses-bootstrap-diff", "workspaceId": "ws-1"});
    respond_result(&mut go_connector, &go_command, create_result.clone()).await;
    respond_result(&mut rust_connector, &rust_command, create_result.clone()).await;
    let go_response = response_json(
        go_create
            .await
            .expect("Go bootstrap create task")
            .expect("Go bootstrap create"),
    )
    .await;
    let rust_response = response_json(
        rust_create
            .await
            .expect("Rust bootstrap create task")
            .expect("Rust bootstrap create"),
    )
    .await;
    assert_eq!(go_response, rust_response);

    for (base, connector) in [
        (&go.url, &mut go_connector),
        (&rust.url, &mut rust_connector),
    ] {
        let replay = http
            .post(format!("{base}/v1/sessions"))
            .bearer_auth("differential-only")
            .json(&bootstrap_create)
            .send()
            .await
            .expect("bootstrap create replay");
        assert_eq!(response_json(replay).await, create_result);
        assert_no_frame(connector).await;
    }

    let bootstrap_page_path =
        "/v1/sessions/ses-bootstrap-diff/page?deviceId=dev-diff&cursor=42&limit=50&timeoutMs=2000";
    let go_page = spawn_get(&http, &go.url, bootstrap_page_path, "differential-only");
    let rust_page = spawn_get(&http, &rust.url, bootstrap_page_path, "differential-only");
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_read_commands(&go_command, &rust_command, "session.page");
    let page_result = json!({"items": [], "nextCursor": "41"});
    respond_result(&mut go_connector, &go_command, page_result.clone()).await;
    respond_result(&mut rust_connector, &rust_command, page_result.clone()).await;
    let go_response = response_json(
        go_page
            .await
            .expect("Go bootstrap page task")
            .expect("Go bootstrap page"),
    )
    .await;
    let rust_response = response_json(
        rust_page
            .await
            .expect("Rust bootstrap page task")
            .expect("Rust bootstrap page"),
    )
    .await;
    assert_eq!(go_response, rust_response);

    let bootstrap_prompt = json!({
        "requestId": "req-bootstrap-diff-prompt",
        "deviceId": "dev-diff",
        "mode": "queue",
        "content": [{"type": "text", "text": "<hello>"}],
        "clientTimeZone": "UTC",
        "timeoutMs": 2000
    });
    let go_prompt = spawn_json_post(
        &http,
        &go.url,
        "/v1/sessions/ses-bootstrap-diff/prompt",
        "differential-only",
        &bootstrap_prompt,
    );
    let rust_prompt = spawn_json_post(
        &http,
        &rust.url,
        "/v1/sessions/ses-bootstrap-diff/prompt",
        "differential-only",
        &bootstrap_prompt,
    );
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_eq!(go_command, rust_command, "bootstrap prompt commands differ");
    assert_eq!(go_command["method"], "session.prompt");
    let prompt_result = json!({
        "sessionId": "ses-bootstrap-diff",
        "requestId": "req-bootstrap-diff-prompt",
        "status": "accepted"
    });
    respond_result(&mut go_connector, &go_command, prompt_result.clone()).await;
    respond_result(&mut rust_connector, &rust_command, prompt_result.clone()).await;
    let go_response = go_prompt
        .await
        .expect("Go bootstrap prompt task")
        .expect("Go bootstrap prompt");
    let rust_response = rust_prompt
        .await
        .expect("Rust bootstrap prompt task")
        .expect("Rust bootstrap prompt");
    assert_eq!(go_response.status(), rust_response.status());
    assert_eq!(
        normalized_body(go_response.bytes().await.expect("Go bootstrap prompt body")),
        normalized_body(
            rust_response
                .bytes()
                .await
                .expect("Rust bootstrap prompt body")
        )
    );
    for (base, connector) in [
        (&go.url, &mut go_connector),
        (&rust.url, &mut rust_connector),
    ] {
        let replay = http
            .post(format!("{base}/v1/sessions/ses-bootstrap-diff/prompt"))
            .bearer_auth("differential-only")
            .json(&bootstrap_prompt)
            .send()
            .await
            .expect("bootstrap prompt replay");
        assert_eq!(response_json(replay).await, prompt_result);
        assert_no_frame(connector).await;
    }

    let bootstrap_cancel = json!({
        "requestId": "req-bootstrap-diff-cancel",
        "deviceId": "dev-diff",
        "timeoutMs": 2000
    });
    let go_cancel = spawn_json_post(
        &http,
        &go.url,
        "/v1/sessions/ses-bootstrap-diff/cancel",
        "differential-only",
        &bootstrap_cancel,
    );
    let rust_cancel = spawn_json_post(
        &http,
        &rust.url,
        "/v1/sessions/ses-bootstrap-diff/cancel",
        "differential-only",
        &bootstrap_cancel,
    );
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_eq!(go_command, rust_command, "bootstrap cancel commands differ");
    assert_eq!(go_command["method"], "session.cancel");
    respond_result(&mut go_connector, &go_command, json!({"accepted": true})).await;
    respond_result(
        &mut rust_connector,
        &rust_command,
        json!({"accepted": true}),
    )
    .await;
    let go_response = response_json(
        go_cancel
            .await
            .expect("Go bootstrap cancel task")
            .expect("Go bootstrap cancel"),
    )
    .await;
    let rust_response = response_json(
        rust_cancel
            .await
            .expect("Rust bootstrap cancel task")
            .expect("Rust bootstrap cancel"),
    )
    .await;
    assert_eq!(go_response, rust_response);

    for (name, preset, reported) in [
        ("omitted", None, "host-default"),
        ("standard", Some("standard"), "standard"),
        ("cordis", Some("cordis"), "cordis"),
    ] {
        let session_id = format!("ses-created-{name}");
        let request_id = format!("req-create-{name}");
        let mut body = json!({
            "requestId": request_id,
            "deviceId": "dev-diff",
            "workspaceId": "ws-1",
            "timeoutMs": 2000,
        });
        if let Some(preset) = preset {
            body["agentPreset"] = json!(preset);
        }
        let go_create = spawn_json_post(&http, &go.url, "/v1/mobile/sessions", &go_access, &body);
        let rust_create =
            spawn_json_post(&http, &rust.url, "/v1/mobile/sessions", &rust_access, &body);
        let go_command = next_json(&mut go_connector).await;
        let rust_command = next_json(&mut rust_connector).await;
        assert_read_commands(&go_command, &rust_command, "session.create");
        let expected_params = match preset {
            Some(preset) => json!({"agentPreset": preset, "workspaceId": "ws-1"}),
            None => json!({"workspaceId": "ws-1"}),
        };
        assert_eq!(go_command["params"], expected_params);
        let created = json!({
            "sessionId": session_id,
            "workspaceId": "ws-1",
            "agentPreset": reported,
        });
        respond_result(&mut go_connector, &go_command, created.clone()).await;
        respond_result(&mut rust_connector, &rust_command, created.clone()).await;
        for response in [go_create, rust_create] {
            let response = response
                .await
                .expect("create task")
                .expect("create response");
            assert_eq!(response.status(), 201);
            assert_eq!(
                response.json::<Value>().await.expect("create JSON"),
                created
            );
        }
        for (base, access) in [(&go.url, &go_access), (&rust.url, &rust_access)] {
            let replay = http
                .post(format!("{base}/v1/mobile/sessions"))
                .bearer_auth(access)
                .json(&body)
                .send()
                .await
                .expect("create replay");
            assert_eq!(replay.status(), 201);
            assert_eq!(replay.json::<Value>().await.expect("replay JSON"), created);
        }
        assert_no_frame(&mut go_connector).await;
        assert_no_frame(&mut rust_connector).await;

        body["agentPreset"] = json!(if preset == Some("standard") {
            "cordis"
        } else {
            "standard"
        });
        for (base, access) in [(&go.url, &go_access), (&rust.url, &rust_access)] {
            let conflict = http
                .post(format!("{base}/v1/mobile/sessions"))
                .bearer_auth(access)
                .json(&body)
                .send()
                .await
                .expect("create idempotency conflict");
            assert_eq!(conflict.status(), 409);
            assert_eq!(
                conflict.json::<Value>().await.expect("conflict JSON")["error"]["code"],
                "idempotency_conflict"
            );
        }
        assert_no_frame(&mut go_connector).await;
        assert_no_frame(&mut rust_connector).await;
    }
    for (index, invalid) in [
        json!("unknown"),
        json!(""),
        Value::Null,
        json!(5),
        json!(true),
    ]
    .into_iter()
    .enumerate()
    {
        let body = json!({
            "requestId": format!("req-invalid-preset-{index}"),
            "deviceId": "dev-diff",
            "workspaceId": "ws-1",
            "agentPreset": invalid,
        });
        for (base, access) in [(&go.url, &go_access), (&rust.url, &rust_access)] {
            let response = http
                .post(format!("{base}/v1/mobile/sessions"))
                .bearer_auth(access)
                .json(&body)
                .send()
                .await
                .expect("invalid create preset");
            assert_eq!(response.status(), 400);
            assert_eq!(
                response.json::<Value>().await.expect("preset error")["error"]["code"],
                "invalid_request"
            );
        }
    }
    let unknown_field = json!({
        "requestId": "req-create-unknown-field",
        "deviceId": "dev-diff",
        "workspaceId": "ws-1",
        "unknown": true,
    });
    for (base, access) in [(&go.url, &go_access), (&rust.url, &rust_access)] {
        let response = http
            .post(format!("{base}/v1/mobile/sessions"))
            .bearer_auth(access)
            .json(&unknown_field)
            .send()
            .await
            .expect("unknown create field");
        assert_eq!(response.status(), 400);
    }
    assert_no_frame(&mut go_connector).await;
    assert_no_frame(&mut rust_connector).await;

    let mismatch = json!({
        "requestId": "req-create-preset-mismatch",
        "deviceId": "dev-diff",
        "workspaceId": "ws-1",
        "agentPreset": "cordis",
    });
    let go_create = spawn_json_post(&http, &go.url, "/v1/mobile/sessions", &go_access, &mismatch);
    let rust_create = spawn_json_post(
        &http,
        &rust.url,
        "/v1/mobile/sessions",
        &rust_access,
        &mismatch,
    );
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    let mismatched_result = json!({
        "sessionId": "ses-created-mismatch",
        "workspaceId": "ws-1",
        "agentPreset": "standard",
    });
    respond_result(&mut go_connector, &go_command, mismatched_result.clone()).await;
    respond_result(&mut rust_connector, &rust_command, mismatched_result).await;
    for response in [go_create, rust_create] {
        let response = response
            .await
            .expect("mismatch task")
            .expect("mismatch response");
        assert_eq!(response.status(), 500);
        assert_eq!(
            response.json::<Value>().await.expect("mismatch JSON")["error"]["code"],
            "internal_error"
        );
    }
    for (base, access) in [(&go.url, &go_access), (&rust.url, &rust_access)] {
        let replay = http
            .post(format!("{base}/v1/mobile/sessions"))
            .bearer_auth(access)
            .json(&mismatch)
            .send()
            .await
            .expect("mismatch replay");
        assert_eq!(replay.status(), 500);
    }
    assert_no_frame(&mut go_connector).await;
    assert_no_frame(&mut rust_connector).await;

    let first_prompt = prompt_body("req-created-first-prompt");
    let prompt_path = "/v1/mobile/sessions/ses-created-standard/prompt";
    let go_prompt = spawn_json_post(&http, &go.url, prompt_path, &go_access, &first_prompt);
    let rust_prompt = spawn_json_post(&http, &rust.url, prompt_path, &rust_access, &first_prompt);
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_read_commands(&go_command, &rust_command, "session.prompt");
    assert_eq!(go_command["params"]["sessionId"], "ses-created-standard");
    respond_prompt(&mut go_connector, &go_command).await;
    respond_prompt(&mut rust_connector, &rust_command).await;
    for response in [go_prompt, rust_prompt] {
        let response = response
            .await
            .expect("created prompt task")
            .expect("created prompt response");
        assert_eq!(response.status(), 200);
    }

    let go_upload = upload_png(&http, &go.url, &go_access).await;
    let rust_upload = upload_png(&http, &rust.url, &rust_access).await;
    assert_eq!(go_upload["kind"], "image");
    assert_eq!(rust_upload["kind"], "image");
    assert_eq!(go_upload["mime"], rust_upload["mime"]);
    assert_eq!(go_upload["bytes"], rust_upload["bytes"]);
    let go_attachment = go_upload["attachmentId"].as_str().expect("Go attachment");
    let rust_attachment = rust_upload["attachmentId"]
        .as_str()
        .expect("Rust attachment");
    for (base, access, attachment) in [
        (&go.url, &go_access, go_attachment),
        (&rust.url, &rust_access, rust_attachment),
    ] {
        let mobile = http
            .get(format!("{base}/v1/mobile/attachments/{attachment}"))
            .bearer_auth(access)
            .send()
            .await
            .expect("Mobile attachment download");
        assert_eq!(mobile.status(), 200);
        assert_eq!(mobile.bytes().await.expect("Mobile bytes"), PNG_BYTES);
        let connector = http
            .get(format!("{base}/v1/connector/uploads/{attachment}"))
            .bearer_auth("dct-diff")
            .send()
            .await
            .expect("Connector attachment download");
        assert_eq!(connector.status(), 200);
        assert_eq!(connector.bytes().await.expect("Connector bytes"), PNG_BYTES);
    }
    for (go_path, rust_path, go_token, rust_token) in [
        (
            format!("/v1/mobile/attachments/{go_attachment}"),
            format!("/v1/mobile/attachments/{rust_attachment}"),
            go_access.as_str(),
            rust_access.as_str(),
        ),
        (
            format!("/v1/connector/uploads/{go_attachment}"),
            format!("/v1/connector/uploads/{rust_attachment}"),
            "dct-diff",
            "dct-diff",
        ),
    ] {
        let go_baseline = byte_request(
            &http,
            &go.url,
            &go_path,
            reqwest::Method::GET,
            go_token,
            &[],
        )
        .await;
        let rust_baseline = byte_request(
            &http,
            &rust.url,
            &rust_path,
            reqwest::Method::GET,
            rust_token,
            &[],
        )
        .await;
        assert_byte_response_match(go_baseline.clone(), rust_baseline.clone());
        assert_eq!(go_baseline.body, PNG_BYTES);
        let etag = go_baseline.headers()["ETag"]
            .to_str()
            .expect("ETag")
            .to_owned();
        let last_modified = go_baseline.headers()["Last-Modified"]
            .to_str()
            .expect("Last-Modified")
            .to_owned();
        let cases: Vec<ByteCase> = vec![
            (
                reqwest::Method::GET,
                vec![("If-None-Match", etag.clone())],
                reqwest::StatusCode::NOT_MODIFIED,
                Some(b""),
            ),
            (
                reqwest::Method::GET,
                vec![("If-None-Match", format!("W/{etag}"))],
                reqwest::StatusCode::NOT_MODIFIED,
                Some(b""),
            ),
            (
                reqwest::Method::GET,
                vec![("If-None-Match", "*".to_owned())],
                reqwest::StatusCode::NOT_MODIFIED,
                Some(b""),
            ),
            (
                reqwest::Method::GET,
                vec![("If-None-Match", format!("\"other\", {etag}"))],
                reqwest::StatusCode::NOT_MODIFIED,
                Some(b""),
            ),
            (
                reqwest::Method::GET,
                vec![("If-None-Match", format!("garbage, {etag}"))],
                reqwest::StatusCode::OK,
                Some(PNG_BYTES),
            ),
            (
                reqwest::Method::GET,
                vec![("If-Match", "\"other\"".to_owned())],
                reqwest::StatusCode::PRECONDITION_FAILED,
                Some(b""),
            ),
            (
                reqwest::Method::GET,
                vec![
                    ("If-Match", etag.clone()),
                    ("Range", "bytes=0-3".to_owned()),
                ],
                reqwest::StatusCode::PARTIAL_CONTENT,
                Some(&PNG_BYTES[..4]),
            ),
            (
                reqwest::Method::GET,
                vec![("Range", "bytes=0-3".to_owned())],
                reqwest::StatusCode::PARTIAL_CONTENT,
                Some(&PNG_BYTES[..4]),
            ),
            (
                reqwest::Method::GET,
                vec![("Range", "bytes=-3".to_owned())],
                reqwest::StatusCode::PARTIAL_CONTENT,
                Some(&PNG_BYTES[PNG_BYTES.len() - 3..]),
            ),
            (
                reqwest::Method::GET,
                vec![
                    ("If-None-Match", etag.clone()),
                    ("Range", "bytes=0-3".to_owned()),
                ],
                reqwest::StatusCode::NOT_MODIFIED,
                Some(b""),
            ),
            (
                reqwest::Method::GET,
                vec![
                    ("Range", "bytes=0-3".to_owned()),
                    ("If-Range", etag.clone()),
                ],
                reqwest::StatusCode::PARTIAL_CONTENT,
                Some(&PNG_BYTES[..4]),
            ),
            (
                reqwest::Method::GET,
                vec![
                    ("Range", "bytes=0-3".to_owned()),
                    ("If-Range", format!("W/{etag}")),
                ],
                reqwest::StatusCode::OK,
                Some(PNG_BYTES),
            ),
            (
                reqwest::Method::GET,
                vec![("Range", "items=0-1".to_owned())],
                reqwest::StatusCode::RANGE_NOT_SATISFIABLE,
                Some(b"invalid range\n"),
            ),
            (
                reqwest::Method::GET,
                vec![("Range", "bytes=99-".to_owned())],
                reqwest::StatusCode::RANGE_NOT_SATISFIABLE,
                Some(b"invalid range: failed to overlap\n"),
            ),
            (
                reqwest::Method::GET,
                vec![("Range", "bytes=0-1,6-7".to_owned())],
                reqwest::StatusCode::PARTIAL_CONTENT,
                None,
            ),
            (
                reqwest::Method::GET,
                vec![("If-Modified-Since", last_modified)],
                reqwest::StatusCode::NOT_MODIFIED,
                Some(b""),
            ),
            (
                reqwest::Method::GET,
                vec![(
                    "If-Unmodified-Since",
                    "Sat, 01 Jan 2000 00:00:00 GMT".to_owned(),
                )],
                reqwest::StatusCode::PRECONDITION_FAILED,
                Some(b""),
            ),
            (
                reqwest::Method::HEAD,
                vec![("Range", "bytes=0-3".to_owned())],
                reqwest::StatusCode::PARTIAL_CONTENT,
                Some(b""),
            ),
            (
                reqwest::Method::HEAD,
                vec![("If-None-Match", etag.clone())],
                reqwest::StatusCode::NOT_MODIFIED,
                Some(b""),
            ),
        ];
        for (method, headers, expected_status, expected_body) in cases {
            let go_response =
                byte_request(&http, &go.url, &go_path, method.clone(), go_token, &headers).await;
            let rust_response =
                byte_request(&http, &rust.url, &rust_path, method, rust_token, &headers).await;
            assert_eq!(go_response.status, expected_status, "headers {headers:?}");
            assert_byte_response_match(go_response.clone(), rust_response.clone());
            if let Some(expected_body) = expected_body {
                assert_eq!(go_response.body, expected_body, "headers {headers:?}");
            }
        }
    }
    let upload_cases: Vec<UploadCase> = vec![
        (
            reqwest::header::HeaderValue::from_static("%E6%88%AA%E5%9B%BE+01.png"),
            Some("url"),
            PNG_BYTES,
            reqwest::StatusCode::CREATED,
            Some(("截图 01.png", "image", "image/png")),
        ),
        (
            reqwest::header::HeaderValue::from_bytes("原图.png".as_bytes()).expect("UTF-8 header"),
            None,
            PNG_BYTES,
            reqwest::StatusCode::CREATED,
            Some(("原图.png", "image", "image/png")),
        ),
        (
            reqwest::header::HeaderValue::from_static("bad%zz.png"),
            Some("url"),
            PNG_BYTES,
            reqwest::StatusCode::BAD_REQUEST,
            None,
        ),
        (
            reqwest::header::HeaderValue::from_static("bad%.png"),
            Some("url"),
            b"",
            reqwest::StatusCode::BAD_REQUEST,
            None,
        ),
        (
            reqwest::header::HeaderValue::from_static("empty.png"),
            None,
            b"",
            reqwest::StatusCode::BAD_REQUEST,
            None,
        ),
        (
            reqwest::header::HeaderValue::from_static("bad%00.png"),
            Some("url"),
            PNG_BYTES,
            reqwest::StatusCode::BAD_REQUEST,
            None,
        ),
        (
            reqwest::header::HeaderValue::from_static("%FF.png"),
            Some("url"),
            PNG_BYTES,
            reqwest::StatusCode::INTERNAL_SERVER_ERROR,
            None,
        ),
        (
            reqwest::header::HeaderValue::from_static("demo.ts"),
            None,
            b"export const value = 1;\n",
            reqwest::StatusCode::CREATED,
            Some(("demo.ts", "file", "text/plain; charset=utf-8")),
        ),
        (
            reqwest::header::HeaderValue::from_static("data.json"),
            None,
            b"{\"a\":1}",
            reqwest::StatusCode::CREATED,
            Some(("data.json", "file", "text/plain; charset=utf-8")),
        ),
        (
            reqwest::header::HeaderValue::from_static("page.html"),
            None,
            b"<p>hello</p>",
            reqwest::StatusCode::CREATED,
            Some(("page.html", "file", "text/html; charset=utf-8")),
        ),
        (
            reqwest::header::HeaderValue::from_static("new.docx"),
            None,
            b"PK\x03\x04office",
            reqwest::StatusCode::CREATED,
            Some(("new.docx", "file", "application/zip")),
        ),
        (
            reqwest::header::HeaderValue::from_static("legacy.doc"),
            None,
            b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1\0\0",
            reqwest::StatusCode::CREATED,
            Some(("legacy.doc", "file", "application/msword")),
        ),
        (
            reqwest::header::HeaderValue::from_static("bitmap.bmp"),
            None,
            b"BM\0payload",
            reqwest::StatusCode::CREATED,
            Some(("bitmap.bmp", "file", "image/bmp")),
        ),
        (
            reqwest::header::HeaderValue::from_static("binary.txt"),
            None,
            b"binary\0payload",
            reqwest::StatusCode::CREATED,
            Some(("binary.txt", "file", "text/plain")),
        ),
    ];
    for (name, encoding, bytes, expected_status, projection) in upload_cases {
        let go_response =
            upload_named(&http, &go.url, &go_access, name.clone(), encoding, bytes).await;
        let rust_response = upload_named(
            &http,
            &rust.url,
            &rust_access,
            name.clone(),
            encoding,
            bytes,
        )
        .await;
        assert_eq!(go_response.0, expected_status);
        assert_eq!(rust_response.0, expected_status);
        if let Some((name, kind, mime)) = projection {
            for body in [&go_response.1, &rust_response.1] {
                assert_eq!(body["name"], name);
                assert_eq!(body["kind"], kind);
                assert_eq!(body["mime"], mime);
                assert_eq!(body["bytes"], bytes.len());
                assert!(
                    body["attachmentId"]
                        .as_str()
                        .expect("upload id")
                        .starts_with("atu_")
                );
            }
        } else {
            assert_eq!(go_response.1, rust_response.1, "name {:?}", name.as_bytes());
        }
    }

    let png_digest = hex::encode(sha2::Sha256::digest(PNG_BYTES));
    let etag = format!("\"{png_digest}\"");
    for test in [&go_db, &rust_db] {
        set_blob_last_used_sentinel(test, &png_digest).await;
    }
    for (base, access, attachment) in [
        (&go.url, &go_access, go_attachment),
        (&rust.url, &rust_access, rust_attachment),
    ] {
        let response = byte_request(
            &http,
            base,
            &format!("/v1/mobile/attachments/{attachment}"),
            reqwest::Method::GET,
            access,
            &[("If-None-Match", etag.clone())],
        )
        .await;
        assert_eq!(response.status, 304);
    }
    for test in [&go_db, &rust_db] {
        assert!(blob_last_used_changed(test, &png_digest).await);
    }
    for test in [&go_db, &rust_db] {
        set_blob_last_used_sentinel(test, &png_digest).await;
    }
    for (base, attachment) in [(&go.url, go_attachment), (&rust.url, rust_attachment)] {
        let response = byte_request(
            &http,
            base,
            &format!("/v1/connector/uploads/{attachment}"),
            reqwest::Method::GET,
            "dct-diff",
            &[("If-None-Match", etag.clone())],
        )
        .await;
        assert_eq!(response.status, 304);
    }
    for test in [&go_db, &rust_db] {
        assert!(!blob_last_used_changed(test, &png_digest).await);
    }

    for (test, attachment) in [(&go_db, go_attachment), (&rust_db, rust_attachment)] {
        let database = test.connect().await;
        sqlx::query("UPDATE session_attachments SET state = 'failed' WHERE id = $1")
            .bind(attachment)
            .execute(database.pool())
            .await
            .expect("make upload non-ready");
        database.close().await;
    }
    let mut non_ready = Vec::new();
    for base in [&go.url, &rust.url] {
        let attachment = if base == &go.url {
            go_attachment
        } else {
            rust_attachment
        };
        let response = http
            .get(format!("{base}/v1/connector/uploads/{attachment}"))
            .bearer_auth("dct-diff")
            .send()
            .await
            .expect("non-ready Connector upload");
        assert_eq!(response.status(), 404);
        non_ready.push(response.json::<Value>().await.expect("non-ready JSON"));
    }
    assert_eq!(non_ready[0], non_ready[1]);
    assert_eq!(
        non_ready[0]["error"]["message"],
        "attachment is not a staged upload"
    );
    for (test, attachment) in [(&go_db, go_attachment), (&rust_db, rust_attachment)] {
        let database = test.connect().await;
        sqlx::query("UPDATE session_attachments SET state = 'ready', sha256 = $2 WHERE id = $1")
            .bind(attachment)
            .bind(&png_digest)
            .execute(database.pool())
            .await
            .expect("restore ready upload");
        database.close().await;
    }
    let long_id = "x".repeat(129);
    let mut invalid_ids = Vec::new();
    for base in [&go.url, &rust.url] {
        let response = http
            .get(format!("{base}/v1/connector/uploads/{long_id}"))
            .send()
            .await
            .expect("invalid Connector id");
        assert_eq!(response.status(), 400);
        invalid_ids.push(response.json::<Value>().await.expect("invalid id JSON"));
    }
    assert_eq!(invalid_ids[0], invalid_ids[1]);
    assert_eq!(invalid_ids[0]["error"]["message"], "invalid attachmentId");

    let mut go_attached = prompt_body("req-attached");
    go_attached["text"] = Value::String(String::new());
    go_attached["attachments"] = json!([{"attachmentId": go_attachment}]);
    let mut rust_attached = prompt_body("req-attached");
    rust_attached["text"] = Value::String(String::new());
    rust_attached["attachments"] = json!([{"attachmentId": rust_attachment}]);
    let go_prompt = spawn_prompt(&http, &go.url, &go_access, &go_attached);
    let rust_prompt = spawn_prompt(&http, &rust.url, &rust_access, &rust_attached);
    let mut go_command = next_json(&mut go_connector).await;
    let mut rust_command = next_json(&mut rust_connector).await;
    assert_eq!(go_command["params"]["content"][0]["type"], "image");
    assert_eq!(rust_command["params"]["content"][0]["type"], "image");
    go_command["params"]["content"][0]["attachmentId"] = Value::String("normalized".to_owned());
    rust_command["params"]["content"][0]["attachmentId"] = Value::String("normalized".to_owned());
    assert_eq!(go_command, rust_command);
    respond_prompt(&mut go_connector, &go_command).await;
    respond_prompt(&mut rust_connector, &rust_command).await;
    assert_eq!(
        go_prompt
            .await
            .expect("Go attached task")
            .expect("Go attached")
            .status(),
        rust_prompt
            .await
            .expect("Rust attached task")
            .expect("Rust attached")
            .status()
    );
    for (base, access, attachment) in [
        (&go.url, &go_access, go_attachment),
        (&rust.url, &rust_access, rust_attachment),
    ] {
        let mut wrong = prompt_body("req-wrong-session");
        wrong["attachments"] = json!([{"attachmentId": attachment}]);
        let response = http
            .post(format!("{base}/v1/mobile/sessions/ses-other/prompt"))
            .bearer_auth(access)
            .json(&wrong)
            .send()
            .await
            .expect("wrong session attachment");
        assert_eq!(response.status(), 403);
    }
    let body = prompt_body("req-diff");

    let go_prompt = spawn_prompt(&http, &go.url, &go_access, &body);
    let rust_prompt = spawn_prompt(&http, &rust.url, &rust_access, &body);
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_eq!(go_command, rust_command, "Connector command frames differ");
    respond_prompt(&mut go_connector, &go_command).await;
    respond_prompt(&mut rust_connector, &rust_command).await;
    let go_response = go_prompt.await.expect("Go prompt task").expect("Go prompt");
    let rust_response = rust_prompt
        .await
        .expect("Rust prompt task")
        .expect("Rust prompt");
    assert_eq!(go_response.status(), rust_response.status());
    let expected = normalized_body(go_response.bytes().await.expect("Go body"));
    assert_eq!(
        normalized_body(rust_response.bytes().await.expect("Rust body")),
        expected
    );
    assert_eq!(
        expected,
        br#"{"requestId":"req-diff","status":"accepted"}"#[..]
    );

    let go_replay = http
        .post(format!("{}/v1/mobile/sessions/ses-1/prompt", go.url))
        .bearer_auth(&go_access)
        .json(&body)
        .send()
        .await
        .expect("Go replay")
        .bytes()
        .await
        .expect("Go replay body");
    let rust_replay = http
        .post(format!("{}/v1/mobile/sessions/ses-1/prompt", rust.url))
        .bearer_auth(&rust_access)
        .json(&body)
        .send()
        .await
        .expect("Rust replay")
        .bytes()
        .await
        .expect("Rust replay body");
    assert_eq!(normalized_body(go_replay), normalized_body(rust_replay));

    let mut strict = prompt_body("req-strict");
    strict["shell"] = Value::String("not-allowed".to_owned());
    let go_strict = strict_error(&http, &go.url, &go_access, &strict).await;
    let rust_strict = strict_error(&http, &rust.url, &rust_access, &strict).await;
    assert_eq!(go_strict, rust_strict, "strict JSON errors differ");

    let go_list = spawn_get(&http, &go.url, "/v1/mobile/sessions", &go_access);
    let rust_list = spawn_get(&http, &rust.url, "/v1/mobile/sessions", &rust_access);
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_read_commands(&go_command, &rust_command, "session.list");
    let first_page = json!({
        "sessions": [{
            "sessionId": "ses-1",
            "title": "Differential",
            "workspaceId": "ws-1",
            "status": "active",
            "updatedAt": "2026-01-01T09:00:00.120000000+08:00"
        }],
        "nextCursor": "abcdefghabcdefghabcdefghabcdefgh"
    });
    respond_result(&mut go_connector, &go_command, first_page.clone()).await;
    respond_result(&mut rust_connector, &rust_command, first_page).await;
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_read_commands(&go_command, &rust_command, "session.list");
    assert_eq!(
        go_command["params"]["pageCursor"],
        "abcdefghabcdefghabcdefghabcdefgh"
    );
    let second_page = json!({
        "sessions": [{
            "sessionId": "ses-2",
            "title": "Later instant",
            "workspaceId": "ws-1",
            "updatedAt": "2026-01-01T01:30:00Z"
        }]
    });
    respond_result(&mut go_connector, &go_command, second_page.clone()).await;
    respond_result(&mut rust_connector, &rust_command, second_page).await;
    let go_list = response_json(go_list.await.expect("Go list task").expect("Go list")).await;
    let rust_list =
        response_json(rust_list.await.expect("Rust list task").expect("Rust list")).await;
    assert_eq!(go_list, rust_list, "paged Session lists differ");
    assert_eq!(go_list["warnings"], json!([]));
    assert_eq!(go_list["sessions"].as_array().expect("sessions").len(), 2);
    assert_eq!(go_list["sessions"][0]["sessionId"], "ses-2");
    assert_eq!(go_list["sessions"][0]["status"], "");
    assert_eq!(go_list["sessions"][1]["sessionId"], "ses-1");
    assert_eq!(
        go_list["sessions"][1]["updatedAt"],
        "2026-01-01T09:00:00.12+08:00"
    );

    let go_warning = spawn_get(
        &http,
        &go.url,
        "/v1/mobile/sessions?deviceId=dev-diff",
        &go_access,
    );
    let rust_warning = spawn_get(
        &http,
        &rust.url,
        "/v1/mobile/sessions?deviceId=dev-diff",
        &rust_access,
    );
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    respond_error(
        &mut go_connector,
        &go_command,
        "device_offline",
        "device is offline",
        json!({"submitted": false}),
    )
    .await;
    respond_error(
        &mut rust_connector,
        &rust_command,
        "device_offline",
        "device is offline",
        json!({"submitted": false}),
    )
    .await;
    let go_warning = response_json(
        go_warning
            .await
            .expect("Go warning task")
            .expect("Go warning"),
    )
    .await;
    let rust_warning = response_json(
        rust_warning
            .await
            .expect("Rust warning task")
            .expect("Rust warning"),
    )
    .await;
    assert_eq!(go_warning, rust_warning, "list warnings differ");

    let transcript_path = "/v1/mobile/sessions/ses-1/messages?deviceId=dev-diff&workspaceId=ws-1&cursor=cursor-1&limit=5";
    let go_transcript = spawn_get(&http, &go.url, transcript_path, &go_access);
    let rust_transcript = spawn_get(&http, &rust.url, transcript_path, &rust_access);
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_read_commands(&go_command, &rust_command, "session.transcript");
    assert_eq!(go_command["params"]["limit"], 5);
    assert_eq!(go_command["params"]["cursor"], "cursor-1");
    let transcript = json!({
        "messages": [{
            "id": "msg-real",
            "idPersistent": true,
            "seq": 1,
            "role": "user",
            "text": "hello",
            "occurredAt": "2026-01-01T00:00:00.000Z",
            "attachments": [],
            "turn": 0,
            "desktopOnly": "discard"
        }],
        "hasMore": false,
        "nextCursor": "cursor-next",
        "active": false,
        "turnEndSeq": 7,
        "truncated": null
    });
    let declared_attachment = "att_message_pixel_01";
    let mut declared_transcript = transcript;
    declared_transcript["messages"][0]["attachments"] = json!([{
        "attachmentId": declared_attachment,
        "kind": "image",
        "name": "pixel.png",
        "mime": "image/png",
        "bytes": PNG_BYTES.len(),
        "source": "message",
        "state": "known"
    }]);
    let command = "/dshc-expert-quality-mentor-aaaaaaaaaaaa";
    declared_transcript["messages"][0]["text"] = json!(format!("{command} hello"));
    declared_transcript["messages"][0]["expert"] = json!({
        "command": command,
        "displayName": "质量导师",
        "status": "ready",
        "roleText": "discard"
    });
    declared_transcript["messages"]
        .as_array_mut()
        .expect("messages")
        .extend([
            json!({
                "id": "msg-expert-mismatch", "seq": 2, "role": "user", "text": "ordinary",
                "occurredAt": "2026-01-01T00:00:02Z",
                "expert": {"command": command, "displayName": "错误名称", "status": "ready"}
            }),
            json!({
                "id": "msg-expert-unavailable", "seq": 3, "role": "user", "text": command,
                "occurredAt": "2026-01-01T00:00:03Z",
                "expert": {"command": command, "displayName": null, "status": "unavailable", "extra": true}
            }),
            json!({
                "id": "msg-expert-nbsp", "seq": 4, "role": "user", "text": format!("{command}\u{a0}hello"),
                "occurredAt": "2026-01-01T00:00:04Z",
                "expert": {"command": command, "displayName": "质量导师", "status": "ready"}
            }),
            json!({
                "id": "msg-expert-null", "seq": 5, "role": "user", "text": "plain",
                "occurredAt": "2026-01-01T00:00:05Z",
                "expert": {"command": null, "status": "ready"}
            }),
        ]);
    respond_result(&mut go_connector, &go_command, declared_transcript.clone()).await;
    respond_result(&mut rust_connector, &rust_command, declared_transcript).await;
    let go_transcript = response_json(
        go_transcript
            .await
            .expect("Go transcript task")
            .expect("Go transcript"),
    )
    .await;
    let rust_transcript = response_json(
        rust_transcript
            .await
            .expect("Rust transcript task")
            .expect("Rust transcript"),
    )
    .await;
    assert_eq!(
        go_transcript["messages"][0]["attachments"][0]["state"],
        "known"
    );
    assert_eq!(
        rust_transcript["messages"][0]["attachments"][0]["state"],
        "known"
    );
    assert_eq!(
        go_transcript, rust_transcript,
        "transcript responses differ"
    );
    assert_eq!(
        go_transcript["messages"][0]["expert"],
        json!({"command": command, "displayName": "质量导师", "status": "ready"})
    );
    assert!(go_transcript["messages"][1].get("expert").is_none());
    assert_eq!(
        go_transcript["messages"][2]["expert"],
        json!({"command": command, "status": "unavailable"})
    );
    assert!(go_transcript["messages"][3].get("expert").is_none());
    assert!(go_transcript["messages"][4].get("expert").is_none());

    for invalid_expert in [
        json!([]),
        json!("invalid"),
        json!({"command": 123, "status": "ready"}),
    ] {
        let go_response = spawn_get(&http, &go.url, transcript_path, &go_access);
        let rust_response = spawn_get(&http, &rust.url, transcript_path, &rust_access);
        let go_command = next_json(&mut go_connector).await;
        let rust_command = next_json(&mut rust_connector).await;
        assert_read_commands(&go_command, &rust_command, "session.transcript");
        let result = json!({
            "messages": [{
                "id": "msg-expert-invalid-type", "seq": 6, "role": "user", "text": "plain",
                "occurredAt": "2026-01-01T00:00:06Z", "expert": invalid_expert
            }],
            "hasMore": false,
            "active": false
        });
        respond_result(&mut go_connector, &go_command, result.clone()).await;
        respond_result(&mut rust_connector, &rust_command, result).await;
        for (server, response) in [("Go", go_response), ("Rust", rust_response)] {
            let response = response
                .await
                .expect("invalid expert task")
                .expect("invalid expert response");
            assert_eq!(response.status(), 500, "{server} expert {invalid_expert}");
            assert_eq!(
                response.json::<Value>().await.expect("invalid expert JSON"),
                json!({"v": 1, "error": {"code": "internal_error", "message": "desktop returned an invalid transcript", "retryable": false}})
            );
        }
    }

    for (base, access, connector) in [
        (&go.url, &go_access, &mut go_connector),
        (&rust.url, &rust_access, &mut rust_connector),
    ] {
        let pending = http
            .get(format!(
                "{base}/v1/mobile/attachments/{declared_attachment}"
            ))
            .bearer_auth(access)
            .send()
            .await
            .expect("request declared attachment");
        assert_eq!(pending.status(), 202);
        assert_eq!(pending.headers()["retry-after"], "1");
        assert_eq!(
            pending.json::<Value>().await.expect("pending JSON")["state"],
            "fetching"
        );
        let fetch = next_json(connector).await;
        assert_eq!(fetch["method"], "session.attachment.fetch");
        assert_eq!(
            fetch["params"],
            json!({
                "sessionId": "ses-1",
                "workspaceId": "ws-1",
                "attachmentId": declared_attachment,
            })
        );
        let digest = hex::encode(sha2::Sha256::digest(PNG_BYTES));
        let wrong_session = http
            .post(format!(
                "{base}/v1/connector/attachments/{declared_attachment}"
            ))
            .bearer_auth("dct-diff")
            .header("X-DSH-Attachment-Session", "ses-other")
            .header("X-DSH-Attachment-Bytes", PNG_BYTES.len().to_string())
            .header("X-DSH-Attachment-Sha256", &digest)
            .body(PNG_BYTES)
            .send()
            .await
            .expect("reject another Session's bytes");
        assert_eq!(wrong_session.status(), 409);
        let wrong_digest = http
            .post(format!(
                "{base}/v1/connector/attachments/{declared_attachment}"
            ))
            .bearer_auth("dct-diff")
            .header("X-DSH-Attachment-Session", "ses-1")
            .header("X-DSH-Attachment-Bytes", PNG_BYTES.len().to_string())
            .header("X-DSH-Attachment-Sha256", "00".repeat(32))
            .body(PNG_BYTES)
            .send()
            .await
            .expect("reject a digest mismatch");
        assert_eq!(wrong_digest.status(), 409);
        let upload = http
            .post(format!(
                "{base}/v1/connector/attachments/{declared_attachment}"
            ))
            .bearer_auth("dct-diff")
            .header("X-DSH-Attachment-Session", "ses-1")
            .header("X-DSH-Attachment-Bytes", PNG_BYTES.len().to_string())
            .header("X-DSH-Attachment-Sha256", &digest)
            .body(PNG_BYTES)
            .send()
            .await
            .expect("upload fetched bytes");
        assert_eq!(upload.status(), 200);
        assert_eq!(
            upload.json::<Value>().await.expect("upload JSON"),
            json!({"state": "ready", "bytes": PNG_BYTES.len(), "sha256": digest})
        );
        respond_result(
            connector,
            &fetch,
            json!({"status": "ready", "bytes": PNG_BYTES.len(), "sha256": digest}),
        )
        .await;
        let ready = http
            .get(format!(
                "{base}/v1/mobile/attachments/{declared_attachment}"
            ))
            .bearer_auth(access)
            .send()
            .await
            .expect("download fetched attachment");
        assert_eq!(ready.status(), 200);
        assert_eq!(ready.bytes().await.expect("fetched bytes"), PNG_BYTES);
    }

    let digest = hex::encode(sha2::Sha256::digest(PNG_BYTES));
    let blob_path = std::env::temp_dir()
        .join("dsh-connect-go-rust-differential-attachments")
        .join(&digest[..2])
        .join(&digest);
    tokio::fs::remove_file(&blob_path)
        .await
        .expect("remove ready blob");
    let mut expired_responses = Vec::new();
    for (base, access) in [(&go.url, &go_access), (&rust.url, &rust_access)] {
        let response = http
            .get(format!(
                "{base}/v1/mobile/attachments/{declared_attachment}"
            ))
            .bearer_auth(access)
            .header("If-None-Match", format!("\"{digest}\""))
            .send()
            .await
            .expect("missing blob response");
        assert_eq!(response.status(), 404);
        assert_eq!(response.headers()["cache-control"], "no-store");
        expired_responses.push(response.json::<Value>().await.expect("expired JSON"));
    }
    assert_eq!(expired_responses[0], expired_responses[1]);
    assert_eq!(
        expired_responses[0],
        json!({"state": "unavailable", "errorCode": "attachment_expired"})
    );
    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        let row: (String, String) =
            sqlx::query_as("SELECT state,error_code FROM session_attachments WHERE id = $1")
                .bind(declared_attachment)
                .fetch_one(database.pool())
                .await
                .expect("expired row");
        assert_eq!(row.0, "failed");
        assert_eq!(row.1, "attachment_expired");
        database.close().await;
    }
    assert_no_frame(&mut go_connector).await;
    assert_no_frame(&mut rust_connector).await;

    let retry_path = format!("/v1/mobile/attachments/{declared_attachment}");
    let go_retry = spawn_get(&http, &go.url, &retry_path, &go_access);
    let rust_retry = spawn_get(&http, &rust.url, &retry_path, &rust_access);
    let go_fetch = next_json(&mut go_connector).await;
    let rust_fetch = next_json(&mut rust_connector).await;
    assert_read_commands(&go_fetch, &rust_fetch, "session.attachment.fetch");
    for response in [go_retry, rust_retry] {
        let response = response.await.expect("retry task").expect("retry response");
        assert_eq!(response.status(), 202);
        assert_eq!(response.headers()["retry-after"], "1");
        assert_eq!(
            response.json::<Value>().await.expect("retry JSON"),
            json!({"state": "fetching", "retryAfterMs": 800})
        );
    }
    for (base, connector, fetch) in [
        (&go.url, &mut go_connector, go_fetch),
        (&rust.url, &mut rust_connector, rust_fetch),
    ] {
        let upload = http
            .post(format!(
                "{base}/v1/connector/attachments/{declared_attachment}"
            ))
            .bearer_auth("dct-diff")
            .header("X-DSH-Attachment-Session", "ses-1")
            .header("X-DSH-Attachment-Bytes", PNG_BYTES.len().to_string())
            .header("X-DSH-Attachment-Sha256", &digest)
            .body(PNG_BYTES)
            .send()
            .await
            .expect("refetch upload");
        assert_eq!(upload.status(), 200);
        respond_result(
            connector,
            &fetch,
            json!({"status": "ready", "bytes": PNG_BYTES.len(), "sha256": digest}),
        )
        .await;
    }
    for (base, access) in [(&go.url, &go_access), (&rust.url, &rust_access)] {
        let ready = http
            .get(format!(
                "{base}/v1/mobile/attachments/{declared_attachment}"
            ))
            .bearer_auth(access)
            .send()
            .await
            .expect("refetched download");
        assert_eq!(ready.status(), 200);
        assert_eq!(ready.bytes().await.expect("refetched bytes"), PNG_BYTES);
    }

    let expert_path = "/v1/mobile/sessions/ses-1/expert?deviceId=dev-diff&workspaceId=ws-1";
    let go_expert = spawn_get(&http, &go.url, expert_path, &go_access);
    let rust_expert = spawn_get(&http, &rust.url, expert_path, &rust_access);
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_read_commands(&go_command, &rust_command, "session.expert.get");
    assert_eq!(
        go_command["params"],
        json!({"sessionId": "ses-1", "workspaceId": "ws-1"})
    );
    let expert = json!({
        "sessionId": "ses-1",
        "workspaceId": "ws-1",
        "status": "ready",
        "currentClear": true
    });
    respond_result(&mut go_connector, &go_command, expert.clone()).await;
    respond_result(&mut rust_connector, &rust_command, expert).await;
    let go_expert = response_json(
        go_expert
            .await
            .expect("Go legacy expert task")
            .expect("Go legacy expert"),
    )
    .await;
    let rust_expert = response_json(
        rust_expert
            .await
            .expect("Rust legacy expert task")
            .expect("Rust legacy expert"),
    )
    .await;
    assert_eq!(go_expert, rust_expert, "legacy expert projections differ");

    let go_timeout = spawn_get(&http, &go.url, transcript_path, &go_access);
    let rust_timeout = spawn_get(&http, &rust.url, transcript_path, &rust_access);
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    respond_error(
        &mut go_connector,
        &go_command,
        "command_timeout",
        "command timed out",
        json!({"submitted": true}),
    )
    .await;
    respond_error(
        &mut rust_connector,
        &rust_command,
        "command_timeout",
        "command timed out",
        json!({"submitted": true}),
    )
    .await;
    let go_timeout = go_timeout
        .await
        .expect("Go timeout task")
        .expect("Go timeout");
    let rust_timeout = rust_timeout
        .await
        .expect("Rust timeout task")
        .expect("Rust timeout");
    assert_eq!(go_timeout.status(), 504);
    assert_eq!(rust_timeout.status(), 504);
    let go_timeout: Value = go_timeout.json().await.expect("Go timeout JSON");
    let rust_timeout: Value = rust_timeout.json().await.expect("Rust timeout JSON");
    assert_eq!(go_timeout, rust_timeout, "timeout error details differ");

    let debug_http = http.clone();
    let debug_url = format!(
        "{}/v1/debug/sessions?deviceId=dev-diff&workspaceId=ws-1",
        rust.url
    );
    let debug = tokio::spawn(async move {
        debug_http
            .get(debug_url)
            .bearer_auth("differential-only")
            .send()
            .await
    });
    let debug_command = next_json(&mut rust_connector).await;
    assert_eq!(debug_command["method"], "session.list");
    respond_result(&mut rust_connector, &debug_command, json!({"sessions": []})).await;
    let debug = response_json(debug.await.expect("debug task").expect("debug list")).await;
    assert_eq!(debug["sessions"], json!([]));

    let go_catalog = spawn_get(
        &http,
        &go.url,
        "/v1/mobile/workspaces/ws-1/model?deviceId=dev-diff",
        &go_access,
    );
    let rust_catalog = spawn_get(
        &http,
        &rust.url,
        "/v1/mobile/workspaces/ws-1/model?deviceId=dev-diff",
        &rust_access,
    );
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_read_commands(&go_command, &rust_command, "session.model.catalog");
    let new_catalog = json!({
        "deviceId": "dev-diff",
        "workspaceId": "ws-1",
        "default": {"provider":"deepseek","model":"deepseek-chat"},
        "effective": {"provider":"deepseek","model":"deepseek-chat"},
        "routableProviders": ["deepseek"],
        "groups": [{"id":"deepseek","name":"DeepSeek","models":[{"id":"deepseek-chat","name":"Chat","reasoning":{"efforts":[]}}]}],
        "failures": [],
        "projectionKind": "new-session"
    });
    respond_result(&mut go_connector, &go_command, new_catalog.clone()).await;
    respond_result(&mut rust_connector, &rust_command, new_catalog).await;
    let go_catalog = response_json(
        go_catalog
            .await
            .expect("Go catalog task")
            .expect("Go catalog"),
    )
    .await;
    let rust_catalog = response_json(
        rust_catalog
            .await
            .expect("Rust catalog task")
            .expect("Rust catalog"),
    )
    .await;
    assert_eq!(go_catalog, rust_catalog, "new-session catalogs differ");

    let catalog_path = "/v1/mobile/sessions/ses-1/model?deviceId=dev-diff&workspaceId=ws-1";
    let go_catalog = spawn_get(&http, &go.url, catalog_path, &go_access);
    let rust_catalog = spawn_get(&http, &rust.url, catalog_path, &rust_access);
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_read_commands(&go_command, &rust_command, "session.model.catalog");
    let session_catalog = json!({
        "sessionId": "ses-1",
        "deviceId": "dev-diff",
        "workspaceId": "ws-1",
        "default": {"provider":"deepseek","model":"deepseek-chat"},
        "lastUsed": {"provider":"deepseek","model":"deepseek-chat"},
        "next": {"provider":"deepseek","model":"deepseek-reasoner","reasoningEffort":"high"},
        "effective": {"provider":"deepseek","model":"deepseek-reasoner","reasoningEffort":"high"},
        "routableProviders": ["deepseek"],
        "groups": [],
        "failures": [],
        "projectionKind": "sequenced"
    });
    respond_result(&mut go_connector, &go_command, session_catalog.clone()).await;
    respond_result(&mut rust_connector, &rust_command, session_catalog).await;
    let go_catalog = response_json(
        go_catalog
            .await
            .expect("Go session catalog task")
            .expect("Go session catalog"),
    )
    .await;
    let rust_catalog = response_json(
        rust_catalog
            .await
            .expect("Rust session catalog task")
            .expect("Rust session catalog"),
    )
    .await;
    assert_eq!(go_catalog, rust_catalog, "session catalogs differ");

    let select_body = json!({
        "requestId": "req-model",
        "deviceId": "dev-diff",
        "workspaceId": "ws-1",
        "provider": "deepseek",
        "model": "deepseek-reasoner",
        "reasoningEffort": "high",
        "timeoutMs": 2000
    });
    let go_select = spawn_json_post(
        &http,
        &go.url,
        "/v1/mobile/sessions/ses-1/model",
        &go_access,
        &select_body,
    );
    let rust_select = spawn_json_post(
        &http,
        &rust.url,
        "/v1/mobile/sessions/ses-1/model",
        &rust_access,
        &select_body,
    );
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_eq!(go_command, rust_command, "model.select commands differ");
    let go_selected_result = json!({
        "sessionId": "ses-1",
        "requestId": go_command["requestId"],
        "selected": {"provider":"deepseek","model":"deepseek-reasoner","reasoningEffort":"high"}
    });
    let rust_selected_result = json!({
        "sessionId": "ses-1",
        "requestId": rust_command["requestId"],
        "selected": {"provider":"deepseek","model":"deepseek-reasoner","reasoningEffort":"high"}
    });
    respond_result(&mut go_connector, &go_command, go_selected_result).await;
    respond_result(&mut rust_connector, &rust_command, rust_selected_result).await;
    let go_selected =
        response_json(go_select.await.expect("Go select task").expect("Go select")).await;
    let rust_selected = response_json(
        rust_select
            .await
            .expect("Rust select task")
            .expect("Rust select"),
    )
    .await;
    assert_eq!(go_selected, rust_selected, "model.select responses differ");
    assert_eq!(go_selected["requestId"], "req-model");
    let go_replay = http
        .post(format!("{}/v1/mobile/sessions/ses-1/model", go.url))
        .bearer_auth(&go_access)
        .json(&select_body)
        .send()
        .await
        .expect("Go model replay");
    let rust_replay = http
        .post(format!("{}/v1/mobile/sessions/ses-1/model", rust.url))
        .bearer_auth(&rust_access)
        .json(&select_body)
        .send()
        .await
        .expect("Rust model replay");
    let go_replay = response_json(go_replay).await;
    let rust_replay = response_json(rust_replay).await;
    assert_eq!(go_replay, rust_replay);
    assert_no_frame(&mut go_connector).await;
    assert_no_frame(&mut rust_connector).await;

    let mut conflict_body = select_body.clone();
    conflict_body["model"] = Value::String("different-model".to_owned());
    let go_conflict = http
        .post(format!("{}/v1/mobile/sessions/ses-1/model", go.url))
        .bearer_auth(&go_access)
        .json(&conflict_body)
        .send()
        .await
        .expect("Go model conflict");
    let rust_conflict = http
        .post(format!("{}/v1/mobile/sessions/ses-1/model", rust.url))
        .bearer_auth(&rust_access)
        .json(&conflict_body)
        .send()
        .await
        .expect("Rust model conflict");
    assert_eq!(go_conflict.status(), 409);
    assert_eq!(rust_conflict.status(), 409);
    let go_conflict: Value = go_conflict.json().await.expect("Go conflict JSON");
    let rust_conflict: Value = rust_conflict.json().await.expect("Rust conflict JSON");
    assert_eq!(go_conflict, rust_conflict);
    assert_eq!(go_conflict["error"]["code"], "idempotency_conflict");

    let mut zero_body = select_body.clone();
    zero_body["requestId"] = Value::String("req-model-zero".to_owned());
    zero_body["timeoutMs"] = Value::from(0);
    let go_zero = spawn_json_post(
        &http,
        &go.url,
        "/v1/mobile/sessions/ses-1/model",
        &go_access,
        &zero_body,
    );
    let rust_zero = spawn_json_post(
        &http,
        &rust.url,
        "/v1/mobile/sessions/ses-1/model",
        &rust_access,
        &zero_body,
    );
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_eq!(go_command["timeoutMs"], 15_000);
    assert_eq!(go_command, rust_command);
    respond_result(
        &mut go_connector,
        &go_command,
        json!({"sessionId":"ses-1","requestId":go_command["requestId"],"selected":{"provider":"deepseek","model":"deepseek-reasoner","reasoningEffort":"high"}}),
    )
    .await;
    respond_result(
        &mut rust_connector,
        &rust_command,
        json!({"sessionId":"ses-1","requestId":rust_command["requestId"],"selected":{"provider":"deepseek","model":"deepseek-reasoner","reasoningEffort":"high"}}),
    )
    .await;
    let go_zero = go_zero
        .await
        .expect("Go zero task")
        .expect("Go zero timeout");
    let rust_zero = rust_zero
        .await
        .expect("Rust zero task")
        .expect("Rust zero timeout");
    assert_eq!(go_zero.status(), 200);
    assert_eq!(rust_zero.status(), 200);

    let mut unavailable_body = select_body.clone();
    unavailable_body["requestId"] = Value::String("req-model-unavailable".to_owned());
    let go_unavailable = spawn_json_post(
        &http,
        &go.url,
        "/v1/mobile/sessions/ses-1/model",
        &go_access,
        &unavailable_body,
    );
    let rust_unavailable = spawn_json_post(
        &http,
        &rust.url,
        "/v1/mobile/sessions/ses-1/model",
        &rust_access,
        &unavailable_body,
    );
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    respond_error(
        &mut go_connector,
        &go_command,
        "model_unavailable",
        "model is unavailable",
        json!({}),
    )
    .await;
    respond_error(
        &mut rust_connector,
        &rust_command,
        "model_unavailable",
        "model is unavailable",
        json!({}),
    )
    .await;
    let go_unavailable = go_unavailable
        .await
        .expect("Go unavailable task")
        .expect("Go unavailable");
    let rust_unavailable = rust_unavailable
        .await
        .expect("Rust unavailable task")
        .expect("Rust unavailable");
    assert_eq!(go_unavailable.status(), 409);
    assert_eq!(rust_unavailable.status(), 409);
    let go_unavailable: Value = go_unavailable.json().await.expect("Go unavailable JSON");
    let rust_unavailable: Value = rust_unavailable
        .json()
        .await
        .expect("Rust unavailable JSON");
    assert_eq!(go_unavailable, rust_unavailable);

    let go_experts = spawn_get(
        &http,
        &go.url,
        "/v1/mobile/devices/dev-diff/generated-experts?workspaceId=ws-1",
        &go_access,
    );
    let rust_experts = spawn_get(
        &http,
        &rust.url,
        "/v1/mobile/devices/dev-diff/generated-experts?workspaceId=ws-1",
        &rust_access,
    );
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_read_commands(&go_command, &rust_command, "expert.generated.list");
    let revision = "a".repeat(64);
    let experts = json!({
        "experts": [{
            "name": "reviewer",
            "displayName": "Reviewer",
            "description": "Reviews changes",
            "profession": "Engineer",
            "revision": revision,
            "command": "/dshc-expert-reviewer-aaaaaaaaaaaa"
        }],
        "unavailableCount": 1
    });
    respond_result(&mut go_connector, &go_command, experts.clone()).await;
    respond_result(&mut rust_connector, &rust_command, experts).await;
    let go_experts = response_json(
        go_experts
            .await
            .expect("Go experts task")
            .expect("Go experts"),
    )
    .await;
    let rust_experts = response_json(
        rust_experts
            .await
            .expect("Rust experts task")
            .expect("Rust experts"),
    )
    .await;
    assert_eq!(go_experts, rust_experts);

    let mut expert_body = prompt_body("req-expert");
    expert_body["expert"] = json!({"name":"reviewer","revision":revision});
    let go_expert = spawn_prompt(&http, &go.url, &go_access, &expert_body);
    let rust_expert = spawn_prompt(&http, &rust.url, &rust_access, &expert_body);
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_eq!(go_command, rust_command);
    assert_eq!(go_command["method"], "session.generated-expert.prompt");
    assert_eq!(go_command["params"]["expert"]["name"], "reviewer");
    assert_eq!(go_command["params"]["workspaceId"], "ws-1");
    respond_prompt(&mut go_connector, &go_command).await;
    respond_prompt(&mut rust_connector, &rust_command).await;
    let go_expert_response = go_expert.await.expect("Go expert task").expect("Go expert");
    let rust_expert_response = rust_expert
        .await
        .expect("Rust expert task")
        .expect("Rust expert");
    assert_eq!(go_expert_response.status(), rust_expert_response.status());
    let go_expert_replay = http
        .post(format!("{}/v1/mobile/sessions/ses-1/prompt", go.url))
        .bearer_auth(&go_access)
        .json(&expert_body)
        .send()
        .await
        .expect("Go expert replay");
    let rust_expert_replay = http
        .post(format!("{}/v1/mobile/sessions/ses-1/prompt", rust.url))
        .bearer_auth(&rust_access)
        .json(&expert_body)
        .send()
        .await
        .expect("Rust expert replay");
    assert_eq!(go_expert_replay.status(), rust_expert_replay.status());
    assert_no_frame(&mut go_connector).await;
    assert_no_frame(&mut rust_connector).await;

    let mut expert_conflict = expert_body.clone();
    expert_conflict["expert"]["revision"] = Value::String("b".repeat(64));
    let go_conflict = http
        .post(format!("{}/v1/mobile/sessions/ses-1/prompt", go.url))
        .bearer_auth(&go_access)
        .json(&expert_conflict)
        .send()
        .await
        .expect("Go expert conflict");
    let rust_conflict = http
        .post(format!("{}/v1/mobile/sessions/ses-1/prompt", rust.url))
        .bearer_auth(&rust_access)
        .json(&expert_conflict)
        .send()
        .await
        .expect("Rust expert conflict");
    assert_eq!(go_conflict.status(), 409);
    assert_eq!(rust_conflict.status(), 409);
    let go_conflict: Value = go_conflict.json().await.expect("Go conflict JSON");
    let rust_conflict: Value = rust_conflict.json().await.expect("Rust conflict JSON");
    assert_eq!(go_conflict, rust_conflict);

    let mut null_expert = prompt_body("req-null-expert");
    null_expert["expert"] = Value::Null;
    for (base, access) in [(&go.url, &go_access), (&rust.url, &rust_access)] {
        let response = http
            .post(format!("{base}/v1/mobile/sessions/ses-1/prompt"))
            .bearer_auth(access)
            .json(&null_expert)
            .send()
            .await
            .expect("null expert");
        assert_eq!(response.status(), 400);
    }

    let mut unsupported = expert_body.clone();
    unsupported["requestId"] = Value::String("req-expert-unsupported".to_owned());
    let go_unsupported = spawn_prompt(&http, &go.url, &go_access, &unsupported);
    let rust_unsupported = spawn_prompt(&http, &rust.url, &rust_access, &unsupported);
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    respond_error(
        &mut go_connector,
        &go_command,
        "method_not_found",
        "method not found",
        json!({}),
    )
    .await;
    respond_error(
        &mut rust_connector,
        &rust_command,
        "method_not_found",
        "method not found",
        json!({}),
    )
    .await;
    let go_unsupported = go_unsupported
        .await
        .expect("Go unsupported task")
        .expect("Go unsupported");
    let rust_unsupported = rust_unsupported
        .await
        .expect("Rust unsupported task")
        .expect("Rust unsupported");
    assert_eq!(go_unsupported.status(), 502);
    assert_eq!(rust_unsupported.status(), 502);
    let go_unsupported: Value = go_unsupported.json().await.expect("Go unsupported JSON");
    let rust_unsupported: Value = rust_unsupported
        .json()
        .await
        .expect("Rust unsupported JSON");
    assert_eq!(go_unsupported, rust_unsupported);
    assert_eq!(go_unsupported["error"]["code"], "method_not_supported");

    let mut changed = expert_body.clone();
    changed["requestId"] = Value::String("req-expert-changed".to_owned());
    let go_changed = spawn_prompt(&http, &go.url, &go_access, &changed);
    let rust_changed = spawn_prompt(&http, &rust.url, &rust_access, &changed);
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    respond_error(
        &mut go_connector,
        &go_command,
        "expert_changed",
        "expert changed",
        json!({}),
    )
    .await;
    respond_error(
        &mut rust_connector,
        &rust_command,
        "expert_changed",
        "expert changed",
        json!({}),
    )
    .await;
    let go_changed = go_changed
        .await
        .expect("Go changed task")
        .expect("Go changed");
    let rust_changed = rust_changed
        .await
        .expect("Rust changed task")
        .expect("Rust changed");
    assert_eq!(go_changed.status(), 409);
    assert_eq!(rust_changed.status(), 409);
    let go_changed: Value = go_changed.json().await.expect("Go changed JSON");
    let rust_changed: Value = rust_changed.json().await.expect("Rust changed JSON");
    assert_eq!(go_changed, rust_changed);

    for (code, status) in [("expert_unavailable", 409), ("permission_denied", 403)] {
        let go_list = spawn_get(
            &http,
            &go.url,
            "/v1/mobile/devices/dev-diff/generated-experts?workspaceId=ws-1",
            &go_access,
        );
        let rust_list = spawn_get(
            &http,
            &rust.url,
            "/v1/mobile/devices/dev-diff/generated-experts?workspaceId=ws-1",
            &rust_access,
        );
        let go_command = next_json(&mut go_connector).await;
        let rust_command = next_json(&mut rust_connector).await;
        respond_error(
            &mut go_connector,
            &go_command,
            code,
            "expert read failed",
            json!({}),
        )
        .await;
        respond_error(
            &mut rust_connector,
            &rust_command,
            code,
            "expert read failed",
            json!({}),
        )
        .await;
        let go_list = go_list.await.expect("Go list task").expect("Go list");
        let rust_list = rust_list.await.expect("Rust list task").expect("Rust list");
        assert_eq!(go_list.status(), status);
        assert_eq!(rust_list.status(), status);
        let go_list: Value = go_list.json().await.expect("Go list JSON");
        let rust_list: Value = rust_list.json().await.expect("Rust list JSON");
        assert_eq!(go_list, rust_list);
    }

    let mut unknown_expert = prompt_body("req-unknown-expert");
    unknown_expert["expert"] = json!({"name":"reviewer","revision":revision,"extra":true});
    for (base, access) in [(&go.url, &go_access), (&rust.url, &rust_access)] {
        let response = http
            .post(format!("{base}/v1/mobile/sessions/ses-1/prompt"))
            .bearer_auth(access)
            .json(&unknown_expert)
            .send()
            .await
            .expect("unknown expert field");
        assert_eq!(response.status(), 400);
    }

    for base in [&go.url, &rust.url] {
        let hidden = http
            .get(format!(
                "{base}/v1/mobile/sessions/ses-1/messages?deviceId=dev-diff&workspaceId=ws-hidden"
            ))
            .bearer_auth(if base == &go.url {
                &go_access
            } else {
                &rust_access
            })
            .send()
            .await
            .expect("hidden workspace");
        assert_eq!(hidden.status(), 403);
        let invalid_limit = http
            .get(format!("{base}/v1/mobile/sessions/ses-1/messages?deviceId=dev-diff&workspaceId=ws-1&limit=101"))
            .bearer_auth(if base == &go.url { &go_access } else { &rust_access })
            .send()
            .await
            .expect("invalid limit");
        assert_eq!(invalid_limit.status(), 400);
    }

    let go_code = create_pairing_code(&http, &go.url).await;
    let rust_code = create_pairing_code(&http, &rust.url).await;
    let (go_pairing, go_challenge, go_complete) = pair_device(&go.url, &go_code, "req-pair").await;
    let (rust_pairing, rust_challenge, rust_complete) =
        pair_device(&rust.url, &rust_code, "req-pair").await;
    for (challenge, complete) in [
        (&go_challenge, &go_complete),
        (&rust_challenge, &rust_complete),
    ] {
        assert_eq!(challenge["type"], "pair.challenge");
        assert_eq!(challenge["requestId"], "req-pair");
        assert!(
            challenge["deviceId"]
                .as_str()
                .expect("device")
                .starts_with("dev_")
        );
        assert!(
            challenge["pairingToken"]
                .as_str()
                .expect("challenge")
                .starts_with("dpt_")
        );
        assert_eq!(complete["type"], "pair.complete");
        assert_eq!(complete["requestId"], "req-pair");
        assert_eq!(complete["deviceId"], challenge["deviceId"]);
        assert_eq!(complete["fingerprint"], challenge["fingerprint"]);
        assert!(
            complete["deviceToken"]
                .as_str()
                .expect("device token")
                .starts_with("dct_")
        );
    }
    reconnect_device(
        &go.url,
        go_complete["deviceToken"]
            .as_str()
            .expect("Go paired token"),
    )
    .await;
    reconnect_device(
        &rust.url,
        rust_complete["deviceToken"]
            .as_str()
            .expect("Rust paired token"),
    )
    .await;
    drop(go_pairing);
    drop(rust_pairing);
    let go_reuse = reuse_pairing_code(&go.url, &go_code).await;
    let rust_reuse = reuse_pairing_code(&rust.url, &rust_code).await;
    assert_eq!(go_reuse, rust_reuse, "pairing code reuse errors differ");
    assert_eq!(go_reuse["error"]["code"], "pairing_code_used");

    send_interaction(&mut go_connector, "int-approval").await;
    send_interaction(&mut rust_connector, "int-approval").await;
    send_interaction_for_session(&mut go_connector, "int-filtered", "ses-2", 1).await;
    send_interaction_for_session(&mut rust_connector, "int-filtered", "ses-2", 1).await;
    let mut go_pending = wait_interactions(&http, &go.url, &go_access, 2).await;
    let mut rust_pending = wait_interactions(&http, &rust.url, &rust_access, 2).await;
    normalize_interaction_expirations(&mut go_pending);
    normalize_interaction_expirations(&mut rust_pending);
    assert_eq!(go_pending, rust_pending);

    let filters: [(&str, &[&str]); 10] = [
        ("deviceId=dev-diff", &["int-approval", "int-filtered"]),
        ("deviceId=dev-other", &[]),
        ("sessionId=ses-1", &["int-approval"]),
        ("sessionId=ses-2", &["int-filtered"]),
        ("deviceId=dev-diff&sessionId=ses-2", &["int-filtered"]),
        ("deviceId=dev-other&sessionId=ses-1", &[]),
        ("deviceId=&sessionId=", &["int-approval", "int-filtered"]),
        ("deviceId=dev-other&deviceId=dev-diff", &[]),
        (
            "deviceId=dev-diff&deviceId=%00",
            &["int-approval", "int-filtered"],
        ),
        (
            "unknown=value&deviceId=dev-diff",
            &["int-approval", "int-filtered"],
        ),
    ];
    for (query, expected) in filters {
        let mut responses = Vec::new();
        for (base, access) in [(&go.url, &go_access), (&rust.url, &rust_access)] {
            let response = http
                .get(format!("{base}/v1/mobile/interactions?{query}"))
                .bearer_auth(access)
                .send()
                .await
                .expect("filtered interactions");
            assert_eq!(response.status(), 200, "filter {query}");
            let mut body = response.json::<Value>().await.expect("filter JSON");
            normalize_interaction_expirations(&mut body);
            responses.push(body);
        }
        assert_eq!(responses[0], responses[1], "filter {query} differs");
        let ids = responses[0]["interactions"]
            .as_array()
            .expect("filtered interactions")
            .iter()
            .map(|item| item["interactionId"].as_str().expect("interactionId"))
            .collect::<Vec<_>>();
        assert_eq!(ids.as_slice(), expected, "unexpected filter {query}");
    }

    let long_id = "x".repeat(129);
    for (query, message) in [
        (format!("deviceId={long_id}"), "valid deviceId required"),
        ("deviceId=dev%0Abad".to_owned(), "valid deviceId required"),
        (format!("sessionId={long_id}"), "valid sessionId required"),
        ("sessionId=ses%0Dbad".to_owned(), "valid sessionId required"),
    ] {
        let mut responses = Vec::new();
        for (base, access) in [(&go.url, &go_access), (&rust.url, &rust_access)] {
            let response = http
                .get(format!("{base}/v1/mobile/interactions?{query}"))
                .bearer_auth(access)
                .send()
                .await
                .expect("invalid interaction filter");
            assert_eq!(response.status(), 400, "filter {query}");
            responses.push(response.json::<Value>().await.expect("filter error JSON"));
        }
        assert_eq!(responses[0], responses[1], "filter error {query} differs");
        assert_eq!(responses[0]["error"]["code"], "invalid_request");
        assert_eq!(responses[0]["error"]["message"], message);
        assert_eq!(responses[0]["error"]["retryable"], false);
    }

    send_interaction_resolved(&mut go_connector, "int-filtered").await;
    send_interaction_resolved(&mut rust_connector, "int-filtered").await;
    let mut go_pending = wait_interactions(&http, &go.url, &go_access, 1).await;
    let mut rust_pending = wait_interactions(&http, &rust.url, &rust_access, 1).await;
    normalize_interaction_expirations(&mut go_pending);
    normalize_interaction_expirations(&mut rust_pending);
    assert_eq!(
        go_pending["interactions"][0]["interactionId"],
        "int-approval"
    );
    assert_eq!(go_pending, rust_pending);
    assert_no_frame(&mut go_connector).await;
    assert_no_frame(&mut rust_connector).await;
    let decision = json!({"requestId":"req-interaction","decision":"allow-once","answers":[]});
    let go_decision = spawn_json_post(
        &http,
        &go.url,
        "/v1/mobile/interactions/int-approval/decision",
        &go_access,
        &decision,
    );
    let rust_decision = spawn_json_post(
        &http,
        &rust.url,
        "/v1/mobile/interactions/int-approval/decision",
        &rust_access,
        &decision,
    );
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_eq!(go_command, rust_command);
    assert_eq!(go_command["method"], "interaction.respond");
    send_interaction_resolved(&mut go_connector, "int-approval").await;
    send_interaction_resolved(&mut rust_connector, "int-approval").await;
    respond_result(
        &mut go_connector,
        &go_command,
        json!({"accepted":true,"interactionId":"int-approval"}),
    )
    .await;
    respond_result(
        &mut rust_connector,
        &rust_command,
        json!({"accepted":true,"interactionId":"int-approval"}),
    )
    .await;
    let go_decision = go_decision
        .await
        .expect("Go decision task")
        .expect("Go decision");
    let rust_decision = rust_decision
        .await
        .expect("Rust decision task")
        .expect("Rust decision");
    assert_eq!(go_decision.status(), rust_decision.status());
    assert_eq!(go_decision.status(), 200);
    assert_eq!(
        normalized_body(go_decision.bytes().await.expect("Go decision body")),
        normalized_body(rust_decision.bytes().await.expect("Rust decision body"))
    );
    let go_empty = wait_interactions(&http, &go.url, &go_access, 0).await;
    let rust_empty = wait_interactions(&http, &rust.url, &rust_access, 0).await;
    assert_eq!(go_empty, rust_empty);
    let rust_replay = http
        .post(format!(
            "{}/v1/mobile/interactions/int-approval/decision",
            rust.url
        ))
        .bearer_auth(&rust_access)
        .json(&decision)
        .send()
        .await
        .expect("Rust interaction replay");
    let replay_status = rust_replay.status();
    let replay_body = rust_replay.text().await.expect("replay error body");
    assert_eq!(replay_status, 200, "{replay_body}");
    assert_no_frame(&mut rust_connector).await;

    send_interaction(&mut go_connector, "int-concurrent").await;
    send_interaction(&mut rust_connector, "int-concurrent").await;
    let _ = wait_interactions(&http, &go.url, &go_access, 1).await;
    let _ = wait_interactions(&http, &rust.url, &rust_access, 1).await;
    let first = json!({"requestId":"req-interaction-a","decision":"allow-once","answers":[],"timeoutMs":1000});
    let second =
        json!({"requestId":"req-interaction-b","decision":"reject","answers":[],"timeoutMs":1000});
    let go_first = spawn_json_post(
        &http,
        &go.url,
        "/v1/mobile/interactions/int-concurrent/decision",
        &go_access,
        &first,
    );
    let go_second = spawn_json_post(
        &http,
        &go.url,
        "/v1/mobile/interactions/int-concurrent/decision",
        &go_access,
        &second,
    );
    let rust_first = spawn_json_post(
        &http,
        &rust.url,
        "/v1/mobile/interactions/int-concurrent/decision",
        &rust_access,
        &first,
    );
    let rust_second = spawn_json_post(
        &http,
        &rust.url,
        "/v1/mobile/interactions/int-concurrent/decision",
        &rust_access,
        &second,
    );
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    respond_result(
        &mut go_connector,
        &go_command,
        json!({"accepted":true,"interactionId":"int-concurrent"}),
    )
    .await;
    respond_result(
        &mut rust_connector,
        &rust_command,
        json!({"accepted":true,"interactionId":"int-concurrent"}),
    )
    .await;
    assert_no_frame(&mut go_connector).await;
    assert_no_frame(&mut rust_connector).await;
    let go_results = [
        go_first.await.expect("Go first").expect("Go first"),
        go_second.await.expect("Go second").expect("Go second"),
    ];
    let rust_results = [
        rust_first.await.expect("Rust first").expect("Rust first"),
        rust_second
            .await
            .expect("Rust second")
            .expect("Rust second"),
    ];
    assert_eq!(
        go_results
            .iter()
            .filter(|response| response.status() == 200)
            .count(),
        1
    );
    assert_eq!(
        rust_results
            .iter()
            .filter(|response| response.status() == 200)
            .count(),
        1
    );

    for (base, access) in [(&go.url, &go_access), (&rust.url, &rust_access)] {
        let response = http
            .get(format!("{base}/v1/mobile/workspaces"))
            .bearer_auth(access)
            .send()
            .await
            .expect("mobile workspaces");
        assert_eq!(response.status(), 200);
        let body = response_json(response).await;
        assert_eq!(body["workspaces"].as_array().expect("workspaces").len(), 1);
        assert_eq!(body["workspaces"][0]["deviceId"], "dev-diff");
        assert_eq!(body["workspaces"][0]["online"], true);
        assert!(body["workspaces"][0]["scopes"].is_array());
        assert!(!body.to_string().contains("/workspace"));
        if base == &go.url {
            let other = http
                .get(format!("{}/v1/mobile/workspaces", rust.url))
                .bearer_auth(&rust_access)
                .send()
                .await
                .expect("Rust workspaces");
            assert_eq!(body, response_json(other).await);
        }
    }

    let cancel_body = json!({
        "requestId": "req-mobile-cancel-diff",
        "deviceId": "dev-diff",
        "workspaceId": "ws-1",
        "timeoutMs": 2000
    });
    let go_cancel = spawn_json_post(
        &http,
        &go.url,
        "/v1/mobile/sessions/ses-1/cancel",
        &go_access,
        &cancel_body,
    );
    let rust_cancel = spawn_json_post(
        &http,
        &rust.url,
        "/v1/mobile/sessions/ses-1/cancel",
        &rust_access,
        &cancel_body,
    );
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_eq!(go_command, rust_command, "mobile cancel commands differ");
    assert_eq!(go_command["method"], "session.cancel");
    respond_result(&mut go_connector, &go_command, json!({"accepted": true})).await;
    respond_result(
        &mut rust_connector,
        &rust_command,
        json!({"accepted": true}),
    )
    .await;
    let go_response =
        response_json(go_cancel.await.expect("Go cancel task").expect("Go cancel")).await;
    let rust_response = response_json(
        rust_cancel
            .await
            .expect("Rust cancel task")
            .expect("Rust cancel"),
    )
    .await;
    assert_eq!(go_response, rust_response);

    let preset_path = "/v1/mobile/sessions/ses-1/preset?deviceId=dev-diff&workspaceId=ws-1";
    let go_preset = spawn_get(&http, &go.url, preset_path, &go_access);
    let rust_preset = spawn_get(&http, &rust.url, preset_path, &rust_access);
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_read_commands(&go_command, &rust_command, "session.preset.get");
    let preset = json!({
        "sessionId": "ses-1", "workspaceId": "ws-1",
        "agentPreset": "standard", "status": "ready"
    });
    respond_result(&mut go_connector, &go_command, preset.clone()).await;
    respond_result(&mut rust_connector, &rust_command, preset.clone()).await;
    let go_response =
        response_json(go_preset.await.expect("Go preset task").expect("Go preset")).await;
    let rust_response = response_json(
        rust_preset
            .await
            .expect("Rust preset task")
            .expect("Rust preset"),
    )
    .await;
    assert_eq!(go_response, rust_response);

    let feedback_path = "/v1/mobile/sessions/ses-1/feedback?deviceId=dev-diff&workspaceId=ws-1";
    let go_feedback = spawn_get(&http, &go.url, feedback_path, &go_access);
    let rust_feedback = spawn_get(&http, &rust.url, feedback_path, &rust_access);
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_read_commands(&go_command, &rust_command, "session.feedback.list");
    respond_result(&mut go_connector, &go_command, json!({"items": []})).await;
    respond_result(&mut rust_connector, &rust_command, json!({"items": []})).await;
    let go_response = response_json(
        go_feedback
            .await
            .expect("Go feedback task")
            .expect("Go feedback"),
    )
    .await;
    let rust_response = response_json(
        rust_feedback
            .await
            .expect("Rust feedback task")
            .expect("Rust feedback"),
    )
    .await;
    assert_eq!(go_response, rust_response);

    let put_path =
        "/v1/mobile/sessions/ses-1/messages/msg-1/feedback?deviceId=dev-diff&workspaceId=ws-1";
    let put_body = json!({
        "requestId": "req-feedback-put-diff",
        "rating": "positive",
        "category": "task-result",
        "note": "helpful",
        "ifVersion": null
    });
    let go_put = spawn_json_method(
        &http,
        reqwest::Method::PUT,
        &go.url,
        put_path,
        &go_access,
        &put_body,
    );
    let rust_put = spawn_json_method(
        &http,
        reqwest::Method::PUT,
        &rust.url,
        put_path,
        &rust_access,
        &put_body,
    );
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_eq!(go_command, rust_command, "feedback put commands differ");
    assert_eq!(go_command["method"], "session.feedback.put");
    let feedback_item = json!({
        "messageId": "msg-1", "rating": "positive", "category": "task-result",
        "note": "helpful", "version": "v1", "createdAt": 1, "updatedAt": 1
    });
    respond_result(&mut go_connector, &go_command, feedback_item.clone()).await;
    respond_result(&mut rust_connector, &rust_command, feedback_item.clone()).await;
    let go_response = response_json(
        go_put
            .await
            .expect("Go feedback put task")
            .expect("Go feedback put"),
    )
    .await;
    let rust_response = response_json(
        rust_put
            .await
            .expect("Rust feedback put task")
            .expect("Rust feedback put"),
    )
    .await;
    assert_eq!(go_response, rust_response);

    let delete_body = json!({"requestId": "req-feedback-delete-diff", "ifVersion": "v1"});
    let go_delete = spawn_json_method(
        &http,
        reqwest::Method::DELETE,
        &go.url,
        put_path,
        &go_access,
        &delete_body,
    );
    let rust_delete = spawn_json_method(
        &http,
        reqwest::Method::DELETE,
        &rust.url,
        put_path,
        &rust_access,
        &delete_body,
    );
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    assert_eq!(go_command, rust_command, "feedback delete commands differ");
    assert_eq!(go_command["method"], "session.feedback.delete");
    respond_result(&mut go_connector, &go_command, json!({"absent": true})).await;
    respond_result(&mut rust_connector, &rust_command, json!({"absent": true})).await;
    let go_response = response_json(
        go_delete
            .await
            .expect("Go feedback delete task")
            .expect("Go feedback delete"),
    )
    .await;
    let rust_response = response_json(
        rust_delete
            .await
            .expect("Rust feedback delete task")
            .expect("Rust feedback delete"),
    )
    .await;
    assert_eq!(go_response, rust_response);

    let feedback_conflict_body = json!({
        "requestId": "req-feedback-conflict-diff",
        "rating": "negative",
        "ifVersion": "stale"
    });
    let go_conflict = spawn_json_method(
        &http,
        reqwest::Method::PUT,
        &go.url,
        put_path,
        &go_access,
        &feedback_conflict_body,
    );
    let rust_conflict = spawn_json_method(
        &http,
        reqwest::Method::PUT,
        &rust.url,
        put_path,
        &rust_access,
        &feedback_conflict_body,
    );
    let go_command = next_json(&mut go_connector).await;
    let rust_command = next_json(&mut rust_connector).await;
    respond_error(
        &mut go_connector,
        &go_command,
        "version-conflict",
        "version changed",
        Value::Null,
    )
    .await;
    respond_error(
        &mut rust_connector,
        &rust_command,
        "version-conflict",
        "version changed",
        Value::Null,
    )
    .await;
    let go_response = go_conflict
        .await
        .expect("Go feedback conflict task")
        .expect("Go feedback conflict");
    let rust_response = rust_conflict
        .await
        .expect("Rust feedback conflict task")
        .expect("Rust feedback conflict");
    assert_eq!(go_response.status(), 409);
    assert_eq!(rust_response.status(), 409);
    assert_eq!(
        go_response.json::<Value>().await.expect("Go conflict JSON"),
        rust_response
            .json::<Value>()
            .await
            .expect("Rust conflict JSON")
    );

    let go_attachment = upload_pdf(&http, &go.url, &go_access).await;
    let rust_attachment = upload_pdf(&http, &rust.url, &rust_access).await;
    let mut original_responses = Vec::new();
    for (base, access, attachment) in [
        (&go.url, &go_access, &go_attachment),
        (&rust.url, &rust_access, &rust_attachment),
    ] {
        let id = attachment["attachmentId"].as_str().expect("attachment id");
        let response = http
            .get(format!("{base}/v1/mobile/attachments/{id}/preview"))
            .bearer_auth(access)
            .send()
            .await
            .expect("PDF preview");
        assert_eq!(response.status(), 200);
        assert_eq!(
            response.headers().get("Content-Type").expect("PDF type"),
            "application/pdf"
        );
        assert_eq!(
            response
                .headers()
                .get("Content-Disposition")
                .expect("inline"),
            "inline"
        );
        let etag = response.headers().get("ETag").expect("ETag").clone();
        let bytes = response.bytes().await.expect("PDF bytes");
        assert_eq!(bytes, PDF_BYTES);
        let cached = http
            .get(format!("{base}/v1/mobile/attachments/{id}/preview"))
            .bearer_auth(access)
            .header("If-None-Match", etag)
            .send()
            .await
            .expect("PDF preview 304");
        assert_eq!(cached.status(), 304);
        assert!(cached.bytes().await.expect("304 body").is_empty());

        let original = byte_request(
            &http,
            base,
            &format!("/v1/mobile/attachments/{id}"),
            reqwest::Method::GET,
            access,
            &[],
        )
        .await;
        assert_eq!(original.status, 200);
        assert_eq!(original.body, PDF_BYTES);
        assert_eq!(
            original.headers()["Content-Disposition"],
            "attachment; filename=\"document.pdf\""
        );
        let original_etag = original.headers()["ETag"]
            .to_str()
            .expect("original ETag")
            .to_owned();
        let cached_original = byte_request(
            &http,
            base,
            &format!("/v1/mobile/attachments/{id}"),
            reqwest::Method::GET,
            access,
            &[("If-None-Match", original_etag)],
        )
        .await;
        assert_eq!(cached_original.status, 304);
        assert!(cached_original.body.is_empty());
        assert_eq!(
            cached_original.headers()["Content-Disposition"],
            "attachment; filename=\"document.pdf\""
        );
        original_responses.push((original, cached_original));
    }
    assert_byte_response_match(
        original_responses[0].0.clone(),
        original_responses[1].0.clone(),
    );
    assert_byte_response_match(
        original_responses[0].1.clone(),
        original_responses[1].1.clone(),
    );

    let mut settings_bodies = Vec::new();
    for base in [&go.url, &rust.url] {
        let response = http
            .get(format!("{base}/v1/admin/settings"))
            .bearer_auth("differential-only")
            .send()
            .await
            .expect("runtime settings");
        assert_eq!(response.status(), 200);
        let mut body = response_json(response).await;
        assert_eq!(body["pairingCodeTTLSeconds"], 600);
        assert_eq!(body["mobileAccessTokenTTLSeconds"], 900);
        assert_eq!(body["adminSessionTTLSeconds"], 43200);
        assert_eq!(body["commandTimeoutSeconds"], 15);
        assert_eq!(body["attachmentsMode"], "readwrite");
        assert_eq!(body["maxAttachmentBytes"], 20 * 1024 * 1024);
        assert_eq!(body["attachmentTTLSeconds"], 604800);
        assert_eq!(body["databaseDialect"], "postgres");
        assert_eq!(body["databaseConnected"], true);
        body["goVersion"] = Value::String("<runtime>".to_owned());
        body["generatedAt"] = Value::String("<generatedAt>".to_owned());
        body["serverUrl"] = Value::String("<serverUrl>".to_owned());
        settings_bodies.push(body);
    }
    assert_eq!(settings_bodies[0], settings_bodies[1]);

    let mut preview_bodies = Vec::new();
    for base in [&go.url, &rust.url] {
        let response = http
            .get(format!("{base}/v1/admin/users/usr-diff/access-preview"))
            .bearer_auth("differential-only")
            .send()
            .await
            .expect("access preview");
        assert_eq!(response.status(), 200);
        let body = response_json(response).await;
        assert_eq!(body["userId"], "usr-diff");
        assert_eq!(body["policyIds"], json!([]));
        assert_eq!(body["desktops"][0]["deviceId"], "dev-diff");
        assert_eq!(body["desktops"][0]["online"], true);
        assert!(!body.to_string().contains("/workspace"));
        preview_bodies.push(body);
    }
    assert_eq!(preview_bodies[0], preview_bodies[1]);

    let mut release_bodies = Vec::new();
    for base in [&go.url, &rust.url] {
        let list = http
            .get(format!(
                "{base}/v1/admin/experts/submissions?status=published"
            ))
            .bearer_auth("differential-only")
            .send()
            .await
            .expect("expert submissions");
        if list.status() != 200 {
            panic!(
                "{base} submissions failed: {}",
                list.text().await.expect("submissions error")
            );
        }
        let list_body = response_json(list).await;
        assert_eq!(
            list_body["submissions"]
                .as_array()
                .expect("submissions")
                .len(),
            1
        );
        let detail = http
            .get(format!("{base}/v1/admin/experts/submissions/rel-diff"))
            .bearer_auth("differential-only")
            .send()
            .await
            .expect("expert submission detail");
        assert_eq!(detail.status(), 200);
        let mut body = response_json(detail).await;
        assert_eq!(body["releaseId"], "rel-diff");
        assert_eq!(body["expertId"], "exp-diff");
        assert_eq!(body["status"], "published");
        for key in ["createdAt", "updatedAt"] {
            body[key] = Value::String("<timestamp>".to_owned());
        }
        release_bodies.push(body);
    }
    assert_eq!(release_bodies[0], release_bodies[1]);

    send_interaction(&mut go_connector, "int-offline").await;
    send_interaction(&mut rust_connector, "int-offline").await;
    let _ = wait_interactions(&http, &go.url, &go_access, 1).await;
    let _ = wait_interactions(&http, &rust.url, &rust_access, 1).await;
    drop(go_connector);
    drop(rust_connector);
    let go_empty = wait_interactions(&http, &go.url, &go_access, 0).await;
    let rust_empty = wait_interactions(&http, &rust.url, &rust_access, 0).await;
    assert_eq!(go_empty, rust_empty);

    let mut overview_bodies = Vec::new();
    for base in [&go.url, &rust.url] {
        let response = http
            .get(format!("{base}/v1/admin/overview?tz=Asia/Shanghai"))
            .bearer_auth("differential-only")
            .send()
            .await
            .expect("admin overview");
        assert_eq!(response.status(), 200);
        let body = response_json(response).await;
        assert!(body["devices"]["total"].as_i64().expect("devices") >= 1);
        assert!(body["devices"]["online"].is_number());
        assert!(body["users"]["total"].as_i64().expect("users") >= 2);
        assert!(body["recentActivity"].as_array().expect("recent").len() <= 8);
        assert_eq!(body["promptTrend"].as_array().expect("trend").len(), 7);
        assert!(body["activeSessions"].is_number());
        assert!(body["todayPrompts"].is_number());
        assert!(body["pendingInteractions"].is_number());
        assert!(body["sessions"].is_array());
        assert!(body["pendingRequests"].is_array());
        assert!(body["warnings"].is_array());
        assert!(!body.to_string().contains("/workspace"));
        overview_bodies.push(body);
    }
    assert_eq!(overview_bodies[0]["devices"], overview_bodies[1]["devices"]);
    assert_eq!(overview_bodies[0]["users"], overview_bodies[1]["users"]);
    let invalid_tz = http
        .get(format!("{}/v1/admin/overview?tz=Mars%2FNowhere", rust.url))
        .bearer_auth("differential-only")
        .send()
        .await
        .expect("invalid timezone");
    assert_eq!(invalid_tz.status(), 400);

    let event_cases = [
        (
            "deviceId=&workspaceId=ws-1&sessionId=ses-1",
            false,
            401,
            "unauthorized",
            "mobile access token required",
        ),
        (
            "deviceId=&workspaceId=ws-1&sessionId=ses-1",
            true,
            400,
            "invalid_request",
            "deviceId, workspaceId and sessionId are required; cursor must be at most 4096 bytes",
        ),
        (
            "deviceId=dev-diff&workspaceId=ws-1&sessionId=ses-1&timeoutMs=0",
            true,
            400,
            "invalid_request",
            "timeoutMs must be between 1 and 120000",
        ),
        (
            "deviceId=dev-diff&workspaceId=ws-1&sessionId=ses-1&timeoutMs=120001",
            true,
            400,
            "invalid_request",
            "timeoutMs must be between 1 and 120000",
        ),
    ];
    for (query, authenticated, status, code, message) in event_cases {
        let mut bodies = Vec::new();
        for (base, access) in [(&go.url, &go_access), (&rust.url, &rust_access)] {
            let mut request = http.get(format!("{base}/v1/mobile/events/ws?{query}"));
            if authenticated {
                request = request.bearer_auth(access);
            }
            let response = request.send().await.expect("Mobile event error");
            assert_eq!(response.status(), status);
            assert_eq!(response.headers()["cache-control"], "no-store");
            bodies.push(response.json::<Value>().await.expect("event error JSON"));
        }
        assert_eq!(bodies[0], bodies[1]);
        assert_eq!(bodies[0]["error"]["code"], code);
        assert_eq!(bodies[0]["error"]["message"], message);
    }
    for (base, access) in [(&go.url, &go_access), (&rust.url, &rust_access)] {
        let response = http
            .get(format!(
                "{base}/v1/mobile/events/ws?deviceId=dev-diff&workspaceId=ws-1&sessionId=ses-1&timeoutMs=0&accessToken={access}"
            ))
            .send()
            .await
            .expect("query-token event error");
        assert_eq!(response.status(), 400);
        assert_eq!(
            response.json::<Value>().await.expect("query-token JSON")["error"]["message"],
            "timeoutMs must be between 1 and 120000"
        );
    }

    let mut personal_tokens = Vec::new();
    for base in [&go.url, &rust.url] {
        let login = http
            .post(format!("{base}/v1/admin/auth/login"))
            .json(&json!({"email": "web-member@example.test", "password": "web-member-password"}))
            .send()
            .await
            .expect("personal member login");
        assert_eq!(login.status(), 200);
        let login = response_json(login).await;
        personal_tokens.push(login["token"].as_str().expect("Web token").to_owned());
    }
    let mut personal_codes = Vec::new();
    for (base, token) in [
        (&go.url, &personal_tokens[0]),
        (&rust.url, &personal_tokens[1]),
    ] {
        let created = http
            .post(format!("{base}/v1/me/pairing-codes"))
            .bearer_auth(token)
            .send()
            .await
            .expect("create personal code");
        assert_eq!(created.status(), 201);
        let created = created.json::<Value>().await.expect("personal code JSON");
        assert_eq!(
            created
                .as_object()
                .expect("personal code")
                .keys()
                .collect::<Vec<_>>(),
            ["code", "expiresAt", "pairingId", "serverUrl"]
        );
        assert_eq!(created["code"].as_str().expect("code").len(), 29);
        assert!(created.get("ownerAccount").is_none());
        personal_codes.push(created["code"].as_str().expect("code").to_owned());
    }
    let (go_personal, go_challenge, go_complete) =
        pair_device(&go.url, &personal_codes[0], "req-personal").await;
    let (rust_personal, rust_challenge, rust_complete) =
        pair_device(&rust.url, &personal_codes[1], "req-personal").await;
    assert_eq!(go_challenge["ownerAccount"], rust_challenge["ownerAccount"]);
    assert_eq!(
        go_challenge["ownerAccount"],
        "Web Member (web-member@example.test)"
    );
    assert_eq!(go_complete["type"], "pair.complete");
    assert_eq!(rust_complete["type"], "pair.complete");
    drop(go_personal);
    drop(rust_personal);
    let mut personal_lists = Vec::new();
    for (base, token) in [
        (&go.url, &personal_tokens[0]),
        (&rust.url, &personal_tokens[1]),
    ] {
        let response = http
            .get(format!("{base}/v1/me/pairing-codes"))
            .bearer_auth(token)
            .send()
            .await
            .expect("personal code list");
        assert_eq!(response.status(), 200);
        let mut body = response_json(response).await;
        let codes = body["codes"].as_array_mut().expect("codes");
        assert_eq!(codes.len(), 1);
        assert_eq!(codes[0]["state"], "used");
        assert!(codes[0].get("code").is_none());
        for key in ["pairingId", "createdAt", "expiresAt", "usedAt", "deviceId"] {
            assert!(!codes[0][key].is_null());
            codes[0][key] = Value::String("<normalized>".to_owned());
        }
        personal_lists.push(body);
    }
    assert_eq!(personal_lists[0], personal_lists[1]);
    for method in [reqwest::Method::GET, reqwest::Method::POST] {
        let mut errors = Vec::new();
        for base in [&go.url, &rust.url] {
            let response = http
                .request(method.clone(), format!("{base}/v1/me/pairing-codes"))
                .bearer_auth("differential-only")
                .send()
                .await
                .expect("bootstrap personal rejection");
            assert_eq!(response.status(), 403);
            errors.push(
                response
                    .json::<Value>()
                    .await
                    .expect("bootstrap error JSON"),
            );
        }
        assert_eq!(errors[0], errors[1]);
        assert_eq!(errors[0]["error"]["code"], "forbidden");
        assert_eq!(
            errors[0]["error"]["message"],
            "bootstrap token cannot manage personal resources"
        );
    }
    for (base, token) in [
        (&go.url, &personal_tokens[0]),
        (&rust.url, &personal_tokens[1]),
    ] {
        let response = http
            .post(format!("{base}/v1/me/pairing-codes"))
            .bearer_auth(token)
            .json(&json!({"ownerUserId": "someone-else"}))
            .send()
            .await
            .expect("personal unknown field");
        assert_eq!(response.status(), 400);
        assert_eq!(
            response.json::<Value>().await.expect("body error JSON")["error"]["message"],
            "invalid JSON request body"
        );
    }

    let mut device_lists = Vec::new();
    for (base, token) in [
        (&go.url, &personal_tokens[0]),
        (&rust.url, &personal_tokens[1]),
    ] {
        let response = http
            .get(format!("{base}/v1/me/desktop-devices"))
            .bearer_auth(token)
            .send()
            .await
            .expect("personal devices");
        assert_eq!(response.status(), 200);
        let mut body = response_json(response).await;
        assert_eq!(body["devices"].as_array().expect("devices").len(), 1);
        assert_eq!(body["devices"][0]["ownership"], "owned");
        assert_eq!(body["devices"][0]["hasToken"], true);
        assert_eq!(body["devices"][0]["workspaces"][0]["path"], "/pair");
        normalize_personal_devices(&mut body);
        device_lists.push(body);
    }
    assert_eq!(device_lists[0], device_lists[1]);
    let mut renamed_devices = Vec::new();
    for (base, token, device_id) in [
        (
            &go.url,
            &personal_tokens[0],
            go_complete["deviceId"].as_str().expect("Go device"),
        ),
        (
            &rust.url,
            &personal_tokens[1],
            rust_complete["deviceId"].as_str().expect("Rust device"),
        ),
    ] {
        let response = http
            .patch(format!("{base}/v1/me/desktop-devices/{device_id}"))
            .bearer_auth(token)
            .json(&json!({"deviceName": "Renamed Personal"}))
            .send()
            .await
            .expect("rename personal device");
        assert_eq!(response.status(), 200);
        let mut body = response_json(response).await;
        assert_eq!(body["deviceName"], "Renamed Personal");
        assert!(body.get("ownership").is_none());
        normalize_personal_device(&mut body);
        renamed_devices.push(body);

        let missing = http
            .patch(format!("{base}/v1/me/desktop-devices/dev-missing"))
            .bearer_auth(token)
            .json(&json!({"deviceName": "Missing"}))
            .send()
            .await
            .expect("missing personal device");
        assert_eq!(missing.status(), 404);
        assert_eq!(
            missing.json::<Value>().await.expect("missing JSON")["error"]["message"],
            "desktop device not found"
        );
    }
    assert_eq!(renamed_devices[0], renamed_devices[1]);
    let mut visibility_updates = Vec::new();
    let mut visibility_lists = Vec::new();
    for (base, token, device_id) in [
        (
            &go.url,
            &personal_tokens[0],
            go_complete["deviceId"].as_str().expect("Go device"),
        ),
        (
            &rust.url,
            &personal_tokens[1],
            rust_complete["deviceId"].as_str().expect("Rust device"),
        ),
    ] {
        let path = format!(
            "{base}/v1/me/desktop-devices/{device_id}/workspaces/ws-pair/mobile-visibility"
        );
        let response = http
            .put(&path)
            .bearer_auth(token)
            .json(&json!({"visible": false}))
            .send()
            .await
            .expect("hide personal workspace");
        assert_eq!(response.status(), 200);
        let mut body = response_json(response).await;
        body["updatedAt"] = Value::String("<updatedAt>".to_owned());
        body["deviceId"] = Value::String("<deviceId>".to_owned());
        visibility_updates.push(body);
        let response = http
            .get(format!("{base}/v1/me/desktop-devices"))
            .bearer_auth(token)
            .send()
            .await
            .expect("hidden personal workspace list");
        assert_eq!(response.status(), 200);
        let mut body = response_json(response).await;
        assert_eq!(body["devices"][0]["workspaces"][0]["mobileVisible"], false);
        normalize_personal_devices(&mut body);
        visibility_lists.push(body);
        let response = http
            .put(&path)
            .bearer_auth(token)
            .json(&json!({"visible": true}))
            .send()
            .await
            .expect("restore personal workspace");
        assert_eq!(response.status(), 200);
    }
    assert_eq!(visibility_updates[0], visibility_updates[1]);
    assert_eq!(visibility_lists[0], visibility_lists[1]);
    for (base, token, device_id) in [
        (
            &go.url,
            &personal_tokens[0],
            go_complete["deviceId"].as_str().expect("Go device"),
        ),
        (
            &rust.url,
            &personal_tokens[1],
            rust_complete["deviceId"].as_str().expect("Rust device"),
        ),
    ] {
        let response = http
            .post(format!("{base}/v1/me/desktop-devices/{device_id}/revoke"))
            .bearer_auth(token)
            .send()
            .await
            .expect("revoke personal device");
        assert_eq!(response.status(), 200);
        assert_eq!(response_json(response).await, json!({"status": "revoked"}));
        let response = http
            .get(format!("{base}/v1/me/desktop-devices"))
            .bearer_auth(token)
            .send()
            .await
            .expect("revoked personal devices");
        assert_eq!(response.status(), 200);
        let mut body = response_json(response).await;
        assert_eq!(body["devices"][0]["status"], "revoked");
        assert_eq!(body["devices"][0]["hasToken"], false);
        normalize_personal_devices(&mut body);
        device_lists.push(body);
    }
    assert_eq!(device_lists[2], device_lists[3]);

    let mut mobile_lists = Vec::new();
    for (base, token) in [
        (&go.url, &personal_tokens[0]),
        (&rust.url, &personal_tokens[1]),
    ] {
        let login = http
            .post(format!("{base}/v1/mobile/auth/login"))
            .json(&json!({
                "email": "web-member@example.test",
                "password": "web-member-password",
                "deviceName": "Personal Phone",
                "platform": "ios",
                "appVersion": "1.0.0"
            }))
            .send()
            .await
            .expect("personal mobile login");
        assert_eq!(login.status(), 200);
        let login = response_json(login).await;
        let mobile_id = login["mobileDeviceId"]
            .as_str()
            .expect("mobileDeviceId")
            .to_owned();
        let response = http
            .get(format!("{base}/v1/me/mobile-devices"))
            .bearer_auth(token)
            .send()
            .await
            .expect("personal mobile devices");
        assert_eq!(response.status(), 200);
        let mut body = response_json(response).await;
        assert_eq!(body["devices"].as_array().expect("devices").len(), 1);
        assert_eq!(body["devices"][0]["mobileDeviceId"], mobile_id);
        assert_eq!(body["devices"][0]["status"], "active");
        normalize_personal_mobile_devices(&mut body);
        mobile_lists.push(body);

        let revoked = http
            .post(format!("{base}/v1/me/mobile-devices/{mobile_id}/revoke"))
            .bearer_auth(token)
            .send()
            .await
            .expect("revoke personal mobile");
        assert_eq!(revoked.status(), 200);
        assert_eq!(response_json(revoked).await, json!({"status": "revoked"}));
        let response = http
            .get(format!("{base}/v1/me/mobile-devices"))
            .bearer_auth(token)
            .send()
            .await
            .expect("revoked mobile devices");
        assert_eq!(response.status(), 200);
        let mut body = response_json(response).await;
        assert_eq!(body["devices"][0]["status"], "revoked");
        normalize_personal_mobile_devices(&mut body);
        mobile_lists.push(body);
    }
    assert_eq!(mobile_lists[0], mobile_lists[2]);
    assert_eq!(mobile_lists[1], mobile_lists[3]);

    rust.stop();
    let mut rollback = ServerProcess::start(&rust_db, &go_binary, false).await;
    let me = http
        .get(format!("{}/v1/mobile/me", rollback.url))
        .bearer_auth(&rust_access)
        .send()
        .await
        .expect("Go accepts Rust access token");
    assert_eq!(
        me.status(),
        200,
        "Rust access token must survive Go rollback"
    );
    let replay = http
        .post(format!("{}/v1/mobile/sessions/ses-1/prompt", rollback.url))
        .bearer_auth(&rust_access)
        .json(&body)
        .send()
        .await
        .expect("Go replays Rust idempotency");
    assert_eq!(replay.status(), 200);
    assert_eq!(
        normalized_body(replay.bytes().await.expect("rollback replay body")),
        expected
    );
    let model_replay = http
        .post(format!("{}/v1/mobile/sessions/ses-1/model", rollback.url))
        .bearer_auth(&rust_access)
        .json(&select_body)
        .send()
        .await
        .expect("Go replays Rust model selection");
    assert_eq!(model_replay.status(), 200);
    let model_replay: Value = model_replay.json().await.expect("model replay JSON");
    assert_eq!(model_replay["requestId"], "req-model");
    let model_conflict = http
        .post(format!("{}/v1/mobile/sessions/ses-1/model", rollback.url))
        .bearer_auth(&rust_access)
        .json(&conflict_body)
        .send()
        .await
        .expect("Go detects Rust model hash conflict");
    assert_eq!(model_conflict.status(), 409);
    let refreshed = http
        .post(format!("{}/v1/mobile/auth/refresh", rollback.url))
        .json(&json!({"refreshToken": rust_refresh}))
        .send()
        .await
        .expect("Go accepts Rust refresh token");
    assert_eq!(refreshed.status(), 200);
    let refreshed: Value = refreshed.json().await.expect("refresh JSON");
    let logout = http
        .post(format!("{}/v1/mobile/auth/logout", rollback.url))
        .bearer_auth(refreshed["accessToken"].as_str().expect("new access"))
        .send()
        .await
        .expect("Go logout after rollback");
    assert_eq!(logout.status(), 204);
    go.stop();
    rollback.stop();
    go_db.cleanup().await;
    rust_db.cleanup().await;
}

async fn prepare_database(base: &PgConnectOptions) -> TestDatabase {
    let test = TestDatabase::create(base).await;
    let database = test.connect().await;
    database.migrate().await.expect("baseline migration");
    seed(&database).await;
    database.close().await;
    test
}

async fn seed(database: &PgDatabase) {
    let password = bcrypt::hash("correct-password", bcrypt::DEFAULT_COST).expect("password");
    sqlx::query(
        "INSERT INTO users
         (id,email,display_name,password_hash,role,status,created_at,updated_at)
         VALUES ('usr-diff','diff@example.test','Diff',$1,'member','active',now(),now())",
    )
    .bind(password)
    .execute(database.pool())
    .await
    .expect("user");
    sqlx::query(
        r#"INSERT INTO devices
         (id,device_name,fingerprint,connector_version,owner_user_id,status,workspaces,scopes,
          device_token_hash,created_at,updated_at)
         VALUES ('dev-diff','Diff','fingerprint','0.3.3','usr-diff','offline',
                 '[{"id":"ws-1","name":"Workspace","path":"/workspace"}]'::jsonb,
                 '["read","prompt","approve","cancel"]'::jsonb,$1,now(),now())"#,
    )
    .bind(device_token_hash("dct-diff"))
    .execute(database.pool())
    .await
    .expect("device");
    let release_manifest = r#"{"manifestVersion":1,"expertId":"exp-diff","version":"v1","title":"Reviewer","roleLabel":"Reviewer","summary":"Summary","scenarios":[],"instructions":"Review code","roleText":"Review code","compilerVersion":"dsh-connect-role-v2","requiredSkills":[],"requiredMcp":[],"allowedMcp":[]}"#;
    let release_digest = hex::encode(sha2::Sha256::digest(release_manifest.as_bytes()));
    sqlx::query(
        "INSERT INTO expert_releases
         (id, expert_id, version, manifest_json, sha256, status, revision,
          submitted_by_device_id, submission_request_id, created_at, updated_at)
         VALUES ('rel-diff', 'exp-diff', 'v1', $1, $2,
                 'published', 1, 'dev-diff', 'req-release', now(), now())",
    )
    .bind(release_manifest)
    .bind(release_digest)
    .execute(database.pool())
    .await
    .expect("expert release");
}

struct ServerProcess {
    child: Child,
    url: String,
    config_path: Option<std::path::PathBuf>,
}

impl ServerProcess {
    async fn start(test: &TestDatabase, binary: &str, rust: bool) -> Self {
        Self::start_configured(test, binary, rust, "", &[]).await
    }

    async fn start_configured(
        test: &TestDatabase,
        binary: &str,
        rust: bool,
        extra_toml: &str,
        extra_env: &[(String, String)],
    ) -> Self {
        let listener = StdTcpListener::bind("127.0.0.1:0").expect("reserve port");
        let address = listener.local_addr().expect("address");
        drop(listener);
        let mut command = Command::new(binary);
        let attachment_dir =
            std::env::temp_dir().join("dsh-connect-go-rust-differential-attachments");
        let config_path = if rust {
            let path = std::env::temp_dir().join(format!(
                "dsh-connect-rust-differential-{}-{}.toml",
                std::process::id(),
                address.port()
            ));
            let quote = |value: &str| serde_json::to_string(value).expect("TOML string");
            let contents = format!(
                r#"bootstrap_token = "differential-only"
database_url = {}
listen_addr = "{}"
server_url = "http://{}"
api_enabled = true
run_migrations = false
attachments_mode = "readwrite"
attachment_dir = {}
{}
"#,
                quote(&test.database_url()),
                address,
                address,
                quote(&attachment_dir.to_string_lossy()),
                extra_toml,
            );
            std::fs::write(&path, contents).expect("write Rust differential configuration");
            command.arg("--config").arg(&path);
            Some(path)
        } else {
            command
                .env("DSH_CONNECT_BOOTSTRAP_TOKEN", "differential-only")
                .env("DSH_CONNECT_ATTACHMENTS", "readwrite")
                .env("DSH_CONNECT_ATTACHMENT_DIR", &attachment_dir)
                .env("DSH_CONNECT_DATABASE_URL", test.database_url())
                .env("DSH_CONNECT_LISTEN_ADDR", address.to_string())
                .env("DSH_CONNECT_SERVER_URL", format!("http://{address}"));
            None
        };
        for (key, value) in extra_env {
            command.env(key, value);
        }
        command.stdout(Stdio::null()).stderr(Stdio::null());
        let child = command.spawn().expect("spawn Server");
        let mut process = Self {
            child,
            url: format!("http://{address}"),
            config_path,
        };
        process.wait_ready().await;
        process
    }

    async fn wait_ready(&mut self) {
        let client = reqwest::Client::new();
        for _ in 0..80 {
            if let Some(status) = self.child.try_wait().expect("Server status") {
                panic!("Server exited before readiness: {status}");
            }
            if let Ok(response) = client
                .get(format!("{}/v1/mobile/me", self.url))
                .send()
                .await
                && response.status() == 401
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("Server did not become ready");
    }

    fn stop(&mut self) {
        self.child.kill().expect("stop Server");
        self.child.wait().expect("wait Server");
        if let Some(path) = self.config_path.take() {
            std::fs::remove_file(path).expect("remove Rust differential configuration");
        }
    }
}

impl Drop for ServerProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(path) = self.config_path.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

async fn login(http: &reqwest::Client, base: &str) -> Value {
    let response = http
        .post(format!("{base}/v1/mobile/auth/login"))
        .json(&json!({
            "email": "diff@example.test",
            "password": "correct-password",
            "deviceName": "Phone",
            "platform": "ios",
            "appVersion": "1.0.0"
        }))
        .send()
        .await
        .expect("login");
    assert_eq!(response.status(), 200);
    response.json().await.expect("login JSON")
}

async fn upload_png(http: &reqwest::Client, base: &str, access: &str) -> Value {
    let response = http
        .post(format!(
            "{base}/v1/mobile/sessions/ses-1/attachments?deviceId=dev-diff&workspaceId=ws-1"
        ))
        .bearer_auth(access)
        .header("X-DSH-Attachment-Name", "pixel.png")
        .body(PNG_BYTES)
        .send()
        .await
        .expect("attachment upload");
    assert_eq!(response.status(), 201);
    response.json().await.expect("upload JSON")
}

async fn upload_pdf(http: &reqwest::Client, base: &str, access: &str) -> Value {
    let response = http
        .post(format!(
            "{base}/v1/mobile/sessions/ses-1/attachments?deviceId=dev-diff&workspaceId=ws-1"
        ))
        .bearer_auth(access)
        .header("X-DSH-Attachment-Name", "document.pdf")
        .body(PDF_BYTES)
        .send()
        .await
        .expect("PDF attachment upload");
    assert_eq!(response.status(), 201);
    response.json().await.expect("PDF upload JSON")
}

async fn connector(base: &str) -> Client {
    let address = base.strip_prefix("http://").expect("HTTP URL");
    let mut request = format!("ws://{address}/v1/connector/ws")
        .into_client_request()
        .expect("request");
    request.headers_mut().insert(
        "Authorization",
        "Bearer dct-diff".parse().expect("authorization"),
    );
    connect_async(request).await.expect("Connector").0
}

fn prompt_body(request_id: &str) -> Value {
    json!({
        "requestId": request_id,
        "deviceId": "dev-diff",
        "workspaceId": "ws-1",
        "mode": "queue",
        "text": "continue",
        "timeoutMs": 2000
    })
}

async fn create_pairing_code(http: &reqwest::Client, base: &str) -> String {
    let response = http
        .post(format!("{base}/v1/pairing/desktop-codes"))
        .bearer_auth("differential-only")
        .send()
        .await
        .expect("create pairing code");
    assert_eq!(response.status(), 201);
    let response: Value = response.json().await.expect("code JSON");
    response["code"].as_str().expect("code").to_owned()
}

async fn pair_device(base: &str, code: &str, request_id: &str) -> (Client, Value, Value) {
    let address = base.strip_prefix("http://").expect("HTTP URL");
    let (mut client, _) = connect_async(format!("ws://{address}/v1/connector/ws"))
        .await
        .expect("pairing connection");
    client
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "pair.start",
                "requestId": request_id,
                "pairingCode": code,
                "deviceName": "Differential Pair",
                "connectorVersion": "0.3.3"
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("pair.start");
    let challenge = next_json(&mut client).await;
    client
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "pair.authorize",
                "requestId": request_id,
                "pairingToken": challenge["pairingToken"],
                "workspaces": [{"id":"ws-pair","name":"Pair","path":"/pair"}],
                "scopes": ["read", "prompt"]
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("pair.authorize");
    let complete = next_json(&mut client).await;
    (client, challenge, complete)
}

async fn reconnect_device(base: &str, token: &str) {
    let address = base.strip_prefix("http://").expect("HTTP URL");
    let mut request = format!("ws://{address}/v1/connector/ws")
        .into_client_request()
        .expect("reconnect request");
    request.headers_mut().insert(
        "Authorization",
        format!("Bearer {token}").parse().expect("authorization"),
    );
    let _ = connect_async(request)
        .await
        .expect("paired token reconnect");
}

async fn reuse_pairing_code(base: &str, code: &str) -> Value {
    let address = base.strip_prefix("http://").expect("HTTP URL");
    let (mut client, _) = connect_async(format!("ws://{address}/v1/connector/ws"))
        .await
        .expect("reuse connection");
    client
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "pair.start",
                "requestId": "req-reuse",
                "pairingCode": code,
                "deviceName": "Reuse",
                "connectorVersion": "0.3.3"
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("reuse pair.start");
    next_json(&mut client).await
}

fn spawn_prompt(
    http: &reqwest::Client,
    base: &str,
    access: &str,
    body: &Value,
) -> tokio::task::JoinHandle<Result<reqwest::Response, reqwest::Error>> {
    let http = http.clone();
    let url = format!("{base}/v1/mobile/sessions/ses-1/prompt");
    let access = access.to_owned();
    let body = body.clone();
    tokio::spawn(async move { http.post(url).bearer_auth(access).json(&body).send().await })
}

fn spawn_get(
    http: &reqwest::Client,
    base: &str,
    path: &str,
    access: &str,
) -> tokio::task::JoinHandle<Result<reqwest::Response, reqwest::Error>> {
    let http = http.clone();
    let url = format!("{base}{path}");
    let access = access.to_owned();
    tokio::spawn(async move { http.get(url).bearer_auth(access).send().await })
}

fn spawn_json_post(
    http: &reqwest::Client,
    base: &str,
    path: &str,
    access: &str,
    body: &Value,
) -> tokio::task::JoinHandle<Result<reqwest::Response, reqwest::Error>> {
    let http = http.clone();
    let url = format!("{base}{path}");
    let access = access.to_owned();
    let body = body.clone();
    tokio::spawn(async move { http.post(url).bearer_auth(access).json(&body).send().await })
}

fn spawn_json_method(
    http: &reqwest::Client,
    method: reqwest::Method,
    base: &str,
    path: &str,
    access: &str,
    body: &Value,
) -> tokio::task::JoinHandle<Result<reqwest::Response, reqwest::Error>> {
    let client = http.clone();
    let url = format!("{base}{path}");
    let access = access.to_owned();
    let body = body.clone();
    tokio::spawn(async move {
        client
            .request(method, url)
            .bearer_auth(access)
            .json(&body)
            .send()
            .await
    })
}

async fn assert_no_frame(client: &mut Client) {
    assert!(
        tokio::time::timeout(Duration::from_millis(100), client.next())
            .await
            .is_err(),
        "unexpected duplicate Connector command"
    );
}

async fn response_json(response: reqwest::Response) -> Value {
    assert_eq!(response.status(), 200);
    response.json().await.expect("response JSON")
}

fn assert_read_commands(go: &Value, rust: &Value, method: &str) {
    assert_eq!(go["method"], method);
    assert_eq!(go["method"], rust["method"]);
    assert_eq!(go["params"], rust["params"]);
    assert_eq!(go["timeoutMs"], rust["timeoutMs"]);
}

async fn respond_result(connector: &mut Client, command: &Value, result: Value) {
    let wire = command["requestId"].as_str().expect("wire id");
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": wire,
                "result": result,
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("read result");
}

async fn control_request(
    connector: &mut Client,
    request_id: &str,
    method: &str,
    params: Value,
) -> Value {
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "request",
                "requestId": request_id,
                "method": method,
                "params": params,
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("control request");
    next_json(connector).await
}

fn normalize_control_device(mut response: Value) -> Value {
    for key in ["createdAt", "updatedAt", "lastSeenAt"] {
        assert!(response["result"][key].is_string(), "missing {key}");
        response["result"][key] = Value::String("<timestamp>".to_owned());
    }
    response
}

async fn send_interaction(connector: &mut Client, interaction_id: &str) {
    send_interaction_for_session(connector, interaction_id, "ses-1", 0).await;
}

async fn send_interaction_for_session(
    connector: &mut Client,
    interaction_id: &str,
    session_id: &str,
    created_offset_seconds: u64,
) {
    let today = OffsetDateTime::now_utc().date();
    let created_at = today.with_time(time::Time::MIDNIGHT).assume_utc()
        + Duration::from_secs(created_offset_seconds);
    let created_at = created_at.format(&Rfc3339).expect("createdAt");
    let expires_at = today
        .next_day()
        .expect("next day")
        .with_time(time::Time::MIDNIGHT)
        .assume_utc()
        .format(&Rfc3339)
        .expect("expiresAt");
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "event",
                "eventId": format!("event-{interaction_id}"),
                "deviceId": "dev-diff",
                "sessionId": session_id,
                "kind": "interaction.request",
                "occurredAt": created_at,
                "data": {
                    "interactionId": interaction_id,
                    "kind": "approval",
                    "deviceId": "dev-diff",
                    "sessionId": session_id,
                    "workspaceId": "ws-1",
                    "workspaceName": "Workspace",
                    "title": "bash",
                    "createdAt": created_at,
                    "expiresAt": expires_at,
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("interaction event");
}

fn normalize_interaction_expirations(body: &mut Value) {
    for interaction in body["interactions"].as_array_mut().expect("interactions") {
        interaction["expiresAt"] = Value::String("normalized".to_owned());
    }
}

async fn wait_interactions(
    http: &reqwest::Client,
    base: &str,
    access: &str,
    wanted: usize,
) -> Value {
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let response = http
                .get(format!("{base}/v1/mobile/interactions"))
                .bearer_auth(access)
                .send()
                .await
                .expect("list interactions");
            assert_eq!(response.status(), 200);
            let body: Value = response.json().await.expect("interactions JSON");
            if body["interactions"].as_array().expect("interactions").len() == wanted {
                return body;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("interaction count")
}

async fn send_interaction_resolved(connector: &mut Client, interaction_id: &str) {
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "event",
                "eventId": format!("resolved-{interaction_id}"),
                "deviceId": "dev-diff",
                "sessionId": "ses-1",
                "kind": "interaction.resolved",
                "occurredAt": OffsetDateTime::now_utc().format(&Rfc3339).expect("time"),
                "data": {"interactionId": interaction_id, "resolution": "remote"}
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("interaction resolved");
}

async fn respond_error(
    connector: &mut Client,
    command: &Value,
    code: &str,
    message: &str,
    details: Value,
) {
    let wire = command["requestId"].as_str().expect("wire id");
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "error",
                "requestId": wire,
                "error": {
                    "code": code,
                    "message": message,
                    "retryable": true,
                    "details": details,
                },
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("read error");
}

async fn respond_prompt(connector: &mut Client, command: &Value) {
    let wire = command["requestId"].as_str().expect("wire id");
    connector
        .send(Message::Text(
            format!(
                r#"{{"v":1,"type":"result","requestId":"{wire}","result":{{"requestId":"{wire}","status":"accepted"}}}}"#
            )
            .into(),
        ))
        .await
        .expect("prompt result");
}

async fn strict_error(
    http: &reqwest::Client,
    base: &str,
    access: &str,
    body: &Value,
) -> (u16, Value) {
    let response = http
        .post(format!("{base}/v1/mobile/sessions/ses-1/prompt"))
        .bearer_auth(access)
        .json(body)
        .send()
        .await
        .expect("strict error");
    (
        response.status().as_u16(),
        response.json().await.expect("error JSON"),
    )
}

async fn next_json(client: &mut Client) -> Value {
    let message = tokio::time::timeout(Duration::from_secs(2), client.next())
        .await
        .expect("frame timeout")
        .expect("frame")
        .expect("frame websocket");
    let Message::Text(text) = message else {
        panic!("expected text");
    };
    serde_json::from_str(text.as_str()).expect("JSON")
}

fn normalized_body(bytes: impl AsRef<[u8]>) -> Vec<u8> {
    let mut bytes = bytes.as_ref().to_vec();
    while bytes
        .last()
        .is_some_and(|byte| matches!(byte, b'\n' | b'\r'))
    {
        bytes.pop();
    }
    bytes
}

fn normalize_personal_devices(body: &mut Value) {
    for device in body["devices"].as_array_mut().expect("devices") {
        normalize_personal_device(device);
    }
}

fn normalize_personal_device(device: &mut Value) {
    for key in [
        "deviceId",
        "fingerprint",
        "ownerUserId",
        "createdAt",
        "updatedAt",
        "lastSeenAt",
    ] {
        if device.get(key).is_some() {
            device[key] = Value::String(format!("<{key}>"));
        }
    }
}

fn normalize_personal_mobile_devices(body: &mut Value) {
    for device in body["devices"].as_array_mut().expect("devices") {
        for key in [
            "mobileDeviceId",
            "userId",
            "createdAt",
            "updatedAt",
            "lastSeenAt",
            "revokedAt",
        ] {
            if device.get(key).is_some() {
                device[key] = Value::String(format!("<{key}>"));
            }
        }
    }
}

type ByteCase = (
    reqwest::Method,
    Vec<(&'static str, String)>,
    reqwest::StatusCode,
    Option<&'static [u8]>,
);

type UploadCase = (
    reqwest::header::HeaderValue,
    Option<&'static str>,
    &'static [u8],
    reqwest::StatusCode,
    Option<(&'static str, &'static str, &'static str)>,
);

#[derive(Clone, Debug)]
struct ByteResponse {
    status: reqwest::StatusCode,
    headers: reqwest::header::HeaderMap,
    body: Vec<u8>,
}

impl ByteResponse {
    fn headers(&self) -> &reqwest::header::HeaderMap {
        &self.headers
    }
}

async fn byte_request(
    http: &reqwest::Client,
    base: &str,
    path: &str,
    method: reqwest::Method,
    token: &str,
    headers: &[(&str, String)],
) -> ByteResponse {
    let mut request = http
        .request(method, format!("{base}{path}"))
        .bearer_auth(token);
    for (name, value) in headers {
        request = request.header(*name, value);
    }
    let response = request.send().await.expect("byte response");
    ByteResponse {
        status: response.status(),
        headers: response.headers().clone(),
        body: response.bytes().await.expect("response bytes").to_vec(),
    }
}

fn assert_byte_response_match(mut go: ByteResponse, mut rust: ByteResponse) {
    normalize_multipart(&mut go);
    normalize_multipart(&mut rust);
    assert_eq!(go.status, rust.status);
    for name in [
        "etag",
        "cache-control",
        "content-type",
        "content-disposition",
        "x-content-type-options",
        "accept-ranges",
        "content-range",
        "content-length",
        "last-modified",
    ] {
        assert_eq!(
            go.headers.get(name),
            rust.headers.get(name),
            "{name} differs for {}",
            go.status
        );
    }
    assert_eq!(go.body, rust.body);
}

fn normalize_multipart(response: &mut ByteResponse) {
    let Some(content_type) = response
        .headers
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
    else {
        return;
    };
    let Some(boundary) = content_type.strip_prefix("multipart/byteranges; boundary=") else {
        return;
    };
    let content_length = response.headers["content-length"]
        .to_str()
        .expect("multipart Content-Length")
        .parse::<usize>()
        .expect("multipart length");
    assert_eq!(content_length, response.body.len());
    response.body = replace_bytes(&response.body, boundary.as_bytes(), b"<multipart-boundary>");
    response.headers.insert(
        "content-type",
        "multipart/byteranges; boundary=<multipart-boundary>"
            .parse()
            .expect("normalized multipart type"),
    );
    response.headers.insert(
        "content-length",
        "<multipart-length>".parse().expect("normalized length"),
    );
}

fn replace_bytes(input: &[u8], needle: &[u8], replacement: &[u8]) -> Vec<u8> {
    if needle.is_empty() {
        return input.to_vec();
    }
    let mut output = Vec::new();
    let mut offset = 0;
    while offset + needle.len() <= input.len() {
        let Some(relative) = input[offset..]
            .windows(needle.len())
            .position(|window| window == needle)
        else {
            break;
        };
        let start = offset + relative;
        output.extend_from_slice(&input[offset..start]);
        output.extend_from_slice(replacement);
        offset = start + needle.len();
    }
    output.extend_from_slice(&input[offset..]);
    output
}

async fn upload_named(
    http: &reqwest::Client,
    base: &str,
    access: &str,
    name: reqwest::header::HeaderValue,
    encoding: Option<&str>,
    bytes: &[u8],
) -> (reqwest::StatusCode, Value) {
    let mut request = http
        .post(format!(
            "{base}/v1/mobile/sessions/ses-1/attachments?deviceId=dev-diff&workspaceId=ws-1"
        ))
        .bearer_auth(access)
        .header("X-DSH-Attachment-Name", name)
        .body(bytes.to_vec());
    if let Some(encoding) = encoding {
        request = request.header("X-DSH-Attachment-Name-Encoding", encoding);
    }
    let response = request.send().await.expect("upload named attachment");
    let status = response.status();
    let body = response.json::<Value>().await.expect("upload JSON");
    (status, body)
}

async fn set_blob_last_used_sentinel(test: &TestDatabase, sha256: &str) {
    let database = test.connect().await;
    let updated = sqlx::query(
        "UPDATE attachment_blobs SET last_used_at = '2000-01-01T00:00:00Z' WHERE id = $1",
    )
    .bind(sha256)
    .execute(database.pool())
    .await
    .expect("set blob retention sentinel");
    assert_eq!(updated.rows_affected(), 1);
    database.close().await;
}

async fn blob_last_used_changed(test: &TestDatabase, sha256: &str) -> bool {
    let database = test.connect().await;
    let changed = sqlx::query_scalar::<_, bool>(
        "SELECT last_used_at <> '2000-01-01T00:00:00Z' FROM attachment_blobs WHERE id = $1",
    )
    .bind(sha256)
    .fetch_one(database.pool())
    .await
    .expect("blob retention timestamp");
    database.close().await;
    changed
}

#[tokio::test]
async fn go_rust_invitation_differential() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let go_binary = env::var("DSH_CONNECT_GO_SERVER_BINARY").ok();
    let rust_binary = env::var("DSH_CONNECT_RUST_SERVER_BINARY").ok();
    let (Some(go_binary), Some(rust_binary)) = (go_binary, rust_binary) else {
        if env::var("DSH_CONNECT_REQUIRE_DIFFERENTIAL").as_deref() == Ok("1") {
            panic!("Go/Rust invitation differential requires both Server binaries");
        }
        eprintln!("Go/Rust invitation differential skipped; set both Server binary paths");
        return;
    };

    let go_db = prepare_database(&base).await;
    let rust_db = prepare_database(&base).await;
    let inv_password_hash = bcrypt::hash("inv-password-123", bcrypt::DEFAULT_COST).expect("bcrypt");
    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        for (id, email, name, role) in [
            (
                "usr-inv-owner",
                "inv-owner@example.test",
                "Inv Owner",
                "owner",
            ),
            (
                "usr-inv-admin",
                "inv-admin@example.test",
                "Inv Admin",
                "admin",
            ),
            (
                "usr-inv-auditor",
                "inv-auditor@example.test",
                "Inv Auditor",
                "auditor",
            ),
            (
                "usr-inv-member",
                "inv-member@example.test",
                "Inv Member",
                "member",
            ),
        ] {
            sqlx::query(
                "INSERT INTO users (id,email,display_name,password_hash,role,status,created_at,updated_at)
                 VALUES ($1,$2,$3,$4,$5,'active',TIMESTAMPTZ '2026-12-01T00:00:00Z',TIMESTAMPTZ '2026-12-01T00:00:00Z')",
            )
            .bind(id)
            .bind(email)
            .bind(name)
            .bind(&inv_password_hash)
            .bind(role)
            .execute(database.pool())
            .await
            .expect("seed invitation user");
        }
        database.close().await;
    }

    let mut go = ServerProcess::start(&go_db, &go_binary, false).await;
    let mut rust = ServerProcess::start(&rust_db, &rust_binary, true).await;
    let http = reqwest::Client::new();
    let bootstrap = "differential-only";

    let go_owner_token = inv_diff_login(&http, &go.url, "inv-owner@example.test").await;
    let rust_owner_token = inv_diff_login(&http, &rust.url, "inv-owner@example.test").await;
    let go_admin_token = inv_diff_login(&http, &go.url, "inv-admin@example.test").await;
    let rust_admin_token = inv_diff_login(&http, &rust.url, "inv-admin@example.test").await;
    let go_auditor_token = inv_diff_login(&http, &go.url, "inv-auditor@example.test").await;
    let rust_auditor_token = inv_diff_login(&http, &rust.url, "inv-auditor@example.test").await;
    let go_member_token = inv_diff_login(&http, &go.url, "inv-member@example.test").await;
    let rust_member_token = inv_diff_login(&http, &rust.url, "inv-member@example.test").await;

    // 1. Authentication and RBAC parity.
    for (method, path, body) in [
        ("GET", "/v1/admin/invitations", None),
        (
            "POST",
            "/v1/admin/invitations",
            Some(b"{\"unknown\":true}".to_vec()),
        ),
        (
            "POST",
            "/v1/admin/invitations/bad%00id/revoke",
            Some(Vec::new()),
        ),
    ] {
        let (go_status, go_json, rust_status, rust_json) = inv_diff_pair(
            &http,
            &go.url,
            &rust.url,
            method,
            path,
            None,
            None,
            body.clone(),
        )
        .await;
        assert_eq!(
            (go_status, &go_json),
            (rust_status, &rust_json),
            "401 {path}"
        );
        assert_eq!(go_status, 401);
    }

    // Seed fixed invitations for revoke before RBAC role tests.
    for base in [&go.url, &rust.url] {
        let (status, body) = inv_diff_one(
            &http,
            base,
            "POST",
            "/v1/admin/invitations",
            Some(bootstrap),
            Some(b"{}".to_vec()),
        )
        .await;
        assert_eq!(status, 201, "{body}");
    }

    for (go_token, rust_token, role) in [
        (&go_owner_token, &rust_owner_token, "owner"),
        (&go_admin_token, &rust_admin_token, "admin"),
        (&go_auditor_token, &rust_auditor_token, "auditor"),
        (&go_member_token, &rust_member_token, "member"),
    ] {
        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go.url,
            &rust.url,
            "GET",
            "/v1/admin/invitations",
            Some(go_token),
            Some(rust_token),
            None,
        )
        .await;
        if role == "member" {
            assert_eq!(gs, 403, "{g}");
            assert_eq!(rs, 403, "{r}");
            assert_eq!(g["error"]["code"], "forbidden");
            assert_eq!(g["error"]["code"], r["error"]["code"]);
        } else {
            assert_eq!(gs, 200, "{g}");
            assert_eq!(rs, 200);
            let g_list = inv_diff_normalize_list(g);
            let r_list = inv_diff_normalize_list(r);
            assert_eq!(g_list, r_list, "list mismatch for {role}");
        }

        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go.url,
            &rust.url,
            "POST",
            "/v1/admin/invitations",
            Some(go_token),
            Some(rust_token),
            Some(b"{}".to_vec()),
        )
        .await;
        if matches!(role, "owner" | "admin") {
            assert_eq!(gs, 201, "{g}");
            assert_eq!(rs, 201, "{r}");
        } else {
            assert_eq!(gs, 403, "{g}");
            assert_eq!(rs, 403, "{r}");
            assert_eq!(g["error"]["code"], "forbidden");
            assert_eq!(g["error"]["code"], r["error"]["code"]);
        }
    }

    // 2. Strict JSON, unknown fields, ranges, notes, and 64 KiB body limits (exact body equality).
    let oversized = format!("{{\"internalNote\":\"{}\"}}", "a".repeat(70_000));
    let invalid_bodies: Vec<Vec<u8>> = vec![
        b"".to_vec(),
        b"   ".to_vec(),
        b"{".to_vec(),
        b"[]".to_vec(),
        b"123".to_vec(),
        b"true".to_vec(),
        b"{\"unknown\":1}".to_vec(),
        b"{\"role\":\"owner\"}".to_vec(),
        b"{\"code\":\"x\"}".to_vec(),
        b"{\"expiresInHours\":1.5}".to_vec(),
        b"{\"expiresInHours\":\"24\"}".to_vec(),
        b"{\"expiresInHours\":true}".to_vec(),
        b"{\"expiresInHours\":99999999999999999999}".to_vec(),
        b"{\"internalNote\":123}".to_vec(),
        b"{\"expiresInHours\":-1}".to_vec(),
        b"{\"expiresInHours\":721}".to_vec(),
        b"{\"expiresInHours\":2562048}".to_vec(),
        json!({"internalNote": "line1\nline2"})
            .to_string()
            .into_bytes(),
        json!({"internalNote": "line1\rline2"})
            .to_string()
            .into_bytes(),
        json!({"internalNote": "nul\u{0}char"})
            .to_string()
            .into_bytes(),
        json!({"internalNote": "界".repeat(257)})
            .to_string()
            .into_bytes(),
        json!({"internalNote": format!("{} ", "a".repeat(256))})
            .to_string()
            .into_bytes(),
        json!({"internalNote": "trailing newline\n"})
            .to_string()
            .into_bytes(),
        b"{} {}".to_vec(),
        b"{} null".to_vec(),
        b"{} garbage".to_vec(),
        b"{} {".to_vec(),
        oversized.into_bytes(),
    ];
    for body in invalid_bodies {
        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go.url,
            &rust.url,
            "POST",
            "/v1/admin/invitations",
            Some(bootstrap),
            Some(bootstrap),
            Some(body.clone()),
        )
        .await;
        assert_eq!(
            (gs, &g),
            (rs, &r),
            "create invalid body mismatch for {}",
            String::from_utf8_lossy(&body)
        );
        assert!(matches!(gs, 400 | 413), "unexpected status {gs}: {g}");
    }

    // 3. Successful creation parity (defaults, null handling, trim, omitempty, DSHC format/hash).
    let create_cases: Vec<(Vec<u8>, i64)> = vec![
        (b"{}".to_vec(), 168),
        (b"null".to_vec(), 168),
        (b"{\"expiresInHours\":0}".to_vec(), 168),
        (b"{\"expiresInHours\":null}".to_vec(), 168),
        (b"{\"expiresInHours\":1}".to_vec(), 1),
        (b"{\"expiresInHours\":720}".to_vec(), 720),
        (b"{\"expiresInHours\":24}".to_vec(), 24),
        (
            json!({"internalNote": "  campaign alpha  "})
                .to_string()
                .into_bytes(),
            168,
        ),
        (json!({"internalNote": "   "}).to_string().into_bytes(), 168),
        (
            json!({"internalNote": "界".repeat(256)})
                .to_string()
                .into_bytes(),
            168,
        ),
        (
            json!({"expiresInHours": 72, "internalNote": "product <beta> & \"v1\""})
                .to_string()
                .into_bytes(),
            72,
        ),
    ];
    let mut go_invites: Vec<(String, String)> = Vec::new();
    let mut rust_invites: Vec<(String, String)> = Vec::new();
    for (body, expected_hours) in create_cases {
        let (gs, mut g) = inv_diff_one(
            &http,
            &go.url,
            "POST",
            "/v1/admin/invitations",
            Some(bootstrap),
            Some(body.clone()),
        )
        .await;
        let (rs, mut r) = inv_diff_one(
            &http,
            &rust.url,
            "POST",
            "/v1/admin/invitations",
            Some(bootstrap),
            Some(body),
        )
        .await;
        assert_eq!(gs, 201, "Go create failed: {g}");
        assert_eq!(rs, 201, "Rust create failed: {r}");
        let go_pair = inv_diff_check_create(&mut g, expected_hours, "bootstrap");
        let rust_pair = inv_diff_check_create(&mut r, expected_hours, "bootstrap");
        assert_eq!(g, r, "create projection mismatch");
        go_invites.push(go_pair);
        rust_invites.push(rust_pair);
    }

    // Verify DB hash-only storage for both Go-created and Rust-created rows.
    for (test, invites) in [(&go_db, &go_invites), (&rust_db, &rust_invites)] {
        let database = test.connect().await;
        for (id, code) in invites {
            let row = sqlx::query("SELECT code_hash, code_suffix FROM invitations WHERE id = $1")
                .bind(id)
                .fetch_one(database.pool())
                .await
                .expect("invitation row");
            use sqlx::Row;
            let stored_hash: String = row.get(0);
            let stored_suffix: String = row.get(1);
            assert_eq!(stored_hash, inv_diff_token_hash(code));
            assert_eq!(stored_hash.len(), 64);
            assert_eq!(stored_suffix, code[code.len() - 4..]);
            assert_ne!(stored_hash, *code);
        }
        // Empty trimmed note is stored as empty string (Go SetInternalNote("")) and omitted in views.
        let default_id = &invites[0].0;
        let stored_note: Option<String> =
            sqlx::query_scalar("SELECT internal_note FROM invitations WHERE id = $1")
                .bind(default_id)
                .fetch_one(database.pool())
                .await
                .unwrap();
        assert_eq!(stored_note.as_deref(), Some(""));
        database.close().await;
    }

    // 4. Public validate: normalization, strict errors and non-consumption.
    for index in 0..go_invites.len() {
        let (go_id, go_code) = &go_invites[index];
        let (rust_id, rust_code) = &rust_invites[index];
        for transform in [
            |code: &str| code.to_owned(),
            |code: &str| format!("  \t{} \n ", code.to_lowercase().replace('-', "")),
        ] {
            let (gs, g) = inv_diff_one(
                &http,
                &go.url,
                "POST",
                "/v1/invitations/validate",
                None,
                Some(json!({"code": transform(go_code)}).to_string().into_bytes()),
            )
            .await;
            let (rs, r) = inv_diff_one(
                &http,
                &rust.url,
                "POST",
                "/v1/invitations/validate",
                None,
                Some(
                    json!({"code": transform(rust_code)})
                        .to_string()
                        .into_bytes(),
                ),
            )
            .await;
            assert_eq!(gs, 200, "Go validate {g}");
            assert_eq!(rs, 200, "Rust validate {r}");
            assert_eq!(g["invitationId"], go_id.as_str());
            assert_eq!(r["invitationId"], rust_id.as_str());
            assert_eq!(g.as_object().unwrap().len(), 2);
            assert_eq!(r.as_object().unwrap().len(), 2);
            let mut gn = g.clone();
            let mut rn = r.clone();
            gn["invitationId"] = json!("<invitationId>");
            rn["invitationId"] = json!("<invitationId>");
            gn["expiresAt"] = json!("<expiresAt>");
            rn["expiresAt"] = json!("<expiresAt>");
            assert_eq!(gn, rn);
        }
    }

    // Exact failure bodies for format/strict JSON errors, interleaved with success resets.
    let good_go = go_invites[0].1.clone();
    let good_rust = rust_invites[0].1.clone();
    inv_diff_validate_success_pair(&http, &go.url, &rust.url, &good_go, &good_rust).await;

    let unknown = "DSHC-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA";
    let (gs, g, rs, r) = inv_diff_pair(
        &http,
        &go.url,
        &rust.url,
        "POST",
        "/v1/invitations/validate",
        None,
        None,
        Some(json!({"code": unknown}).to_string().into_bytes()),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 400);
    assert_eq!(g["error"]["code"], "invitation_invalid");

    let oversized_code = format!("{{\"code\":\"{}\"}}", "A".repeat(70_000));
    let bad_validate_bodies: Vec<Vec<u8>> = vec![
        b"{}".to_vec(),
        b"null".to_vec(),
        b"{\"code\":null}".to_vec(),
        b"{\"code\":\"\"}".to_vec(),
        b"{\"code\":\"DSHC\"}".to_vec(),
        b"{\"code\":\"DSHC-0000-0000-0000-0000-0000-0000\"}".to_vec(),
        b"{\"code\":\"DSHC-1111-1111-1111-1111-1111-1111\"}".to_vec(),
        b"{\"code\":\"DSHC-ABCD-EFGH-JKLM-NPQR-STUV-WXY\"}".to_vec(),
        b"{\"code\":123}".to_vec(),
        b"{\"code\":true}".to_vec(),
        format!("{{\"code\":\"{good_go}\",\"extra\":1}}").into_bytes(),
        format!("{{\"code\":\"{good_go}\"}} {{\"code\":\"{good_go}\"}}").into_bytes(),
        b"{\"code\":\"x\"} trailing".to_vec(),
        b"[]".to_vec(),
        b"".to_vec(),
        oversized_code.into_bytes(),
    ];
    for body in bad_validate_bodies {
        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go.url,
            &rust.url,
            "POST",
            "/v1/invitations/validate",
            None,
            None,
            Some(body.clone()),
        )
        .await;
        assert_eq!(
            (gs, &g),
            (rs, &r),
            "validate bad body mismatch for {}",
            String::from_utf8_lossy(&body)
        );
        assert!(matches!(gs, 400 | 413), "status {gs} {g}");
    }

    // 5. Deterministic SQL-seeded rows -> exact full-body equality without normalization.
    let codes_by_kind = [
        ("inv_fixed_used", "DSHC-AAAA-BBBB-CCCC-DDDD-EEEE-2222"),
        ("inv_fixed_expired", "DSHC-AAAA-BBBB-CCCC-DDDD-EEEE-3333"),
        ("inv_fixed_revoked", "DSHC-AAAA-BBBB-CCCC-DDDD-EEEE-4444"),
        ("inv_fixed_active1", "DSHC-AAAA-BBBB-CCCC-DDDD-EEEE-5555"),
        ("inv_fixed_active2", "DSHC-AAAA-BBBB-CCCC-DDDD-EEEE-6666"),
        ("inv_fixed_active3", "DSHC-AAAA-BBBB-CCCC-DDDD-EEEE-7777"),
    ];
    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        // Fixed lifecycle rows with deterministic timestamps and notes.
        sqlx::query(
            "INSERT INTO invitations
             (id, code_hash, code_suffix, created_by, internal_note, created_at, expires_at, redeemed_at, redeemed_by_user_id)
             VALUES ('inv_fixed_used', $1, '2222', 'usr-inv-owner', 'used note',
                     TIMESTAMPTZ '2026-11-01T00:00:00Z', TIMESTAMPTZ '2027-06-01T00:00:00Z',
                     TIMESTAMPTZ '2026-11-10T00:00:00Z', 'usr-inv-member')",
        )
        .bind(inv_diff_token_hash(codes_by_kind[0].1))
        .execute(database.pool())
        .await
        .expect("seed fixed used row");
        sqlx::query(
            "INSERT INTO invitations
             (id, code_hash, code_suffix, created_by, internal_note, created_at, expires_at)
             VALUES ('inv_fixed_expired', $1, '3333', 'usr-inv-owner', 'expired note',
                     TIMESTAMPTZ '2026-11-01T00:01:00Z', TIMESTAMPTZ '2026-11-20T00:00:00Z')",
        )
        .bind(inv_diff_token_hash(codes_by_kind[1].1))
        .execute(database.pool())
        .await
        .expect("seed fixed expired row");
        sqlx::query(
            "INSERT INTO invitations
             (id, code_hash, code_suffix, created_by, internal_note, created_at, expires_at, revoked_at, revoked_by)
             VALUES ('inv_fixed_revoked', $1, '4444', 'usr-inv-owner', 'revoked note',
                     TIMESTAMPTZ '2026-11-01T00:02:00Z', TIMESTAMPTZ '2027-06-01T00:00:00Z',
                     TIMESTAMPTZ '2026-11-11T00:00:00Z', 'bootstrap')",
        )
        .bind(inv_diff_token_hash(codes_by_kind[2].1))
        .execute(database.pool())
        .await
        .expect("seed fixed revoked row");

        // Active fixed rows for revoke comparisons.
        sqlx::query(
            "INSERT INTO invitations (id, code_hash, code_suffix, created_by, internal_note, created_at, expires_at)
             VALUES
             ('inv_fixed_active1', $1, '5555', 'usr-inv-owner', 'active one', TIMESTAMPTZ '2026-11-02T00:00:00Z', TIMESTAMPTZ '2027-06-01T00:00:00Z'),
             ('inv_fixed_active2', $2, '6666', 'usr-inv-admin', '', TIMESTAMPTZ '2026-11-02T00:01:00Z', TIMESTAMPTZ '2027-06-01T00:00:00Z'),
             ('inv_fixed_active3', $3, '7777', 'bootstrap', NULL, TIMESTAMPTZ '2026-11-02T00:02:00Z', TIMESTAMPTZ '2027-06-01T00:00:00Z')",
        )
        .bind(inv_diff_token_hash(codes_by_kind[3].1))
        .bind(inv_diff_token_hash(codes_by_kind[4].1))
        .bind(inv_diff_token_hash(codes_by_kind[5].1))
        .execute(database.pool())
        .await
        .expect("seed active fixed rows");

        // Redeemed row whose user was deleted -> redeemedBy omitted.
        sqlx::query(
            "INSERT INTO invitations (id, code_hash, code_suffix, created_by, created_at, expires_at, redeemed_at, redeemed_by_user_id)
             VALUES ('inv_fixed_gone_user', $1, '8888', 'usr-inv-owner', TIMESTAMPTZ '2026-11-03T00:00:00Z', TIMESTAMPTZ '2027-06-01T00:00:00Z', TIMESTAMPTZ '2026-11-03T01:00:00Z', 'usr-deleted-gone')",
        )
        .bind(inv_diff_token_hash("DSHC-AAAA-BBBB-CCCC-DDDD-EEEE-8888"))
        .execute(database.pool())
        .await
        .expect("seed missing redeemer");

        // 205 bulk deterministic rows at newest timestamps so top-200 are all deterministic.
        sqlx::query(
            "INSERT INTO invitations (id, code_hash, code_suffix, created_by, internal_note, created_at, expires_at)
             SELECT 'inv_bulk_' || lpad(g::text, 3, '0'),
                    encode(sha256(('bulk-hash-' || g)::bytea), 'hex'),
                    'BULK',
                    'usr-inv-owner',
                    CASE WHEN g % 2 = 0 THEN '' ELSE 'bulk note' END,
                    TIMESTAMPTZ '2027-03-01T00:00:00Z' + (g * interval '1 minute'),
                    TIMESTAMPTZ '2027-04-01T00:00:00Z'
             FROM generate_series(0, 204) AS g",
        )
        .execute(database.pool())
        .await
        .expect("seed 205 bulk rows");

        database.close().await;
    }

    // Validate fixed used/expired/revoked codes -> 409 exact parity, with success reset before each.
    for (code, expected_code, expected_status) in [
        (codes_by_kind[0].1, "invitation_used", 409),
        (codes_by_kind[1].1, "invitation_expired", 409),
        (codes_by_kind[2].1, "invitation_revoked", 409),
    ] {
        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go.url,
            &rust.url,
            "POST",
            "/v1/invitations/validate",
            None,
            None,
            Some(json!({"code": code}).to_string().into_bytes()),
        )
        .await;
        assert_eq!((gs, &g), (rs, &r));
        assert_eq!(gs, expected_status);
        assert_eq!(g["error"]["code"], expected_code);
        inv_diff_validate_success_pair(&http, &go.url, &rust.url, &good_go, &good_rust).await;
    }

    // Revoke fixed rows -> exact 200 (only revokedAt differs) and exact 404/409/400 errors.
    let (gs, mut g, rs, mut r) = inv_diff_pair(
        &http,
        &go.url,
        &rust.url,
        "POST",
        "/v1/admin/invitations/inv_fixed_active1/revoke",
        Some(&go_owner_token),
        Some(&rust_owner_token),
        Some(b"ignored body".to_vec()),
    )
    .await;
    assert_eq!(gs, 200, "{g}");
    assert_eq!(rs, 200, "{r}");
    assert_eq!(g["revokedBy"], "usr-inv-owner");
    assert_eq!(r["revokedBy"], "usr-inv-owner");
    assert!(g["revokedAt"].is_string() && r["revokedAt"].is_string());
    inv_diff_canonicalize_fields(&mut g, &["createdAt", "expiresAt"]);
    inv_diff_canonicalize_fields(&mut r, &["createdAt", "expiresAt"]);
    inv_diff_assert_recent_timestamp(g["revokedAt"].as_str().unwrap());
    inv_diff_assert_recent_timestamp(r["revokedAt"].as_str().unwrap());
    g["revokedAt"] = json!("<revokedAt>");
    r["revokedAt"] = json!("<revokedAt>");
    assert_eq!(g, r);

    for (path, expected_status, expected_code) in [
        (
            "/v1/admin/invitations/inv_fixed_active1/revoke",
            409,
            "invitation_revoked",
        ),
        (
            "/v1/admin/invitations/inv_fixed_expired/revoke",
            409,
            "invitation_expired",
        ),
        (
            "/v1/admin/invitations/inv_fixed_used/revoke",
            409,
            "invitation_used",
        ),
        (
            "/v1/admin/invitations/inv_fixed_revoked/revoke",
            409,
            "invitation_revoked",
        ),
        (
            "/v1/admin/invitations/inv_not_there/revoke",
            404,
            "not_found",
        ),
        (
            "/v1/admin/invitations/bad%00id/revoke",
            400,
            "invalid_request",
        ),
        (
            "/v1/admin/invitations/bad%0Aid/revoke",
            400,
            "invalid_request",
        ),
    ] {
        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go.url,
            &rust.url,
            "POST",
            path,
            Some(bootstrap),
            Some(bootstrap),
            Some(Vec::new()),
        )
        .await;
        assert_eq!((gs, &g), (rs, &r), "revoke mismatch {path}");
        assert_eq!(gs, expected_status, "{path}");
        assert_eq!(g["error"]["code"], expected_code, "{path}");
    }
    for (length, expected_status, expected_code) in
        [(128, 404, "not_found"), (129, 400, "invalid_request")]
    {
        let path = format!("/v1/admin/invitations/{}/revoke", "x".repeat(length));
        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go.url,
            &rust.url,
            "POST",
            &path,
            Some(bootstrap),
            Some(bootstrap),
            Some(Vec::new()),
        )
        .await;
        assert_eq!((gs, &g), (rs, &r));
        assert_eq!(gs, expected_status, "id length {length}");
        assert_eq!(g["error"]["code"], expected_code);
    }

    // Revoke via bootstrap and via session admin produce Go-exact revokedBy.
    for (id, go_token, rust_token, expected_revoked_by) in [
        (
            "inv_fixed_active2",
            go_admin_token.as_str(),
            rust_admin_token.as_str(),
            "usr-inv-admin",
        ),
        ("inv_fixed_active3", bootstrap, bootstrap, "bootstrap"),
    ] {
        let (gs, mut g, rs, mut r) = inv_diff_pair(
            &http,
            &go.url,
            &rust.url,
            "POST",
            &format!("/v1/admin/invitations/{id}/revoke"),
            Some(go_token),
            Some(rust_token),
            None,
        )
        .await;
        assert_eq!(gs, 200, "{g}");
        assert_eq!(rs, 200, "{r}");
        assert_eq!(g["revokedBy"], expected_revoked_by);
        assert_eq!(r["revokedBy"], expected_revoked_by);
        inv_diff_canonicalize_fields(&mut g, &["createdAt", "expiresAt"]);
        inv_diff_canonicalize_fields(&mut r, &["createdAt", "expiresAt"]);
        inv_diff_assert_recent_timestamp(g["revokedAt"].as_str().unwrap());
        inv_diff_assert_recent_timestamp(r["revokedAt"].as_str().unwrap());
        g["revokedAt"] = json!("<revokedAt>");
        r["revokedAt"] = json!("<revokedAt>");
        assert_eq!(g, r);
    }

    // List with 200 cap and redeemedBy projection: top 200 are all deterministic SQL rows.
    for (go_token, rust_token) in [
        (bootstrap, bootstrap),
        (go_auditor_token.as_str(), rust_auditor_token.as_str()),
    ] {
        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go.url,
            &rust.url,
            "GET",
            "/v1/admin/invitations",
            Some(go_token),
            Some(rust_token),
            None,
        )
        .await;
        assert_eq!(gs, 200, "{g}");
        assert_eq!(rs, 200, "{r}");
        let mut gc = g.clone();
        let mut rc = r.clone();
        if let Some(items) = gc["invitations"].as_array_mut() {
            for item in items {
                inv_diff_canonicalize_fields(
                    item,
                    &["createdAt", "expiresAt", "redeemedAt", "revokedAt"],
                );
            }
        }
        if let Some(items) = rc["invitations"].as_array_mut() {
            for item in items {
                inv_diff_canonicalize_fields(
                    item,
                    &["createdAt", "expiresAt", "redeemedAt", "revokedAt"],
                );
            }
        }
        assert_eq!(gc, rc, "deterministic list instants and fields must match");
        let items = g["invitations"].as_array().unwrap();
        assert_eq!(items.len(), 200);
        assert_eq!(items[0]["invitationId"], "inv_bulk_204");
        assert_eq!(items[199]["invitationId"], "inv_bulk_005");
    }

    // Move projection rows to the very top via newer created_at so they appear in top-200.
    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        sqlx::query(
            "UPDATE invitations SET created_at = TIMESTAMPTZ '2027-05-01T00:00:00Z' WHERE id = 'inv_fixed_used';
             ",
        )
        .execute(database.pool())
        .await
        .unwrap();
        sqlx::query("UPDATE invitations SET created_at = TIMESTAMPTZ '2027-05-01T00:01:00Z' WHERE id = 'inv_fixed_gone_user'")
            .execute(database.pool())
            .await
            .unwrap();
        database.close().await;
    }
    let (gs, mut g_top, rs, mut r_top) = inv_diff_pair(
        &http,
        &go.url,
        &rust.url,
        "GET",
        "/v1/admin/invitations",
        Some(bootstrap),
        Some(bootstrap),
        None,
    )
    .await;
    assert_eq!(gs, 200);
    assert_eq!(rs, 200);
    for item in g_top["invitations"].as_array_mut().unwrap() {
        inv_diff_canonicalize_fields(item, &["createdAt", "expiresAt", "redeemedAt", "revokedAt"]);
    }
    for item in r_top["invitations"].as_array_mut().unwrap() {
        inv_diff_canonicalize_fields(item, &["createdAt", "expiresAt", "redeemedAt", "revokedAt"]);
    }
    assert_eq!(g_top, r_top);
    assert_eq!(
        g_top["invitations"][0]["invitationId"],
        "inv_fixed_gone_user"
    );
    assert_eq!(g_top["invitations"][0]["status"], "redeemed");
    assert!(g_top["invitations"][0].get("redeemedBy").is_none());
    assert_eq!(g_top["invitations"][1]["invitationId"], "inv_fixed_used");
    assert_eq!(g_top["invitations"][1]["status"], "redeemed");
    assert_eq!(
        g_top["invitations"][1]["redeemedBy"],
        json!({
            "id": "usr-inv-member",
            "email": "inv-member@example.test",
            "displayName": "Inv Member"
        })
    );

    // Verify admin create/revoke audits exist on both sides with no plaintext codes.
    for (test, codes) in [(&go_db, &go_invites), (&rust_db, &rust_invites)] {
        let database = test.connect().await;
        let audit_rows = sqlx::query(
            "SELECT actor, action, result, error_code, details FROM audit_entries
             WHERE action IN ('admin.invitation.create', 'admin.invitation.revoke')",
        )
        .fetch_all(database.pool())
        .await
        .expect("invitation audits");
        assert!(audit_rows.len() >= codes.len());
        for row in &audit_rows {
            use sqlx::Row;
            assert_eq!(row.get::<String, _>(2), "success");
            assert!(row.get::<Option<String>, _>(3).is_none());
            let details: Vec<u8> = row.get(4);
            let raw = String::from_utf8(details).unwrap();
            assert!(!raw.contains("DSHC-"));
            let value: Value = serde_json::from_str(&raw).unwrap();
            assert!(value["invitationId"].is_string());
        }
        database.close().await;
    }

    // 6. Cross-binary interoperability: Rust creates -> Go validates/revokes on same DB and vice versa.
    let (status, rust_for_go) = inv_diff_one(
        &http,
        &rust.url,
        "POST",
        "/v1/admin/invitations",
        Some(bootstrap),
        Some(b"{\"internalNote\":\"rust-created-for-go\"}".to_vec()),
    )
    .await;
    assert_eq!(status, 201);
    let rust_for_go_id = rust_for_go["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();
    let rust_for_go_code = rust_for_go["code"].as_str().unwrap().to_owned();

    let (status, go_for_rust) = inv_diff_one(
        &http,
        &go.url,
        "POST",
        "/v1/admin/invitations",
        Some(&go_owner_token),
        Some(b"{\"expiresInHours\":48,\"internalNote\":\"go-created-for-rust\"}".to_vec()),
    )
    .await;
    assert_eq!(status, 201);
    let go_for_rust_id = go_for_rust["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();
    let go_for_rust_code = go_for_rust["code"].as_str().unwrap().to_owned();

    rust.stop();
    go.stop();

    let mut go_on_rust = ServerProcess::start(&rust_db, &go_binary, false).await;
    let mut rust_on_go = ServerProcess::start(&go_db, &rust_binary, true).await;

    let (status, body) = inv_diff_one(
        &http,
        &go_on_rust.url,
        "POST",
        "/v1/invitations/validate",
        None,
        Some(json!({"code": rust_for_go_code}).to_string().into_bytes()),
    )
    .await;
    assert_eq!(status, 200, "Go must accept Rust-created code: {body}");
    assert_eq!(body["invitationId"], rust_for_go_id);

    let (status, body) = inv_diff_one(
        &http,
        &rust_on_go.url,
        "POST",
        "/v1/invitations/validate",
        None,
        Some(json!({"code": go_for_rust_code}).to_string().into_bytes()),
    )
    .await;
    assert_eq!(status, 200, "Rust must accept Go-created code: {body}");
    assert_eq!(body["invitationId"], go_for_rust_id);

    // Rust revokes Go-created invitation using Go-issued owner session token on Go's DB.
    let (status, revoked_by_rust) = inv_diff_one(
        &http,
        &rust_on_go.url,
        "POST",
        &format!("/v1/admin/invitations/{go_for_rust_id}/revoke"),
        Some(&go_owner_token),
        Some(Vec::new()),
    )
    .await;
    assert_eq!(status, 200, "{revoked_by_rust}");
    assert_eq!(revoked_by_rust["revokedBy"], "usr-inv-owner");
    assert_eq!(revoked_by_rust["internalNote"], "go-created-for-rust");
    let (status, _) = inv_diff_one(
        &http,
        &rust_on_go.url,
        "POST",
        "/v1/invitations/validate",
        None,
        Some(json!({"code": go_for_rust_code}).to_string().into_bytes()),
    )
    .await;
    assert_eq!(status, 409);

    // Go revokes Rust-created invitation via bootstrap on Rust's DB.
    let (status, revoked_by_go) = inv_diff_one(
        &http,
        &go_on_rust.url,
        "POST",
        &format!("/v1/admin/invitations/{rust_for_go_id}/revoke"),
        Some(bootstrap),
        Some(Vec::new()),
    )
    .await;
    assert_eq!(status, 200, "{revoked_by_go}");
    assert_eq!(revoked_by_go["revokedBy"], "bootstrap");
    assert_eq!(revoked_by_go["internalNote"], "rust-created-for-go");
    let (status, _) = inv_diff_one(
        &http,
        &go_on_rust.url,
        "POST",
        "/v1/invitations/validate",
        None,
        Some(json!({"code": rust_for_go_code}).to_string().into_bytes()),
    )
    .await;
    assert_eq!(status, 409);

    // Stop both before starting fresh rate-limit processes to avoid port/DB surprises.
    go_on_rust.stop();
    rust_on_go.stop();

    // 7. Rate-limit differential on fresh processes (fresh in-memory limiters, source IP 127.0.0.1).
    let mut go_rl = ServerProcess::start(&go_db, &go_binary, false).await;
    let mut rust_rl = ServerProcess::start(&rust_db, &rust_binary, true).await;
    let (status, go_fresh) = inv_diff_one(
        &http,
        &go_rl.url,
        "POST",
        "/v1/admin/invitations",
        Some(bootstrap),
        Some(b"{}".to_vec()),
    )
    .await;
    assert_eq!(status, 201);
    let (status, rust_fresh) = inv_diff_one(
        &http,
        &rust_rl.url,
        "POST",
        "/v1/admin/invitations",
        Some(bootstrap),
        Some(b"{}".to_vec()),
    )
    .await;
    assert_eq!(status, 201);
    let go_fresh_code = go_fresh["code"].as_str().unwrap().to_owned();
    let rust_fresh_code = rust_fresh["code"].as_str().unwrap().to_owned();
    let go_fresh_id = go_fresh["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();
    let rust_fresh_id = rust_fresh["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Malformed format codes never count as failures.
    for _ in 0..6 {
        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go_rl.url,
            &rust_rl.url,
            "POST",
            "/v1/invitations/validate",
            None,
            None,
            Some(b"{\"code\":\"bad-code\"}".to_vec()),
        )
        .await;
        assert_eq!((gs, &g), (rs, &r));
        assert_eq!(gs, 400);
        assert_eq!(g["error"]["code"], "invalid_request");
    }

    // 4 failures then success resets budget.
    for _ in 0..4 {
        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go_rl.url,
            &rust_rl.url,
            "POST",
            "/v1/invitations/validate",
            None,
            None,
            Some(json!({"code": unknown}).to_string().into_bytes()),
        )
        .await;
        assert_eq!((gs, &g), (rs, &r));
        assert_eq!(gs, 400);
        assert_eq!(g["error"]["code"], "invitation_invalid");
    }
    let (gs, g) = inv_diff_one(
        &http,
        &go_rl.url,
        "POST",
        "/v1/invitations/validate",
        None,
        Some(json!({"code": go_fresh_code}).to_string().into_bytes()),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust_rl.url,
        "POST",
        "/v1/invitations/validate",
        None,
        Some(json!({"code": rust_fresh_code}).to_string().into_bytes()),
    )
    .await;
    assert_eq!(gs, 200, "{g}");
    assert_eq!(rs, 200, "{r}");
    assert_eq!(g["invitationId"], go_fresh_id);
    assert_eq!(r["invitationId"], rust_fresh_id);

    // 5 fresh failures: 1..5 return invitation_invalid; 6th (even valid code) returns 429 rate_limited.
    for attempt in 1..=5 {
        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go_rl.url,
            &rust_rl.url,
            "POST",
            "/v1/invitations/validate",
            None,
            None,
            Some(json!({"code": unknown}).to_string().into_bytes()),
        )
        .await;
        assert_eq!((gs, &g), (rs, &r), "attempt {attempt}");
        assert_eq!(gs, 400, "attempt {attempt}");
        assert_eq!(g["error"]["code"], "invitation_invalid");
    }
    let (go_blocked_status, go_blocked) = inv_diff_one(
        &http,
        &go_rl.url,
        "POST",
        "/v1/invitations/validate",
        None,
        Some(json!({"code": go_fresh_code}).to_string().into_bytes()),
    )
    .await;
    let (rust_blocked_status, rust_blocked) = inv_diff_one(
        &http,
        &rust_rl.url,
        "POST",
        "/v1/invitations/validate",
        None,
        Some(json!({"code": rust_fresh_code}).to_string().into_bytes()),
    )
    .await;
    assert_eq!(go_blocked_status, 429, "{go_blocked}");
    assert_eq!(rust_blocked_status, 429, "{rust_blocked}");
    assert_eq!(go_blocked, rust_blocked);
    assert_eq!(go_blocked["error"]["code"], "rate_limited");
    assert_eq!(
        go_blocked["error"]["message"],
        "too many invitation attempts; try again later"
    );
    assert_eq!(go_blocked["error"]["retryable"], false);

    // Malformed while blocked still returns format error, not 429.
    let (gs, g, rs, r) = inv_diff_pair(
        &http,
        &go_rl.url,
        &rust_rl.url,
        "POST",
        "/v1/invitations/validate",
        None,
        None,
        Some(b"{\"code\":\"bad\"}".to_vec()),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 400);
    assert_eq!(g["error"]["code"], "invalid_request");

    go_rl.stop();
    rust_rl.stop();
    go_db.cleanup().await;
    rust_db.cleanup().await;
}

fn inv_diff_token_hash(value: &str) -> String {
    hex::encode(sha2::Sha256::digest(value.as_bytes()))
}

fn inv_diff_assert_recent_timestamp(raw: &str) {
    let parsed = OffsetDateTime::parse(raw, &Rfc3339).expect("RFC3339 timestamp");
    let delta = (OffsetDateTime::now_utc() - parsed).abs();
    assert!(
        delta < time::Duration::seconds(60),
        "revokedAt not recent: {raw}"
    );
}

fn inv_diff_canonicalize_fields(value: &mut Value, keys: &[&str]) {
    for key in keys {
        if value.get(key).is_some() {
            let raw = value[*key].as_str().expect("timestamp string");
            let parsed = OffsetDateTime::parse(raw, &Rfc3339).expect("RFC3339 timestamp");
            value[*key] = Value::String(
                parsed
                    .to_offset(time::UtcOffset::UTC)
                    .format(&Rfc3339)
                    .expect("format UTC timestamp"),
            );
        }
    }
}

async fn inv_diff_login(http: &reqwest::Client, base: &str, email: &str) -> String {
    let response = http
        .post(format!("{base}/v1/admin/auth/login"))
        .json(&json!({"email": email, "password": "inv-password-123"}))
        .send()
        .await
        .expect("admin login");
    assert_eq!(response.status(), 200, "login failed for {email}");
    response.json::<Value>().await.expect("login JSON")["token"]
        .as_str()
        .expect("session token")
        .to_owned()
}

async fn inv_diff_one(
    http: &reqwest::Client,
    base: &str,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Vec<u8>>,
) -> (u16, Value) {
    let mut request = http.request(
        reqwest::Method::from_bytes(method.as_bytes()).expect("valid HTTP method"),
        format!("{base}{path}"),
    );
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    if let Some(body) = body {
        request = request
            .header("Content-Type", "application/json")
            .body(body);
    }
    let response = request.send().await.expect("invitation HTTP response");
    let status = response.status().as_u16();
    let bytes = response.bytes().await.expect("invitation response bytes");
    let value: Value = serde_json::from_slice(&bytes).unwrap_or_else(|error| {
        panic!("expected JSON body (status {status}, {path}, err {error}): {bytes:?}")
    });
    (status, value)
}

#[allow(clippy::too_many_arguments)]
async fn inv_diff_pair(
    http: &reqwest::Client,
    go_base: &str,
    rust_base: &str,
    method: &str,
    path: &str,
    go_token: Option<&str>,
    rust_token: Option<&str>,
    body: Option<Vec<u8>>,
) -> (u16, Value, u16, Value) {
    let (gs, g) = inv_diff_one(http, go_base, method, path, go_token, body.clone()).await;
    let (rs, r) = inv_diff_one(http, rust_base, method, path, rust_token, body).await;
    (gs, g, rs, r)
}

fn inv_diff_check_create(
    body: &mut Value,
    expected_hours: i64,
    expected_created_by: &str,
) -> (String, String) {
    assert_eq!(
        body.as_object().unwrap().len(),
        2,
        "create envelope keys: {body}"
    );
    let code = body["code"].as_str().expect("code string").to_owned();
    let invitation = body["invitation"].as_object().expect("invitation object");
    assert!(invitation.get("codeHash").is_none());
    assert!(invitation.get("code").is_none());
    assert!(!body["invitation"].to_string().contains(&code));

    assert!(code.starts_with("DSHC-"), "code prefix: {code}");
    assert_eq!(code.len(), 34, "code length: {code}");
    let parts: Vec<&str> = code.split('-').collect();
    assert_eq!(parts.len(), 7);
    for part in &parts[1..] {
        assert_eq!(part.len(), 4);
        assert!(
            part.bytes()
                .all(|b| b.is_ascii_uppercase() || (b'2'..=b'7').contains(&b)),
            "code charset: {code}"
        );
    }

    let id = invitation["invitationId"]
        .as_str()
        .expect("invitationId")
        .to_owned();
    assert!(id.starts_with("inv_"), "invitation id: {id}");
    assert_eq!(invitation["codeSuffix"], code[code.len() - 4..]);
    assert_eq!(invitation["status"], "active");
    assert_eq!(invitation["createdBy"], expected_created_by);

    let created_at = OffsetDateTime::parse(
        invitation["createdAt"].as_str().expect("createdAt"),
        &Rfc3339,
    )
    .expect("parse createdAt");
    let expires_at = OffsetDateTime::parse(
        invitation["expiresAt"].as_str().expect("expiresAt"),
        &Rfc3339,
    )
    .expect("parse expiresAt");
    assert_eq!(
        expires_at - created_at,
        time::Duration::hours(expected_hours),
        "unexpected TTL"
    );

    body["invitation"]["invitationId"] = json!("<invitationId>");
    body["invitation"]["codeSuffix"] = json!("<codeSuffix>");
    body["invitation"]["createdAt"] = json!("<createdAt>");
    body["invitation"]["expiresAt"] = json!("<expiresAt>");
    body["code"] = json!("<code>");
    (id, code)
}

fn inv_diff_normalize_list(mut body: Value) -> Value {
    for item in body["invitations"]
        .as_array_mut()
        .expect("invitations array")
    {
        let suffix = item["codeSuffix"].as_str().expect("codeSuffix string");
        assert_eq!(suffix.len(), 4);
        item["codeSuffix"] = json!("<codeSuffix>");
        item["invitationId"] = json!("<invitationId>");
        item["createdAt"] = json!("<createdAt>");
        item["expiresAt"] = json!("<expiresAt>");
        for key in ["redeemedAt", "revokedAt"] {
            if item.get(key).is_some() {
                assert!(item[key].is_string());
                item[key] = json!("<timestamp>");
            }
        }
    }
    body
}

async fn inv_diff_validate_success_pair(
    http: &reqwest::Client,
    go_base: &str,
    rust_base: &str,
    go_code: &str,
    rust_code: &str,
) {
    let (gs, mut g) = inv_diff_one(
        http,
        go_base,
        "POST",
        "/v1/invitations/validate",
        None,
        Some(json!({"code": go_code}).to_string().into_bytes()),
    )
    .await;
    let (rs, mut r) = inv_diff_one(
        http,
        rust_base,
        "POST",
        "/v1/invitations/validate",
        None,
        Some(json!({"code": rust_code}).to_string().into_bytes()),
    )
    .await;
    assert_eq!(gs, 200, "reset validate Go failed: {g}");
    assert_eq!(rs, 200, "reset validate Rust failed: {r}");
    assert_eq!(g.as_object().unwrap().len(), 2);
    g["invitationId"] = json!("<invitationId>");
    g["expiresAt"] = json!("<expiresAt>");
    r["invitationId"] = json!("<invitationId>");
    r["expiresAt"] = json!("<expiresAt>");
    assert_eq!(g, r);
}

#[path = "support/fake_smtp.rs"]
mod email_fake_smtp;

fn email_diff_hmac_hex(secret: &str, message: &[u8]) -> String {
    use hmac::{Hmac, Mac};
    let mut mac = <Hmac<sha2::Sha256> as Mac>::new_from_slice(secret.as_bytes()).expect("hmac key");
    mac.update(message);
    hex::encode(mac.finalize().into_bytes())
}

fn email_diff_verification_id(secret: &str, invitation_id: &str, email: &str) -> String {
    format!(
        "ivf_{}",
        email_diff_hmac_hex(
            secret,
            format!("invitation-verification-id-v1\x00{invitation_id}\x00{email}").as_bytes(),
        )
    )
}

fn email_diff_code_hash(secret: &str, verification_id: &str, code: &str) -> String {
    email_diff_hmac_hex(
        secret,
        format!("invitation-email-v1\x00{verification_id}\x00{code}").as_bytes(),
    )
}

#[tokio::test]
async fn go_rust_invitation_email_differential() {
    use email_fake_smtp::{
        FakeSmtpBehavior, FakeSmtpServer, decode_message_body, extract_six_digit_code,
    };

    let Some(base) = configured_postgres() else {
        return;
    };
    let go_binary = env::var("DSH_CONNECT_GO_SERVER_BINARY").ok();
    let rust_binary = env::var("DSH_CONNECT_RUST_SERVER_BINARY").ok();
    let (Some(go_binary), Some(rust_binary)) = (go_binary, rust_binary) else {
        if env::var("DSH_CONNECT_REQUIRE_DIFFERENTIAL").as_deref() == Ok("1") {
            panic!("Go/Rust email differential requires both Server binaries");
        }
        eprintln!("Go/Rust invitation email differential skipped; set both Server binary paths");
        return;
    };

    let go_db = prepare_database(&base).await;
    let rust_db = prepare_database(&base).await;
    let secret = "differential-only";
    let bootstrap = "differential-only";

    // Lifecycle rows for failure precedence checks.
    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        sqlx::query(
            "INSERT INTO invitations (id, code_hash, code_suffix, created_by, created_at, expires_at)
             VALUES
             ('inv_em_revoked', $1, 'ABCD', 'usr-diff', now() - interval '1 hour', now() + interval '5 hour'),
             ('inv_em_expired', $2, 'ABCD', 'usr-diff', now() - interval '3 hour', now() - interval '1 hour'),
             ('inv_em_used', $3, 'ABCD', 'usr-diff', now() - interval '3 hour', now() + interval '5 hour')",
        )
        .bind(inv_diff_token_hash("em-rev"))
        .bind(inv_diff_token_hash("em-exp"))
        .bind(inv_diff_token_hash("em-used"))
        .execute(database.pool())
        .await
        .expect("seed lifecycle rows");
        sqlx::query("UPDATE invitations SET revoked_at = now(), revoked_by = 'usr-diff' WHERE id = 'inv_em_revoked'")
            .execute(database.pool())
            .await
            .unwrap();
        sqlx::query("UPDATE invitations SET redeemed_at = now(), redeemed_by_user_id = 'usr-diff' WHERE id = 'inv_em_used'")
            .execute(database.pool())
            .await
            .unwrap();
        database.close().await;
    }

    // Phase 1: disabled mode, non-rate-limiter status & strict JSON parity (consume budget on 127.0.0.1 <= 4).
    let mut go = ServerProcess::start(&go_db, &go_binary, false).await;
    let mut rust = ServerProcess::start(&rust_db, &rust_binary, true).await;
    let http = reqwest::Client::new();

    let (_, g_inv) = inv_diff_one(
        &http,
        &go.url,
        "POST",
        "/v1/admin/invitations",
        Some(bootstrap),
        Some(b"{}".to_vec()),
    )
    .await;
    let (_, r_inv) = inv_diff_one(
        &http,
        &rust.url,
        "POST",
        "/v1/admin/invitations",
        Some(bootstrap),
        Some(b"{}".to_vec()),
    )
    .await;
    let go_inv_id = g_inv["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();
    let rust_inv_id = r_inv["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();

    let email_create_path = "/v1/invitations/email-verifications";

    let invalid_email_bodies: Vec<Vec<u8>> = vec![
        b"".to_vec(),
        b"   ".to_vec(),
        b"null".to_vec(),
        b"{}".to_vec(),
        b"[]".to_vec(),
        b"{\"invitationId\":123,\"email\":\"a@b.co\"}".to_vec(),
        b"{\"invitationId\":\"x\",\"email\":123}".to_vec(),
        b"{\"invitationId\":\"x\",\"email\":null}".to_vec(),
        b"{\"invitationId\":\"x\",\"email\":\"a@b.co\",\"extra\":1}".to_vec(),
        b"{\"invitationId\":\"\",\"email\":\"a@b.co\"}".to_vec(),
        b"{\"invitationId\":\"bad\\u0000id\",\"email\":\"a@b.co\"}".to_vec(),
        b"{\"invitationId\":\"x\",\"email\":\"a@b\"}".to_vec(),
        b"{\"invitationId\":\"x\",\"email\":\"a@.b.co\"}".to_vec(),
        b"{\"invitationId\":\"x\",\"email\":\"a@b.co.\"}".to_vec(),
        b"{\"invitationId\":\"x\",\"email\":\"a b@c.co\"}".to_vec(),
        b"{\"invitationId\":\"x\",\"email\":\"@b.co\"}".to_vec(),
        b"{\"invitationId\":\"x\",\"email\":\"a@\"}".to_vec(),
        b"{\"invitationId\":\"x\",\"email\":\"a@b.co\"} {}".to_vec(),
        b"{\"invitationId\":\"x\",\"email\":\"a@b.co\"} junk".to_vec(),
    ];

    for body in invalid_email_bodies {
        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go.url,
            &rust.url,
            "POST",
            email_create_path,
            None,
            None,
            Some(body.clone()),
        )
        .await;
        assert_eq!(
            (gs, &g),
            (rs, &r),
            "disabled invalid email mismatch: {}",
            String::from_utf8_lossy(&body)
        );
        assert_eq!(gs, 400, "body={body:?}");
    }

    let oversized_go = format!(
        "{{\"invitationId\":\"{go_inv_id}\",\"email\":\"{}@b.co\"}}",
        "a".repeat(70_000)
    )
    .into_bytes();
    let oversized_rust = format!(
        "{{\"invitationId\":\"{rust_inv_id}\",\"email\":\"{}@b.co\"}}",
        "a".repeat(70_000)
    )
    .into_bytes();
    let (gs, g) = inv_diff_one(
        &http,
        &go.url,
        "POST",
        email_create_path,
        None,
        Some(oversized_go),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust.url,
        "POST",
        email_create_path,
        None,
        Some(oversized_rust),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 413);

    // One valid active request -> exact disabled 503 JSON parity (consume #1 on 127.0.0.1).
    let (gs, g) = inv_diff_one(
        &http,
        &go.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": go_inv_id, "email": "A@Example.test"})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": rust_inv_id, "email": "A@Example.test"})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 503);
    assert_eq!(
        g,
        json!({"v":1,"error":{"code":"invitation_email_unavailable","message":"invitation email delivery is not configured","retryable":true}})
    );
    let lifecycle_cases = [
        (
            "inv_missing_email_xyz",
            "e-miss@example.test",
            400,
            "invitation_invalid",
            "invitation code is invalid",
        ),
        (
            "inv_em_revoked",
            "e-rev@example.test",
            409,
            "invitation_revoked",
            "invitation has been revoked",
        ),
        (
            "inv_em_expired",
            "e-exp@example.test",
            409,
            "invitation_expired",
            "invitation has expired",
        ),
        (
            "inv_em_used",
            "e-used@example.test",
            409,
            "invitation_used",
            "invitation has already been used",
        ),
    ];
    // We already did consume #1 above; these 4 would reach consume #5 on 127.0.0.1 and 5th sets block.
    // Run each on its own fresh server pair? Instead run here: #2, #3, #4, #5 all still allowed (5th passes allow then blocks)!
    for (inv_id, email, expected_status, expected_code, expected_message) in lifecycle_cases {
        let body = json!({"invitationId": inv_id, "email": email})
            .to_string()
            .into_bytes();
        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go.url,
            &rust.url,
            "POST",
            email_create_path,
            None,
            None,
            Some(body.clone()),
        )
        .await;
        assert_eq!((gs, &g), (rs, &r));
        assert_eq!(gs, expected_status, "{body:?} -> {g}");
        assert_eq!(g["error"]["code"], expected_code);
        assert_eq!(g["error"]["message"], expected_message);
        assert_eq!(g["error"]["retryable"], false);
    }

    // 6th consume from 127.0.0.1 now blocked with rate_limited "too many verification emails...".
    let (gs, g, rs, r) = inv_diff_pair(
        &http,
        &go.url,
        &rust.url,
        "POST",
        email_create_path,
        None,
        None,
        Some(
            json!({"invitationId": go_inv_id, "email": "one-more@example.test"})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 429);
    assert_eq!(
        g,
        json!({"v":1,"error":{"code":"rate_limited","message":"too many verification emails; try again later","retryable":false}})
    );

    // Confirm routes work in disabled mode on strict errors too (separate confirm: limiter prefix).
    let bad_confirm_bodies: Vec<(String, Vec<u8>)> = vec![
        (
            format!(
                "/v1/invitations/email-verifications/{}/confirm",
                "x".repeat(129)
            ),
            b"{".to_vec(),
        ),
        (
            format!(
                "/v1/invitations/email-verifications/{}/confirm",
                "x".repeat(129)
            ),
            b"{\"code\":\"123456\"}".to_vec(),
        ),
        (
            "/v1/invitations/email-verifications/ivf_any/confirm".to_owned(),
            b"{\"code\":\"12345\"}".to_vec(),
        ),
        (
            "/v1/invitations/email-verifications/ivf_any/confirm".to_owned(),
            b"{}".to_vec(),
        ),
        (
            "/v1/invitations/email-verifications/ivf_any/confirm".to_owned(),
            b"null".to_vec(),
        ),
        (
            "/v1/invitations/email-verifications/ivf_any/confirm".to_owned(),
            b"{\"code\":123456}".to_vec(),
        ),
        (
            "/v1/invitations/email-verifications/ivf_any/confirm".to_owned(),
            b"{\"code\":\"123456\",\"extra\":1}".to_vec(),
        ),
        (
            "/v1/invitations/email-verifications/ivf_unknown_valid/confirm".to_owned(),
            b"{\"code\":\"123456\"}".to_vec(),
        ),
        (
            "/v1/invitations/email-verifications/bad%00id/confirm".to_owned(),
            b"{\"code\":\"123456\"}".to_vec(),
        ),
    ];
    for (path, body) in bad_confirm_bodies {
        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go.url,
            &rust.url,
            "POST",
            &path,
            None,
            None,
            Some(body),
        )
        .await;
        assert_eq!((gs, &g), (rs, &r), "confirm bad mismatch {path}");
        assert_eq!(gs, 400);
    }

    // Both binaries now implement activate; malformed empty object is strictly rejected with identical 400.
    let (gs, g, rs, r) = inv_diff_pair(
        &http,
        &go.url,
        &rust.url,
        "POST",
        "/v1/invitations/activate",
        None,
        None,
        Some(b"{}".to_vec()),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 400);
    assert_eq!(g["error"]["code"], "invalid_request");

    go.stop();
    rust.stop();

    // Phase 2: disabled consume-limit on fresh processes -> fresh limiters (5 allowed 503 then 6th 429).
    let mut go = ServerProcess::start(&go_db, &go_binary, false).await;
    let mut rust = ServerProcess::start(&rust_db, &rust_binary, true).await;
    for i in 1..=5 {
        let body = json!({"invitationId": go_inv_id, "email": format!("fresh-{i}@example.test")})
            .to_string()
            .into_bytes();
        let rbody =
            json!({"invitationId": rust_inv_id, "email": format!("fresh-{i}@example.test")})
                .to_string()
                .into_bytes();
        let (gs, g) =
            inv_diff_one(&http, &go.url, "POST", email_create_path, None, Some(body)).await;
        let (rs, r) = inv_diff_one(
            &http,
            &rust.url,
            "POST",
            email_create_path,
            None,
            Some(rbody),
        )
        .await;
        assert_eq!(gs, 503);
        assert_eq!(rs, 503);
        assert_eq!(g, r);
    }
    let (gs, g) = inv_diff_one(
        &http,
        &go.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": go_inv_id, "email": "fresh-6@example.test"})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": rust_inv_id, "email": "fresh-6@example.test"})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 429);
    go.stop();
    rust.stop();

    // Phase 3: SMTP connection-refused failure -> 503 invitation_email_failed with DB committed + cooldown + error audit.
    let closed_listener = StdTcpListener::bind("127.0.0.1:0").expect("reserve closed smtp port");
    let closed_port = closed_listener.local_addr().expect("addr").port();
    drop(closed_listener);

    let go_smtp_env = vec![
        (
            "DSH_CONNECT_INVITATION_EMAIL_MODE".to_owned(),
            "smtp".to_owned(),
        ),
        (
            "DSH_CONNECT_INVITATION_SMTP_ADDR".to_owned(),
            format!("127.0.0.1:{closed_port}"),
        ),
        (
            "DSH_CONNECT_INVITATION_SMTP_FROM".to_owned(),
            "invitations@example.test".to_owned(),
        ),
        (
            "DSH_CONNECT_INVITATION_SMTP_TLS".to_owned(),
            "off".to_owned(),
        ),
        (
            "DSH_CONNECT_INVITATION_SMTP_TIMEOUT".to_owned(),
            "3s".to_owned(),
        ),
    ];
    let rust_smtp_toml = format!(
        "invitation_email_mode = \"smtp\"\ninvitation_smtp_address = \"127.0.0.1:{closed_port}\"\ninvitation_smtp_from = \"invitations@example.test\"\ninvitation_smtp_tls = \"off\"\ninvitation_smtp_timeout_ms = 3000\n"
    );

    let mut go = ServerProcess::start_configured(&go_db, &go_binary, false, "", &go_smtp_env).await;
    let mut rust =
        ServerProcess::start_configured(&rust_db, &rust_binary, true, &rust_smtp_toml, &[]).await;

    let (_, gi) = inv_diff_one(
        &http,
        &go.url,
        "POST",
        "/v1/admin/invitations",
        Some(bootstrap),
        Some(b"{}".to_vec()),
    )
    .await;
    let (_, ri) = inv_diff_one(
        &http,
        &rust.url,
        "POST",
        "/v1/admin/invitations",
        Some(bootstrap),
        Some(b"{}".to_vec()),
    )
    .await;
    let go_fail_inv = gi["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();
    let rust_fail_inv = ri["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();

    let (gs, g) = inv_diff_one(
        &http,
        &go.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": go_fail_inv, "email": " SMTPFail@Example.test "})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": rust_fail_inv, "email": " SMTPFail@Example.test "})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 503);
    assert_eq!(
        g,
        json!({"v":1,"error":{"code":"invitation_email_failed","message":"could not deliver verification email; try again","retryable":true}})
    );

    for (test, inv_id) in [(&go_db, &go_fail_inv), (&rust_db, &rust_fail_inv)] {
        let database = test.connect().await;
        let row = sqlx::query("SELECT email, length(code_hash), failed_attempts, activation_token_hash FROM invitation_verifications WHERE invitation_id = $1 AND email = 'smtpfail@example.test'")
            .bind(inv_id)
            .fetch_one(database.pool())
            .await
            .expect("DB row committed after SMTP failure");
        use sqlx::Row;
        assert_eq!(row.get::<String, _>(0), "smtpfail@example.test");
        assert_eq!(row.get::<i32, _>(1), 64);
        assert_eq!(row.get::<i64, _>(2), 0);
        assert!(row.get::<Option<String>, _>(3).is_none());
        let audit_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM audit_entries WHERE action = 'invitation.email.send' AND result = 'error' AND error_code = 'invitation_email_failed'")
            .fetch_one(database.pool())
            .await
            .unwrap();
        assert_eq!(
            audit_count, 1,
            "error audit persisted with invitation_email_failed"
        );
        database.close().await;
    }

    let (gs, g) = inv_diff_one(
        &http,
        &go.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": go_fail_inv, "email": "smtpfail@example.test"})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": rust_fail_inv, "email": "smtpfail@example.test"})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 429);
    assert_eq!(
        g["error"]["message"],
        "too many verification attempts; try again later"
    );
    go.stop();
    rust.stop();

    // Phase 4: Full SMTP happy path with two fake SMTP servers (off TLS on loopback).
    let fake_go = FakeSmtpServer::start(FakeSmtpBehavior::plain()).await;
    let fake_rust = FakeSmtpServer::start(FakeSmtpBehavior::plain()).await;

    let go_smtp_env = vec![
        (
            "DSH_CONNECT_INVITATION_EMAIL_MODE".to_owned(),
            "smtp".to_owned(),
        ),
        (
            "DSH_CONNECT_INVITATION_SMTP_ADDR".to_owned(),
            fake_go.address.clone(),
        ),
        (
            "DSH_CONNECT_INVITATION_SMTP_FROM".to_owned(),
            "invitations@example.test".to_owned(),
        ),
        (
            "DSH_CONNECT_INVITATION_SMTP_TLS".to_owned(),
            "off".to_owned(),
        ),
        (
            "DSH_CONNECT_INVITATION_SMTP_TIMEOUT".to_owned(),
            "5s".to_owned(),
        ),
        (
            "DSH_CONNECT_INVITATION_CODE_TTL".to_owned(),
            "20m".to_owned(),
        ),
        (
            "DSH_CONNECT_INVITATION_ACTIVATION_TTL".to_owned(),
            "30m".to_owned(),
        ),
    ];
    let rust_smtp_toml = format!(
        "invitation_email_mode = \"smtp\"\ninvitation_smtp_address = {}\ninvitation_smtp_from = \"invitations@example.test\"\ninvitation_smtp_tls = \"off\"\ninvitation_smtp_timeout_ms = 5000\ninvitation_code_ttl_seconds = 1200\ninvitation_activation_ttl_seconds = 1800\n",
        serde_json::to_string(&fake_rust.address).unwrap()
    );

    let mut go_smtp =
        ServerProcess::start_configured(&go_db, &go_binary, false, "", &go_smtp_env).await;
    let mut rust_smtp =
        ServerProcess::start_configured(&rust_db, &rust_binary, true, &rust_smtp_toml, &[]).await;

    let (_, gi) = inv_diff_one(
        &http,
        &go_smtp.url,
        "POST",
        "/v1/admin/invitations",
        Some(bootstrap),
        Some(b"{}".to_vec()),
    )
    .await;
    let (_, ri) = inv_diff_one(
        &http,
        &rust_smtp.url,
        "POST",
        "/v1/admin/invitations",
        Some(bootstrap),
        Some(b"{}".to_vec()),
    )
    .await;
    let go_id = gi["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();
    let rust_id = ri["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Send 1: consume #1 on 127.0.0.1 (fresh processes).
    let (gs, g) = inv_diff_one(
        &http,
        &go_smtp.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": go_id, "email": "  Guest@Example.test "})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust_smtp.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": rust_id, "email": "  Guest@Example.test "})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    assert_eq!(gs, 201, "Go send 1 failed: {g}");
    assert_eq!(rs, 201, "Rust send 1 failed: {r}");
    assert_eq!(g.as_object().unwrap().len(), 4);

    // Exact HMAC verificationId equality with Go's formula (computed independently in test).
    let go_vid = g["verificationId"].as_str().unwrap().to_owned();
    let rust_vid = r["verificationId"].as_str().unwrap().to_owned();
    assert_eq!(
        go_vid,
        email_diff_verification_id(secret, &go_id, "guest@example.test")
    );
    assert_eq!(
        rust_vid,
        email_diff_verification_id(secret, &rust_id, "guest@example.test")
    );
    assert_eq!(g["email"], "guest@example.test");
    assert_eq!(r["email"], "guest@example.test");
    assert_eq!(g["resendAfterSeconds"], 60);
    assert_eq!(r["resendAfterSeconds"], 60);

    assert_eq!(fake_go.captured_len(), 1);
    assert_eq!(fake_rust.captured_len(), 1);
    assert!(fake_go.protocol_error_log().is_empty());
    assert!(fake_rust.protocol_error_log().is_empty());

    let go_mail = fake_go.last_email().unwrap();
    let rust_mail = fake_rust.last_email().unwrap();
    assert_eq!(go_mail.from, rust_mail.from);
    assert_eq!(go_mail.recipient, rust_mail.recipient);
    let go_code_1 = extract_six_digit_code(&go_mail.raw);
    let rust_code_1 = extract_six_digit_code(&rust_mail.raw);
    assert_eq!(go_code_1.len(), 6);
    assert_eq!(rust_code_1.len(), 6);

    // Verify decoded body template matches byte-for-byte after normalizing code and formatted date.
    let go_body = decode_message_body(&go_mail.raw);
    let rust_body = decode_message_body(&rust_mail.raw);
    assert!(go_body.contains("UTC"));
    assert!(rust_body.contains("UTC"));
    let go_body_norm = normalize_email_template_body(&go_body, &go_code_1);
    let rust_body_norm = normalize_email_template_body(&rust_body, &rust_code_1);
    assert_eq!(
        go_body_norm, rust_body_norm,
        "decoded Chinese MIME body template differs"
    );

    // DB code_hash matches independent HMAC computation on both sides; TTL = 20m.
    for (test, vid, code) in [
        (&go_db, &go_vid, &go_code_1),
        (&rust_db, &rust_vid, &rust_code_1),
    ] {
        let database = test.connect().await;
        let (code_hash, last_sent, code_exp): (String, time::OffsetDateTime, time::OffsetDateTime) = sqlx::query_as(
            "SELECT code_hash, last_sent_at, code_expires_at FROM invitation_verifications WHERE id = $1",
        )
        .bind(vid)
        .fetch_one(database.pool())
        .await
        .expect("verification row");
        assert_eq!(
            code_hash,
            email_diff_code_hash(secret, vid, code),
            "HMAC code hash mismatch with Go formula"
        );
        assert_eq!(
            code_exp - last_sent,
            time::Duration::minutes(20),
            "custom 20m code TTL persisted"
        );
        database.close().await;
    }

    // Normalize 201 and compare Go/Rust.
    let mut gn = g.clone();
    let mut rn = r.clone();
    gn["verificationId"] = json!("<verificationId>");
    rn["verificationId"] = json!("<verificationId>");
    gn["expiresAt"] = json!("<expiresAt>");
    rn["expiresAt"] = json!("<expiresAt>");
    assert_eq!(gn, rn);

    // Consume #2: immediate resend -> DB cooldown 429 exact JSON match; no extra emails sent.
    let (gs, g) = inv_diff_one(
        &http,
        &go_smtp.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": go_id, "email": "guest@example.test"})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust_smtp.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": rust_id, "email": "guest@example.test"})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 429);
    assert_eq!(
        g["error"]["message"],
        "too many verification attempts; try again later"
    );

    // Consume #3: registered email (usr-diff 'diff@example.test' seeded by prepare_database) -> 409 conflict.
    let (gs, g) = inv_diff_one(
        &http,
        &go_smtp.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": go_id, "email": " DIFF@example.test "})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust_smtp.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": rust_id, "email": " DIFF@example.test "})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 409);
    assert_eq!(g["error"]["code"], "conflict");

    // Consume #4: unknown invitationId -> 400 invitation_invalid.
    let (gs, g) = inv_diff_one(
        &http,
        &go_smtp.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": "inv_unknown_diff_xyz", "email": "nobody@example.test"})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust_smtp.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": "inv_unknown_diff_xyz", "email": "nobody@example.test"})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 400);
    assert_eq!(g["error"]["code"], "invitation_invalid");

    // Consume #5: revoked invitation -> 409 invitation_revoked (5th consume still passes allow, then blocks IP).
    let (gs, g) = inv_diff_one(
        &http,
        &go_smtp.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": "inv_em_revoked", "email": "revcheck@example.test"})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust_smtp.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": "inv_em_revoked", "email": "revcheck@example.test"})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 409);
    assert_eq!(g["error"]["code"], "invitation_revoked");

    // Consume #6: consume limiter blocked -> 429 "too many verification emails...".
    let (gs, g) = inv_diff_one(
        &http,
        &go_smtp.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": go_id, "email": "another@example.test"})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust_smtp.url,
        "POST",
        email_create_path,
        None,
        Some(
            json!({"invitationId": rust_id, "email": "another@example.test"})
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 429);
    assert_eq!(
        g["error"]["message"],
        "too many verification emails; try again later"
    );
    assert_eq!(
        fake_go.captured_len(),
        1,
        "only initial send delivered over fake SMTP"
    );
    assert_eq!(fake_rust.captured_len(), 1);

    // Confirm sequence on confirm:127.0.0.1 limiter (starts at 0 failures).
    let confirm_path_go = format!("/v1/invitations/email-verifications/{go_vid}/confirm");
    let confirm_path_rust = format!("/v1/invitations/email-verifications/{rust_vid}/confirm");

    // Strict format checks do not touch limiter.
    for bad in [
        json!({"code": "12345"}).to_string().into_bytes(),
        b"{}".to_vec(),
        b"null".to_vec(),
        json!({"code": "123456", "role": "owner"})
            .to_string()
            .into_bytes(),
        json!({"code": 123456}).to_string().into_bytes(),
    ] {
        let (gs, g) = inv_diff_one(
            &http,
            &go_smtp.url,
            "POST",
            &confirm_path_go,
            None,
            Some(bad.clone()),
        )
        .await;
        let (rs, r) = inv_diff_one(
            &http,
            &rust_smtp.url,
            "POST",
            &confirm_path_rust,
            None,
            Some(bad),
        )
        .await;
        assert_eq!((gs, &g), (rs, &r));
        assert_eq!(gs, 400);
    }

    // Wrong code -> 400 email_verification_invalid, failed_attempts committed as 1.
    let wrong_go = if go_code_1 == "000000" {
        "111111"
    } else {
        "000000"
    };
    let wrong_rust = if rust_code_1 == "000000" {
        "111111"
    } else {
        "000000"
    };
    let (gs, g) = inv_diff_one(
        &http,
        &go_smtp.url,
        "POST",
        &confirm_path_go,
        None,
        Some(json!({"code": wrong_go}).to_string().into_bytes()),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust_smtp.url,
        "POST",
        &confirm_path_rust,
        None,
        Some(json!({"code": wrong_rust}).to_string().into_bytes()),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 400);
    assert_eq!(g["error"]["code"], "email_verification_invalid");
    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        let attempts: Vec<i64> = sqlx::query_scalar(
            "SELECT failed_attempts FROM invitation_verifications WHERE failed_attempts > 0",
        )
        .fetch_all(database.pool())
        .await
        .unwrap();
        assert_eq!(attempts, vec![1], "wrong attempt committed in DB");
        database.close().await;
    }

    // Correct code -> 200 + activationToken, failed_attempts reset to 0, IP confirm limiter cleared (F -> 0).
    let (gs, g) = inv_diff_one(
        &http,
        &go_smtp.url,
        "POST",
        &confirm_path_go,
        None,
        Some(json!({"code": go_code_1}).to_string().into_bytes()),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust_smtp.url,
        "POST",
        &confirm_path_rust,
        None,
        Some(json!({"code": rust_code_1}).to_string().into_bytes()),
    )
    .await;
    assert_eq!(gs, 200, "Go confirm failed: {g}");
    assert_eq!(rs, 200, "Rust confirm failed: {r}");
    assert_eq!(g.as_object().unwrap().len(), 4);
    let token_go_1 = g["activationToken"].as_str().unwrap().to_owned();
    let token_rust_1 = r["activationToken"].as_str().unwrap().to_owned();
    assert!(token_go_1.starts_with("iva_") && token_go_1.len() == 47);
    assert!(token_rust_1.starts_with("iva_") && token_rust_1.len() == 47);
    assert_eq!(g["invitationId"], go_id);
    assert_eq!(r["invitationId"], rust_id);
    assert_eq!(g["email"], "guest@example.test");

    for (test, vid, token) in [
        (&go_db, &go_vid, &token_go_1),
        (&rust_db, &rust_vid, &token_rust_1),
    ] {
        let database = test.connect().await;
        let (token_hash, verified_at, act_exp): (Option<String>, Option<time::OffsetDateTime>, Option<time::OffsetDateTime>) = sqlx::query_as(
            "SELECT activation_token_hash, verified_at, activation_expires_at FROM invitation_verifications WHERE id = $1",
        )
        .bind(vid)
        .fetch_one(database.pool())
        .await
        .unwrap();
        assert_eq!(
            token_hash.as_deref(),
            Some(inv_diff_token_hash(token).as_str())
        );
        let verified_at = verified_at.expect("verified_at set");
        let act_exp = act_exp.expect("activation_expires_at set");
        let diff = act_exp - verified_at;
        assert!(
            (diff - time::Duration::minutes(30)).abs() < time::Duration::seconds(5),
            "activation TTL ~30m, got {diff:?}"
        );
        database.close().await;
    }

    // Rotation: second confirm with same code returns a new activationToken and replaces hash.
    let (_, g2) = inv_diff_one(
        &http,
        &go_smtp.url,
        "POST",
        &confirm_path_go,
        None,
        Some(json!({"code": go_code_1}).to_string().into_bytes()),
    )
    .await;
    let (_, r2) = inv_diff_one(
        &http,
        &rust_smtp.url,
        "POST",
        &confirm_path_rust,
        None,
        Some(json!({"code": rust_code_1}).to_string().into_bytes()),
    )
    .await;
    assert_ne!(
        g2["activationToken"], token_go_1,
        "Go rotated activationToken"
    );
    assert_ne!(
        r2["activationToken"], token_rust_1,
        "Rust rotated activationToken"
    );
    for (test, vid, old_token, new_body) in [
        (&go_db, &go_vid, &token_go_1, &g2),
        (&rust_db, &rust_vid, &token_rust_1, &r2),
    ] {
        let database = test.connect().await;
        let new_token = new_body["activationToken"].as_str().unwrap();
        let db_hash: String = sqlx::query_scalar(
            "SELECT activation_token_hash FROM invitation_verifications WHERE id = $1",
        )
        .bind(vid)
        .fetch_one(database.pool())
        .await
        .unwrap();
        assert_eq!(db_hash, inv_diff_token_hash(new_token));
        let old_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM invitation_verifications WHERE activation_token_hash = $1",
        )
        .bind(inv_diff_token_hash(old_token))
        .fetch_one(database.pool())
        .await
        .unwrap();
        assert_eq!(old_count, 0);
        database.close().await;
    }

    // Resend after cooldown rotates code and clears activation token hash (tested on real DB via SQL last_sent_at update).
    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        sqlx::query("UPDATE invitation_verifications SET last_sent_at = now() - interval '61 seconds' WHERE id IN ($1, $2)")
            .bind(&go_vid)
            .bind(&rust_vid)
            .execute(database.pool())
            .await
            .unwrap();
        database.close().await;
    }
    // email:127.0.0.1 is blocked by consume limiter so skip HTTP resend here (already tested cooldown in PG tests & above).

    // Seed SQL verification rows referencing REAL invitation IDs with known code "654321".
    let seed_code = "654321";
    let diff_lock_hash = email_diff_code_hash(secret, "ivf_diff_lock", seed_code);
    let diff_ip_hash = email_diff_code_hash(secret, "ivf_diff_ip", seed_code);
    for (test, inv_id) in [(&go_db, &go_id), (&rust_db, &rust_id)] {
        let database = test.connect().await;
        sqlx::query(
            "INSERT INTO invitation_verifications
             (id, invitation_id, email, code_hash, code_expires_at, last_sent_at, failed_attempts, created_at, updated_at)
             VALUES
             ('ivf_diff_lock', $3, 'lock@example.test', $1, now() + interval '15 minutes', now() - interval '2 minutes', 5, now(), now()),
             ('ivf_diff_ip', $3, 'ip@example.test', $2, now() + interval '15 minutes', now() - interval '2 minutes', 0, now(), now())",
        )
        .bind(&diff_lock_hash)
        .bind(&diff_ip_hash)
        .bind(inv_id)
        .execute(database.pool())
        .await
        .expect("insert verification rows for lock tests");
        database.close().await;
    }

    // DB failed_attempts >= 5 lock checked before code -> email_verification_attempts_exceeded (confirm IP F: 0->1).
    let (gs, g) = inv_diff_one(
        &http,
        &go_smtp.url,
        "POST",
        "/v1/invitations/email-verifications/ivf_diff_lock/confirm",
        None,
        Some(json!({"code": seed_code}).to_string().into_bytes()),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust_smtp.url,
        "POST",
        "/v1/invitations/email-verifications/ivf_diff_lock/confirm",
        None,
        Some(json!({"code": seed_code}).to_string().into_bytes()),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 429);
    assert_eq!(g["error"]["code"], "email_verification_attempts_exceeded");
    assert_eq!(
        g["error"]["message"],
        "too many verification attempts; request a new code"
    );

    // Attempts lock also beats code expiry (F: 1->2).
    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        sqlx::query("UPDATE invitation_verifications SET code_expires_at = now() - interval '1 minute' WHERE id = 'ivf_diff_lock'")
            .execute(database.pool())
            .await
            .unwrap();
        database.close().await;
    }
    let (gs, g) = inv_diff_one(
        &http,
        &go_smtp.url,
        "POST",
        "/v1/invitations/email-verifications/ivf_diff_lock/confirm",
        None,
        Some(json!({"code": seed_code}).to_string().into_bytes()),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust_smtp.url,
        "POST",
        "/v1/invitations/email-verifications/ivf_diff_lock/confirm",
        None,
        Some(json!({"code": seed_code}).to_string().into_bytes()),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(g["error"]["code"], "email_verification_attempts_exceeded");

    // Successful confirm clears confirm IP failures F -> 0 (use SQL to reset last wrong's effects? Real invite code1 was consumed? code still valid, but last_sent_at aged doesn't expire code!).
    let (gs, _) = inv_diff_one(
        &http,
        &go_smtp.url,
        "POST",
        &confirm_path_go,
        None,
        Some(json!({"code": go_code_1}).to_string().into_bytes()),
    )
    .await;
    let (rs, _) = inv_diff_one(
        &http,
        &rust_smtp.url,
        "POST",
        &confirm_path_rust,
        None,
        Some(json!({"code": rust_code_1}).to_string().into_bytes()),
    )
    .await;
    assert_eq!(gs, 200, "confirm code1 should still succeed");
    assert_eq!(rs, 200);

    // Now F=0: 5 wrong on ivf_diff_ip -> 400 email_verification_invalid and DB attempts 1..5; 6th correct -> 429 rate_limited from IP limiter.
    for attempt in 1..=5 {
        let (gs, g) = inv_diff_one(
            &http,
            &go_smtp.url,
            "POST",
            "/v1/invitations/email-verifications/ivf_diff_ip/confirm",
            None,
            Some(json!({"code": "000000"}).to_string().into_bytes()),
        )
        .await;
        let (rs, r) = inv_diff_one(
            &http,
            &rust_smtp.url,
            "POST",
            "/v1/invitations/email-verifications/ivf_diff_ip/confirm",
            None,
            Some(json!({"code": "000000"}).to_string().into_bytes()),
        )
        .await;
        assert_eq!((gs, &g), (rs, &r));
        assert_eq!(gs, 400, "attempt {attempt}");
        assert_eq!(g["error"]["code"], "email_verification_invalid");
        for test in [&go_db, &rust_db] {
            let database = test.connect().await;
            let attempts: i64 = sqlx::query_scalar(
                "SELECT failed_attempts FROM invitation_verifications WHERE id = 'ivf_diff_ip'",
            )
            .fetch_one(database.pool())
            .await
            .unwrap();
            assert_eq!(attempts, attempt as i64);
            database.close().await;
        }
    }
    let (gs, g) = inv_diff_one(
        &http,
        &go_smtp.url,
        "POST",
        "/v1/invitations/email-verifications/ivf_diff_ip/confirm",
        None,
        Some(json!({"code": seed_code}).to_string().into_bytes()),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust_smtp.url,
        "POST",
        "/v1/invitations/email-verifications/ivf_diff_ip/confirm",
        None,
        Some(json!({"code": seed_code}).to_string().into_bytes()),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 429);
    assert_eq!(g["error"]["code"], "rate_limited");
    assert_eq!(
        g["error"]["message"],
        "too many verification attempts; try again later"
    );

    go_smtp.stop();
    rust_smtp.stop();

    // Cross-binary HMAC interop on real rows produced by each server itself:
    // Go Server confirms Rust's real stored HMAC code hash (on rust_db); Rust Server confirms Go's real stored HMAC code hash (on go_db).
    let mut go_on_rust_db = ServerProcess::start(&rust_db, &go_binary, false).await;
    let mut rust_on_go_db = ServerProcess::start(&go_db, &rust_binary, true).await;

    let (status, body) = inv_diff_one(
        &http,
        &go_on_rust_db.url,
        "POST",
        &format!("/v1/invitations/email-verifications/{rust_vid}/confirm"),
        None,
        Some(json!({"code": rust_code_1}).to_string().into_bytes()),
    )
    .await;
    assert_eq!(
        status, 200,
        "Go must confirm Rust-issued code hash on rust_db: {body}"
    );
    assert_eq!(body["invitationId"], rust_id);
    assert_eq!(body["email"], "guest@example.test");

    let (status, body) = inv_diff_one(
        &http,
        &rust_on_go_db.url,
        "POST",
        &format!("/v1/invitations/email-verifications/{go_vid}/confirm"),
        None,
        Some(json!({"code": go_code_1}).to_string().into_bytes()),
    )
    .await;
    assert_eq!(
        status, 200,
        "Rust must confirm Go-issued code hash on go_db: {body}"
    );
    assert_eq!(body["invitationId"], go_id);
    assert_eq!(body["email"], "guest@example.test");

    go_on_rust_db.stop();
    rust_on_go_db.stop();
    go_db.cleanup().await;
    rust_db.cleanup().await;
}

fn normalize_email_template_body(body: &str, code: &str) -> String {
    let mut normalized = body.replace(code, "<CODE>");
    if let Some(start) = normalized.find("验证码有效期至：")
        && let Some(end_rel) = normalized[start..].find("。")
    {
        let end = start + end_rel;
        normalized.replace_range(start + "验证码有效期至：".len()..end, "<EXPIRES>");
    }
    normalized
}

fn act_diff_request_hash(
    secret: &str,
    vid: &str,
    token: &str,
    trimmed_name: &str,
    password: &str,
) -> String {
    email_diff_hmac_hex(
        secret,
        format!("invitation-activation-v1\x00{vid}\x00{token}\x00{trimmed_name}\x00{password}")
            .as_bytes(),
    )
}

async fn act_diff_seed_verified(
    test: &TestDatabase,
    inv_id: &str,
    vid: &str,
    email: &str,
    act_token: &str,
) {
    let database = test.connect().await;
    sqlx::query(
        "INSERT INTO invitations (id, code_hash, code_suffix, created_by, created_at, expires_at)
         VALUES ($1, $2, 'ABCD', 'usr-diff', now() - interval '1 hour', now() + interval '48 hours')
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(inv_id)
    .bind(inv_diff_token_hash(&format!("act-code-{inv_id}")))
    .execute(database.pool())
    .await
    .expect("seed act invitation");
    sqlx::query(
        "INSERT INTO invitation_verifications
         (id, invitation_id, email, code_hash, code_expires_at, last_sent_at, failed_attempts,
          activation_token_hash, activation_expires_at, verified_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, now() + interval '15 minutes', now() - interval '2 minutes', 0,
                 $5, now() + interval '20 minutes', now(), now(), now())
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(vid)
    .bind(inv_id)
    .bind(email)
    .bind(inv_diff_token_hash(&format!("act-email-code-{vid}")))
    .bind(inv_diff_token_hash(act_token))
    .execute(database.pool())
    .await
    .expect("seed verified verification row");
    database.close().await;
}

fn act_diff_normalize_response(mut body: Value) -> Value {
    let token = body["token"]
        .as_str()
        .expect("session token string")
        .to_owned();
    assert!(
        token.starts_with("adm_") && token.len() == 47,
        "adm_ token: {token}"
    );
    let exp = body["expiresAt"].as_str().expect("expiresAt string");
    let exp_dt = OffsetDateTime::parse(exp, &Rfc3339).expect("RFC3339 expiresAt");
    assert!(
        ((exp_dt - OffsetDateTime::now_utc()) - time::Duration::hours(12)).abs()
            < time::Duration::seconds(10)
    );
    body["token"] = json!("<token>");
    body["expiresAt"] = json!("<expiresAt>");
    let user = body["user"].as_object_mut().expect("user object");
    assert_eq!(user["role"], "member");
    assert_eq!(user["status"], "active");
    for key in ["id", "createdAt", "updatedAt"] {
        assert!(user[key].is_string());
        user.insert(key.to_owned(), json!(format!("<{key}>")));
    }
    if user.get("lastLoginAt").is_some() {
        assert!(user["lastLoginAt"].is_string());
        user.insert("lastLoginAt".to_owned(), json!("<lastLoginAt>"));
    }
    body
}

async fn act_diff_reset_limiter(
    http: &reqwest::Client,
    go_url: &str,
    rust_url: &str,
    reset_body: &Value,
) {
    let bytes = serde_json::to_vec(reset_body).unwrap();
    let (gs, _) = inv_diff_one(
        http,
        go_url,
        "POST",
        "/v1/invitations/activate",
        None,
        Some(bytes.clone()),
    )
    .await;
    let (rs, _) = inv_diff_one(
        http,
        rust_url,
        "POST",
        "/v1/invitations/activate",
        None,
        Some(bytes),
    )
    .await;
    assert_eq!(gs, 200, "reset replay on Go failed");
    assert_eq!(rs, 200, "reset replay on Rust failed");
}

async fn act_diff_concurrent(
    http: &reqwest::Client,
    base: &str,
    body: Vec<u8>,
    count: usize,
) -> Vec<(u16, Value)> {
    let mut handles = Vec::new();
    for _ in 0..count {
        let client = http.clone();
        let url = format!("{base}/v1/invitations/activate");
        let payload = body.clone();
        handles.push(tokio::spawn(async move {
            let resp = client
                .post(url)
                .header("Content-Type", "application/json")
                .body(payload)
                .send()
                .await
                .expect("concurrent activate");
            (
                resp.status().as_u16(),
                resp.json::<Value>().await.expect("JSON"),
            )
        }));
    }
    let mut out = Vec::new();
    for h in handles {
        out.push(h.await.expect("join concurrent"));
    }
    out
}

#[tokio::test]
async fn go_rust_invitation_activate_differential() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let go_binary = env::var("DSH_CONNECT_GO_SERVER_BINARY").ok();
    let rust_binary = env::var("DSH_CONNECT_RUST_SERVER_BINARY").ok();
    let (Some(go_binary), Some(rust_binary)) = (go_binary, rust_binary) else {
        if env::var("DSH_CONNECT_REQUIRE_DIFFERENTIAL").as_deref() == Ok("1") {
            panic!("Go/Rust activation differential requires both Server binaries");
        }
        eprintln!("Go/Rust activation differential skipped; set both Server binary paths");
        return;
    };

    let go_db = prepare_database(&base).await;
    let rust_db = prepare_database(&base).await;
    let secret = "differential-only";

    // Seed fixed verified verifications with identical IDs/tokens on both DBs so request bodies are identical.
    let seeds = [
        (
            "inv_act_main",
            "ivf_act_main",
            "main@act.test",
            "iva_main_token",
        ),
        (
            "inv_act_second",
            "ivf_act_second",
            "second@act.test",
            "iva_second_token",
        ),
        (
            "inv_act_reset",
            "ivf_act_reset",
            "reset@act.test",
            "iva_reset_token",
        ),
        (
            "inv_act_taken",
            "ivf_act_taken",
            "taken@act.test",
            "iva_taken_token",
        ),
        (
            "inv_act_rev",
            "ivf_act_rev",
            "rev@act.test",
            "iva_rev_token",
        ),
        (
            "inv_act_exp",
            "ivf_act_exp",
            "exp@act.test",
            "iva_exp_token",
        ),
        (
            "inv_act_used",
            "ivf_act_used",
            "used@act.test",
            "iva_used_token",
        ),
        (
            "inv_act_consumed",
            "ivf_act_consumed",
            "consumed@act.test",
            "iva_consumed_token",
        ),
        (
            "inv_act_trig",
            "ivf_act_trig",
            "trig@act.test",
            "iva_trig_token",
        ),
        (
            "inv_act_lim",
            "ivf_act_lim",
            "lim@act.test",
            "iva_lim_token",
        ),
        (
            "inv_act_conc",
            "ivf_act_conc",
            "conc@act.test",
            "iva_conc_token",
        ),
    ];
    for test in [&go_db, &rust_db] {
        for (inv_id, vid, email, tok) in seeds {
            act_diff_seed_verified(test, inv_id, vid, email, tok).await;
        }
        let database = test.connect().await;
        sqlx::query("UPDATE invitations SET revoked_at = now(), revoked_by = 'usr_owner', expires_at = now() - interval '1 minute' WHERE id = 'inv_act_rev'")
            .execute(database.pool()).await.unwrap();
        sqlx::query("UPDATE invitations SET expires_at = now() - interval '1 minute' WHERE id = 'inv_act_exp'")
            .execute(database.pool()).await.unwrap();
        sqlx::query("UPDATE invitations SET redeemed_at = now(), redeemed_by_user_id = 'usr_owner' WHERE id = 'inv_act_used'")
            .execute(database.pool()).await.unwrap();
        sqlx::query("UPDATE invitations SET revoked_at = now(), revoked_by = 'usr_owner' WHERE id = 'inv_act_consumed'")
            .execute(database.pool()).await.unwrap();
        sqlx::query(
            "UPDATE invitation_verifications SET consumed_at = now() WHERE id = 'ivf_act_consumed'",
        )
        .execute(database.pool())
        .await
        .unwrap();
        // Email taken scenario: existing user with taken@act.test already registered.
        sqlx::query("INSERT INTO users (id,email,display_name,password_hash,role,status,created_at,updated_at) VALUES ('usr_taken_act','taken@act.test','Already',$1,'member','active',now(),now())")
            .bind(bcrypt::hash("existing-pass-123", bcrypt::DEFAULT_COST).unwrap())
            .execute(database.pool()).await.unwrap();
        // Orphan verification whose parent invitation does not exist.
        sqlx::query("INSERT INTO invitation_verifications (id, invitation_id, email, code_hash, code_expires_at, last_sent_at, failed_attempts, activation_token_hash, activation_expires_at, verified_at, created_at, updated_at) VALUES ('ivf_act_orphan', 'inv_act_missing_parent', 'orphan@act.test', 'h', now() + interval '15 minutes', now(), 0, $1, now() + interval '15 minutes', now(), now(), now())")
            .bind(inv_diff_token_hash("iva_orphan_token")).execute(database.pool()).await.unwrap();
        database.close().await;
    }

    let mut go = ServerProcess::start(&go_db, &go_binary, false).await;
    let mut rust = ServerProcess::start(&rust_db, &rust_binary, true).await;
    let http = reqwest::Client::new();
    let path = "/v1/invitations/activate";

    // 1. Strict 7 fields, unknown fields, rune/byte bounds, bool types, trailing, 64 KiB (identical error bodies).
    let base_body = json!({
        "requestId": "req-strict-act", "verificationId": "ivf_act_main", "activationToken": "iva_main_token",
        "displayName": "Guest", "password": "password-123", "acceptedTerms": true, "acceptedPrivacy": true,
    });
    let mut invalid_bodies: Vec<Vec<u8>> = vec![
        b"".to_vec(),
        b"{".to_vec(),
        b"[]".to_vec(),
        b"123".to_vec(),
        b"{}".to_vec(),
        b"null".to_vec(),
        b"{} {}".to_vec(),
        b"{} null".to_vec(),
        b"{} trailing".to_vec(),
        b"{\"acceptedTerms\":\"true\"}".to_vec(),
        b"{\"acceptedPrivacy\":0}".to_vec(),
        b"{\"password\":12345678}".to_vec(),
        b"{\"displayName\":[]}".to_vec(),
    ];
    for key in [
        "requestId",
        "verificationId",
        "activationToken",
        "displayName",
        "password",
        "acceptedTerms",
        "acceptedPrivacy",
    ] {
        let mut m = base_body.as_object().unwrap().clone();
        m.remove(key);
        invalid_bodies.push(serde_json::to_vec(&Value::Object(m)).unwrap());
        let mut m2 = base_body.as_object().unwrap().clone();
        m2.insert(key.to_owned(), Value::Null);
        invalid_bodies.push(serde_json::to_vec(&Value::Object(m2)).unwrap());
    }
    for extra_key in ["role", "invitationId", "email", "code", "scopes"] {
        let mut m = base_body.as_object().unwrap().clone();
        m.insert(extra_key.to_owned(), json!("member"));
        invalid_bodies.push(serde_json::to_vec(&Value::Object(m)).unwrap());
    }
    let mut t_false = base_body.clone();
    t_false["acceptedTerms"] = json!(false);
    invalid_bodies.push(t_false.to_string().into_bytes());
    let mut p_false = base_body.clone();
    p_false["acceptedPrivacy"] = json!(false);
    invalid_bodies.push(p_false.to_string().into_bytes());
    for custom in [
        valid_act_value(
            "ivf_act_main",
            "iva_main_token",
            "  \t ",
            "password-123",
            "req-s1",
        ),
        valid_act_value(
            "ivf_act_main",
            "iva_main_token",
            "界".repeat(129).as_str(),
            "password-123",
            "req-s2",
        ),
        valid_act_value(
            "ivf_act_main",
            "iva_main_token",
            "A\u{0}B",
            "password-123",
            "req-s3",
        ),
        valid_act_value(
            "ivf_act_main",
            "iva_main_token",
            "A\nB",
            "password-123",
            "req-s4",
        ),
        valid_act_value(
            "ivf_act_main",
            "iva_main_token",
            "Guest",
            "1234567",
            "req-s5",
        ),
        valid_act_value(
            "ivf_act_main",
            "iva_main_token",
            "Guest",
            &("密".repeat(24) + "x"),
            "req-s6",
        ),
        valid_act_value(
            "ivf_act_main",
            "iva_main_token",
            "Guest",
            "password-123",
            &"x".repeat(129),
        ),
    ] {
        invalid_bodies.push(custom.to_string().into_bytes());
    }
    let mut oversized = base_body.clone();
    oversized["password"] = json!("a".repeat(70_000));
    invalid_bodies.push(oversized.to_string().into_bytes());

    for body_bytes in invalid_bodies {
        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go.url,
            &rust.url,
            "POST",
            path,
            None,
            None,
            Some(body_bytes.clone()),
        )
        .await;
        assert_eq!(
            (gs, &g),
            (rs, &r),
            "strict invalid mismatch for {}",
            String::from_utf8_lossy(&body_bytes)
        );
        assert!(gs == 400 || gs == 413, "unexpected status {gs}: {g}");
    }

    // 2. First 201, HMAC requestHash in DB, session works via /v1/admin/auth/me, replay 200.
    let main_req = valid_act_value(
        "ivf_act_main",
        "iva_main_token",
        "  Differential User  ",
        "DiffPass-12345",
        "req-main-1",
    );
    let (gs, g) = inv_diff_one(
        &http,
        &go.url,
        "POST",
        path,
        None,
        Some(main_req.to_string().into_bytes()),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust.url,
        "POST",
        path,
        None,
        Some(main_req.to_string().into_bytes()),
    )
    .await;
    assert_eq!(gs, 201, "Go first activate failed: {g}");
    assert_eq!(rs, 201, "Rust first activate failed: {r}");
    assert!(
        g["user"].get("lastLoginAt").is_none(),
        "first 201 omits lastLoginAt"
    );
    assert!(
        r["user"].get("lastLoginAt").is_none(),
        "first 201 omits lastLoginAt on Rust"
    );
    assert_eq!(g["user"]["displayName"], "Differential User");
    assert_eq!(r["user"]["displayName"], "Differential User");
    let go_user_id = g["user"]["id"].as_str().unwrap().to_owned();
    let rust_user_id = r["user"]["id"].as_str().unwrap().to_owned();
    let go_first_token = g["token"].as_str().unwrap().to_owned();
    let rust_first_token = r["token"].as_str().unwrap().to_owned();
    let gn = act_diff_normalize_response(g);
    let rn = act_diff_normalize_response(r);
    assert_eq!(gn, rn, "normalized first 201 differs");

    // Independent HMAC requestHash verification in both DBs + fixed member/role/consumption fields.
    let expected_hash = act_diff_request_hash(
        secret,
        "ivf_act_main",
        "iva_main_token",
        "Differential User",
        "DiffPass-12345",
    );
    for (test, vid, uid, token) in [
        (&go_db, "ivf_act_main", &go_user_id, &go_first_token),
        (&rust_db, "ivf_act_main", &rust_user_id, &rust_first_token),
    ] {
        let database = test.connect().await;
        let (req_hash, act_req_id, activated_uid, token_hash): (String, Option<String>, Option<String>, Option<String>) = sqlx::query_as(
            "SELECT activation_request_hash, activation_request_id, activated_user_id, activation_token_hash FROM invitation_verifications WHERE id = $1",
        )
        .bind(vid).fetch_one(database.pool()).await.unwrap();
        assert_eq!(
            req_hash, expected_hash,
            "activation_request_hash must be exact Go HMAC"
        );
        assert_eq!(act_req_id.as_deref(), Some("req-main-1"));
        assert_eq!(activated_uid.as_deref(), Some(uid.as_str()));
        assert_eq!(
            token_hash.as_deref(),
            Some(inv_diff_token_hash("iva_main_token").as_str()),
            "token hash preserved for replay"
        );
        database.close().await;

        // Session token hash in admin_sessions; plaintext token NOT stored in DB.
        let database = test.connect().await;
        let sessions_hash: String =
            sqlx::query_scalar("SELECT token_hash FROM admin_sessions WHERE token_hash = $1")
                .bind(inv_diff_token_hash(token))
                .fetch_one(database.pool())
                .await
                .unwrap();
        assert_eq!(sessions_hash, inv_diff_token_hash(token));
        database.close().await;
    }

    for (base, token, uid) in [
        (&go.url, &go_first_token, &go_user_id),
        (&rust.url, &rust_first_token, &rust_user_id),
    ] {
        let me_resp = http
            .get(format!("{base}/v1/admin/auth/me"))
            .bearer_auth(token)
            .send()
            .await
            .expect("auth/me");
        assert_eq!(
            me_resp.status(),
            200,
            "activate session token must work on /v1/admin/auth/me"
        );
        let me: Value = me_resp.json().await.unwrap();
        assert_eq!(me["id"], uid.as_str());
        assert_eq!(me["role"], "member");
    }

    // Replay 200 (trimmed displayName without outer spaces gives same hash).
    let replay_req = valid_act_value(
        "ivf_act_main",
        "iva_main_token",
        "Differential User",
        "DiffPass-12345",
        "req-main-1",
    );
    let (gs, g) = inv_diff_one(
        &http,
        &go.url,
        "POST",
        path,
        None,
        Some(replay_req.to_string().into_bytes()),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust.url,
        "POST",
        path,
        None,
        Some(replay_req.to_string().into_bytes()),
    )
    .await;
    assert_eq!(gs, 200, "Go replay failed: {g}");
    assert_eq!(rs, 200, "Rust replay failed: {r}");
    assert!(g["user"].get("lastLoginAt").is_some() && r["user"].get("lastLoginAt").is_some());
    assert_eq!(g["user"]["id"], go_user_id);
    assert_eq!(r["user"]["id"], rust_user_id);
    assert_eq!(
        act_diff_normalize_response(g),
        act_diff_normalize_response(r)
    );

    // Conflicts: different requestId / different displayName / different password -> 409 invitation_activation_conflict exact bodies.
    for conflict_body in [
        valid_act_value(
            "ivf_act_main",
            "iva_main_token",
            "Differential User",
            "DiffPass-12345",
            "req-different-id",
        ),
        valid_act_value(
            "ivf_act_main",
            "iva_main_token",
            "Another Name",
            "DiffPass-12345",
            "req-main-1",
        ),
        valid_act_value(
            "ivf_act_main",
            "iva_main_token",
            "Differential User",
            "OtherPass-999",
            "req-main-1",
        ),
    ] {
        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go.url,
            &rust.url,
            "POST",
            path,
            None,
            None,
            Some(conflict_body.to_string().into_bytes()),
        )
        .await;
        assert_eq!((gs, &g), (rs, &r), "conflict bodies differ");
        assert_eq!(gs, 409);
        assert_eq!(
            g,
            json!({"v":1,"error":{"code":"invitation_activation_conflict","message":"requestId was already used with different activation input","retryable":false}})
        );
    }

    // Different verification reuses same requestId "req-main-1" -> 201 with new user on both.
    let second_ver_req = valid_act_value(
        "ivf_act_second",
        "iva_second_token",
        "Second",
        "DiffPass-12345",
        "req-main-1",
    );
    let (gs, gs_body) = inv_diff_one(
        &http,
        &go.url,
        "POST",
        path,
        None,
        Some(second_ver_req.to_string().into_bytes()),
    )
    .await;
    let (rs, rs_body) = inv_diff_one(
        &http,
        &rust.url,
        "POST",
        path,
        None,
        Some(second_ver_req.to_string().into_bytes()),
    )
    .await;
    assert_eq!(
        (gs, rs),
        (201, 201),
        "cross-verification requestId reuse must 201"
    );
    assert_ne!(gs_body["user"]["id"], go_user_id);
    assert_ne!(rs_body["user"]["id"], rust_user_id);

    // Dedicated reset replay body for clearing activate:127.0.0.1 failures to 0 between groups.
    let reset_body = valid_act_value(
        "ivf_act_reset",
        "iva_reset_token",
        "Reset",
        "password-123",
        "req-reset-fixed",
    );
    // First create reset activation (201) then use as replay for subsequent resets.
    assert_eq!(
        inv_diff_one(
            &http,
            &go.url,
            "POST",
            path,
            None,
            Some(reset_body.to_string().into_bytes())
        )
        .await
        .0,
        201
    );
    assert_eq!(
        inv_diff_one(
            &http,
            &rust.url,
            "POST",
            path,
            None,
            Some(reset_body.to_string().into_bytes())
        )
        .await
        .0,
        201
    );

    // Order: token mismatch -> expiry (before replay) -> missing verification -> orphan parent (each compared exactly; 4 failures < 5).
    act_diff_reset_limiter(&http, &go.url, &rust.url, &reset_body).await;
    let wrong_tok = valid_act_value(
        "ivf_act_main",
        "iva_wrong_token",
        "Differential User",
        "DiffPass-12345",
        "req-ord-1",
    );
    let (gs, g, rs, r) = inv_diff_pair(
        &http,
        &go.url,
        &rust.url,
        "POST",
        path,
        None,
        None,
        Some(wrong_tok.to_string().into_bytes()),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 409);
    assert_eq!(g["error"]["code"], "invitation_activation_invalid");

    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        sqlx::query("UPDATE invitation_verifications SET activation_expires_at = now() - interval '1 second' WHERE id = 'ivf_act_main'")
            .execute(database.pool()).await.unwrap();
        database.close().await;
    }
    let (gs, g, rs, r) = inv_diff_pair(
        &http,
        &go.url,
        &rust.url,
        "POST",
        path,
        None,
        None,
        Some(replay_req.to_string().into_bytes()),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 409);
    assert_eq!(
        g["error"]["code"], "invitation_activation_invalid",
        "expired activation token fails before replay"
    );

    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        sqlx::query("UPDATE invitation_verifications SET activation_expires_at = now() + interval '20 minutes' WHERE id = 'ivf_act_main'")
            .execute(database.pool()).await.unwrap();
        database.close().await;
    }

    let missing_v = valid_act_value(
        "ivf_act_no_such_vid",
        "iva_tok_x",
        "Guest",
        "password-123",
        "req-ord-3",
    );
    let (gs, g, rs, r) = inv_diff_pair(
        &http,
        &go.url,
        &rust.url,
        "POST",
        path,
        None,
        None,
        Some(missing_v.to_string().into_bytes()),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(
        (gs, g["error"]["code"].clone()),
        (400, json!("email_verification_invalid"))
    );

    let orphan_v = valid_act_value(
        "ivf_act_orphan",
        "iva_orphan_token",
        "Guest",
        "password-123",
        "req-ord-4",
    );
    let (gs, g, rs, r) = inv_diff_pair(
        &http,
        &go.url,
        &rust.url,
        "POST",
        path,
        None,
        None,
        Some(orphan_v.to_string().into_bytes()),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(
        (gs, g["error"]["code"].clone()),
        (400, json!("invitation_invalid"))
    );
    assert_eq!(g["error"]["message"], "invitation code is invalid");

    // Lifecycle + email taken + consumed order (after budget reset).
    act_diff_reset_limiter(&http, &go.url, &rust.url, &reset_body).await;
    let consumed_req = valid_act_value(
        "ivf_act_consumed",
        "iva_consumed_token",
        "Guest",
        "password-123",
        "req-cons-1",
    );
    let (gs, g, rs, r) = inv_diff_pair(
        &http,
        &go.url,
        &rust.url,
        "POST",
        path,
        None,
        None,
        Some(consumed_req.to_string().into_bytes()),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 409);
    assert_eq!(
        g["error"]["code"], "invitation_activation_invalid",
        "consumed_at beats revoked invitation status"
    );

    let taken_req = valid_act_value(
        "ivf_act_taken",
        "iva_taken_token",
        "New Person",
        "password-123",
        "req-taken-1",
    );
    let (gs, g, rs, r) = inv_diff_pair(
        &http,
        &go.url,
        &rust.url,
        "POST",
        path,
        None,
        None,
        Some(taken_req.to_string().into_bytes()),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 409);
    assert_eq!(g["error"]["code"], "conflict");
    assert_eq!(g["error"]["message"], "email is already registered");
    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        let (red, cons): (Option<time::OffsetDateTime>, Option<time::OffsetDateTime>) = sqlx::query_as(
            "SELECT i.redeemed_at, v.consumed_at FROM invitations i JOIN invitation_verifications v ON v.invitation_id = i.id WHERE v.id = 'ivf_act_taken'",
        ).fetch_one(database.pool()).await.unwrap();
        assert!(
            red.is_none() && cons.is_none(),
            "email conflict must not consume invitation or verification"
        );
        database.close().await;
    }
    // Reset budget before the next group of store-error lifecycle checks (avoid hitting 5-block).
    act_diff_reset_limiter(&http, &go.url, &rust.url, &reset_body).await;

    for (vid, tok, expected_code) in [
        ("ivf_act_rev", "iva_rev_token", "invitation_revoked"),
        ("ivf_act_exp", "iva_exp_token", "invitation_expired"),
        ("ivf_act_used", "iva_used_token", "invitation_used"),
    ] {
        let body = valid_act_value(
            vid,
            tok,
            "Guest",
            "password-123",
            &format!("req-life-{vid}"),
        )
        .to_string()
        .into_bytes();
        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go.url,
            &rust.url,
            "POST",
            path,
            None,
            None,
            Some(body),
        )
        .await;
        assert_eq!((gs, &g), (rs, &r));
        assert_eq!(gs, 409, "{g}");
        assert_eq!(g["error"]["code"], expected_code);
    }

    // Error audits in DB match Go shape (actor anonymous, request_id set, error_code set, details NULL) and no password leak.
    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        let rows = sqlx::query("SELECT actor, request_id, result, error_code, details FROM audit_entries WHERE action = 'invitation.activate' AND result = 'error'")
            .fetch_all(database.pool()).await.unwrap();
        assert!(rows.len() >= 8, "expected error audits on store failures");
        for row in &rows {
            use sqlx::Row;
            assert_eq!(row.get::<String, _>(0), "anonymous");
            assert!(
                row.get::<Option<String>, _>(1).is_some(),
                "error audit request_id set"
            );
            assert_eq!(row.get::<String, _>(2), "error");
            assert!(row.get::<Option<String>, _>(3).is_some());
            assert!(
                row.get::<Option<Vec<u8>>, _>(4).is_none(),
                "details NULL in activation audit"
            );
        }
        database.close().await;
    }

    // Password changed after activation -> replay fails session password check with 409 invitation_activation_invalid (and NO error audit since session failure).
    act_diff_reset_limiter(&http, &go.url, &rust.url, &reset_body).await;
    let audit_count_before_pw_fail: Vec<i64> = {
        let mut counts = Vec::new();
        for test in [&go_db, &rust_db] {
            let database = test.connect().await;
            counts.push(sqlx::query_scalar("SELECT COUNT(*) FROM audit_entries WHERE action = 'invitation.activate' AND result = 'error'").fetch_one(database.pool()).await.unwrap());
            database.close().await;
        }
        counts
    };
    for (test, uid) in [(&go_db, &go_user_id), (&rust_db, &rust_user_id)] {
        let database = test.connect().await;
        sqlx::query("UPDATE users SET password_hash = $2 WHERE id = $1")
            .bind(uid)
            .bind(bcrypt::hash("changed-after-act-pw", bcrypt::DEFAULT_COST).unwrap())
            .execute(database.pool())
            .await
            .unwrap();
        database.close().await;
    }
    let (gs, g) = inv_diff_one(
        &http,
        &go.url,
        "POST",
        path,
        None,
        Some(replay_req.to_string().into_bytes()),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust.url,
        "POST",
        path,
        None,
        Some(replay_req.to_string().into_bytes()),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 409);
    assert_eq!(
        g["error"]["code"], "invitation_activation_invalid",
        "password changed blocks password-bound replay session"
    );
    for (test, expected_before) in [
        (&go_db, audit_count_before_pw_fail[0]),
        (&rust_db, audit_count_before_pw_fail[1]),
    ] {
        let database = test.connect().await;
        let after: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM audit_entries WHERE action = 'invitation.activate' AND result = 'error'").fetch_one(database.pool()).await.unwrap();
        assert_eq!(
            after, expected_before,
            "session failure writes no error audit (matches Go)"
        );
        database.close().await;
    }
    // Restore original password hash via bcrypt hash of original password -> identical replay 200.
    for (test, uid) in [(&go_db, &go_user_id), (&rust_db, &rust_user_id)] {
        let database = test.connect().await;
        sqlx::query("UPDATE users SET password_hash = $2 WHERE id = $1")
            .bind(uid)
            .bind(bcrypt::hash("DiffPass-12345", bcrypt::DEFAULT_COST).unwrap())
            .execute(database.pool())
            .await
            .unwrap();
        database.close().await;
    }
    assert_eq!(
        inv_diff_one(
            &http,
            &go.url,
            "POST",
            path,
            None,
            Some(replay_req.to_string().into_bytes())
        )
        .await
        .0,
        200
    );
    assert_eq!(
        inv_diff_one(
            &http,
            &rust.url,
            "POST",
            path,
            None,
            Some(replay_req.to_string().into_bytes())
        )
        .await
        .0,
        200
    );

    // Disabled user -> store replay returns 403 forbidden "account is disabled" (with error audit error_code="forbidden"); re-enable -> 200.
    for (test, uid) in [(&go_db, &go_user_id), (&rust_db, &rust_user_id)] {
        let database = test.connect().await;
        sqlx::query("UPDATE users SET status = 'disabled' WHERE id = $1")
            .bind(uid)
            .execute(database.pool())
            .await
            .unwrap();
        database.close().await;
    }
    let (gs, g, rs, r) = inv_diff_pair(
        &http,
        &go.url,
        &rust.url,
        "POST",
        path,
        None,
        None,
        Some(replay_req.to_string().into_bytes()),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 403);
    assert_eq!(
        g,
        json!({"v":1,"error":{"code":"forbidden","message":"account is disabled","retryable":false}})
    );
    for (test, uid) in [(&go_db, &go_user_id), (&rust_db, &rust_user_id)] {
        let database = test.connect().await;
        sqlx::query("UPDATE users SET status = 'active' WHERE id = $1")
            .bind(uid)
            .execute(database.pool())
            .await
            .unwrap();
        database.close().await;
    }
    assert_eq!(
        inv_diff_one(
            &http,
            &go.url,
            "POST",
            path,
            None,
            Some(replay_req.to_string().into_bytes())
        )
        .await
        .0,
        200
    );
    assert_eq!(
        inv_diff_one(
            &http,
            &rust.url,
            "POST",
            path,
            None,
            Some(replay_req.to_string().into_bytes())
        )
        .await
        .0,
        200
    );

    // Concurrency: 8 first concurrent requests on fresh verification -> 1x201 + 7x200, 1 user; then 8 concurrent replay -> all 200.
    let conc_req = valid_act_value(
        "ivf_act_conc",
        "iva_conc_token",
        "Conc",
        "password-123",
        "req-conc-fixed",
    )
    .to_string()
    .into_bytes();
    let go_conc_first = act_diff_concurrent(&http, &go.url, conc_req.clone(), 8).await;
    let rust_conc_first = act_diff_concurrent(&http, &rust.url, conc_req.clone(), 8).await;
    for side in [&go_conc_first, &rust_conc_first] {
        let c201 = side.iter().filter(|(s, _)| *s == 201).count();
        let c200 = side.iter().filter(|(s, _)| *s == 200).count();
        assert_eq!(
            (c201, c200),
            (1, 7),
            "concurrent first must produce 1x201 + 7x200: {side:?}"
        );
        let first_uid = &side[0].1["user"]["id"];
        assert!(
            side.iter().all(|(_, b)| &b["user"]["id"] == first_uid),
            "same user for all concurrent requests"
        );
    }
    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        let users: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE email = 'conc@act.test'")
                .fetch_one(database.pool())
                .await
                .unwrap();
        assert_eq!(users, 1, "concurrent activation creates exactly 1 user");
        database.close().await;
    }
    let go_conc_replay = act_diff_concurrent(&http, &go.url, conc_req.clone(), 8).await;
    let rust_conc_replay = act_diff_concurrent(&http, &rust.url, conc_req, 8).await;
    assert!(
        go_conc_replay.iter().all(|(s, _)| *s == 200),
        "Go concurrent replay all 200"
    );
    assert!(
        rust_conc_replay.iter().all(|(s, _)| *s == 200),
        "Rust concurrent replay all 200"
    );

    // Session failure via PG trigger after first commit -> exact 500; drop trigger -> same input replays 200.
    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        sqlx::query("CREATE OR REPLACE FUNCTION inv_act_fail_sess() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'injected session outage'; END $$ LANGUAGE plpgsql")
            .execute(database.pool()).await.unwrap();
        sqlx::query("CREATE TRIGGER inv_act_fail_sess BEFORE INSERT ON admin_sessions FOR EACH ROW EXECUTE FUNCTION inv_act_fail_sess()")
            .execute(database.pool()).await.unwrap();
        database.close().await;
    }
    let trig_req = valid_act_value(
        "ivf_act_trig",
        "iva_trig_token",
        "Trig User",
        "password-123",
        "req-trig-fixed",
    );
    let (gs, g) = inv_diff_one(
        &http,
        &go.url,
        "POST",
        path,
        None,
        Some(trig_req.to_string().into_bytes()),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust.url,
        "POST",
        path,
        None,
        Some(trig_req.to_string().into_bytes()),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 500);
    assert_eq!(
        g,
        json!({"v":1,"error":{"code":"internal_error","message":"could not persist session","retryable":true}})
    );
    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        let users: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE email = 'trig@act.test'")
                .fetch_one(database.pool())
                .await
                .unwrap();
        assert_eq!(users, 1, "user committed before session failure");
        let sessions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM admin_sessions s JOIN users u ON u.id = s.user_id WHERE u.email = 'trig@act.test'").fetch_one(database.pool()).await.unwrap();
        assert_eq!(sessions, 0);
        let audits: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM audit_entries WHERE action = 'invitation.activate' AND request_id = 'req-trig-fixed'").fetch_one(database.pool()).await.unwrap();
        assert_eq!(audits, 0, "session failure writes no audit");
        database.close().await;
    }
    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        sqlx::query("DROP TRIGGER inv_act_fail_sess ON admin_sessions")
            .execute(database.pool())
            .await
            .unwrap();
        sqlx::query("DROP FUNCTION inv_act_fail_sess()")
            .execute(database.pool())
            .await
            .unwrap();
        database.close().await;
    }
    let (gs, g) = inv_diff_one(
        &http,
        &go.url,
        "POST",
        path,
        None,
        Some(trig_req.to_string().into_bytes()),
    )
    .await;
    let (rs, r) = inv_diff_one(
        &http,
        &rust.url,
        "POST",
        path,
        None,
        Some(trig_req.to_string().into_bytes()),
    )
    .await;
    assert_eq!(
        (gs, rs),
        (200, 200),
        "same-input retry after session failure replays 200"
    );
    assert!(
        g["user"].get("lastLoginAt").is_none() && r["user"].get("lastLoginAt").is_none(),
        "recovery replay user loaded before session sets last_login_at"
    );
    assert_eq!(
        act_diff_normalize_response(g),
        act_diff_normalize_response(r)
    );

    // Cross-binary rollback HMAC replay seeds & first activations performed BEFORE the IP limiter block test:
    // dedicated per-DB activations by each server itself, later replayed by the OTHER binary on the same DB.
    let rust_only_vid = "ivf_rb_rust_only";
    let go_only_vid = "ivf_rb_go_only";
    act_diff_seed_verified(
        &rust_db,
        "inv_rb_rust_only",
        rust_only_vid,
        "rb-rust@act.test",
        "iva_rb_rust_tok",
    )
    .await;
    act_diff_seed_verified(
        &go_db,
        "inv_rb_go_only",
        go_only_vid,
        "rb-go@act.test",
        "iva_rb_go_tok",
    )
    .await;

    let rust_created_req = valid_act_value(
        rust_only_vid,
        "iva_rb_rust_tok",
        "RB Rust",
        "rb-pass-12345",
        "req-rb-rust-shared",
    );
    let (rs_rb, rb_rust_first) = inv_diff_one(
        &http,
        &rust.url,
        "POST",
        path,
        None,
        Some(rust_created_req.to_string().into_bytes()),
    )
    .await;
    assert_eq!(
        rs_rb, 201,
        "Rust dedicated first activate failed: {rb_rust_first}"
    );
    let rb_rust_uid = rb_rust_first["user"]["id"]
        .as_str()
        .expect("rb_rust user id")
        .to_owned();

    let go_created_req = valid_act_value(
        go_only_vid,
        "iva_rb_go_tok",
        "RB Go",
        "rb-pass-12345",
        "req-rb-go-shared",
    );
    let (gs_rb, rb_go_first) = inv_diff_one(
        &http,
        &go.url,
        "POST",
        path,
        None,
        Some(go_created_req.to_string().into_bytes()),
    )
    .await;
    assert_eq!(
        gs_rb, 201,
        "Go dedicated first activate failed: {rb_go_first}"
    );
    let rb_go_uid = rb_go_first["user"]["id"]
        .as_str()
        .expect("rb_go user id")
        .to_owned();

    // Activate IP limiter LAST on these processes: reset budget then 5 store errors -> 5x 409, 6th valid -> 429 rate_limited.
    act_diff_reset_limiter(&http, &go.url, &rust.url, &reset_body).await;
    for _ in 0..5 {
        let bad = valid_act_value(
            "ivf_act_lim",
            "wrong-tok-lim",
            "Lim",
            "password-123",
            "req-lim-bad",
        )
        .to_string()
        .into_bytes();
        let (gs, g, rs, r) = inv_diff_pair(
            &http,
            &go.url,
            &rust.url,
            "POST",
            path,
            None,
            None,
            Some(bad),
        )
        .await;
        assert_eq!((gs, &g), (rs, &r));
        assert_eq!(gs, 409);
        assert_eq!(g["error"]["code"], "invitation_activation_invalid");
    }
    let good_lim = valid_act_value(
        "ivf_act_lim",
        "iva_lim_token",
        "Lim",
        "password-123",
        "req-lim-good",
    )
    .to_string()
    .into_bytes();
    let (gs, g, rs, r) = inv_diff_pair(
        &http,
        &go.url,
        &rust.url,
        "POST",
        path,
        None,
        None,
        Some(good_lim),
    )
    .await;
    assert_eq!((gs, &g), (rs, &r));
    assert_eq!(gs, 429);
    assert_eq!(
        g,
        json!({"v":1,"error":{"code":"rate_limited","message":"too many activation attempts; try again later","retryable":false}})
    );

    go.stop();
    rust.stop();

    // Go rollback on Rust's DB replays Rust-created activation using Go's own HMAC comparison -> 200, same user, new session accepted by Go /auth/me.
    let mut go_rb = ServerProcess::start(&rust_db, &go_binary, false).await;
    let (gs, g_body) = inv_diff_one(
        &http,
        &go_rb.url,
        "POST",
        path,
        None,
        Some(rust_created_req.to_string().into_bytes()),
    )
    .await;
    assert_eq!(
        gs, 200,
        "Go rollback must replay Rust-created activation (HMAC requestHash interop): {g_body}"
    );
    assert_eq!(g_body["user"]["id"], rb_rust_uid);
    let go_token = g_body["token"].as_str().unwrap().to_owned();
    let me = http
        .get(format!("{}/v1/admin/auth/me", go_rb.url))
        .bearer_auth(&go_token)
        .send()
        .await
        .unwrap();
    assert_eq!(me.status(), 200);
    let me_body: Value = me.json().await.unwrap();
    assert_eq!(me_body["id"], rb_rust_uid);
    assert_eq!(me_body["role"], "member");
    // Also verify Go accepts Rust's original session token minted before rollback (admin_sessions compatibility).
    let me_rust_tok = http
        .get(format!("{}/v1/admin/auth/me", go_rb.url))
        .bearer_auth(rb_rust_first["token"].as_str().unwrap())
        .send()
        .await
        .unwrap();
    assert_eq!(
        me_rust_tok.status(),
        200,
        "Go rollback accepts Rust-issued session token"
    );
    go_rb.stop();

    // Rust on Go's DB replays Go-created activation using Rust's HMAC requestHash comparison -> 200, same user, session works on Rust /auth/me.
    let mut rust_rb = ServerProcess::start(&go_db, &rust_binary, true).await;
    let (rs, r_body) = inv_diff_one(
        &http,
        &rust_rb.url,
        "POST",
        path,
        None,
        Some(go_created_req.to_string().into_bytes()),
    )
    .await;
    assert_eq!(
        rs, 200,
        "Rust must replay Go-created activation (HMAC requestHash interop): {r_body}"
    );
    assert_eq!(r_body["user"]["id"], rb_go_uid);
    let rust_token = r_body["token"].as_str().unwrap().to_owned();
    let me = http
        .get(format!("{}/v1/admin/auth/me", rust_rb.url))
        .bearer_auth(&rust_token)
        .send()
        .await
        .unwrap();
    assert_eq!(me.status(), 200);
    let me_body: Value = me.json().await.unwrap();
    assert_eq!(me_body["id"], rb_go_uid);
    assert_eq!(me_body["role"], "member");

    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        let u1: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE email = 'rb-rust@act.test'")
                .fetch_one(database.pool())
                .await
                .unwrap();
        let u2: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE email = 'rb-go@act.test'")
                .fetch_one(database.pool())
                .await
                .unwrap();
        assert_eq!(
            u1 + u2,
            1,
            "cross-binary replay never creates a duplicate user"
        );
        database.close().await;
    }

    rust_rb.stop();
    go_db.cleanup().await;
    rust_db.cleanup().await;
}

fn valid_act_value(vid: &str, token: &str, name: &str, pw: &str, req_id: &str) -> Value {
    json!({
        "requestId": req_id, "verificationId": vid, "activationToken": token,
        "displayName": name, "password": pw, "acceptedTerms": true, "acceptedPrivacy": true,
    })
}

type DomainAuditTuple = (
    String,          // actor
    String,          // action
    Option<String>,  // request_id
    Option<String>,  // device_id
    Option<String>,  // session_id
    String,          // result
    Option<String>,  // error_code
    Option<String>,  // source_ip
    Option<Vec<u8>>, // details
);

async fn load_domain_audit_rows(database_url: &str, where_sql: &str) -> Vec<DomainAuditTuple> {
    use sqlx::Row;
    let pool = sqlx::PgPool::connect(database_url)
        .await
        .expect("audit pool");
    let rows = sqlx::query(&format!(
        "SELECT actor, action, request_id, device_id, session_id, result, error_code, source_ip, details
         FROM audit_entries WHERE {where_sql} ORDER BY id"
    ))
    .fetch_all(&pool)
    .await
    .expect("audit rows");
    pool.close().await;
    rows.into_iter()
        .map(|row| {
            (
                row.get(0),
                row.get(1),
                row.get(2),
                row.get(3),
                row.get(4),
                row.get(5),
                row.get(6),
                row.get(7),
                row.get(8),
            )
        })
        .collect()
}

fn normalize_audit_mobile_devices(rows: &mut [DomainAuditTuple], mob_id: &str) {
    for row in rows {
        if row.3.as_deref() == Some(mob_id) {
            row.3 = Some("<mobile-device>".to_owned());
        }
    }
}

async fn assert_domain_audit_no_secrets(database_url: &str, secrets: &[&str]) {
    let pool = sqlx::PgPool::connect(database_url)
        .await
        .expect("audit pool");
    let rows: Vec<String> = sqlx::query_scalar(
        "SELECT actor || '|' || action || '|' || COALESCE(request_id,'') || '|' ||
                COALESCE(device_id,'') || '|' || COALESCE(session_id,'') || '|' || result || '|' ||
                COALESCE(error_code,'') || '|' || COALESCE(source_ip,'') || '|' ||
                COALESCE(encode(details, 'escape'), '')
         FROM audit_entries",
    )
    .fetch_all(&pool)
    .await
    .expect("audit secret scan");
    let placeholders: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM audit_entries WHERE action LIKE 'http.%' OR actor = 'http'",
    )
    .fetch_one(&pool)
    .await
    .expect("placeholder count");
    pool.close().await;
    assert_eq!(placeholders, 0, "http.* placeholder audits present");
    for row in rows {
        for secret in secrets {
            assert!(
                !row.contains(secret),
                "audit leaked secret {secret:?}: {row}"
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn audit_diff_command(
    http: &reqwest::Client,
    go_base: &str,
    rust_base: &str,
    go_access: &str,
    rust_access: &str,
    go_connector: &mut Client,
    rust_connector: &mut Client,
    path: &str,
    body: &Value,
    expected_method: &str,
    build_reply: impl Fn(&Value) -> Result<Value, (&'static str, &'static str)>,
) -> (u16, Value, u16, Value) {
    let go_task = spawn_json_post(http, go_base, path, go_access, body);
    let go_command = next_json(go_connector).await;
    assert_eq!(go_command["method"], expected_method);
    match build_reply(&go_command) {
        Ok(result) => respond_result(go_connector, &go_command, result).await,
        Err((code, message)) => {
            respond_error(go_connector, &go_command, code, message, json!({})).await
        }
    }
    let go_response = go_task.await.expect("Go task").expect("Go HTTP response");
    let go_status = go_response.status().as_u16();
    let go_bytes = go_response.bytes().await.expect("go body");
    let go_body = if go_bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&go_bytes).expect("go json")
    };

    let rust_task = spawn_json_post(http, rust_base, path, rust_access, body);
    let rust_command = next_json(rust_connector).await;
    assert_eq!(rust_command["method"], expected_method);
    match build_reply(&rust_command) {
        Ok(result) => respond_result(rust_connector, &rust_command, result).await,
        Err((code, message)) => {
            respond_error(rust_connector, &rust_command, code, message, json!({})).await;
        }
    }
    let rust_response = rust_task
        .await
        .expect("Rust task")
        .expect("Rust HTTP response");
    let rust_status = rust_response.status().as_u16();
    let rust_bytes = rust_response.bytes().await.expect("rust body");
    let rust_body = if rust_bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&rust_bytes).expect("rust json")
    };

    assert_eq!(go_status, rust_status, "HTTP status differs for {path}");
    assert_eq!(go_body, rust_body, "HTTP body differs for {path}");
    (go_status, go_body, rust_status, rust_body)
}

#[tokio::test]
async fn go_rust_domain_audit_differential() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let go_binary = env::var("DSH_CONNECT_GO_SERVER_BINARY").ok();
    let rust_binary = env::var("DSH_CONNECT_RUST_SERVER_BINARY").ok();
    let (Some(go_binary), Some(rust_binary)) = (go_binary, rust_binary) else {
        if env::var("DSH_CONNECT_REQUIRE_DIFFERENTIAL").as_deref() == Ok("1") {
            panic!("Go/Rust differential requires both Server binaries");
        }
        eprintln!("Go/Rust domain audit differential skipped; set both Server binary paths");
        return;
    };

    let go_db = prepare_database(&base).await;
    let rust_db = prepare_database(&base).await;

    // Seed identical disabled account in both databases for forbidden login audit.
    let disabled_hash = bcrypt::hash("disabled-diff-password", bcrypt::DEFAULT_COST).expect("hash");
    for test in [&go_db, &rust_db] {
        let database = test.connect().await;
        sqlx::query(
            "INSERT INTO users
             (id,email,display_name,password_hash,role,status,created_at,updated_at)
             VALUES ('usr-disabled-diff','disabled-diff@example.test','Disabled',$1,'member','disabled',now(),now())",
        )
        .bind(&disabled_hash)
        .execute(database.pool())
        .await
        .expect("disabled user");
        database.close().await;
    }

    let mut go = ServerProcess::start(&go_db, &go_binary, false).await;
    let mut rust = ServerProcess::start(&rust_db, &rust_binary, true).await;
    let http = reqwest::Client::new();

    // 1. Mobile login failures (wrong password x2, disabled account), then success.
    for _ in 0..2 {
        for side_base in [&go.url, &rust.url] {
            let response = http
                .post(format!("{side_base}/v1/mobile/auth/login"))
                .json(&json!({
                    "email":"diff@example.test","password":"WRONG_MOBILE_PW_CANARY_DIFF",
                    "deviceName":"Phone","platform":"ios","appVersion":"1.0.0"
                }))
                .send()
                .await
                .expect("failed mobile login");
            assert_eq!(response.status(), 401);
        }
    }
    for side_base in [&go.url, &rust.url] {
        let response = http
            .post(format!("{side_base}/v1/mobile/auth/login"))
            .json(&json!({
                "email":"disabled-diff@example.test","password":"disabled-diff-password",
                "deviceName":"Phone","platform":"ios","appVersion":"1.0.0"
            }))
            .send()
            .await
            .expect("disabled mobile login");
        assert_eq!(response.status(), 403);
    }

    let go_login = login(&http, &go.url).await;
    let rust_login = login(&http, &rust.url).await;
    let go_access = go_login["accessToken"]
        .as_str()
        .expect("go access")
        .to_owned();
    let rust_access = rust_login["accessToken"]
        .as_str()
        .expect("rust access")
        .to_owned();
    let go_refresh = go_login["refreshToken"]
        .as_str()
        .expect("go refresh")
        .to_owned();
    let rust_refresh = rust_login["refreshToken"]
        .as_str()
        .expect("rust refresh")
        .to_owned();
    let go_mob = go_login["mobileDeviceId"]
        .as_str()
        .expect("go mob")
        .to_owned();
    let rust_mob = rust_login["mobileDeviceId"]
        .as_str()
        .expect("rust mob")
        .to_owned();

    let mut go_connector = connector(&go.url).await;
    let mut rust_connector = connector(&rust.url).await;

    // 2. Session create / prompt ok / prompt fail / model ok / model fail / queue / cancel.
    let create_body = json!({
        "requestId":"req-audit-create","deviceId":"dev-diff","workspaceId":"ws-1","timeoutMs":5000
    });
    let create_status = audit_diff_command(
        &http,
        &go.url,
        &rust.url,
        &go_access,
        &rust_access,
        &mut go_connector,
        &mut rust_connector,
        "/v1/mobile/sessions",
        &create_body,
        "session.create",
        |_| Ok(json!({"sessionId":"ses-audit-created","workspaceId":"ws-1"})),
    )
    .await
    .0;
    assert_eq!(create_status, 201);

    let prompt_ok_body = json!({
        "requestId":"req-audit-prompt-ok","deviceId":"dev-diff","workspaceId":"ws-1",
        "mode":"queue","text":"DIFF_AUDIT_SECRET_PROMPT_TEXT","timeoutMs":5000
    });
    let prompt_ok_status = audit_diff_command(
        &http,
        &go.url,
        &rust.url,
        &go_access,
        &rust_access,
        &mut go_connector,
        &mut rust_connector,
        "/v1/mobile/sessions/ses-1/prompt",
        &prompt_ok_body,
        "session.prompt",
        |cmd| Ok(json!({"requestId": cmd["requestId"], "status":"accepted"})),
    )
    .await
    .0;
    assert_eq!(prompt_ok_status, 200);

    let prompt_fail_body = json!({
        "requestId":"req-audit-prompt-fail","deviceId":"dev-diff","workspaceId":"ws-1",
        "mode":"queue","text":"second text","timeoutMs":5000
    });
    let prompt_fail_status = audit_diff_command(
        &http,
        &go.url,
        &rust.url,
        &go_access,
        &rust_access,
        &mut go_connector,
        &mut rust_connector,
        "/v1/mobile/sessions/ses-1/prompt",
        &prompt_fail_body,
        "session.prompt",
        |_| Err(("session-not-found", "SESSION_ERR_SECRET_DIFF_CANARY")),
    )
    .await
    .0;
    assert_eq!(prompt_fail_status, 502);

    let model_ok_body = json!({
        "requestId":"req-audit-model-ok","deviceId":"dev-diff","workspaceId":"ws-1",
        "provider":"deepseek","model":"deepseek-reasoner","reasoningEffort":"high","timeoutMs":5000
    });
    let model_ok_status = audit_diff_command(
        &http,
        &go.url,
        &rust.url,
        &go_access,
        &rust_access,
        &mut go_connector,
        &mut rust_connector,
        "/v1/mobile/sessions/ses-1/model",
        &model_ok_body,
        "session.model.select",
        |cmd| {
            Ok(json!({
                "sessionId":"ses-1",
                "requestId": cmd["requestId"],
                "selected":{"provider":"deepseek","model":"deepseek-reasoner","reasoningEffort":"high"}
            }))
        },
    )
    .await
    .0;
    assert_eq!(model_ok_status, 200);

    let model_fail_body = json!({
        "requestId":"req-audit-model-fail","deviceId":"dev-diff","workspaceId":"ws-1",
        "provider":"deepseek","model":"missing-model","timeoutMs":5000
    });
    let model_fail_status = audit_diff_command(
        &http,
        &go.url,
        &rust.url,
        &go_access,
        &rust_access,
        &mut go_connector,
        &mut rust_connector,
        "/v1/mobile/sessions/ses-1/model",
        &model_fail_body,
        "session.model.select",
        |_| Err(("model_unavailable", "model unavailable")),
    )
    .await
    .0;
    assert_eq!(model_fail_status, 409);

    let queue_body = json!({
        "requestId":"req-audit-queue","deviceId":"dev-diff","workspaceId":"ws-1",
        "itemId":"item-1","action":"remove"
    });
    let queue_status = audit_diff_command(
        &http,
        &go.url,
        &rust.url,
        &go_access,
        &rust_access,
        &mut go_connector,
        &mut rust_connector,
        "/v1/mobile/sessions/ses-1/queue",
        &queue_body,
        "session.queue.update",
        |_| Ok(json!({"accepted": true})),
    )
    .await
    .0;
    assert_eq!(queue_status, 200);

    let cancel_body = json!({
        "requestId":"req-audit-cancel","deviceId":"dev-diff","workspaceId":"ws-1","timeoutMs":5000
    });
    let cancel_status = audit_diff_command(
        &http,
        &go.url,
        &rust.url,
        &go_access,
        &rust_access,
        &mut go_connector,
        &mut rust_connector,
        "/v1/mobile/sessions/ses-1/cancel",
        &cancel_body,
        "session.cancel",
        |_| Ok(json!({"cancelled": true})),
    )
    .await
    .0;
    assert_eq!(cancel_status, 200);

    // 3. Interaction decision on both.
    send_interaction(&mut go_connector, "int-audit-diff").await;
    send_interaction(&mut rust_connector, "int-audit-diff").await;
    let _ = wait_interactions(&http, &go.url, &go_access, 1).await;
    let _ = wait_interactions(&http, &rust.url, &rust_access, 1).await;
    let decision_body =
        json!({"requestId":"req-audit-decision","decision":"allow-once","answers":[]});
    let decision_status = audit_diff_command(
        &http,
        &go.url,
        &rust.url,
        &go_access,
        &rust_access,
        &mut go_connector,
        &mut rust_connector,
        "/v1/mobile/interactions/int-audit-diff/decision",
        &decision_body,
        "interaction.respond",
        |_| Ok(json!({"accepted": true, "interactionId":"int-audit-diff"})),
    )
    .await
    .0;
    assert_eq!(decision_status, 200);

    // 4. pair.grants.update (unchanged scopes -> success on both).
    let go_grants = control_request(
        &mut go_connector,
        "req-audit-grants",
        "pair.updateGrants",
        json!({
            "workspaces":[{"id":"ws-1","name":"Workspace","path":"/workspace"}],
            "scopes":["read","prompt","approve","cancel"]
        }),
    )
    .await;
    let rust_grants = control_request(
        &mut rust_connector,
        "req-audit-grants",
        "pair.updateGrants",
        json!({
            "workspaces":[{"id":"ws-1","name":"Workspace","path":"/workspace"}],
            "scopes":["read","prompt","approve","cancel"]
        }),
    )
    .await;
    assert_eq!(go_grants["type"], "result", "{go_grants}");
    assert_eq!(rust_grants["type"], "result", "{rust_grants}");

    // 5. Pairing code HTTP + pair.start / pair.authorize + pair.start reuse error.
    let go_code = create_pairing_code(&http, &go.url).await;
    let rust_code = create_pairing_code(&http, &rust.url).await;
    let (go_pair_ws, _, go_complete) = pair_device(&go.url, &go_code, "req-audit-pair").await;
    let (rust_pair_ws, _, rust_complete) =
        pair_device(&rust.url, &rust_code, "req-audit-pair").await;
    let go_paired_dev = go_complete["deviceId"].as_str().expect("go dev").to_owned();
    let rust_paired_dev = rust_complete["deviceId"]
        .as_str()
        .expect("rust dev")
        .to_owned();
    drop(go_pair_ws);
    drop(rust_pair_ws);

    let go_reuse = reuse_pairing_code(&go.url, &go_code).await;
    let rust_reuse = reuse_pairing_code(&rust.url, &rust_code).await;
    assert_eq!(go_reuse["error"]["code"], "pairing_code_used");
    assert_eq!(rust_reuse["error"]["code"], "pairing_code_used");

    // 6. Refresh (success + invalid failure), then mobile logout, then admin login/logout.
    for (base, refresh) in [(&go.url, &go_refresh), (&rust.url, &rust_refresh)] {
        let refreshed = http
            .post(format!("{base}/v1/mobile/auth/refresh"))
            .json(&json!({"refreshToken": refresh}))
            .send()
            .await
            .expect("refresh");
        assert_eq!(refreshed.status(), 200);
    }
    for side_base in [&go.url, &rust.url] {
        let bad_refresh = http
            .post(format!("{side_base}/v1/mobile/auth/refresh"))
            .json(&json!({"refreshToken": "BAD_REFRESH_TOKEN_DIFF_CANARY"}))
            .send()
            .await
            .expect("bad refresh");
        assert_eq!(bad_refresh.status(), 401);
    }

    // Re-login mobile to get a fresh access token (refresh grace kept old refresh valid,
    // and a fresh login gives deterministic access for logout on both sides).
    let go_logout_login = login(&http, &go.url).await;
    let rust_logout_login = login(&http, &rust.url).await;
    let go_logout_access = go_logout_login["accessToken"]
        .as_str()
        .expect("logout access")
        .to_owned();
    let rust_logout_access = rust_logout_login["accessToken"]
        .as_str()
        .expect("logout access")
        .to_owned();
    let go_logout_mob = go_logout_login["mobileDeviceId"]
        .as_str()
        .expect("logout mob")
        .to_owned();
    let rust_logout_mob = rust_logout_login["mobileDeviceId"]
        .as_str()
        .expect("logout mob")
        .to_owned();
    for (base, token) in [
        (&go.url, &go_logout_access),
        (&rust.url, &rust_logout_access),
    ] {
        let logout = http
            .post(format!("{base}/v1/mobile/auth/logout"))
            .bearer_auth(token)
            .send()
            .await
            .expect("mobile logout");
        assert_eq!(logout.status(), 204);
    }

    for side_base in [&go.url, &rust.url] {
        let wrong_admin = http
            .post(format!("{side_base}/v1/admin/auth/login"))
            .json(&json!({"email":"diff@example.test","password":"WRONG_ADMIN_PW_CANARY_DIFF"}))
            .send()
            .await
            .expect("wrong admin login");
        assert_eq!(wrong_admin.status(), 401);
    }
    let go_admin_login = http
        .post(format!("{}/v1/admin/auth/login", go.url))
        .json(&json!({"email":"diff@example.test","password":"correct-password"}))
        .send()
        .await
        .expect("go admin login");
    assert_eq!(go_admin_login.status(), 200);
    let go_admin_token = go_admin_login.json::<Value>().await.expect("go admin json")["token"]
        .as_str()
        .expect("go admin token")
        .to_owned();
    let rust_admin_login = http
        .post(format!("{}/v1/admin/auth/login", rust.url))
        .json(&json!({"email":"diff@example.test","password":"correct-password"}))
        .send()
        .await
        .expect("rust admin login");
    assert_eq!(rust_admin_login.status(), 200);
    let rust_admin_token = rust_admin_login
        .json::<Value>()
        .await
        .expect("rust admin json")["token"]
        .as_str()
        .expect("rust admin token")
        .to_owned();
    for (base, token) in [(&go.url, &go_admin_token), (&rust.url, &rust_admin_token)] {
        let admin_logout = http
            .post(format!("{base}/v1/admin/auth/logout"))
            .bearer_auth(token)
            .send()
            .await
            .expect("admin logout");
        assert_eq!(admin_logout.status(), 204);
    }

    // HTTP /v1/admin/audit filtering works identically on both.
    for side_base in [&go.url, &rust.url] {
        let audit = http
            .get(format!(
                "{side_base}/v1/admin/audit?action=mobile.session.prompt&deviceId=dev-diff"
            ))
            .bearer_auth("differential-only")
            .send()
            .await
            .expect("audit query");
        assert_eq!(audit.status(), 200);
        let audit: Value = audit.json().await.expect("audit json");
        assert_eq!(audit["total"], 2, "{audit}");
        assert!(
            audit["entries"]
                .as_array()
                .expect("entries")
                .iter()
                .all(|entry| entry["deviceId"] == "dev-diff"
                    && entry["action"] == "mobile.session.prompt")
        );
    }

    go_connector.close(None).await.ok();
    rust_connector.close(None).await.ok();

    // Compare exact audit rows across Go and Rust (excluding occurred_at/id).
    let go_url = go_db.database_url();
    let rust_url = rust_db.database_url();

    // Mobile login success rows (2 logins per side, all user:usr-diff; device ids normalized).
    let mut go_login_success =
        load_domain_audit_rows(&go_url, "action='mobile.login' AND result='success'").await;
    let mut rust_login_success =
        load_domain_audit_rows(&rust_url, "action='mobile.login' AND result='success'").await;
    assert_eq!(go_login_success.len(), 2);
    assert_eq!(rust_login_success.len(), 2);
    for (rows, mobs) in [
        (&mut go_login_success, [&go_mob, &go_logout_mob]),
        (&mut rust_login_success, [&rust_mob, &rust_logout_mob]),
    ] {
        for row in rows.iter_mut() {
            if mobs
                .iter()
                .any(|mob| row.3.as_deref() == Some(mob.as_str()))
            {
                row.3 = Some("<mobile-device>".to_owned());
            }
        }
        rows.sort_by_key(|row| row.3.clone());
    }
    assert_eq!(go_login_success, rust_login_success);

    // Mobile login failure rows: 2 unauthorized (anonymous) + 1 forbidden (usr-disabled-diff).
    let mut go_login_err =
        load_domain_audit_rows(&go_url, "action='mobile.login' AND result='error'").await;
    let mut rust_login_err =
        load_domain_audit_rows(&rust_url, "action='mobile.login' AND result='error'").await;
    go_login_err.sort_by(|a, b| format!("{:?}", a).cmp(&format!("{:?}", b)));
    rust_login_err.sort_by(|a, b| format!("{:?}", a).cmp(&format!("{:?}", b)));
    assert_eq!(go_login_err.len(), 3);
    assert_eq!(go_login_err, rust_login_err);

    for action in [
        "mobile.session.create",
        "mobile.session.prompt",
        "mobile.session.model.select",
        "mobile.session.queue.remove",
        "mobile.session.cancel",
        "mobile.interaction.decide",
        "admin.login",
        "admin.logout",
        "pairing_code.create",
        "pair.grants.update",
    ] {
        let condition = format!("action='{action}'");
        let go_rows = load_domain_audit_rows(&go_url, &condition).await;
        let rust_rows = load_domain_audit_rows(&rust_url, &condition).await;
        assert!(!go_rows.is_empty(), "no Go rows for {action}");
        assert_eq!(
            go_rows, rust_rows,
            "Go/Rust audit mismatch for action {action}"
        );
    }

    // Refresh success (normalize mobile device id) + refresh failure exact match.
    let mut go_refresh_rows =
        load_domain_audit_rows(&go_url, "action='mobile.token.refresh'").await;
    let mut rust_refresh_rows =
        load_domain_audit_rows(&rust_url, "action='mobile.token.refresh'").await;
    assert_eq!(go_refresh_rows.len(), 2);
    assert_eq!(rust_refresh_rows.len(), 2);
    normalize_audit_mobile_devices(&mut go_refresh_rows, &go_mob);
    normalize_audit_mobile_devices(&mut rust_refresh_rows, &rust_mob);
    assert_eq!(go_refresh_rows, rust_refresh_rows);

    // Mobile logout success (normalize logged-out device id).
    let mut go_logout_rows = load_domain_audit_rows(&go_url, "action='mobile.logout'").await;
    let mut rust_logout_rows = load_domain_audit_rows(&rust_url, "action='mobile.logout'").await;
    assert_eq!(go_logout_rows.len(), 1);
    assert_eq!(rust_logout_rows.len(), 1);
    normalize_audit_mobile_devices(&mut go_logout_rows, &go_logout_mob);
    normalize_audit_mobile_devices(&mut rust_logout_rows, &rust_logout_mob);
    assert_eq!(go_logout_rows, rust_logout_rows);

    // Pairing start/authorize success (normalize paired device id).
    let go_pair_ok = load_domain_audit_rows(
        &go_url,
        "action IN ('pair.start','pair.authorize') AND result <> 'error'",
    )
    .await;
    let rust_pair_ok = load_domain_audit_rows(
        &rust_url,
        "action IN ('pair.start','pair.authorize') AND result <> 'error'",
    )
    .await;
    assert_eq!(go_pair_ok.len(), 2, "{go_pair_ok:?}");
    let norm_pair = |mut rows: Vec<DomainAuditTuple>, dev: &str| {
        for row in rows.iter_mut() {
            if row.3.as_deref() == Some(dev) {
                row.3 = Some("<paired-dev>".to_owned());
            }
        }
        rows.sort_by_key(|row| row.1.clone());
        rows
    };
    assert_eq!(
        norm_pair(go_pair_ok, &go_paired_dev),
        norm_pair(rust_pair_ok, &rust_paired_dev)
    );

    // Pairing reuse error rows: requestId/errorCode/result/actor/sourceIp/details match Go.
    let reuse_err_sql = "action='pair.start' AND result='error'";
    let go_start_err = load_domain_audit_rows(&go_url, reuse_err_sql).await;
    let rust_start_err = load_domain_audit_rows(&rust_url, reuse_err_sql).await;
    assert_eq!(go_start_err.len(), 1);
    assert_eq!(rust_start_err.len(), 1);
    let go_err_shape = (
        &go_start_err[0].0,
        &go_start_err[0].1,
        &go_start_err[0].2,
        &go_start_err[0].5,
        &go_start_err[0].6,
        &go_start_err[0].7,
        &go_start_err[0].8,
    );
    let rust_err_shape = (
        &rust_start_err[0].0,
        &rust_start_err[0].1,
        &rust_start_err[0].2,
        &rust_start_err[0].5,
        &rust_start_err[0].6,
        &rust_start_err[0].7,
        &rust_start_err[0].8,
    );
    assert_eq!(go_err_shape, rust_err_shape);

    // Secret exclusion on both databases.
    assert_domain_audit_no_secrets(
        &go_url,
        &[
            "DIFF_AUDIT_SECRET_PROMPT_TEXT",
            "SESSION_ERR_SECRET_DIFF_CANARY",
            "WRONG_MOBILE_PW_CANARY_DIFF",
            "WRONG_ADMIN_PW_CANARY_DIFF",
            "disabled-diff-password",
            "BAD_REFRESH_TOKEN_DIFF_CANARY",
            &go_code,
            &go_refresh,
            &go_access,
            &go_admin_token,
            "differential-only",
        ],
    )
    .await;
    assert_domain_audit_no_secrets(
        &rust_url,
        &[
            "DIFF_AUDIT_SECRET_PROMPT_TEXT",
            "SESSION_ERR_SECRET_DIFF_CANARY",
            "WRONG_MOBILE_PW_CANARY_DIFF",
            "WRONG_ADMIN_PW_CANARY_DIFF",
            "disabled-diff-password",
            "BAD_REFRESH_TOKEN_DIFF_CANARY",
            &rust_code,
            &rust_refresh,
            &rust_access,
            &rust_admin_token,
            "differential-only",
        ],
    )
    .await;

    // Cross-binary audit table interop / Go rollback reading Rust audit rows.
    go.stop();
    rust.stop();
    let mut go_rollback = ServerProcess::start(&rust_db, &go_binary, false).await;
    let go_reads_rust = http
        .get(format!(
            "{}/v1/admin/audit?action=pair.grants.update&deviceId=dev-diff",
            go_rollback.url
        ))
        .bearer_auth("differential-only")
        .send()
        .await
        .expect("Go reading Rust audit");
    assert_eq!(go_reads_rust.status(), 200);
    let go_reads_rust: Value = go_reads_rust.json().await.expect("json");
    assert_eq!(go_reads_rust["total"], 1);
    assert_eq!(go_reads_rust["entries"][0]["actor"], "connector");
    assert_eq!(go_reads_rust["entries"][0]["action"], "pair.grants.update");
    go_rollback.stop();

    // Fresh Rust login before rollback, then Go on Rust DB authenticates it and reads audit.
    let mut rust_restart = ServerProcess::start(&rust_db, &rust_binary, true).await;
    let fresh_rust_login = login(&http, &rust_restart.url).await;
    let fresh_rust_access = fresh_rust_login["accessToken"]
        .as_str()
        .expect("fresh rust access")
        .to_owned();
    rust_restart.stop();
    let mut go_rollback_final = ServerProcess::start(&rust_db, &go_binary, false).await;
    let rollback_me = http
        .get(format!("{}/v1/mobile/me", go_rollback_final.url))
        .bearer_auth(&fresh_rust_access)
        .send()
        .await
        .expect("Go rollback mobile me");
    assert_eq!(rollback_me.status(), 200);
    let rollback_audit = http
        .get(format!(
            "{}/v1/admin/audit?action=mobile.interaction.decide",
            go_rollback_final.url
        ))
        .bearer_auth("differential-only")
        .send()
        .await
        .expect("Go rollback audit query");
    assert_eq!(rollback_audit.status(), 200);
    assert_eq!(
        rollback_audit.json::<Value>().await.expect("json")["total"],
        1
    );
    go_rollback_final.stop();

    // Reverse direction: Rust on Go's database reads Go's audit rows identically.
    let mut rust_on_go_db = ServerProcess::start(&go_db, &rust_binary, true).await;
    let rust_reads_go = http
        .get(format!(
            "{}/v1/admin/audit?action=mobile.session.prompt&deviceId=dev-diff",
            rust_on_go_db.url
        ))
        .bearer_auth("differential-only")
        .send()
        .await
        .expect("Rust reading Go audit");
    assert_eq!(rust_reads_go.status(), 200);
    let rust_reads_go: Value = rust_reads_go.json().await.expect("json");
    assert_eq!(rust_reads_go["total"], 2);
    rust_on_go_db.stop();

    go_db.cleanup().await;
    rust_db.cleanup().await;
}

/// Runs the critical real-binary durable recovery chains under the existing CI
/// `go_differential` invocation (`DSH_CONNECT_REQUIRE_DIFFERENTIAL=1`) without
/// duplicating every standalone `durable_recovery` scenario a second time.
#[cfg(unix)]
#[tokio::test]
async fn go_rust_durable_recovery_sigkill_and_go_takeover_key_chains() {
    support::durable_recovery::sigkill_unknown_prompt_replays_502_without_transport_reexecution()
        .await;
    support::durable_recovery::rust_unknown_go_takeover_then_back_to_rust_replays_terminals().await;
}
