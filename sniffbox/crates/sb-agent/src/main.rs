// PPGW x Clash Party Gateway Edition — Privileged Unix-Socket Daemon (sb-agent)

pub mod model;
pub mod render;
pub mod sys;

use crate::model::{CoreCapRequest, GatewayConfig, NetworkConfig, NftablesRequest, SshRequest};
use crate::sys::AgentEnv;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::watch;

const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_BODY_BYTES: usize = 512 * 1024 * 1024; // 512 MiB for .upd SquashFS images

struct CliArgs {
    socket: PathBuf,
    root_dir: PathBuf,
    dry_run: bool,
    reset_dhcp_once: bool,
}

fn parse_args() -> CliArgs {
    let mut socket = std::env::var("PPGW_AGENT_SOCK")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/run/ppgw-agent.sock"));
    let mut root_dir = std::env::var("PPGW_ROOT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/"));
    let mut dry_run = std::env::var("PPGW_DRY_RUN")
        .map(|v| matches!(v.as_str(), "1" | "true" | "yes"))
        .unwrap_or(false);
    let mut reset_dhcp_once = false;

    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--socket" => {
                if let Some(v) = it.next() {
                    socket = PathBuf::from(v);
                }
            }
            "--root-dir" => {
                if let Some(v) = it.next() {
                    root_dir = PathBuf::from(v);
                }
            }
            "--dry-run" => dry_run = true,
            "--reset-dhcp-once" => reset_dhcp_once = true,
            _ => {}
        }
    }

    CliArgs {
        socket,
        root_dir,
        dry_run,
        reset_dhcp_once,
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let args = parse_args();
    let env = Arc::new(AgentEnv {
        root_dir: args.root_dir,
        dry_run: args.dry_run,
    });

    if args.reset_dhcp_once {
        match env.reset_dhcp() {
            Ok(res) => {
                tracing::info!(message = %res.message, "emergency DHCP reset completed");
                return Ok(());
            }
            Err(e) => {
                tracing::error!(error = %e, "emergency DHCP reset failed");
                std::process::exit(1);
            }
        }
    }

    env.ensure_dirs()?;
    if !env.dry_run {
        env.reconcile_user_core_caps();
    }

    // Ensure initial systemd-networkd DHCP config exists on first boot, or reconcile persisted network config
    if !env.network_json_path().exists() {
        if let Err(e) = env.reset_dhcp() {
            tracing::warn!(error = %e, "initial network DHCP bootstrap warning");
        }
    } else if !env.dry_run {
        let persisted_net = env.load_network_config();
        if let Err(e) = env.apply_network(persisted_net) {
            tracing::warn!(error = %e, "boot network reconcile warning");
        }
    }

    // Ensure initial ppgw.ini & nftables.conf exist on first boot, and reconcile on every live boot
    if !env.ppgw_ini_path().exists() {
        let default_gw = env.load_gateway_config();
        if let Err(e) = env.apply_gateway(default_gw) {
            tracing::warn!(error = %e, "initial gateway bootstrap warning");
        }
    } else if !env.dry_run {
        let persisted_gw = env.load_gateway_config();
        if let Err(e) = env.apply_gateway(persisted_gw) {
            tracing::warn!(error = %e, "boot gateway reconcile warning");
        }
    }

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        let _ = shutdown_tx.send(true);
    });

    serve_unix(&args.socket, env, shutdown_rx).await?;
    Ok(())
}

pub async fn serve_unix(
    socket_path: &Path,
    env: Arc<AgentEnv>,
    mut shutdown: watch::Receiver<bool>,
) -> std::io::Result<()> {
    if let Some(parent) = socket_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if socket_path.exists() {
        let _ = std::fs::remove_file(socket_path);
    }

    let listener = UnixListener::bind(socket_path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o660));
    }
    tracing::info!(
        socket = %socket_path.display(),
        root_dir = %env.root_dir.display(),
        dry_run = env.dry_run,
        "sb-agent listening"
    );

    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    break;
                }
            }
            res = listener.accept() => {
                match res {
                    Ok((stream, _)) => {
                        let env = Arc::clone(&env);
                        tokio::spawn(async move {
                            if let Err(e) = handle_conn(stream, env).await {
                                tracing::debug!(?e, "unix client connection closed");
                            }
                        });
                    }
                    Err(e) => {
                        tracing::warn!(?e, "accept failed");
                    }
                }
            }
        }
    }

    let _ = std::fs::remove_file(socket_path);
    Ok(())
}

