use std::time::{Duration, Instant};

use dsh_connect_app::InvitationEmailSender;
use dsh_connect_infrastructure::invitation_email::{SmtpEmailConfig, SmtpInvitationEmailSender};
use secrecy::SecretString;
use time::OffsetDateTime;

#[path = "support/fake_smtp.rs"]
mod fake_smtp;

use fake_smtp::{FakeSmtpBehavior, FakeSmtpServer, decode_message_body, test_cert_der};

fn config_for(address: &str, tls_mode: &str, with_auth: bool) -> SmtpEmailConfig {
    SmtpEmailConfig {
        address: address.to_owned(),
        username: if with_auth {
            "smtp-user".to_owned()
        } else {
            String::new()
        },
        password: SecretString::from(if with_auth { "smtp-password" } else { "" }),
        from: "invitations@example.com".to_owned(),
        tls_mode: tls_mode.to_owned(),
        timeout: Duration::from_secs(5),
    }
}

#[tokio::test]
async fn smtp_off_starttls_implicit_deliver_go_compatible_mime() {
    let cases = [
        (FakeSmtpBehavior::plain(), "off", false),
        (
            {
                let mut b = FakeSmtpBehavior::starttls();
                b.username = "smtp-user".to_owned();
                b.password = "smtp-password".to_owned();
                b.require_auth = true;
                b
            },
            "starttls",
            true,
        ),
        (
            {
                let mut b = FakeSmtpBehavior::implicit();
                b.username = "smtp-user".to_owned();
                b.password = "smtp-password".to_owned();
                b.require_auth = true;
                b
            },
            "implicit",
            true,
        ),
    ];

    for (behavior, mode, expect_auth) in cases {
        let server = FakeSmtpServer::start(behavior).await;
        let mut builder =
            SmtpInvitationEmailSender::new(config_for(&server.address, mode, expect_auth))
                .expect("valid sender config");
        if mode != "off" {
            builder = SmtpInvitationEmailSender::with_extra_root_certificates(
                config_for(&server.address, mode, expect_auth),
                &[test_cert_der()],
            )
            .expect("sender with test root");
        }
        let debug = format!("{builder:?}");
        assert!(!debug.contains("smtp-password"));

        let expires = OffsetDateTime::now_utc() + Duration::from_secs(600);
        builder
            .send_invitation_verification("new-member@example.com", "739164", expires)
            .await
            .unwrap_or_else(|_| {
                panic!(
                    "send failed in mode {mode}: captured={} protocol_errors={:?}",
                    server.captured_len(),
                    server.protocol_error_log()
                )
            });

        assert_eq!(server.captured_len(), 1, "mode {mode}");
        assert!(
            server.protocol_error_log().is_empty(),
            "protocol errors in {mode}: {:?}",
            server.protocol_error_log()
        );
        let email = server.last_email().expect("captured email");
        assert_eq!(email.from, "invitations@example.com");
        assert_eq!(email.recipient, "new-member@example.com");
        assert_eq!(email.authenticated, expect_auth, "mode {mode}");
        assert_eq!(email.tls_active, mode != "off", "mode {mode}");

        let raw = String::from_utf8_lossy(&email.raw);
        assert!(raw.contains("From: invitations@example.com\r\n"));
        assert!(raw.contains("To: new-member@example.com\r\n"));
        assert!(raw.contains("Subject: =?UTF-8?q?DSH_Connect_"));
        assert!(raw.contains("Content-Type: text/plain; charset=UTF-8\r\n"));
        assert!(raw.contains("Content-Transfer-Encoding: quoted-printable\r\n"));

        let body = decode_message_body(&email.raw);
        for expected in ["739164", "邀请验证码", "有效期", "请勿", "转发", "UTC"] {
            assert!(body.contains(expected), "body missing {expected:?}: {body}");
        }
        assert!(
            !raw.contains("smtp-password"),
            "SMTP password leaked in message"
        );
        assert!(
            !raw.contains("smtp-user"),
            "SMTP username leaked in message"
        );
    }
}

#[tokio::test]
async fn smtp_starttls_never_downgrades_or_accepts_untrusted_tls() {
    // 1. Server does not advertise STARTTLS -> sender must fail without MAIL FROM.
    let mut no_ad = FakeSmtpBehavior::starttls();
    no_ad.advertise_starttls = false;
    let server = FakeSmtpServer::start(no_ad).await;
    let sender = SmtpInvitationEmailSender::with_extra_root_certificates(
        config_for(&server.address, "starttls", false),
        &[test_cert_der()],
    )
    .unwrap();
    let err = sender
        .send_invitation_verification("a@example.com", "123456", OffsetDateTime::now_utc())
        .await;
    assert!(err.is_err());
    assert_eq!(server.captured_len(), 0);
    assert_eq!(
        server.connections.load(std::sync::atomic::Ordering::SeqCst),
        1
    );

    // 2. Server answers 454 to STARTTLS command -> sender must fail without MAIL FROM.
    let mut refuse_tls = FakeSmtpBehavior::starttls();
    refuse_tls.fail_on = Some("STARTTLS".to_owned());
    let server2 = FakeSmtpServer::start(refuse_tls).await;
    let sender2 = SmtpInvitationEmailSender::with_extra_root_certificates(
        config_for(&server2.address, "starttls", false),
        &[test_cert_der()],
    )
    .unwrap();
    assert!(
        sender2
            .send_invitation_verification("a@example.com", "123456", OffsetDateTime::now_utc())
            .await
            .is_err()
    );
    assert_eq!(server2.captured_len(), 0);

    // 3. Untrusted self-signed certificate -> TLS verification fails, no MAIL FROM sent.
    let server3 = FakeSmtpServer::start(FakeSmtpBehavior::starttls()).await;
    let sender3 =
        SmtpInvitationEmailSender::new(config_for(&server3.address, "starttls", false)).unwrap();
    assert!(
        sender3
            .send_invitation_verification("a@example.com", "123456", OffsetDateTime::now_utc())
            .await
            .is_err()
    );
    assert_eq!(server3.captured_len(), 0);

    // 4. Untrusted implicit TLS certificate also fails without delivering mail.
    let server4 = FakeSmtpServer::start(FakeSmtpBehavior::implicit()).await;
    let sender4 =
        SmtpInvitationEmailSender::new(config_for(&server4.address, "implicit", false)).unwrap();
    assert!(
        sender4
            .send_invitation_verification("a@example.com", "123456", OffsetDateTime::now_utc())
            .await
            .is_err()
    );
    assert_eq!(server4.captured_len(), 0);
}

