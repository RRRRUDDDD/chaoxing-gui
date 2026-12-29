//! Public integration tests for the production `video_proxy` API surface
//! (compiled without `cfg(test)` on the library crate, proving production builds
//! strictly enforce the `*.chaoxing.com` / `*.cldisk.com` allowlist).

use chaoxing_desktop_lib::video_proxy::{
    is_valid_token_format, validate_referer_url, validate_upstream_url, VideoProxyState,
};
use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpStream};
use std::time::Duration;

fn raw_status_and_body(port: u16, raw_req: &str) -> (u16, Vec<u8>) {
    let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    stream.write_all(raw_req.as_bytes()).unwrap();
    stream.flush().unwrap();

    let mut data = Vec::new();
    stream.read_to_end(&mut data).unwrap();
    let sep = data
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("missing HTTP response header separator");
    let head = std::str::from_utf8(&data[..sep]).unwrap();
    let status_line = head.lines().next().unwrap();
    let status: u16 = status_line
        .split_ascii_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    (status, data[sep + 4..].to_vec())
}

#[test]
fn production_allowlist_blocks_loopback_private_and_lookalike_hosts() {
    assert!(validate_upstream_url("https://s1.ananas.chaoxing.com/video/1.mp4").is_ok());
    assert!(validate_upstream_url("https://d0.cldisk.com/video/1.mp4").is_ok());
    assert!(validate_referer_url("https://mooc1.chaoxing.com/").is_ok());

    for bad in [
        "http://127.0.0.1:8080/video.mp4",
        "http://localhost:8080/video.mp4",
        "http://169.254.169.254/latest/meta-data",
        "https://example.com/video.mp4",
        "https://evilchaoxing.com/video.mp4",
        "https://user:pass@mooc1.chaoxing.com/video.mp4",
        "file:///C:/Windows/win.ini",
    ] {
        assert!(
            validate_upstream_url(bad).is_err(),
            "production validator accepted {bad}"
        );
    }
}

#[test]
fn production_proxy_lifecycle_and_strict_403_boundaries() {
    let proxy = VideoProxyState::new();

    // Production state rejects loopback and non-allowlisted hosts on register.
    assert!(proxy
        .register("http://127.0.0.1:9000/v.mp4".into(), None, None, None)
        .is_err());
    assert!(proxy
        .register("https://example.com/v.mp4".into(), None, None, None)
        .is_err());

    // Valid Chaoxing URL + cldisk mirror succeeds and binds 127.0.0.1:<ephemeral>.
    let reg = proxy
        .register(
            "https://s1.ananas.chaoxing.com/sv-w7/video.mp4".into(),
            Some(vec!["https://d0.cldisk.com/sv-w7/video.mp4".into()]),
            Some("job-123".into()),
            Some("https://mooc1.chaoxing.com/mycourse/studentstudy".into()),
        )
        .unwrap();
    let port = proxy.port().expect("listener must be bound after register");
    assert!(is_valid_token_format(&reg.token));
    assert_eq!(
        reg.proxy_url,
        format!("http://127.0.0.1:{port}/stream/{}", reg.token)
    );

    // Update rejects non-allowlisted primary/mirrors and accepts allowlisted ones.
    assert!(proxy
        .update(&reg.token, "https://evilchaoxing.com/x.mp4".into(), None)
        .is_err());
    assert!(proxy
        .update(
            &reg.token,
            "https://d0.cldisk.com/updated.mp4".into(),
            Some(vec!["https://mooc1.chaoxing.com/fallback.mp4".into()]),
        )
        .is_ok());

    // Unknown token, non-stream path, and open-proxy CONNECT all return 403 empty body.
    let unknown = "f".repeat(64);
    for req in [
        format!("GET /stream/{unknown} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
        "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n".to_string(),
        "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n".to_string(),
    ] {
        let (status, body) = raw_status_and_body(port, &req);
        assert_eq!(status, 403, "expected 403 for {req:?}");
        assert!(body.is_empty());
    }

    // Disallowed HTTP method on a valid token returns 405 Method Not Allowed.
    let (post_status, post_body) = raw_status_and_body(
        port,
        &format!(
            "POST /stream/{} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\n\r\n",
            reg.token
        ),
    );
    assert_eq!(post_status, 405);
    assert!(post_body.is_empty());

    // Revoking token causes subsequent requests to return 403 and update to fail.
    proxy.revoke(&reg.token).unwrap();
    let (revoked_status, revoked_body) = raw_status_and_body(
        port,
        &format!(
            "GET /stream/{} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
            reg.token
        ),
    );
    assert_eq!(revoked_status, 403);
    assert!(revoked_body.is_empty());
    assert!(proxy
        .update(&reg.token, "https://d0.cldisk.com/again.mp4".into(), None)
        .is_err());

    proxy.shutdown();
    assert!(proxy.port().is_none());
    assert!(proxy
        .register(
            "https://d0.cldisk.com/after-shutdown.mp4".into(),
            None,
            None,
            None
        )
        .is_err());
}
