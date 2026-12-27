//! Test-only CA and leaf identity for `localhost` / `127.0.0.1` (10-year validity).
//! Never used by production code.

use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use rustls::{
    ServerConfig,
    pki_types::{CertificateDer, PrivateKeyDer},
    version::{TLS12, TLS13},
};
use std::sync::Arc;
use tokio_rustls::TlsAcceptor;

pub const TEST_CA_PEM: &str = r#"-----BEGIN CERTIFICATE-----
MIIBoTCCAUegAwIBAgIUdMD6SsBCWl8CnttUnpCWmlo6l80wCgYIKoZIzj0EAwIw
HjEcMBoGA1UEAwwTRFNIIENvbm5lY3QgVGVzdCBDQTAeFw0yNjEyMjYxODMyMTNa
Fw0zNjEyMjMxODMyMTNaMB4xHDAaBgNVBAMME0RTSCBDb25uZWN0IFRlc3QgQ0Ew
WTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAASd9IeJeytRQh3MUGyceUgNeD7Qc+Ay
KqktXRk0Ypxop1h2DfpYpF5PFtSqiCZX3dk8eQA5aD00V1o72YSSpA0Qo2MwYTAd
BgNVHQ4EFgQUWrhrK6DbLHUXOkghdQnr5x/2TjgwHwYDVR0jBBgwFoAUWrhrK6Db
LHUXOkghdQnr5x/2TjgwDwYDVR0TAQH/BAUwAwEB/zAOBgNVHQ8BAf8EBAMCAoQw
CgYIKoZIzj0EAwIDSAAwRQIhAL0zc89hTuoV8h+KQz1vPwOgIHuU1kTMY8nY717k
VLLSAiAGEGsU5leFYPKwf9pFm4oZ1YWBGgl2uZM7fB8rV7hnKA==
-----END CERTIFICATE-----"#;

pub const TEST_SERVER_CERT_PEM: &str = r#"-----BEGIN CERTIFICATE-----
MIIBxjCCAW2gAwIBAgIUd/zmO1ClBlkmZ8FF8d/uJI07aOcwCgYIKoZIzj0EAwIw
HjEcMBoGA1UEAwwTRFNIIENvbm5lY3QgVGVzdCBDQTAeFw0yNjEyMjYxODMyMTRa
Fw0zNjEyMjMxODMyMTRaMBQxEjAQBgNVBAMMCWxvY2FsaG9zdDBZMBMGByqGSM49
AgEGCCqGSM49AwEHA0IABJ8DVv+nQvEasSzvzIKs4KkJdAVjqh8EIRvNgNT9OSCo
hc9Z31aStvDTJ0vZ4VIEUejBjw7tA4NRLxoNMGJW7Y+jgZIwgY8wDAYDVR0TAQH/
BAIwADAOBgNVHQ8BAf8EBAMCB4AwEwYDVR0lBAwwCgYIKwYBBQUHAwEwGgYDVR0R
BBMwEYIJbG9jYWxob3N0hwR/AAABMB0GA1UdDgQWBBQ1N2hBoFRKt4aDlGARMdjH
Ow0oDDAfBgNVHSMEGDAWgBRauGsroNssdRc6SCF1CevnH/ZOODAKBggqhkjOPQQD
AgNHADBEAiBRD9V5qfkEyJmCDGlm701DbbAYWHcPt+lNTZXELmkeggIgN32VvMBp
Fl+ZJPviBsy/AntoinU7j6UAHJeDBJplckA=
-----END CERTIFICATE-----"#;

pub const TEST_SERVER_KEY_PEM: &str = r#"-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgaLVYUsIRJgKYigdt
G2jBENJiICebAjOqPt9EFmpuJK2hRANCAASfA1b/p0LxGrEs78yCrOCpCXQFY6of
BCEbzYDU/TkgqIXPWd9Wkrbw0ydL2eFSBFHowY8O7QODUS8aDTBiVu2P
-----END PRIVATE KEY-----"#;

fn pem_to_der(pem: &str) -> Vec<u8> {
    let base64_text: String = pem
        .lines()
        .filter(|line| !line.starts_with("-----") && !line.trim().is_empty())
        .collect();
    BASE64.decode(base64_text).expect("valid base64 PEM")
}

pub fn test_ca_cert_der() -> Vec<u8> {
    pem_to_der(TEST_CA_PEM)
}

pub fn test_tls_acceptor() -> TlsAcceptor {
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&TLS13, &TLS12])
        .expect("ring supports TLS 1.2/1.3")
        .with_no_client_auth()
        .with_single_cert(
            vec![
                CertificateDer::from(pem_to_der(TEST_SERVER_CERT_PEM)),
                CertificateDer::from(test_ca_cert_der()),
            ],
            PrivateKeyDer::try_from(pem_to_der(TEST_SERVER_KEY_PEM)).expect("private key DER"),
        )
        .expect("valid test cert/key");
    TlsAcceptor::from(Arc::new(config))
}
