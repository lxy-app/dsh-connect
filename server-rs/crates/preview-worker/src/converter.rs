use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    process::Stdio,
};

use thiserror::Error;
use tokio::process::Command;
use tokio_util::sync::CancellationToken;
use url::Url;

#[derive(Debug, Error, PartialEq, Eq)]
pub(crate) enum ConversionError {
    #[error("LibreOffice conversion failed")]
    Failed,
    #[error("LibreOffice conversion timed out")]
    Timeout,
}

#[derive(Clone, Default)]
pub(crate) struct LibreOfficeConverter {
    configured_binary: Option<PathBuf>,
}

impl LibreOfficeConverter {
    pub(crate) fn new(configured_binary: Option<String>) -> Self {
        Self {
            configured_binary: configured_binary.map(PathBuf::from),
        }
    }

    pub(crate) async fn convert(
        &self,
        directory: &Path,
        extension: &str,
        deadline: tokio::time::Instant,
        cancellation: CancellationToken,
    ) -> Result<(), ConversionError> {
        let binary = libre_office_binary(self.configured_binary.as_deref())?;
        let profile = directory.join("profile");
        create_private_dir(&profile)?;
        let spec = command_spec(
            binary,
            directory,
            extension,
            nonempty_env("PATH"),
            nonempty_env("LANG"),
        )?;
        if tokio::time::Instant::now() >= deadline {
            return Err(ConversionError::Timeout);
        }
        let mut command = spec.into_command();
        let mut child = command.spawn().map_err(|_| ConversionError::Failed)?;
        let mut process_group = ProcessGroupGuard::new(&child);
        enum Outcome {
            Exited(std::io::Result<std::process::ExitStatus>),
            Timeout,
            Cancelled,
        }
        let outcome = tokio::select! {
            result = child.wait() => Outcome::Exited(result),
            () = tokio::time::sleep_until(deadline) => Outcome::Timeout,
            () = cancellation.cancelled() => Outcome::Cancelled,
        };
        match outcome {
            Outcome::Exited(Ok(status)) if status.success() => {
                process_group.disarm();
                Ok(())
            }
            Outcome::Exited(_) => {
                process_group.kill();
                Err(ConversionError::Failed)
            }
            Outcome::Timeout => {
                terminate_and_reap(&mut child, &mut process_group).await;
                Err(ConversionError::Timeout)
            }
            Outcome::Cancelled => {
                terminate_and_reap(&mut child, &mut process_group).await;
                Err(ConversionError::Failed)
            }
        }
    }
}

async fn terminate_and_reap(
    child: &mut tokio::process::Child,
    process_group: &mut ProcessGroupGuard,
) {
    if !process_group.kill() {
        let _ = child.start_kill();
    }
    let _ = child.wait().await;
}

#[cfg(unix)]
mod process_group {
    use rustix::process::{Pid, Signal, kill_process_group};
    use tokio::process::Child;

    pub(super) struct ProcessGroupGuard {
        pid: Option<Pid>,
    }

    impl ProcessGroupGuard {
        pub(super) fn new(child: &Child) -> Self {
            let pid = child
                .id()
                .and_then(|id| i32::try_from(id).ok())
                .and_then(Pid::from_raw);
            Self { pid }
        }

        pub(super) fn kill(&mut self) -> bool {
            let Some(pid) = self.pid.take() else {
                return false;
            };
            kill_process_group(pid, Signal::KILL).is_ok()
        }

        pub(super) fn disarm(mut self) {
            self.pid = None;
        }
    }

    impl Drop for ProcessGroupGuard {
        fn drop(&mut self) {
            if let Some(pid) = self.pid.take() {
                let _ = kill_process_group(pid, Signal::KILL);
            }
        }
    }
}

#[cfg(not(unix))]
mod process_group {
    use tokio::process::Child;

    pub(super) struct ProcessGroupGuard;

    impl ProcessGroupGuard {
        pub(super) fn new(_child: &Child) -> Self {
            Self
        }

        pub(super) fn kill(&mut self) -> bool {
            false
        }

        pub(super) fn disarm(self) {}
    }
}

use process_group::ProcessGroupGuard;