struct HttpResponse {
    status: u16,
    content_type: &'static str,
    body: Vec<u8>,
}

impl HttpResponse {
    fn json<T: serde::Serialize>(status: u16, val: &T) -> Self {
        let body = serde_json::to_vec(val)
            .unwrap_or_else(|_| b"{\"ok\":false,\"error\":\"serialization error\"}".to_vec());
        Self {
            status,
            content_type: "application/json; charset=utf-8",
            body,
        }
    }

    fn err(status: u16, msg: impl AsRef<str>) -> Self {
        Self::json(
            status,
            &serde_json::json!({
                "ok": false,
                "error": msg.as_ref(),
            }),
        )
    }

    fn bytes(status: u16, content_type: &'static str, body: Vec<u8>) -> Self {
        Self {
            status,
            content_type,
            body,
        }
    }

    fn reason(status: u16) -> &'static str {
        match status {
            200 => "OK",
            400 => "Bad Request",
            404 => "Not Found",
            413 => "Payload Too Large",
            500 => "Internal Server Error",
            _ => "OK",
        }
    }
}

async fn handle_conn(mut stream: UnixStream, env: Arc<AgentEnv>) -> std::io::Result<()> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];

    // Read until end of HTTP headers (\r\n\r\n)
    let header_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            write_response(&mut stream, HttpResponse::err(413, "headers too large")).await?;
            return Ok(());
        }
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&tmp[..n]);
    };

    let (method, path, content_len) = {
        let mut headers = [httparse::EMPTY_HEADER; 64];
        let mut req = httparse::Request::new(&mut headers);
        match req.parse(&buf[..header_end]) {
            Ok(httparse::Status::Complete(_)) => {}
            _ => {
                write_response(&mut stream, HttpResponse::err(400, "malformed HTTP request")).await?;
                return Ok(());
            }
        }
        let method = req.method.unwrap_or("GET").to_string();
        let raw_path = req.path.unwrap_or("/");
        let path = raw_path.split('?').next().unwrap_or("/").to_string();
        let mut content_len = 0usize;
        for h in req.headers.iter() {
            if h.name.eq_ignore_ascii_case("content-length")
                && let Ok(s) = std::str::from_utf8(h.value)
                && let Ok(n) = s.trim().parse::<usize>()
            {
                content_len = n;
            }
        }
        (method, path, content_len)
    };

    if content_len > MAX_BODY_BYTES {
        write_response(&mut stream, HttpResponse::err(413, "body exceeds 512 MiB limit")).await?;
        return Ok(());
    }

    let mut body = Vec::with_capacity(content_len);
    body.extend_from_slice(&buf[header_end..]);
    while body.len() < content_len {
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_len);

    let resp = tokio::task::spawn_blocking(move || dispatch(&env, &method, &path, &body))
        .await
        .unwrap_or_else(|e| HttpResponse::err(500, format!("worker panic: {e}")));

    write_response(&mut stream, resp).await?;
    Ok(())
}

