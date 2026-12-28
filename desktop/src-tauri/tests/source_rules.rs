//! Static source-level security rules for the Tauri desktop host.
//!
//! Windows built-in tools must be launched via their resolved full path
//! (`chaoxing_desktop_lib::windows_system::system_exe`) rather than bare names
//! like `Command::new("cmd")` or `Command::new("powershell.exe")`, so Windows
//! never searches the application's own folder (e.g. `Downloads/`) first.

use std::path::{Path, PathBuf};

const BARE_WINDOWS_SYSTEM_COMMANDS: &[&str] = &[
    "powershell",
    "powershell.exe",
    "cmd",
    "cmd.exe",
    "taskkill",
    "taskkill.exe",
    "tasklist",
    "tasklist.exe",
    "netstat",
    "netstat.exe",
    "ping",
    "ping.exe",
    "reg",
    "reg.exe",
    "rundll32",
    "rundll32.exe",
    "explorer",
    "explorer.exe",
    "wmic",
    "wmic.exe",
    "schtasks",
    "schtasks.exe",
    "msiexec",
    "msiexec.exe",
    "certutil",
    "certutil.exe",
    "bitsadmin",
    "bitsadmin.exe",
];

fn collect_rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if path.file_name().is_some_and(|n| n != "target") {
                collect_rust_files(&path, out);
            }
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            out.push(path);
        }
    }
}

/// Extract a string literal argument immediately inside `Command::new("...")`.
fn extract_command_literal(line: &str) -> Option<&str> {
    let marker = "Command::new(";
    let idx = line.find(marker)?;
    let rest = line[idx + marker.len()..].trim_start();
    let rest = rest.strip_prefix('"')?;
    let end = rest.find('"')?;
    Some(&rest[..end])
}

#[test]
fn no_bare_windows_system_commands_in_tauri_src() {
    let src_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    collect_rust_files(&src_dir, &mut files);
    assert!(
        !files.is_empty(),
        "expected Rust source files under {}",
        src_dir.display()
    );

    let mut violations = Vec::new();
    for file in &files {
        let content = std::fs::read_to_string(file).unwrap_or_default();
        for (idx, line) in content.lines().enumerate() {
            let trimmed = line.trim();
            if trimmed.starts_with("//") || trimmed.starts_with("///") || trimmed.starts_with("//!")
            {
                continue;
            }
            if line.contains("// Unix: PATH only") || line.contains("// Linux: PATH only") {
                continue;
            }
            if let Some(lit) = extract_command_literal(line) {
                let lower = lit.to_ascii_lowercase();
                if BARE_WINDOWS_SYSTEM_COMMANDS.contains(&lower.as_str())
                    || (!lit.contains('/') && !lit.contains('\\'))
                {
                    violations.push(format!("{}:{}: {}", file.display(), idx + 1, trimmed));
                }
            }
        }
    }

    assert!(
        violations.is_empty(),
        "Start Windows system tools via windows_system::system_exe() instead of bare names:\n{}",
        violations.join("\n")
    );
}

#[cfg(windows)]
#[test]
fn system_exe_resolves_inside_system32_or_systemroot() {
    for name in ["powershell", "cmd", "taskkill", "rundll32", "ping"] {
        let p = chaoxing_desktop_lib::windows_system::system_exe(name)
            .display()
            .to_string()
            .to_ascii_lowercase();
        assert!(p.contains(r"\system32\") && p.ends_with(".exe"), "{p}");
    }
    let explorer = chaoxing_desktop_lib::windows_system::system_exe("explorer")
        .display()
        .to_string()
        .to_ascii_lowercase();
    assert!(explorer.ends_with(r"\explorer.exe"), "{explorer}");
}
