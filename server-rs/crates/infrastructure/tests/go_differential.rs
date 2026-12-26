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
    let mut go_pending = wait_interactions(&http, &go.url, &go_access, 1).await;
    let mut rust_pending = wait_interactions(&http, &rust.url, &rust_access, 1).await;
    go_pending["interactions"][0]["expiresAt"] = Value::String("normalized".to_owned());
    rust_pending["interactions"][0]["expiresAt"] = Value::String("normalized".to_owned());
    assert_eq!(go_pending, rust_pending);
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
    }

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
"#,
                quote(&test.database_url()),
                address,
                address,
                quote(&attachment_dir.to_string_lossy()),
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
    let today = OffsetDateTime::now_utc().date();
    let created_at = today
        .with_time(time::Time::MIDNIGHT)
        .assume_utc()
        .format(&Rfc3339)
        .expect("createdAt");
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
                "sessionId": "ses-1",
                "kind": "interaction.request",
                "occurredAt": created_at,
                "data": {
                    "interactionId": interaction_id,
                    "kind": "approval",
                    "deviceId": "dev-diff",
                    "sessionId": "ses-1",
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
