//! Credential lookup priority and OS keyring storage.
//!
//! Resolution order is always `DSH_CONNECT_TOKEN` (non-empty) first, then the OS
//! keyring entry `service = "lxyapp.dsh-connect"`, `username = "<origin>|<account>"`.
//! The CLI never reads `.env`, TOML config, DSH files or plaintext token files.

use std::{sync::Arc, time::Duration};

#[cfg(feature = "test-support")]
use std::{
    collections::BTreeMap,
    path::{Component, Path, PathBuf},
};

use secrecy::{ExposeSecret, SecretString};

use crate::{
    config::{EnvSnapshot, ServerTarget, validate_account},
    error::CliError,
};

pub const KEYRING_SERVICE: &str = "lxyapp.dsh-connect";
const KEYRING_OP_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CredentialKey {
    pub service: String,
    pub username: String,
}

impl CredentialKey {
    pub fn from_target(target: &ServerTarget, account: &str) -> Result<Self, CliError> {
        validate_account(account)?;
        Ok(Self {
            service: KEYRING_SERVICE.to_owned(),
            username: format!("{}|{account}", target.origin),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredentialSource {
    Env,
    Keyring,
}

impl CredentialSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Env => "env",
            Self::Keyring => "keyring",
        }
    }
}

/// Secret-free credential store failure. `message` is always a static/sanitized
/// category string and never contains secret bytes or debug dumps.
#[derive(Debug, Clone)]
pub struct CredentialStoreError {
    pub message: String,
    pub retryable: bool,
}

impl CredentialStoreError {
    pub fn new(message: &str, retryable: bool) -> Self {
        Self {
            message: message.to_owned(),
            retryable,
        }
    }

    fn from_keyring(error: &keyring::Error) -> Self {
        match error {
            keyring::Error::NoStorageAccess(_) => {
                Self::new("OS credential store is locked or access was denied", true)
            }
            keyring::Error::BadEncoding(_) | keyring::Error::BadDataFormat(_, _) => {
                Self::new("OS credential store returned an unreadable entry", false)
            }
            keyring::Error::Invalid(_, _) => {
                Self::new("credential store rejected entry parameters", false)
            }
            keyring::Error::NoDefaultStore | keyring::Error::PlatformFailure(_) => {
                Self::new("OS credential store backend is unavailable", true)
            }
            _ => Self::new("OS credential store operation failed", false),
        }
    }
}

pub trait CredentialStore: Send + Sync {
    fn get(&self, key: &CredentialKey) -> Result<Option<String>, CredentialStoreError>;
    fn set(&self, key: &CredentialKey, token: &str) -> Result<(), CredentialStoreError>;
    fn delete(&self, key: &CredentialKey) -> Result<(), CredentialStoreError>;
}

/// Production OS credential store (macOS Keychain, Windows Credential Manager,
/// or Linux/Unix Secret Service via pure-Rust zbus + `crypto-rust`).
pub struct OsKeyringStore;

impl OsKeyringStore {
    fn entry(key: &CredentialKey) -> Result<keyring::Entry, CredentialStoreError> {
        keyring::Entry::new(&key.service, &key.username)
            .map_err(|error| CredentialStoreError::from_keyring(&error))
    }
}

impl CredentialStore for OsKeyringStore {
    fn get(&self, key: &CredentialKey) -> Result<Option<String>, CredentialStoreError> {
        map_keyring_get(Self::entry(key)?.get_password())
    }

    fn set(&self, key: &CredentialKey, token: &str) -> Result<(), CredentialStoreError> {
        Self::entry(key)?
            .set_password(token)
            .map_err(|error| CredentialStoreError::from_keyring(&error))
    }