fn nonempty_env(name: &str) -> Option<OsString> {
    std::env::var_os(name).filter(|value| !value.is_empty())
}

fn libre_office_binary(configured: Option<&Path>) -> Result<PathBuf, ConversionError> {
    if let Some(configured) = configured {
        return look_path(configured).ok_or(ConversionError::Failed);
    }
    look_path(Path::new("soffice"))
        .or_else(|| look_path(Path::new("libreoffice")))
        .ok_or(ConversionError::Failed)
}

fn look_path(program: &Path) -> Option<PathBuf> {
    if program.as_os_str().as_encoded_bytes().contains(&b'/') {
        return absolute_executable(program);
    }
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|directory| directory.join(program))
        // Match Go's ErrDot protection: a PATH entry resolving through the
        // current directory is not executed after switching to the job directory.
        .filter(|candidate| candidate.is_absolute())
        .find_map(|candidate| absolute_executable(&candidate))
}

fn absolute_executable(path: &Path) -> Option<PathBuf> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::path::absolute(path).ok()?
    };
    is_executable(&absolute).then_some(absolute)
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;

    std::fs::metadata(path)
        .map(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable(path: &Path) -> bool {
    std::fs::metadata(path)
        .map(|metadata| metadata.is_file())
        .unwrap_or(false)
}

#[cfg(unix)]
fn create_private_dir(path: &Path) -> Result<(), ConversionError> {
    use std::os::unix::fs::DirBuilderExt;

    let mut builder = std::fs::DirBuilder::new();
    builder.mode(0o700);
    builder.create(path).map_err(|_| ConversionError::Failed)
}

#[cfg(not(unix))]
fn create_private_dir(path: &Path) -> Result<(), ConversionError> {
    std::fs::create_dir(path).map_err(|_| ConversionError::Failed)
}

struct CommandSpec {
    program: PathBuf,
    arguments: Vec<OsString>,
    environment: Vec<(OsString, OsString)>,
    directory: PathBuf,
}

fn command_spec(
    binary: PathBuf,
    directory: &Path,
    extension: &str,
    path: Option<OsString>,
    lang: Option<OsString>,
) -> Result<CommandSpec, ConversionError> {
    let profile = directory.join("profile");
    let profile_url = Url::from_file_path(&profile).map_err(|_| ConversionError::Failed)?;
    let arguments = vec![
        OsString::from("--headless"),
        OsString::from("--nologo"),
        OsString::from("--nodefault"),
        OsString::from("--nofirststartwizard"),
        OsString::from("--nolockcheck"),
        OsString::from(format!("-env:UserInstallation={profile_url}")),
        OsString::from("--convert-to"),
        OsString::from("pdf"),
        OsString::from("--outdir"),
        directory.as_os_str().to_owned(),
        directory
            .join(format!("source.{extension}"))
            .into_os_string(),
    ];
    let mut environment = vec![
        (OsString::from("HOME"), profile.into_os_string()),
        (OsString::from("TMPDIR"), directory.as_os_str().to_owned()),
        (OsString::from("SAL_DISABLE_OPENCL"), OsString::from("1")),
    ];
    for (name, value) in [("PATH", path), ("LANG", lang)] {
        if let Some(value) = value {
            environment.push((OsString::from(name), value));
        }
    }
    Ok(CommandSpec {
        program: binary,
        arguments,
        environment,
        directory: directory.to_path_buf(),
    })
}

impl CommandSpec {
    fn into_command(self) -> Command {
        let mut command = Command::new(&self.program);
        command
            .args(&self.arguments)
            .current_dir(&self.directory)
            .env_clear()
            .envs(self.environment)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(unix)]
        command.process_group(0);
        command
    }
}

#[cfg(test)]
mod tests {
    use std::{collections::BTreeMap, ffi::OsStr};

    use super::*;

