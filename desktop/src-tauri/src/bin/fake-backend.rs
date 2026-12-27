//! Integration-test helper backend: speaks the chaoxing-ready v1 protocol
//! without system Python. Behavior driven by env vars so tests can inject
//! failures:
//!   FAKE_MODE = ok | wrong-instance | exit-before-ready | spawn-grandchild
//!             | exit-after-ready | ignore-stdin
//!   FAKE_DELAY_READY_MS = delay before printing ready line
//!   FAKE_DELAY_HEALTH_MS = delay before returning health
//! PID and request marker files live only in CHAOXING_DATA_DIR test fixtures.

use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

const MAX_FAKE_REQUEST_BYTES: usize = 2 * 1024 * 1024;

/// Read a complete HTTP/1.x request (headers + Content-Length body) before
/// replying and closing the socket. Closing a TCP socket while unread POST body
/// bytes are still in flight causes the peer to receive a TCP RST; on macOS,
/// ureq's subsequent `setsockopt(SO_RCVTIMEO)` on a reset socket fails with
/// `EINVAL (os error 22)`.
fn read_http_request<R: Read>(reader: &mut R) -> Option<(Vec<u8>, usize)> {
    let mut request = Vec::new();
    let mut buf = [0u8; 4096];
    let mut header_end: Option<usize> = None;
    let mut expected_total: Option<usize> = None;

    loop {
        let n = match reader.read(&mut buf) {
            Ok(0) => return None,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return None,
            Ok(n) => n,
        };
        if request.len().saturating_add(n) > MAX_FAKE_REQUEST_BYTES {
            return None;
        }
        request.extend_from_slice(&buf[..n]);

        if header_end.is_none() {
            if let Some(end) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&request[..end]);
                let content_length = headers
                    .lines()
                    .skip(1)
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.trim()
                            .eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                let total = end.checked_add(4)?.checked_add(content_length)?;
                if total > MAX_FAKE_REQUEST_BYTES {
                    return None;
                }
                header_end = Some(end);
                expected_total = Some(total);
            }
        }

        if let (Some(end), Some(total)) = (header_end, expected_total) {
            if request.len() >= total {
                return Some((request, end));
            }
        }
    }
}