    fn delete(&self, key: &CredentialKey) -> Result<(), CredentialStoreError> {
        map_keyring_delete(Self::entry(key)?.delete_credential())
    }
}

fn map_keyring_get(
    result: Result<String, keyring::Error>,
) -> Result<Option<String>, CredentialStoreError> {
    match result {
        Ok(value) if value.trim().is_empty() => Ok(None),
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(CredentialStoreError::from_keyring(&error)),
    }
}

fn map_keyring_delete(result: Result<(), keyring::Error>) -> Result<(), CredentialStoreError> {
    match result {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(CredentialStoreError::from_keyring(&error)),
    }
}

/// Whether the crate was compiled with the test-only file credential store.
pub const fn test_keyring_backend_compiled() -> bool {
    cfg!(feature = "test-support")
}

/// Builds the default credential store. In default/release builds this is always
/// the OS keyring and no test environment variable is consulted.
pub fn default_store(_env: &EnvSnapshot) -> Result<Arc<dyn CredentialStore>, CliError> {
    #[cfg(feature = "test-support")]
    if let Some(path) = &_env.test_keyring_file {
        let home = _env.home_dir.clone().ok_or_else(|| {
            CliError::local(
                "test_keyring_home_missing",
                "test credential store requires HOME to be set to an isolated directory",
                false,
            )
        })?;
        return Ok(Arc::new(FileTestCredentialStore::new(path, home)?));
    }
    Ok(Arc::new(OsKeyringStore))
}

/// Reads a token using `DSH_CONNECT_TOKEN` > keyring priority. Returns
/// `Ok(None)` when neither source holds a credential (zero network requests).
pub async fn load_token(
    store: &Arc<dyn CredentialStore>,
    key: &CredentialKey,
    env_token: Option<&str>,
) -> Result<Option<(SecretString, CredentialSource)>, CliError> {
    if let Some(raw) = env_token.map(str::trim).filter(|value| !value.is_empty()) {
        if !is_safe_bearer_token(raw) {
            return Err(CliError::missing_credential(
                "invalid_credential",
                "DSH_CONNECT_TOKEN contains whitespace or control characters and cannot be used",
                "provide a clean bearer token value in DSH_CONNECT_TOKEN",
            ));
        }
        return Ok(Some((
            SecretString::from(raw.to_owned()),
            CredentialSource::Env,
        )));
    }

    let store_clone = Arc::clone(store);
    let key_clone = key.clone();
    let joined = tokio::time::timeout(
        KEYRING_OP_TIMEOUT,
        tokio::task::spawn_blocking(move || store_clone.get(&key_clone)),
    )
    .await;

    let result = match joined {
        Ok(Ok(result)) => result,
        Ok(Err(_join_error)) => Err(CredentialStoreError::new(
            "credential store worker task failed",
            false,
        )),
        Err(_) => Err(CredentialStoreError::new(
            "credential store read timed out",
            true,
        )),
    };

    match result {
        Ok(Some(value)) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if !is_safe_bearer_token(trimmed) {
                return Err(CliError::missing_credential(
                    "stored_credential_invalid",
                    "credential stored in OS keyring is not a valid bearer token",
                    "run auth login to store a fresh token",
                ));
            }
            Ok(Some((
                SecretString::from(trimmed.to_owned()),
                CredentialSource::Keyring,
            )))
        }
        Ok(None) => Ok(None),
        Err(error) => Err(CliError::local(
            "credential_store_read_failed",
            &format!("could not read OS credential store: {}", error.message),
            error.retryable,
        )),
    }
}

pub async fn store_token(
    store: &Arc<dyn CredentialStore>,
    key: &CredentialKey,
    token: &SecretString,
) -> Result<(), CredentialStoreError> {
    let store_clone = Arc::clone(store);
    let key_clone = key.clone();
    let secret = token.expose_secret().to_owned();
    match tokio::time::timeout(
        KEYRING_OP_TIMEOUT,
        tokio::task::spawn_blocking(move || store_clone.set(&key_clone, &secret)),
    )
    .await
    {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err(CredentialStoreError::new(
            "credential store worker task failed",
            false,
        )),
        Err(_) => Err(CredentialStoreError::new(
            "credential store write timed out",
            true,
        )),
    }
}

pub async fn delete_token(
    store: &Arc<dyn CredentialStore>,
    key: &CredentialKey,
) -> Result<(), CredentialStoreError> {
    let store_clone = Arc::clone(store);
    let key_clone = key.clone();
    match tokio::time::timeout(
        KEYRING_OP_TIMEOUT,
        tokio::task::spawn_blocking(move || store_clone.delete(&key_clone)),
    )
    .await
    {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err(CredentialStoreError::new(
            "credential store worker task failed",
            false,
        )),
        Err(_) => Err(CredentialStoreError::new(
            "credential store delete timed out",
            true,
        )),
    }
}

