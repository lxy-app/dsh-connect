//! Process-level E2E for the `dsh-connect` CLI against real Go and Rust Server
//! binaries backed by isolated PostgreSQL 18 databases (never stopping the cluster).
//!
//! Required environment to execute (otherwise explicitly skipped unless required):
//! - `DSH_CONNECT_TEST_DATABASE_URL` (PostgreSQL 18 admin/base URL)
//! - Go Server binary: `DSH_CONNECT_GO_SERVER_BINARY` or `.tmp/dsh-connect-go-server-differential`
//! - Rust Server binary: `DSH_CONNECT_RUST_SERVER_BINARY` or `server-rs/target/debug/dsh-connect-server`
//! - CLI debug binary: `DSH_CONNECT_CLI_BINARY` or `server-rs/target/debug/dsh-connect`
//!
//! With `REQUIRE_DIFFERENTIAL=1` (or `DSH_CONNECT_REQUIRE_DIFFERENTIAL=1`), any missing
//! Go/Rust Server or CLI binary fails the test instead of skipping.

use std::{
    env,
    net::TcpListener,
    path::{Path, PathBuf},
};

use serde_json::{Value, json};
use sqlx::postgres::{PgPool, PgPoolOptions};

mod support;

#[path = "support/cli_server.rs"]
mod cli_server_support;

use cli_server_support::{
    BinarySet, CliEnv, CliOutput, ExpectedFailure, ServerCredentials, ServerFlavor, ServerProcess,
    assert_failure_envelope, assert_no_keys, assert_no_secrets, assert_success_envelope,
    assert_zero_connections, check_required_binaries, prepare_database, run_cli_process,
    run_cli_with_open_stdin, unique_suffix,
};
use support::{TestDatabase, configured_postgres};

#[tokio::test]
async fn cli_process_e2e_against_real_go_server_and_pg18() {
    run_against_real_server(ServerFlavor::Go).await;
}

#[tokio::test]
async fn cli_process_e2e_against_real_rust_server_and_pg18() {
    run_against_real_server(ServerFlavor::Rust).await;
}

#[test]
fn binary_requirement_policy_covers_each_missing_binary() {
    let existing = env::current_exe().expect("current test executable path");
    let nonexistent = existing.with_file_name(format!(
        "definitely-missing-dsh-connect-binary-{}",
        unique_suffix("require-gate")
    ));
    assert!(!nonexistent.exists());

    let all_present = BinarySet {
        go_server: existing.clone(),
        rust_server: existing.clone(),
        cli: existing.clone(),
    };
    assert_eq!(check_required_binaries(&all_present, true), Ok(true));

    for label in ["go", "rust", "cli"] {
        let missing_one = BinarySet {
            go_server: if label == "go" {
                nonexistent.clone()
            } else {
                existing.clone()
            },
            rust_server: if label == "rust" {
                nonexistent.clone()
            } else {
                existing.clone()
            },
            cli: if label == "cli" {
                nonexistent.clone()
            } else {
                existing.clone()
            },
        };
        let strict = check_required_binaries(&missing_one, true);
        assert!(
            strict.is_err(),
            "REQUIRE_DIFFERENTIAL=1 must fail when {label} binary is missing"
        );
        assert_eq!(
            check_required_binaries(&missing_one, false),
            Ok(false),
            "optional mode must explicitly skip when {label} binary is missing"
        );
    }
}

fn repo_root() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(3)
        .expect("repository root above server-rs/crates/infrastructure")
}