#[tokio::test]
async fn smtp_command_failures_timeouts_and_injection_are_bounded() {
    for fail_point in ["AUTH", "MAIL", "RCPT", "DATA", "DATA_BODY"] {
        let mut behavior = FakeSmtpBehavior::plain();
        behavior.username = "smtp-user".to_owned();
        behavior.password = "smtp-password".to_owned();
        behavior.fail_on = Some(fail_point.to_owned());
        let server = FakeSmtpServer::start(behavior).await;
        let sender =
            SmtpInvitationEmailSender::new(config_for(&server.address, "off", true)).unwrap();
        let started = Instant::now();
        let result = sender
            .send_invitation_verification("member@example.com", "123456", OffsetDateTime::now_utc())
            .await;
        assert!(result.is_err(), "{fail_point} failure must fail");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "{fail_point} took too long"
        );
        // No successful mail delivered to DATA 250.
        assert!(
            server.protocol_error_log().is_empty(),
            "protocol error {fail_point}"
        );
    }

    // Timeout on silent greeting and silent EHLO.
    for hang in ["GREETING", "EHLO"] {
        let mut behavior = FakeSmtpBehavior::plain();
        behavior.hang_on = Some(hang.to_owned());
        let server = FakeSmtpServer::start(behavior).await;
        let mut cfg = config_for(&server.address, "off", false);
        cfg.timeout = Duration::from_millis(200);
        let sender = SmtpInvitationEmailSender::new(cfg).unwrap();
        let started = Instant::now();
        let result = sender
            .send_invitation_verification("member@example.com", "123456", OffsetDateTime::now_utc())
            .await;
        assert!(result.is_err());
        let elapsed = started.elapsed();
        assert!(
            elapsed >= Duration::from_millis(150),
            "returned before timeout: {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_secs(3),
            "timeout took too long: {elapsed:?}"
        );
    }

    // Recipient header injection rejected before opening any socket.
    let server = FakeSmtpServer::start(FakeSmtpBehavior::plain()).await;
    let sender = SmtpInvitationEmailSender::new(config_for(&server.address, "off", false)).unwrap();
    for recipient in [
        "member@example.com\r\nBcc: victim@example.com",
        "member@example.com\nBcc: victim@example.com",
        "member@example.com\rBcc: victim@example.com",
        "Invites <member@example.com>",
        "a@@example.com",
    ] {
        assert!(
            sender
                .send_invitation_verification(recipient, "123456", OffsetDateTime::now_utc())
                .await
                .is_err()
        );
    }
    assert_eq!(
        server.connections.load(std::sync::atomic::Ordering::SeqCst),
        0
    );

    // Config validation rejects invalid settings; localhost unencrypted AUTH is allowed like Go PlainAuth.
    for bad in [
        SmtpEmailConfig {
            address: "127.0.0.1".to_owned(),
            ..config_for("127.0.0.1:25", "off", false)
        },
        SmtpEmailConfig {
            address: "127.0.0.1:0".to_owned(),
            ..config_for("127.0.0.1:25", "off", false)
        },
        SmtpEmailConfig {
            from: "Bad <a@b.co>".to_owned(),
            ..config_for("127.0.0.1:25", "off", false)
        },
        SmtpEmailConfig {
            tls_mode: "STARTTLS".to_owned(),
            ..config_for("127.0.0.1:25", "off", false)
        },
        SmtpEmailConfig {
            username: "u".to_owned(),
            password: SecretString::from(""),
            ..config_for("127.0.0.1:25", "off", false)
        },
        SmtpEmailConfig {
            username: String::new(),
            password: SecretString::from("p"),
            ..config_for("127.0.0.1:25", "off", false)
        },
        SmtpEmailConfig {
            username: "u\r\n".to_owned(),
            password: SecretString::from("p"),
            ..config_for("127.0.0.1:25", "off", false)
        },
        SmtpEmailConfig {
            timeout: Duration::ZERO,
            ..config_for("127.0.0.1:25", "off", false)
        },
    ] {
        assert!(SmtpInvitationEmailSender::new(bad).is_err());
    }

    // Localhost `off` with AUTH permitted (matches Go PlainAuth localhost exception).
    let mut local_behavior = FakeSmtpBehavior::plain();
    local_behavior.username = "smtp-user".to_owned();
    local_behavior.password = "smtp-password".to_owned();
    let local_server = FakeSmtpServer::start(local_behavior).await;
    let local_port: u16 = local_server
        .address
        .split(':')
        .next_back()
        .unwrap()
        .parse()
        .unwrap();
    let local_sender =
        SmtpInvitationEmailSender::new(config_for(&format!("localhost:{local_port}"), "off", true))
            .unwrap();
    assert!(
        local_sender
            .send_invitation_verification("member@example.com", "123456", OffsetDateTime::now_utc())
            .await
            .is_ok()
    );
}