/// Rejects empty, overlong or whitespace/control-containing values so a token
/// can never inject header lines or fail `HeaderValue` construction.
pub fn is_safe_bearer_token(value: &str) -> bool {
    !value.is_empty() && value.len() <= 4096 && value.bytes().all(|byte| byte.is_ascii_graphic())
}

#[cfg(feature = "test-support")]
mod file_backend {
    use std::{
        fs::{self, OpenOptions},
        io::Write,
    };

    use super::{BTreeMap, CredentialKey, CredentialStore, CredentialStoreError, Path, PathBuf};

    type StoreMap = BTreeMap<String, BTreeMap<String, String>>;

    /// Test-only file credential store (compiled solely with `test-support`).
    /// Restricted to paths inside `HOME` (the isolated test temp directory).
    pub struct FileTestCredentialStore {
        path: PathBuf,
        lock: std::sync::Mutex<()>,
    }

    impl FileTestCredentialStore {
        pub fn new(path: &Path, home: PathBuf) -> Result<Self, crate::error::CliError> {
            let normalized_home = super::lexical_normalize(&home);
            let normalized_path = super::lexical_normalize(path);
            if !normalized_path.starts_with(&normalized_home) {
                return Err(crate::error::CliError::local(
                    "test_keyring_path_outside_home",
                    "test credential store path must stay inside HOME",
                    false,
                ));
            }
            Ok(Self {
                path: normalized_path,
                lock: std::sync::Mutex::new(()),
            })
        }

        fn load(&self) -> Result<StoreMap, CredentialStoreError> {
            match fs::read(&self.path) {
                Ok(bytes) => serde_json::from_slice::<StoreMap>(&bytes).map_err(|_| {
                    CredentialStoreError::new("test credential store file is malformed", false)
                }),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(StoreMap::new()),
                Err(_) => Err(CredentialStoreError::new(
                    "could not read test credential store file",
                    true,
                )),
            }
        }

        fn save(&self, map: &StoreMap) -> Result<(), CredentialStoreError> {
            if let Some(parent) = self.path.parent() {
                create_private_dir(parent)?;
            }
            let bytes = serde_json::to_vec(map).map_err(|_| {
                CredentialStoreError::new("could not encode test credential store", false)
            })?;
            let file_name = self
                .path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("credentials.json");
            let temp_path = self
                .path
                .with_file_name(format!(".{file_name}.tmp-{}", std::process::id()));
            let write_result = write_private_file(&temp_path, &bytes)
                .and_then(|()| fs::rename(&temp_path, &self.path).map_err(|_| ()));
            if write_result.is_err() {
                let _ = fs::remove_file(&temp_path);
                return Err(CredentialStoreError::new(
                    "could not write test credential store file",
                    true,
                ));
            }
            Ok(())
        }
    }