    #[test]
    fn command_uses_configured_binary_and_minimal_environment() {
        let directory = Path::new("/tmp/dsh-preview-command-test");
        let spec = command_spec(
            PathBuf::from("/opt/LibreOffice/soffice"),
            directory,
            "docx",
            Some(OsString::from("/safe/bin")),
            Some(OsString::from("C.UTF-8")),
        )
        .expect("command spec");
        assert_eq!(spec.program, PathBuf::from("/opt/LibreOffice/soffice"));
        assert_eq!(
            spec.arguments,
            vec![
                "--headless",
                "--nologo",
                "--nodefault",
                "--nofirststartwizard",
                "--nolockcheck",
                "-env:UserInstallation=file:///tmp/dsh-preview-command-test/profile",
                "--convert-to",
                "pdf",
                "--outdir",
                "/tmp/dsh-preview-command-test",
                "/tmp/dsh-preview-command-test/source.docx",
            ]
            .into_iter()
            .map(OsString::from)
            .collect::<Vec<_>>()
        );
        assert!(
            !spec
                .arguments
                .iter()
                .any(|argument| ["sh", "bash", "-c"].contains(&argument.to_str().unwrap_or("")))
        );
        let environment = spec.environment.into_iter().collect::<BTreeMap<_, _>>();
        assert_eq!(environment.len(), 5);
        assert_eq!(
            environment.get(OsStr::new("HOME")),
            Some(&OsString::from("/tmp/dsh-preview-command-test/profile"))
        );
        assert_eq!(
            environment.get(OsStr::new("TMPDIR")),
            Some(&OsString::from("/tmp/dsh-preview-command-test"))
        );
        assert_eq!(
            environment.get(OsStr::new("PATH")),
            Some(&OsString::from("/safe/bin"))
        );
        assert_eq!(
            environment.get(OsStr::new("LANG")),
            Some(&OsString::from("C.UTF-8"))
        );
        assert_eq!(
            environment.get(OsStr::new("SAL_DISABLE_OPENCL")),
            Some(&OsString::from("1"))
        );
        assert!(!environment.contains_key(OsStr::new("DSH_CONNECT_PREVIEW_WORKER_TOKEN")));
    }

    #[cfg(unix)]
    #[test]
    fn configured_binary_must_exist_and_be_executable() {
        use std::os::unix::fs::PermissionsExt;

        let directory = tempfile::tempdir().expect("temporary directory");
        let binary = directory.path().join("custom-soffice");
        std::fs::write(&binary, b"not executed").expect("write fake binary");
        let mut permissions = std::fs::metadata(&binary).expect("metadata").permissions();
        permissions.set_mode(0o700);
        std::fs::set_permissions(&binary, permissions).expect("executable permissions");
        assert_eq!(
            libre_office_binary(Some(&binary)).expect("configured binary"),
            binary
        );
        assert!(libre_office_binary(Some(&directory.path().join("missing"))).is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn timeout_kills_the_whole_libreoffice_process_group() {
        use std::os::unix::fs::PermissionsExt;

        use rustix::process::{Pid, test_kill_process};

        let directory = tempfile::tempdir().expect("temporary directory");
        let binary = directory.path().join("fake-soffice");
        let pid_file = directory.path().join("grandchild.pid");
        std::fs::write(
            &binary,
            format!(
                "#!/bin/sh\n/bin/sleep 30 &\nchild=$!\nprintf '%s\\n' \"$child\" > \"{}\"\nwait \"$child\"\n",
                pid_file.display()
            ),
        )
        .expect("write fake converter");
        let mut permissions = std::fs::metadata(&binary).expect("metadata").permissions();
        permissions.set_mode(0o700);
        std::fs::set_permissions(&binary, permissions).expect("executable permissions");
        let job = tempfile::tempdir().expect("job directory");
        let converter = LibreOfficeConverter::new(Some(binary.to_string_lossy().into_owned()));
        let result = converter
            .convert(
                job.path(),
                "docx",
                tokio::time::Instant::now() + std::time::Duration::from_millis(100),
                CancellationToken::new(),
            )
            .await;
        assert_eq!(result, Err(ConversionError::Timeout));
        let raw_pid = std::fs::read_to_string(&pid_file)
            .expect("grandchild pid")
            .trim()
            .parse::<i32>()
            .expect("numeric grandchild pid");
        let pid = Pid::from_raw(raw_pid).expect("positive grandchild pid");
        let mut exited = false;
        for _ in 0..50 {
            if test_kill_process(pid).is_err() {
                exited = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(
            exited,
            "LibreOffice grandchild survived process-group timeout"
        );
    }
}