fn main() {
    if std::env::args().any(|arg| arg == "--grandchild") {
        loop {
            thread::sleep(Duration::from_secs(60));
        }
    }
    let mode = std::env::var("FAKE_MODE").unwrap_or_else(|_| "ok".into());
    let token = std::env::var("CHAOXING_TAURI_TOKEN").unwrap_or_default();
    let instance = std::env::var("CHAOXING_TAURI_INSTANCE_ID").unwrap_or_default();
    let data_dir = std::env::var_os("CHAOXING_DATA_DIR")
        .map(std::path::PathBuf::from)
        .expect("fixture data dir");
    std::fs::write(
        data_dir.join("fake-backend.pid"),
        std::process::id().to_string(),
    )
    .unwrap();

    // stdin watchdog: parent closing stdin must kill us (EOF → exit 0).
    let ignore_stdin = mode == "ignore-stdin";
    thread::spawn(move || {
        let mut buf = [0u8; 1];
        loop {
            match std::io::stdin().read(&mut buf) {
                Ok(0) | Err(_) => {
                    if ignore_stdin {
                        return;
                    }
                    eprintln!("fake-backend: stdin EOF, exiting");
                    std::process::exit(0);
                }
                Ok(_) => {}
            }
        }
    });

    if mode == "exit-before-ready" {
        eprintln!("fake-backend: dying before ready");
        std::process::exit(3);
    }

    if matches!(mode.as_str(), "spawn-grandchild" | "exit-after-ready") {
        // Spawn a long-lived grandchild so tests can verify Job tree-kill.
        let mut command = std::process::Command::new(std::env::current_exe().unwrap());
        command
            .arg("--grandchild")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        let mut child = command.spawn().unwrap();
        std::fs::write(data_dir.join("fake-grandchild.pid"), child.id().to_string()).unwrap();
        thread::spawn(move || {
            let _ = child.wait();
        });
    }

    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(l) => l,
        Err(e) => {
            eprintln!("fake-backend: bind failed: {e}");
            std::process::exit(2);
        }
    };
    let port = listener.local_addr().unwrap().port();

    let delay: u64 = std::env::var("FAKE_DELAY_READY_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    if delay > 0 {
        thread::sleep(Duration::from_millis(delay));
    }

    let ready_instance = if mode == "wrong-instance" {
        format!("{instance}-wrong")
    } else {
        instance.clone()
    };
    let line = format!(
        "{{\"ready\":\"chaoxing-ready\",\"version\":1,\"port\":{port},\"instanceId\":\"{ready_instance}\"}}\n"
    );
    {
        let mut out = std::io::stdout();
        let _ = out.write_all(line.as_bytes());
        let _ = out.flush();
    }

    if mode == "wrong-instance" {
        // An invalid handshake followed by EOF must fail without the 120s timeout.
        std::process::exit(3);
    }

    let reported_instance = if mode == "wrong-instance" {
        format!("{instance}-wrong")
    } else {
        instance
    };

    let delay_health = std::env::var("FAKE_DELAY_HEALTH_MS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(0);
    let exit_armed = Arc::new(AtomicBool::new(false));

    // Minimal HTTP server: /api/health with token auth, everything else echo 404.
    for stream in listener.incoming() {
        let mut stream = match stream {
            Ok(s) => s,
            Err(_) => continue,
        };
        let token = token.clone();
        let instance = reported_instance.clone();
        let mode = mode.clone();
        let data_dir = data_dir.clone();
        let exit_armed = exit_armed.clone();
        thread::spawn(move || {
            let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
            let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
            let Some((request, header_end)) = read_http_request(&mut stream) else {
                return;
            };
            let headers = String::from_utf8_lossy(&request[..header_end]);
            let head = headers.lines().next().unwrap_or("");
            let has_token = headers.lines().skip(1).any(|line| {
                line.split_once(':').is_some_and(|(name, value)| {
                    name.trim().eq_ignore_ascii_case("x-auth-token") && value.trim() == token
                })
            });
            let health = has_token && head.starts_with("GET /api/health");
            let (status, body) = if !has_token {
                (401, "{\"error\":\"unauthorized\"}".to_owned())
            } else if health {
                std::fs::write(data_dir.join("fake-health.requested"), b"1").unwrap();
                thread::sleep(Duration::from_millis(delay_health));
                (
                    200,
                    format!("{{\"status\":true,\"instanceId\":\"{instance}\"}}"),
                )
            } else {
                (404, "{\"error\":\"not found\"}".to_owned())
            };
            let response = format!("HTTP/1.1 {status} Fixture\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            let _ = stream.write_all(response.as_bytes());
            let _ = stream.flush();
            let _ = stream.shutdown(Shutdown::Write);
            if health && mode == "exit-after-ready" && !exit_armed.swap(true, Ordering::AcqRel) {
                thread::spawn(|| {
                    thread::sleep(Duration::from_millis(400));
                    std::process::exit(3);
                });
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::read_http_request;
    use std::collections::VecDeque;
    use std::io::{self, Read};

    struct ChunkedReader(VecDeque<Vec<u8>>);

    impl Read for ChunkedReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let Some(mut front) = self.0.pop_front() else {
                return Ok(0);
            };
            let n = front.len().min(buf.len());
            buf[..n].copy_from_slice(&front[..n]);
            if n < front.len() {
                self.0.push_front(front.split_off(n));
            }
            Ok(n)
        }
    }

    #[test]
    fn read_http_request_drains_post_body_across_separate_reads() {
        let mut reader = ChunkedReader(VecDeque::from([
            b"POST /api/login HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Auth-Token: tok\r\ncontent-length: 16\r\n\r\n".to_vec(),
            b"{\"username\":\"u\"}".to_vec(),
        ]));
        let (request, header_end) = read_http_request(&mut reader).expect("complete POST request");
        assert!(String::from_utf8_lossy(&request[..header_end]).starts_with("POST /api/login"));
        assert_eq!(&request[header_end + 4..], br#"{"username":"u"}"#);
    }

    #[test]
    fn read_http_request_returns_none_on_truncated_body() {
        let mut reader = ChunkedReader(VecDeque::from([
            b"POST /api/login HTTP/1.1\r\nContent-Length: 16\r\n\r\n".to_vec(),
            b"{\"user".to_vec(),
        ]));
        assert!(read_http_request(&mut reader).is_none());
    }
}
