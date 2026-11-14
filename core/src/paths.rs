//! Locations of bundled binaries and models, overridable from the environment.

use std::path::PathBuf;

fn project_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..")
}

pub fn models_dir() -> PathBuf {
    std::env::var_os("JARVIS_MODELS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| project_root().join("models"))
}

pub fn piper_binary() -> PathBuf {
    std::env::var_os("JARVIS_PIPER_BIN")
        .map(PathBuf::from)
        .unwrap_or_else(|| project_root().join("bin/piper/piper.exe"))
}