fn dispatch(env: &AgentEnv, method: &str, path: &str, body: &[u8]) -> HttpResponse {
    match (method, path) {
        ("GET", "/v1/health") => HttpResponse::json(
            200,
            &serde_json::json!({
                "ok": true,
                "version": sys::AGENT_VERSION,
                "dry_run": env.dry_run,
            }),
        ),
        ("GET", "/v1/status") => HttpResponse::json(200, &env.collect_status()),
        ("GET", "/v1/gateway") => HttpResponse::json(200, &env.load_gateway_config()),
        ("GET", "/v1/tessera/domains") => {
            let meta = env.read_tessera_config_summary();
            HttpResponse::json(
                200,
                &serde_json::json!({
                    "ok": true,
                    "domains": meta.domains,
                    "decoders": meta.decoders,
                    "groups": meta.groups,
                }),
            )
        }
        ("POST", "/v1/gateway/apply") => match serde_json::from_slice::<GatewayConfig>(body) {
            Ok(gw) => match env.apply_gateway(gw) {
                Ok(res) => HttpResponse::json(200, &res),
                Err(e) => HttpResponse::err(400, e),
            },
            Err(e) => HttpResponse::err(400, format!("invalid GatewayConfig JSON: {e}")),
        },
        ("GET", "/v1/network") => HttpResponse::json(200, &env.load_network_config()),
        ("POST", "/v1/network/apply") => match serde_json::from_slice::<NetworkConfig>(body) {
            Ok(net) => match env.apply_network(net) {
                Ok(res) => HttpResponse::json(200, &res),
                Err(e) => HttpResponse::err(400, e),
            },
            Err(e) => HttpResponse::err(400, format!("invalid NetworkConfig JSON: {e}")),
        },
        ("POST", "/v1/network/reset-dhcp") => match env.reset_dhcp() {
            Ok(res) => HttpResponse::json(200, &res),
            Err(e) => HttpResponse::err(500, e),
        },
        ("POST", "/v1/ssh") => match serde_json::from_slice::<SshRequest>(body) {
            Ok(req) => match env.apply_ssh(req) {
                Ok(res) => HttpResponse::json(200, &res),
                Err(e) => HttpResponse::err(400, e),
            },
            Err(e) => HttpResponse::err(400, format!("invalid SshRequest JSON: {e}")),
        },
        ("GET", "/v1/backup/export") => match env.export_backup() {
            Ok(bytes) => HttpResponse::bytes(200, "application/gzip", bytes),
            Err(e) => HttpResponse::err(500, e),
        },
        ("POST", "/v1/backup/import") => match env.import_backup(body) {
            Ok(res) => HttpResponse::json(200, &res),
            Err(e) => HttpResponse::err(400, e),
        },
        ("POST", "/v1/upgrade") => match env.stage_upgrade(body) {
            Ok(res) => HttpResponse::json(200, &res),
            Err(e) => HttpResponse::err(400, e),
        },
        ("POST", "/v1/factory-reset") => match env.factory_reset() {
            Ok(res) => HttpResponse::json(200, &res),
            Err(e) => HttpResponse::err(500, e),
        },
        ("POST", "/v1/reboot") => match env.reboot() {
            Ok(res) => HttpResponse::json(200, &res),
            Err(e) => HttpResponse::err(500, e),
        },
        ("GET", "/v1/nftables") => match env.query_nftables(&[]) {
            Ok(res) => HttpResponse::json(200, &res),
            Err(e) => HttpResponse::err(400, e),
        },
        ("POST", "/v1/nftables") => {
            let parsed = if body.is_empty() {
                Ok(NftablesRequest::default())
            } else {
                serde_json::from_slice::<NftablesRequest>(body)
                    .map_err(|e| format!("invalid NftablesRequest JSON: {e}"))
            };
            match parsed {
                Ok(req) => match env.query_nftables(&req.args) {
                    Ok(res) => HttpResponse::json(200, &res),
                    Err(e) => HttpResponse::err(400, e),
                },
                Err(e) => HttpResponse::err(400, e),
            }
        }
        ("POST", "/v1/core/grant-caps") => match serde_json::from_slice::<CoreCapRequest>(body) {
            Ok(req) => match env.grant_user_core_caps(&req.core) {
                Ok(res) => HttpResponse::json(200, &res),
                Err(e) => HttpResponse::err(400, e),
            },
            Err(e) => HttpResponse::err(400, format!("invalid CoreCapRequest JSON: {e}")),
        },
        _ => HttpResponse::err(404, format!("unknown endpoint: {method} {path}")),
    }
}