fn env_path(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

async fn run_against_real_server(flavor: ServerFlavor) {
    let require = ["REQUIRE_DIFFERENTIAL", "DSH_CONNECT_REQUIRE_DIFFERENTIAL"]
        .iter()
        .any(|key| env::var(key).as_deref() == Ok("1"));
    let root = repo_root();
    let candidates = BinarySet {
        go_server: env_path("DSH_CONNECT_GO_SERVER_BINARY")
            .unwrap_or_else(|| root.join(".tmp/dsh-connect-go-server-differential")),
        rust_server: env_path("DSH_CONNECT_RUST_SERVER_BINARY")
            .unwrap_or_else(|| root.join("server-rs/target/debug/dsh-connect-server")),
        cli: env_path("DSH_CONNECT_CLI_BINARY")
            .unwrap_or_else(|| root.join("server-rs/target/debug/dsh-connect")),
    };
    let present = match check_required_binaries(&candidates, require) {
        Ok(present) => present,
        Err(error) => panic!("{error}"),
    };
    if !present {
        eprintln!(
            "CLI {} process E2E skipped; missing Go/Rust Server or CLI binary (build debug binaries or set DSH_CONNECT_GO_SERVER_BINARY / DSH_CONNECT_RUST_SERVER_BINARY / DSH_CONNECT_CLI_BINARY)",
            flavor.label()
        );
        return;
    }

    let Some(base) = configured_postgres() else {
        if require {
            panic!(
                "REQUIRE_DIFFERENTIAL=1 requires DSH_CONNECT_TEST_DATABASE_URL for PostgreSQL 18"
            );
        }
        return;
    };

    let label = flavor.label();
    let suffix = unique_suffix(label);
    let credentials = ServerCredentials {
        owner_email: format!("cli-owner-{label}-{suffix}@example.test"),
        owner_password: format!("Owner-Pw-{suffix}-A9x!"),
        bootstrap_token: format!("boot-e2e-{suffix}"),
    };
    let server_binary = match flavor {
        ServerFlavor::Go => &candidates.go_server,
        ServerFlavor::Rust => &candidates.rust_server,
    };

    let test_db = prepare_database(&base).await;
    let mut server = ServerProcess::start(&test_db, flavor, server_binary, &credentials).await;
    let server_url = server.url.clone();
    let server_url_ref = server_url.as_str();
    let home_dir = server.work_dir.join("cli-home");

    let secrets = std::cell::RefCell::new(vec![
        credentials.owner_password.clone(),
        credentials.bootstrap_token.clone(),
    ]);

    let harness = CliEnv {
        binary: &candidates.cli,
        server_url: server_url_ref,
        home_dir: &home_dir,
    };

    // 1. Real `auth login --print-token` with password on stdin -> real `adm_` token.
    let owner_password_stdin = format!("{}\n", credentials.owner_password);
    let login_out = run_cli_process(
        &harness,
        &[
            "auth",
            "login",
            "--email",
            &credentials.owner_email,
            "--password-stdin",
            "--print-token",
        ],
        &[],
        owner_password_stdin.as_str(),
    );
    let login_data = assert_success_envelope(&login_out, "auth.login", server_url_ref);
    assert_no_secrets("auth.login stderr", &login_out.stderr, &secrets.borrow());
    assert_no_secrets(
        "auth.login stdout password",
        &login_out.stdout,
        &secrets.borrow()[..1],
    );
    assert_eq!(login_data["tokenPrinted"], json!(true));
    assert_eq!(login_data["credentialStored"], json!(false));
    assert_eq!(login_data["user"]["email"], json!(credentials.owner_email));
    assert_eq!(login_data["user"]["role"], json!("owner"));
    assert!(
        login_data["expiresAt"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );
    let admin_token = login_data["token"]
        .as_str()
        .expect("printed login token string")
        .to_owned();
    assert!(
        admin_token.starts_with("adm_") && admin_token.len() >= 16,
        "login must issue a real adm_ token"
    );
    assert!(!login_out.stderr.contains(&admin_token));
    secrets.borrow_mut().push(admin_token.clone());

    let auth_env = vec![("DSH_CONNECT_TOKEN".to_owned(), admin_token.clone())];
    let cli_ok = |args: &[&str], stdin_text: &str, expected_cmd: &str| -> Value {
        let out = run_cli_process(&harness, args, &auth_env, stdin_text);
        let data = assert_success_envelope(&out, expected_cmd, server_url_ref);
        let known = secrets.borrow();
        assert_no_secrets("CLI stdout", &out.stdout, known.as_slice());
        assert_no_secrets("CLI stderr", &out.stderr, known.as_slice());
        assert_no_keys(&data, &["passwordHash", "password_hash", "codeHash"]);
        data
    };
    let cli_expect_err =
        |args: &[&str], stdin_text: &str, command: &str, expected: &ExpectedFailure| -> Value {
            let out = run_cli_process(&harness, args, &auth_env, stdin_text);
            let error = assert_failure_envelope(&out, command, expected);
            let known = secrets.borrow();
            assert_no_secrets("CLI failure stderr", &out.stderr, known.as_slice());
            assert_no_secrets("CLI failure stdout", &out.stdout, known.as_slice());
            error
        };

    // 2. `auth status` and read-only commands: JSON envelope, exit 0, empty stderr.
    let status_data = cli_ok(&["auth", "status"], "", "auth.status");
    assert_eq!(status_data["credentialSource"], json!("env"));
    assert_eq!(status_data["user"]["email"], json!(credentials.owner_email));
    assert_eq!(status_data["user"]["role"], json!("owner"));

    // Also verify global `--server` flag works alongside DSH_CONNECT_URL in env.
    let flag_out = run_cli_process(
        &harness,
        &["--server", server_url_ref, "auth", "status"],
        &auth_env,
        "",
    );
    let flag_data = assert_success_envelope(&flag_out, "auth.status", server_url_ref);
    assert_eq!(flag_data["user"]["email"], json!(credentials.owner_email));
    assert_no_secrets("auth status --server", &flag_out.stdout, &secrets.borrow());

    let overview_data = cli_ok(&["overview"], "", "overview");
    assert!(overview_data.is_object());

    let initial_users = cli_ok(&["users", "list"], "", "users.list");
    assert_eq!(initial_users["users"].as_array().map(Vec::len), Some(1));
    assert_eq!(
        initial_users["users"][0]["email"],
        json!(credentials.owner_email)
    );

    let devices_data = cli_ok(&["devices", "list"], "", "devices.list");
    assert!(devices_data["devices"].is_array());

    let sessions_data = cli_ok(&["sessions", "list"], "", "sessions.list");
    assert!(sessions_data["sessions"].is_array());

    let policies_data = cli_ok(&["policies", "list"], "", "policies.list");
    assert!(policies_data.is_object());

    let settings_data = cli_ok(&["settings", "get"], "", "settings.get");
    assert!(settings_data.is_object());

    let initial_policy = cli_ok(&["approval-policy", "get"], "", "approval-policy.get");
    assert!(
        initial_policy["revision"]
            .as_i64()
            .is_some_and(|rev| rev >= 1)
    );
    assert!(initial_policy["remoteEnabled"].is_boolean());
    assert!(initial_policy["ttlSeconds"].is_i64());

    let initial_invitations = cli_ok(&["invitations", "list"], "", "invitations.list");
    assert_eq!(
        initial_invitations["invitations"].as_array().map(Vec::len),
        Some(0)
    );

    // 3. Negative process exit/stdout/stderr checks and secret non-leakage.
    let bogus_token = format!("adm_invalid_{suffix}0123456789abcdef");
    let bad_token_out = run_cli_process(
        &harness,
        &["auth", "status"],
        &[("DSH_CONNECT_TOKEN".to_owned(), bogus_token.clone())],
        "",
    );
    assert_failure_envelope(
        &bad_token_out,
        "auth.status",
        &ExpectedFailure {
            exit_code: 5,
            kind: "auth",
            http_status: Some(401),
            code: None,
        },
    );
    assert!(!bad_token_out.stdout.contains(&bogus_token));
    assert!(!bad_token_out.stderr.contains(&bogus_token));
    assert_no_secrets("bad token stderr", &bad_token_out.stderr, &secrets.borrow());

    let wrong_password = format!("Wrong-Pw-{suffix}-never-real");
    let wrong_password_stdin = format!("{wrong_password}\n");
    let bad_login_out = run_cli_process(
        &harness,
        &[
            "auth",
            "login",
            "--email",
            &credentials.owner_email,
            "--password-stdin",
        ],
        &[],
        wrong_password_stdin.as_str(),
    );
    assert_failure_envelope(
        &bad_login_out,
        "auth.login",
        &ExpectedFailure {
            exit_code: 5,
            kind: "auth",
            http_status: Some(401),
            code: None,
        },
    );
    assert!(!bad_login_out.stderr.contains(&wrong_password));
    assert_no_secrets(
        "failed login stderr",
        &bad_login_out.stderr,
        &secrets.borrow(),
    );

    let plaintext_flag_token = format!("adm_argv_leak_{suffix}_99887766");
    let plaintext_flag_out = run_cli_process(
        &harness,
        &["overview", &format!("--token={plaintext_flag_token}")],
        &[],
        "",
    );
    let flag_error = assert_failure_envelope(
        &plaintext_flag_out,
        "overview",
        &ExpectedFailure {
            exit_code: 2,
            kind: "usage",
            http_status: None,
            code: Some("plaintext_token_forbidden"),
        },
    );
    assert!(flag_error["message"].is_string());
    assert!(!plaintext_flag_out.stderr.contains(&plaintext_flag_token));
    assert_no_secrets(
        "plaintext token stderr",
        &plaintext_flag_out.stderr,
        &secrets.borrow(),
    );

    // 4. Missing `--yes` on a loopback probe listener: zero TCP requests AND zero stdin reads.
    assert_missing_yes_zero_requests(&harness, &auth_env, &secrets.borrow());

    // 5. Users write confirmation gate + create/list/delete on the real Server.
    let member_email = format!("cli-member-{label}-{suffix}@example.test");
    let member_password = format!("Member-Pw-{suffix}-Q7z!");
    secrets.borrow_mut().push(member_password.clone());

    let user_create_args = [
        "users",
        "create",
        "--email",
        member_email.as_str(),
        "--display-name",
        "CLI E2E Member",
        "--role",
        "member",
        "--password-stdin",
    ];
    cli_expect_err(
        &user_create_args,
        &member_password,
        "users.create",
        &confirmation_error(),
    );
    let users_after_gate = cli_ok(&["users", "list"], "", "users.list");
    assert_eq!(users_after_gate["users"].as_array().map(Vec::len), Some(1));

    let mut confirmed_create = user_create_args.to_vec();
    confirmed_create.push("--yes");
    let member_password_stdin = format!("{member_password}\n");
    let created_user = cli_ok(
        &confirmed_create,
        member_password_stdin.as_str(),
        "users.create",
    );
    assert_eq!(created_user["email"], json!(member_email));
    assert_eq!(created_user["displayName"], json!("CLI E2E Member"));
    assert_eq!(created_user["role"], json!("member"));
    assert_eq!(created_user["status"], json!("active"));
    assert_no_keys(&created_user, &["password", "passwordHash"]);
    let user_id = created_user["id"]
        .as_str()
        .expect("created user id")
        .to_owned();
    assert!(!user_id.is_empty());

    let users_with_member = cli_ok(&["users", "list"], "", "users.list");
    let listed = users_with_member["users"]
        .as_array()
        .expect("users array")
        .iter()
        .find(|entry| entry["id"] == json!(user_id))
        .expect("created user listed on real Server");
    assert_eq!(listed["email"], json!(member_email));
    assert_eq!(listed["role"], json!("member"));

    cli_expect_err(
        &["users", "delete", user_id.as_str()],
        "",
        "users.delete",
        &confirmation_error(),
    );
    let still_there = cli_ok(&["users", "list"], "", "users.list");
    assert_eq!(still_there["users"].as_array().map(Vec::len), Some(2));

    let deleted = cli_ok(
        &["users", "delete", user_id.as_str(), "--yes"],
        "",
        "users.delete",
    );
    assert!(deleted.is_null(), "204 user delete maps to data:null");

    let after_delete = cli_ok(&["users", "list"], "", "users.list");
    assert_eq!(after_delete["users"].as_array().map(Vec::len), Some(1));
    assert!(
        after_delete["users"]
            .as_array()
            .expect("users array")
            .iter()
            .all(|entry| entry["id"] != json!(user_id))
    );

    cli_expect_err(
        &["users", "delete", user_id.as_str(), "--yes"],
        "",
        "users.delete",
        &ExpectedFailure {
            exit_code: 7,
            kind: "notfound",
            http_status: Some(404),
            code: None,
        },
    );

    // 6. Invitations create/list/revoke with one-time code protection.
    cli_expect_err(
        &["invitations", "create", "--note", "gated"],
        "",
        "invitations.create",
        &confirmation_error(),
    );
    let inv_after_gate = cli_ok(&["invitations", "list"], "", "invitations.list");
    assert_eq!(
        inv_after_gate["invitations"].as_array().map(Vec::len),
        Some(0)
    );

    let hidden_created = cli_ok(
        &[
            "invitations",
            "create",
            "--expires-in-hours",
            "24",
            "--note",
            "cli-hidden",
            "--yes",
        ],
        "",
        "invitations.create",
    );
    assert_eq!(hidden_created["codePrinted"], json!(false));
    assert!(hidden_created.get("code").is_none());
    assert_no_keys(&hidden_created, &["code", "codeHash"]);
    assert_eq!(hidden_created["invitation"]["status"], json!("active"));
    let hidden_inv_id = hidden_created["invitation"]["invitationId"]
        .as_str()
        .expect("hidden invitation id")
        .to_owned();

    let printed_created = cli_ok(
        &[
            "invitations",
            "create",
            "--expires-in-hours",
            "48",
            "--note",
            "cli-printed",
            "--print-code",
            "--yes",
        ],
        "",
        "invitations.create",
    );
    assert_eq!(printed_created["codePrinted"], json!(true));
    assert_no_keys(&printed_created["invitation"], &["code", "codeHash"]);
    let plaintext_code = printed_created["code"]
        .as_str()
        .expect("printed one-time code")
        .to_owned();
    assert!(plaintext_code.starts_with("DSHC") && plaintext_code.len() >= 24);
    let code_suffix = printed_created["invitation"]["codeSuffix"]
        .as_str()
        .expect("invitation code suffix");
    assert_eq!(code_suffix.len(), 4);
    assert!(plaintext_code.ends_with(code_suffix));
    let printed_inv_id = printed_created["invitation"]["invitationId"]
        .as_str()
        .expect("printed invitation id")
        .to_owned();
    secrets.borrow_mut().push(plaintext_code.clone());

    let inv_listed = cli_ok(&["invitations", "list"], "", "invitations.list");
    assert_no_keys(&inv_listed, &["code", "codeHash"]);
    let invitations_arr = inv_listed["invitations"]
        .as_array()
        .expect("invitations array");
    assert_eq!(invitations_arr.len(), 2);
    for id in [&hidden_inv_id, &printed_inv_id] {
        assert!(invitations_arr.iter().any(|item| {
            item["invitationId"] == json!(id) && item["status"] == json!("active")
        }));
    }

    cli_expect_err(
        &["invitations", "revoke", printed_inv_id.as_str()],
        "",
        "invitations.revoke",
        &confirmation_error(),
    );
    let inv_still_active = cli_ok(&["invitations", "list"], "", "invitations.list");
    assert!(
        inv_still_active["invitations"]
            .as_array()
            .expect("invitations array")
            .iter()
            .any(|item| item["invitationId"] == json!(printed_inv_id)
                && item["status"] == json!("active"))
    );

    for inv_id in [&printed_inv_id, &hidden_inv_id] {
        let revoked = cli_ok(
            &["invitations", "revoke", inv_id.as_str(), "--yes"],
            "",
            "invitations.revoke",
        );
        assert_eq!(revoked["invitationId"], json!(inv_id));
        assert_eq!(revoked["status"], json!("revoked"));
        assert_no_keys(&revoked, &["code", "codeHash"]);
    }
    let inv_final = cli_ok(&["invitations", "list"], "", "invitations.list");
    assert_no_keys(&inv_final, &["code", "codeHash"]);
    assert!(
        inv_final["invitations"]
            .as_array()
            .expect("invitations array")
            .iter()
            .all(|item| item["status"] == json!("revoked"))
    );

    // 7. Approval policy get/update CAS and real HTTP 409 conflict.
    let policy0 = cli_ok(&["approval-policy", "get"], "", "approval-policy.get");
    let rev0 = policy0["revision"].as_i64().expect("initial revision");
    let ttl0 = policy0["ttlSeconds"].as_i64().expect("initial ttlSeconds");
    let ttl_a = if ttl0 == 600 { 900 } else { 600 };
    let ttl_b = if ttl_a == 600 { 900 } else { 600 };

    let rev0_str = rev0.to_string();
    let ttl_a_str = ttl_a.to_string();
    cli_expect_err(
        &[
            "approval-policy",
            "update",
            "--revision",
            rev0_str.as_str(),
            "--ttl-seconds",
            ttl_a_str.as_str(),
        ],
        "",
        "approval-policy.update",
        &confirmation_error(),
    );
    let policy_after_gate = cli_ok(&["approval-policy", "get"], "", "approval-policy.get");
    assert_eq!(policy_after_gate["revision"].as_i64(), Some(rev0));
    assert_eq!(policy_after_gate["ttlSeconds"].as_i64(), Some(ttl0));

    let updated1 = cli_ok(
        &[
            "approval-policy",
            "update",
            "--revision",
            rev0_str.as_str(),
            "--ttl-seconds",
            ttl_a_str.as_str(),
            "--remote-enabled=true",
            "--yes",
        ],
        "",
        "approval-policy.update",
    );
    assert_eq!(updated1["revision"].as_i64(), Some(rev0 + 1));
    assert_eq!(updated1["ttlSeconds"].as_i64(), Some(ttl_a));
    assert_eq!(updated1["remoteEnabled"], json!(true));

    // Stale revision CAS -> HTTP 409 -> CLI exit 8 conflict envelope on stderr.
    let ttl_b_str = ttl_b.to_string();
    cli_expect_err(
        &[
            "approval-policy",
            "update",
            "--revision",
            rev0_str.as_str(),
            "--ttl-seconds",
            ttl_b_str.as_str(),
            "--yes",
        ],
        "",
        "approval-policy.update",
        &ExpectedFailure {
            exit_code: 8,
            kind: "conflict",
            http_status: Some(409),
            code: Some("conflict"),
        },
    );

    let after_conflict = cli_ok(&["approval-policy", "get"], "", "approval-policy.get");
    assert_eq!(after_conflict["revision"].as_i64(), Some(rev0 + 1));
    assert_eq!(after_conflict["ttlSeconds"].as_i64(), Some(ttl_a));

    let rev1_str = (rev0 + 1).to_string();
    let updated2 = cli_ok(
        &[
            "approval-policy",
            "update",
            "--revision",
            rev1_str.as_str(),
            "--ttl-seconds",
            ttl_b_str.as_str(),
            "--yes",
        ],
        "",
        "approval-policy.update",
    );
    assert_eq!(updated2["revision"].as_i64(), Some(rev0 + 2));
    assert_eq!(updated2["ttlSeconds"].as_i64(), Some(ttl_b));

    // 8. Resource cleanup: stop server, verify no secret leaks in server logs, drop isolated DB,
    // and verify temporary config/log directory is removed.
    server.stop();
    let logs = server.read_logs();
    assert_no_secrets("Server process logs", &logs, &secrets.borrow());
    let work_dir = server.work_dir.clone();
    drop(server);
    assert!(!work_dir.exists(), "server work directory must be removed");

    let db_name = database_name_of(&test_db);
    test_db.cleanup().await;
    assert_database_dropped(&base, &db_name).await;

    eprintln!(
        "CLI {} process E2E against real Server + PostgreSQL 18 passed",
        flavor.label()
    );
}

fn confirmation_error() -> ExpectedFailure {
    ExpectedFailure {
        exit_code: 3,
        kind: "confirmation",
        http_status: None,
        code: Some("confirmation_required"),
    }
}

fn assert_missing_yes_zero_requests(
    harness: &CliEnv<'_>,
    auth_env: &[(String, String)],
    secrets: &[String],
) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind zero-request probe listener");
    listener
        .set_nonblocking(true)
        .expect("nonblocking probe listener");
    let probe_url = format!("http://{}", listener.local_addr().expect("probe addr"));
    let probe_harness = CliEnv {
        binary: harness.binary,
        server_url: &probe_url,
        home_dir: harness.home_dir,
    };
    let mut probe_env = auth_env.to_vec();
    probe_env.push(("DSH_CONNECT_URL".to_owned(), probe_url.clone()));

    let gated_cases: Vec<(Vec<&str>, &str)> = vec![
        (
            vec![
                "users",
                "create",
                "--email",
                "never@example.test",
                "--display-name",
                "Never",
                "--role",
                "member",
                "--password-stdin",
            ],
            "users.create",
        ),
        (
            vec!["users", "delete", "usr_zero_request_probe"],
            "users.delete",
        ),
        (
            vec!["invitations", "create", "--note", "never", "--print-code"],
            "invitations.create",
        ),
        (
            vec!["invitations", "revoke", "inv_zero_request_probe"],
            "invitations.revoke",
        ),
        (
            vec![
                "approval-policy",
                "update",
                "--revision",
                "1",
                "--ttl-seconds",
                "900",
            ],
            "approval-policy.update",
        ),
    ];

    for (args, expected_command) in gated_cases {
        let out: CliOutput = run_cli_with_open_stdin(&probe_harness, &args, &probe_env);
        assert_failure_envelope(&out, expected_command, &confirmation_error());
        assert_no_secrets("gated stderr", &out.stderr, secrets);
        assert_zero_connections(&listener);
    }

    // `--dry-run` is also offline and must not read stdin or leak DSH_CONNECT_PASSWORD.
    let dry_password = format!("DryRun-Secret-{}", unique_suffix("dry-run"));
    let mut dry_env = probe_env.clone();
    dry_env.push(("DSH_CONNECT_PASSWORD".to_owned(), dry_password.clone()));
    let dry_out = run_cli_with_open_stdin(
        &probe_harness,
        &[
            "users",
            "create",
            "--email",
            "dry@example.test",
            "--display-name",
            "Dry Run",
            "--password-stdin",
            "--dry-run",
        ],
        &dry_env,
    );
    assert_eq!(dry_out.code, Some(0));
    assert!(dry_out.stderr.is_empty());
    let dry_json: Value = serde_json::from_str(dry_out.stdout.trim_end()).expect("dry-run JSON");
    assert_eq!(dry_json["data"]["dryRun"], json!(true));
    assert_eq!(dry_json["data"]["body"]["password"], json!("<redacted>"));
    assert!(!dry_out.stdout.contains(&dry_password));
    assert_no_secrets("dry-run stdout", &dry_out.stdout, secrets);
    assert_zero_connections(&listener);
}

fn database_name_of(test: &TestDatabase) -> String {
    let url = url::Url::parse(&test.database_url()).expect("test database URL");
    url.path().trim_start_matches('/').to_owned()
}

async fn assert_database_dropped(base: &sqlx::postgres::PgConnectOptions, name: &str) {
    let admin: PgPool = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(base.clone().database("postgres"))
        .await
        .expect("connect admin pool to verify database cleanup");
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM pg_database WHERE datname = $1")
        .bind(name)
        .fetch_one(&admin)
        .await
        .expect("query pg_database for dropped test database");
    admin.close().await;
    assert_eq!(count, 0, "isolated test database {name} must be dropped");
}
