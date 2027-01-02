use std::{env, process::Command};

fn main() {
    tauri_build::build();
    for file in [
        "src/native.m",
        "src/finder.h",
        "src/finder.m",
        "src/connector.m",
        "src/server.m",
        "src/local-server.m",
        "src/local-access.m",
        "src/workspace.m",
        "src/shell.h",
        "src/test.m",
    ] {
        println!("cargo:rerun-if-changed={file}");
    }
    for name in ["OR3_UPDATE_URL", "OR3_UPDATE_PUBLIC_KEY"] {
        println!("cargo:rerun-if-env-changed={name}");
    }
    for file in ["native", "connector", "server", "local-server", "local-access", "workspace", "finder"] {
        let output = format!("{}/{file}.o", env::var("OUT_DIR").unwrap());
        let mut clang = Command::new("xcrun");
        clang.args([
            "clang",
            "-mmacosx-version-min=14.0",
            "-arch",
            "arm64",
            "-fobjc-arc",
            "-Wall",
            "-Werror",
            "-O2",
            "-c",
        ]);
        if env::var_os("CARGO_FEATURE_SHELL_CHECK").is_some() {
            clang.arg("-DOR3_CHECK");
        }
        if env::var_os("CARGO_FEATURE_TAURI_PLUGIN_UPDATER").is_some() {
            clang.arg("-DOR3_UPDATER");
        }
        assert!(clang
            .arg(format!("src/{file}.m"))
            .arg("-o")
            .arg(&output)
            .status()
            .unwrap()
            .success());
        println!("cargo:rustc-link-arg={output}");
    }
    for framework in [
        "AuthenticationServices",
        "LocalAuthentication",
        "IOKit",
        "ServiceManagement",
        "UserNotifications",
        "WebKit",
        "Carbon",
        "Quartz",
        "Security",
        "AppKit",
    ] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}
