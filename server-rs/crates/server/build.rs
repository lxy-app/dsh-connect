use std::{env, process::Command};

fn main() {
    println!("cargo:rerun-if-env-changed=RUSTC");
    let rustc = env::var("RUSTC").expect("Cargo must provide RUSTC for the Server build");
    let output = Command::new(&rustc)
        .arg("--version")
        .output()
        .expect("failed to execute the Cargo-provided Rust compiler");
    assert!(output.status.success(), "rustc --version failed");
    let full = String::from_utf8(output.stdout).expect("rustc --version returned non-UTF-8 output");
    let mut parts = full.split_whitespace();
    let name = parts
        .next()
        .expect("rustc --version returned an empty string");
    let version = parts
        .next()
        .expect("rustc --version did not include a version");
    assert_eq!(name, "rustc", "unexpected compiler version output");
    assert!(
        version
            .chars()
            .next()
            .is_some_and(|first| first.is_ascii_digit()),
        "unexpected Rust compiler version"
    );
    println!("cargo:rustc-env=DSH_CONNECT_BUILD_RUSTC={name} {version}");
}
