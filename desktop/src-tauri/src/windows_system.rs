//! Resolve Windows built-in system executables by their full `%SystemRoot%` path.
//!
//! Launching a Windows system tool by bare name (e.g. `Command::new("cmd")` or
//! `Command::new("powershell")`) causes `CreateProcess` to search the executable's
//! own directory first (such as `Downloads/` for portable builds), which enables
//! EXE/DLL planting attacks. Always resolve through [`system_exe`].

use std::path::PathBuf;

/// Return the full path to a Windows built-in executable under `%SystemRoot%`.
pub fn system_exe(name: &str) -> PathBuf {
    let root = std::env::var_os("SystemRoot")
        .or_else(|| std::env::var_os("WINDIR"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let sys32 = root.join("System32");
    let normalized = name.trim().to_ascii_lowercase();
    match normalized.as_str() {
        "powershell" | "powershell.exe" => sys32.join(r"WindowsPowerShell\v1.0\powershell.exe"),
        "cmd" | "cmd.exe" => sys32.join("cmd.exe"),
        "taskkill" | "taskkill.exe" => sys32.join("taskkill.exe"),
        "tasklist" | "tasklist.exe" => sys32.join("tasklist.exe"),
        "rundll32" | "rundll32.exe" => sys32.join("rundll32.exe"),
        "netstat" | "netstat.exe" => sys32.join("NETSTAT.EXE"),
        "ping" | "ping.exe" => sys32.join("PING.EXE"),
        "reg" | "reg.exe" => sys32.join("reg.exe"),
        "schtasks" | "schtasks.exe" => sys32.join("schtasks.exe"),
        "wmic" | "wmic.exe" => sys32.join(r"wbem\WMIC.exe"),
        "explorer" | "explorer.exe" => root.join("explorer.exe"),
        other => {
            if other.ends_with(".exe") {
                sys32.join(name.trim())
            } else {
                sys32.join(format!("{}.exe", name.trim()))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::system_exe;

    #[test]
    fn resolves_system32_executables() {
        for name in [
            "powershell",
            "powershell.exe",
            "cmd",
            "taskkill",
            "rundll32",
            "ping",
        ] {
            let path = system_exe(name).display().to_string().to_ascii_lowercase();
            assert!(
                path.contains("system32") && path.ends_with(".exe"),
                "expected System32 .exe path for {name}, got: {path}"
            );
        }
        let explorer = system_exe("explorer")
            .display()
            .to_string()
            .to_ascii_lowercase();
        assert!(
            explorer.ends_with("explorer.exe") && explorer.len() > "explorer.exe".len(),
            "expected full path for explorer, got: {explorer}"
        );
    }
}