    #[cfg(unix)]
    fn create_private_dir(path: &Path) -> Result<(), CredentialStoreError> {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        builder.create(path).map_err(|_| {
            CredentialStoreError::new("could not create test credential store directory", true)
        })?;
        fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o700))
            .map_err(|_| CredentialStoreError::new("could not set test directory mode", true))
    }

    #[cfg(not(unix))]
    fn create_private_dir(path: &Path) -> Result<(), CredentialStoreError> {
        fs::create_dir_all(path).map_err(|_| {
            CredentialStoreError::new("could not create test credential store directory", true)
        })
    }

    #[cfg(unix)]
    fn write_private_file(path: &Path, bytes: &[u8]) -> Result<(), ()> {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let _ = fs::remove_file(path);
        let mut options = OpenOptions::new();
        options.write(true).create_new(true).mode(0o600);
        let mut file = options.open(path).map_err(|_| ())?;
        file.write_all(bytes).map_err(|_| ())?;
        file.sync_all().map_err(|_| ())?;
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|_| ())
    }

    #[cfg(not(unix))]
    fn write_private_file(path: &Path, bytes: &[u8]) -> Result<(), ()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(path)
            .map_err(|_| ())?;
        file.write_all(bytes).map_err(|_| ())
    }

    impl CredentialStore for FileTestCredentialStore {
        fn get(&self, key: &CredentialKey) -> Result<Option<String>, CredentialStoreError> {
            let _guard = self.lock.lock().map_err(|_| {
                CredentialStoreError::new("test credential store lock poisoned", false)
            })?;
            let map = self.load()?;
            Ok(map
                .get(&key.service)
                .and_then(|entries| entries.get(&key.username))
                .cloned())
        }

        fn set(&self, key: &CredentialKey, token: &str) -> Result<(), CredentialStoreError> {
            let _guard = self.lock.lock().map_err(|_| {
                CredentialStoreError::new("test credential store lock poisoned", false)
            })?;
            let mut map = self.load()?;
            map.entry(key.service.clone())
                .or_default()
                .insert(key.username.clone(), token.to_owned());
            self.save(&map)
        }

        fn delete(&self, key: &CredentialKey) -> Result<(), CredentialStoreError> {
            let _guard = self.lock.lock().map_err(|_| {
                CredentialStoreError::new("test credential store lock poisoned", false)
            })?;
            match fs::read(&self.path) {
                Ok(bytes) => {
                    let mut map = serde_json::from_slice::<StoreMap>(&bytes).unwrap_or_default();
                    if let Some(entries) = map.get_mut(&key.service) {
                        entries.remove(&key.username);
                    }
                    self.save(&map)
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(_) => Err(CredentialStoreError::new(
                    "could not read test credential store file",
                    true,
                )),
            }
        }
    }
}

#[cfg(feature = "test-support")]
use file_backend::FileTestCredentialStore;