async fn write_response(stream: &mut UnixStream, resp: HttpResponse) -> std::io::Result<()> {
    let hdr = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        resp.status,
        HttpResponse::reason(resp.status),
        resp.content_type,
        resp.body.len()
    );
    stream.write_all(hdr.as_bytes()).await?;
    stream.write_all(&resp.body).await?;
    stream.flush().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn unix_req(sock: &Path, method: &str, path: &str, body: &[u8]) -> (u16, Vec<u8>) {
        let mut s = UnixStream::connect(sock).await.expect("connect agent sock");
        let req = format!(
            "{method} {path} HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\n\r\n",
            body.len()
        );
        s.write_all(req.as_bytes()).await.unwrap();
        s.write_all(body).await.unwrap();
        s.flush().await.unwrap();

        let mut resp = Vec::new();
        s.read_to_end(&mut resp).await.unwrap();
        let hdr_end = resp.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
        let hdr_str = std::str::from_utf8(&resp[..hdr_end]).unwrap();
        let status: u16 = hdr_str
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        (status, resp[hdr_end..].to_vec())
    }

    #[tokio::test]
    async fn unix_rpc_server_handles_full_lifecycle() {
        let tmp = tempfile::tempdir().unwrap();
        let sock = tmp.path().join("agent.sock");
        let env = Arc::new(AgentEnv {
            root_dir: tmp.path().join("root"),
            dry_run: true,
        });
        let (tx, rx) = watch::channel(false);
        let sock_bg = sock.clone();
        let env_bg = Arc::clone(&env);
        let srv = tokio::spawn(async move {
            serve_unix(&sock_bg, env_bg, rx).await.unwrap();
        });

        // Wait for socket bind
        for _ in 0..50 {
            if sock.exists() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }

        let (code, body) = unix_req(&sock, "GET", "/v1/status", b"").await;
        assert_eq!(code, 200);
        let st: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(st["gateway"]["topology"], "static_route");

        // Apply standalone gateway config
        let mut gw = GatewayConfig::default();
        gw.topology = "standalone".into();
        gw.cn_dns = "119.29.29.29:53".into();
        let (code, _) = unix_req(
            &sock,
            "POST",
            "/v1/gateway/apply",
            &serde_json::to_vec(&gw).unwrap(),
        )
        .await;
        assert_eq!(code, 200);

        let (code, body) = unix_req(&sock, "GET", "/v1/gateway", b"").await;
        assert_eq!(code, 200);
        let loaded: GatewayConfig = serde_json::from_slice(&body).unwrap();
        assert_eq!(loaded.topology, "standalone");

        // Export backup over HTTP
        let (code, gz) = unix_req(&sock, "GET", "/v1/backup/export", b"").await;
        assert_eq!(code, 200);
        assert!(gz.len() > 32);

        // Read-only nftables inspection & mutating command rejection
        let (code, nft_body) = unix_req(
            &sock,
            "POST",
            "/v1/nftables",
            br#"{"args":["list","table","ip","ppgw"]}"#,
        )
        .await;
        assert_eq!(code, 200);
        let nft_json: serde_json::Value = serde_json::from_slice(&nft_body).unwrap();
        assert_eq!(nft_json["ok"], true);
        assert_eq!(nft_json["exit_code"], 0);

        let (code, _) = unix_req(
            &sock,
            "POST",
            "/v1/nftables",
            br#"{"args":["flush","ruleset"]}"#,
        )
        .await;
        assert_eq!(code, 400);

        // Factory reset & reboot endpoints
        let (code, _) = unix_req(&sock, "POST", "/v1/factory-reset", b"").await;
        assert_eq!(code, 200);
        assert!(env.resolve_path("/data/.factory-reset").is_file());

        let (code, rb_body) = unix_req(&sock, "POST", "/v1/reboot", b"").await;
        assert_eq!(code, 200);
        let rb_json: serde_json::Value = serde_json::from_slice(&rb_body).unwrap();
        assert_eq!(rb_json["reload_type"], "reboot");

        let _ = tx.send(true);
        let _ = srv.await;
    }
}
