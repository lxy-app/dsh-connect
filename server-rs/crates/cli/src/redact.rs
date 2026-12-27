//! Secret redaction for error messages, server `details`, hints and output strings.

use serde_json::{Map, Value};

const REDACTED: &str = "<redacted>";
const REDACTED_TOKEN: &str = "<redacted-token>";
const TOKEN_PREFIXES: [&str; 3] = ["adm_", "dct_", "dpt_"];
const MIN_SECRET_CHARS: usize = 3;

/// Holds known plaintext secrets (in memory only) and masks them plus common
/// token/header patterns in untrusted text and JSON returned by a server.
#[derive(Clone, Default)]
pub struct Redactor {
    secrets: Vec<String>,
}

impl std::fmt::Debug for Redactor {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Redactor")
            .field("secret_count", &self.secrets.len())
            .finish()
    }
}

impl Redactor {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_secret(&self, secret: impl Into<String>) -> Self {
        let secret = secret.into();
        let mut next = self.clone();
        if secret.chars().count() >= MIN_SECRET_CHARS && !next.secrets.contains(&secret) {
            next.secrets.push(secret);
        }
        next
    }

    /// Redacts known secrets, `Bearer <credential>` values and token-shaped
    /// substrings (`adm_…`, `dct_…`, `dpt_…`). Output never contains
    /// characters that require JSON escaping when used on serialized JSON.
    pub fn redact_str(&self, input: &str) -> String {
        let mut text = input.to_owned();
        for secret in &self.secrets {
            if text.contains(secret.as_str()) {
                text = text.replace(secret.as_str(), REDACTED);
            }
        }
        let chars: Vec<char> = text.chars().collect();
        let mut out = String::with_capacity(text.len());
        let mut index = 0;
        while index < chars.len() {
            if matches_ignore_case(&chars, index, "bearer") {
                let mut cursor = index + "bearer".len();
                while cursor < chars.len() && chars[cursor] == ' ' {
                    cursor += 1;
                }
                if cursor > index + "bearer".len()
                    && cursor < chars.len()
                    && !chars[cursor].is_whitespace()
                    && chars[cursor] != '"'
                {
                    out.push_str("Bearer ");
                    out.push_str(REDACTED);
                    while cursor < chars.len() && !chars[cursor].is_whitespace() {
                        cursor += 1;
                    }
                    index = cursor;
                    continue;
                }
            }
            if let Some(prefix) = matched_prefix(&chars, index) {
                let mut cursor = index + prefix.len();
                while cursor < chars.len() && is_token_char(chars[cursor]) {
                    cursor += 1;
                }
                if cursor - index >= prefix.len() + 4 {
                    out.push_str(REDACTED_TOKEN);
                    index = cursor;
                    continue;
                }
            }
            out.push(chars[index]);
            index += 1;
        }
        out
    }

    /// Recursively redacts sensitive JSON fields (`token`, `password`, secrets,
    /// authorization, pairing/activation codes) and string values.
    pub fn redact_value(&self, value: &Value) -> Value {
        match value {
            Value::Object(map) => {
                let mut redacted = Map::new();
                for (key, item) in map {
                    if is_sensitive_key(key) {
                        if item.is_null() {
                            redacted.insert(key.clone(), Value::Null);
                        } else {
                            redacted.insert(key.clone(), Value::String(REDACTED.to_owned()));
                        }
                    } else {
                        redacted.insert(key.clone(), self.redact_value(item));
                    }
                }
                Value::Object(redacted)
            }
            Value::Array(items) => {
                Value::Array(items.iter().map(|item| self.redact_value(item)).collect())
            }
            Value::String(text) => Value::String(self.redact_str(text)),
            other => other.clone(),
        }
    }
}

fn is_token_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'
}

fn matched_prefix(chars: &[char], index: usize) -> Option<&'static str> {
    TOKEN_PREFIXES
        .into_iter()
        .find(|prefix| matches_ignore_case_exact(chars, index, prefix))
}

fn matches_ignore_case(chars: &[char], index: usize, needle: &str) -> bool {
    matches_ignore_case_exact(chars, index, needle)
}

fn matches_ignore_case_exact(chars: &[char], index: usize, needle: &str) -> bool {
    let needle_chars: Vec<char> = needle.chars().collect();
    if index + needle_chars.len() > chars.len() {
        return false;
    }
    chars[index..index + needle_chars.len()]
        .iter()
        .zip(needle_chars.iter())
        .all(|(left, right)| left.eq_ignore_ascii_case(right))
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "password"
            | "passwordhash"
            | "passwd"
            | "secret"
            | "authorization"
            | "pairingcode"
            | "pairing_code"
            | "invitationcode"
            | "invitation_code"
            | "activationcode"
            | "activation_code"
    ) {
        return true;
    }
    lower.ends_with("token")
        || lower.ends_with("tokenhash")
        || lower.ends_with("token_hash")
        || lower.ends_with("password")
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::Redactor;

    #[test]
    fn redacts_exact_secrets_bearer_headers_and_token_prefixes() {
        let redactor = Redactor::new()
            .with_secret("my-super-secret-password")
            .with_secret("custom-token-value-123");
        let input = concat!(
            "failed with my-super-secret-password and custom-token-value-123; ",
            "Authorization: Bearer custom-token-value-123, echoed adm_0123456789abcdef, ",
            "prefix dpt_secretvalue99"
        );
        let redacted = redactor.redact_str(input);
        for secret in [
            "my-super-secret-password",
            "custom-token-value-123",
            "adm_0123456789abcdef",
            "dpt_secretvalue99",
        ] {
            assert!(!redacted.contains(secret), "leaked {secret} in {redacted}");
        }
        assert!(redacted.contains("Authorization: Bearer <redacted>"));
    }

    #[test]
    fn redacts_unicode_without_panicking_and_keeps_json_valid() {
        let redactor = Redactor::new().with_secret("密码秘密123");
        let text = "前缀密码秘密123后缀 \"quoted\" \n adm_abcdefghijklmno";
        let redacted = redactor.redact_str(text);
        assert!(!redacted.contains("密码秘密123"));
        assert!(!redacted.contains("adm_abcdefghijklmno"));
        let json_line = format!(
            "{{\"message\":\"{}\"}}",
            redactor.redact_str("bad adm_abcdefghijklmno")
        );
        let parsed: serde_json::Value =
            serde_json::from_str(&json_line).expect("redacted JSON stays valid");
        assert!(
            parsed["message"]
                .as_str()
                .is_some_and(|m| !m.contains("adm_"))
        );
    }

    #[test]
    fn redact_value_masks_sensitive_keys_but_preserves_error_code_fields() {
        let value = json!({
            "accessToken": "plain-access",
            "nested": {
                "password": "plain-password",
                "tokenHash": "hash-should-hide-too",
                "errorCode": "unauthorized",
                "code": "device_offline",
                "note": "token is dct_abcdefghijkl"
            }
        });
        let redacted = Redactor::new().redact_value(&value);
        assert_eq!(redacted["accessToken"], json!("<redacted>"));
        assert_eq!(redacted["nested"]["password"], json!("<redacted>"));
        assert_eq!(redacted["nested"]["tokenHash"], json!("<redacted>"));
        assert_eq!(redacted["nested"]["errorCode"], json!("unauthorized"));
        assert_eq!(redacted["nested"]["code"], json!("device_offline"));
        assert_eq!(
            redacted["nested"]["note"],
            json!("token is <redacted-token>")
        );
    }
}