#[cfg(feature = "test-support")]
fn lexical_normalize(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::RootDir | Component::Normal(_) => normalized.push(component.as_os_str()),
            Component::Prefix(_) => normalized.push(component.as_os_str()),
        }
    }
    normalized
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    use keyring::Error as KeyringError;
    use secrecy::ExposeSecret;

    use super::{
        CredentialKey, CredentialStore, CredentialStoreError, map_keyring_delete, map_keyring_get,
        store_token,
    };

    struct FakeStore {
        value: std::sync::Mutex<Option<String>>,
        get_calls: AtomicUsize,
        fail_get: bool,
        fail_set: bool,
    }

    impl FakeStore {
        fn new(initial: Option<&str>) -> Arc<Self> {
            Arc::new(Self {
                value: std::sync::Mutex::new(initial.map(str::to_owned)),
                get_calls: AtomicUsize::new(0),
                fail_get: false,
                fail_set: false,
            })
        }
    }

    impl CredentialStore for FakeStore {
        fn get(&self, _key: &CredentialKey) -> Result<Option<String>, CredentialStoreError> {
            self.get_calls.fetch_add(1, Ordering::SeqCst);
            if self.fail_get {
                return Err(CredentialStoreError::new("backend locked", true));
            }
            Ok(self.value.lock().expect("lock").clone())
        }

        fn set(&self, _key: &CredentialKey, token: &str) -> Result<(), CredentialStoreError> {
            if self.fail_set {
                return Err(CredentialStoreError::new("backend write failed", true));
            }
            *self.value.lock().expect("lock") = Some(token.to_owned());
            Ok(())
        }

        fn delete(&self, _key: &CredentialKey) -> Result<(), CredentialStoreError> {
            *self.value.lock().expect("lock") = None;
            Ok(())
        }
    }

    fn key() -> CredentialKey {
        CredentialKey {
            service: super::KEYRING_SERVICE.to_owned(),
            username: "http://127.0.0.1:8787|default".to_owned(),
        }
    }

    #[tokio::test]
    async fn env_token_wins_and_never_touches_keyring() {
        let store = FakeStore::new(Some("adm_from_keyring_123456"));
        let store_dyn: Arc<dyn CredentialStore> = store.clone();
        let (token, source) = super::load_token(&store_dyn, &key(), Some("adm_from_env_123456"))
            .await
            .expect("env token")
            .expect("some token");
        assert_eq!(token.expose_secret(), "adm_from_env_123456");
        assert_eq!(source, super::CredentialSource::Env);
        assert_eq!(store.get_calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn missing_env_falls_back_to_keyring_and_handles_absent_entries() {
        let store = FakeStore::new(Some("adm_keyring_token_999"));
        let store_dyn: Arc<dyn CredentialStore> = store.clone();
        let (token, source) = super::load_token(&store_dyn, &key(), Some("   "))
            .await
            .expect("keyring token")
            .expect("some token");
        assert_eq!(token.expose_secret(), "adm_keyring_token_999");
        assert_eq!(source, super::CredentialSource::Keyring);

        let empty_store: Arc<dyn CredentialStore> = FakeStore::new(None);
        assert!(
            super::load_token(&empty_store, &key(), None)
                .await
                .expect("no error")
                .is_none()
        );
    }

    #[tokio::test]
    async fn unsafe_env_token_fails_without_echoing_secret_or_calling_keyring() {
        let store = FakeStore::new(Some("adm_keyring_token_999"));
        let store_dyn: Arc<dyn CredentialStore> = store.clone();
        let error = super::load_token(&store_dyn, &key(), Some("bad token with space"))
            .await
            .expect_err("space in token must fail");
        assert_eq!(error.exit_code().code(), 4);
        assert_eq!(error.code(), "invalid_credential");
        assert_eq!(store.get_calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn keyring_error_mapping_treats_noentry_cleanly_and_hides_bytes() {
        assert!(
            map_keyring_get(Err(KeyringError::NoEntry))
                .expect("no entry")
                .is_none()
        );
        assert!(map_keyring_delete(Err(KeyringError::NoEntry)).is_ok());
        let bad_bytes = KeyringError::BadEncoding(b"secret-bytes-inside-error".to_vec());
        let mapped = map_keyring_get(Err(bad_bytes)).expect_err("bad encoding error");
        assert!(!format!("{mapped:?}").contains("secret-bytes-inside-error"));
    }

    #[tokio::test]
    async fn store_token_reports_safe_local_error() {
        let store: Arc<dyn CredentialStore> = Arc::new(FakeStore {
            value: std::sync::Mutex::new(None),
            get_calls: AtomicUsize::new(0),
            fail_get: false,
            fail_set: true,
        });
        let token = secrecy::SecretString::from("adm_very_secret_token_123");
        let error = store_token(&store, &key(), &token)
            .await
            .expect_err("write failure");
        assert!(error.message.contains("backend write failed"));
        assert!(!error.message.contains("adm_very_secret_token_123"));
    }

    #[test]
    #[cfg(feature = "test-support")]
    fn file_test_store_is_home_bounded_0600_and_idempotent() {
        let temp = tempfile::tempdir().expect("tempdir");
        let home = temp.path().join("home");
        std::fs::create_dir_all(&home).expect("create home");
        let outside = temp.path().join("outside").join("creds.json");

        let mut env_outside = super::EnvSnapshot {
            home_dir: Some(home.clone()),
            ..super::EnvSnapshot::default()
        };
        env_outside.test_keyring_file = Some(outside);
        let error = match super::default_store(&env_outside) {
            Ok(_) => panic!("outside HOME must be rejected"),
            Err(error) => error,
        };
        assert_eq!(error.exit_code().code(), 14);
        assert_eq!(error.code(), "test_keyring_path_outside_home");

        let inside = home.join("keyring").join("creds.json");
        let mut env_inside = env_outside.clone();
        env_inside.test_keyring_file = Some(inside.clone());
        let store = super::default_store(&env_inside).expect("inside HOME accepted");
        let key = key();
        store.set(&key, "adm_unit_file_store_token").expect("set");
        assert_eq!(
            store.get(&key).expect("get").as_deref(),
            Some("adm_unit_file_store_token")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&inside)
                .expect("meta")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
        store.delete(&key).expect("delete once");
        store.delete(&key).expect("delete idempotent");
        assert!(store.get(&key).expect("get after delete").is_none());
    }

    #[test]
    fn non_test_support_default_store_is_always_os_keyring() {
        let env = super::EnvSnapshot::default();
        // Building the store struct itself never touches OS keychain (lazy Entry creation).
        let store = super::default_store(&env).expect("default store builds");
        drop(store);
    }
}
