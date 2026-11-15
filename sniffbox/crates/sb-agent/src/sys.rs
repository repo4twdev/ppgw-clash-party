// PPGW x Clash Party Gateway Edition — Privileged System Operations & Sandbox Engine

use crate::model::{
    ApplyResult, GatewayConfig, NetworkConfig, NftablesResponse, NicInfo, ServiceStates,
    SshRequest, SystemStatus,
};
use crate::render::{render_networkd_files, render_nftables, render_ppgw_ini};
use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

pub const AGENT_VERSION: &str = "1.0.0-hybrid";

#[derive(Debug, Clone)]
pub struct AgentEnv {
    /// Prefix directory (`/` on appliance, or a sandbox dir in tests/dev)
    pub root_dir: PathBuf,
    /// When true, skip privileged kernel commands (`nft`, `systemctl`, `networkctl`, `ip rule`, `chpasswd`, `reboot`)
    /// while still writing all generated configuration files for full inspection & verification.
    pub dry_run: bool,
}

impl AgentEnv {
    pub fn resolve_path(&self, rel: &str) -> PathBuf {
        let trimmed = rel.trim_start_matches('/');
        if self.root_dir == Path::new("/") {
            PathBuf::from(rel)
        } else {
            self.root_dir.join(trimmed)
        }
    }

    pub fn ppgw_dir(&self) -> PathBuf {
        self.resolve_path("/etc/ppgw")
    }

    pub fn gateway_json_path(&self) -> PathBuf {
        self.resolve_path("/etc/ppgw/gateway.json")
    }

    pub fn network_json_path(&self) -> PathBuf {
        self.resolve_path("/etc/ppgw/network.json")
    }

    pub fn ppgw_ini_path(&self) -> PathBuf {
        self.resolve_path("/etc/ppgw/ppgw.ini")
    }

    pub fn direct_domains_path(&self) -> PathBuf {
        self.resolve_path("/etc/ppgw/direct-domains.txt")
    }

    pub fn nftables_conf_path(&self) -> PathBuf {
        self.resolve_path("/etc/ppgw/nftables.conf")
    }

    pub fn cn_ipv4_nft_path(&self) -> PathBuf {
        self.resolve_path("/etc/ppgw/cn_ipv4.nft")
    }

    pub fn networkd_dir(&self) -> PathBuf {
        self.resolve_path("/etc/systemd/network")
    }

    pub fn clash_party_data_dir(&self) -> PathBuf {
        self.resolve_path("/var/lib/clash-party")
    }

    pub fn clash_party_user_data_dir(&self) -> PathBuf {
        self.resolve_path("/var/lib/ppgw/.config/mihomo-party")
    }

    pub fn reload_marker_path(&self) -> PathBuf {
        if self.root_dir == Path::new("/") {
            PathBuf::from("/tmp/ppgw_reload.ts")
        } else {
            self.resolve_path("/tmp/ppgw_reload.ts")
        }
    }

    pub fn running_snapshot_path(&self) -> PathBuf {
        if self.root_dir == Path::new("/") {
            PathBuf::from("/tmp/sniffbox_running.ini")
        } else {
            self.resolve_path("/tmp/sniffbox_running.ini")
        }
    }

    pub fn sniffbox_disabled_marker_path(&self) -> PathBuf {
        self.resolve_path("/etc/ppgw/sniffbox_disabled")
    }

    pub fn ensure_dirs(&self) -> std::io::Result<()> {
        for d in [
            self.ppgw_dir(),
            self.networkd_dir(),
            self.clash_party_data_dir(),
            self.resolve_path("/data/upgrade"),
            self.resolve_path("/tmp"),
        ] {
            fs::create_dir_all(&d)?;
            #[cfg(unix)]
            if d != self.resolve_path("/tmp") {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&d, fs::Permissions::from_mode(0o755));
            }
        }
        Ok(())
    }

    pub fn load_gateway_config(&self) -> GatewayConfig {
        let p = self.gateway_json_path();
        fs::read_to_string(&p)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    pub fn load_network_config(&self) -> NetworkConfig {
        let p = self.network_json_path();
        fs::read_to_string(&p)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    pub fn collect_status(&self) -> SystemStatus {
        let nics = discover_nics();
        let gateway = self.load_gateway_config();
        let network = self.load_network_config();
        let default_route = read_default_route();

        let configured_iface: Option<String> = if network.mode == "bridge" {
            Some("br0".to_string())
        } else if !network.primary_nic.trim().is_empty() {
            Some(network.primary_nic.trim().to_string())
        } else {
            nics.iter()
                .find(|n| n.is_physical)
                .map(|n| n.name.clone())
        };

        // Pick active interface: configured iface with IPv4, else default-route iface with IPv4,
        // else br0 with IPv4, else any NIC with IPv4, else configured iface / first NIC.
        let active_nic = configured_iface
            .as_deref()
            .and_then(|ci| nics.iter().find(|n| n.name == ci && !n.ipv4.is_empty()))
            .or_else(|| {
                default_route
                    .as_ref()
                    .and_then(|(iface, _)| nics.iter().find(|n| &n.name == iface && !n.ipv4.is_empty()))
            })
            .or_else(|| nics.iter().find(|n| n.name == "br0" && !n.ipv4.is_empty()))
            .or_else(|| nics.iter().find(|n| !n.ipv4.is_empty()))
            .or_else(|| configured_iface.as_deref().and_then(|ci| nics.iter().find(|n| n.name == ci)))
            .or_else(|| nics.first());

        let active_interface = active_nic.map(|n| n.name.clone());
        let active_ipv4 = active_nic.and_then(|n| n.ipv4.first().cloned());
        let active_mac = active_nic.map(|n| n.mac.clone());
        let active_gateway = default_route
            .and_then(|(_, gw)| (!gw.is_empty()).then_some(gw))
            .or_else(|| {
                if network.ipv4_mode == "static"
                    && !network.ipv4_gateway.trim().is_empty()
                    && active_ipv4.is_some()
                {
                    Some(network.ipv4_gateway.trim().to_string())
                } else {
                    None
                }
            });

        SystemStatus {
            version: AGENT_VERSION.into(),
            hostname: read_trimmed("/etc/hostname").unwrap_or_else(|| "ppgw-gateway".into()),
            kernel: read_kernel_release(),
            arch: std::env::consts::ARCH.into(),
            uptime_secs: read_uptime_secs(),
            active_interface,
            active_ipv4,
            active_gateway,
            active_mac,
            nics,
            services: probe_services(self),
            gateway,
            network,
            dry_run: self.dry_run,
        }
    }

    pub fn apply_gateway(&self, gw: GatewayConfig) -> Result<ApplyResult, String> {
        gw.validate()?;
        self.ensure_dirs().map_err(|e| format!("mkdir failed: {e}"))?;

        let prev = self.load_gateway_config();
        let cold_restart = gw.requires_cold_restart(&prev);
        let net = self.load_network_config();
        let ipv6_enabled = net.ipv6_mode != "disabled" || net.ula_enable;

        // 1. Persist gateway.json
        let gw_json = serde_json::to_string_pretty(&gw).map_err(|e| e.to_string())?;
        atomic_write(&self.gateway_json_path(), gw_json.as_bytes())?;

        // 2. Persist /etc/ppgw/direct-domains.txt
        let mut dom_txt = String::from("# Custom direct domains (bypass FakeIP in standalone mode)\n");
        for d in &gw.direct_domains {
            let trimmed = d.trim();
            if !trimmed.is_empty() {
                dom_txt.push_str(trimmed);
                dom_txt.push('\n');
            }
        }
        atomic_write(&self.direct_domains_path(), dom_txt.as_bytes())?;

        // 3. Render & persist /etc/ppgw/ppgw.ini + sniffbox_disabled marker / running snapshot
        let ini_text = render_ppgw_ini(&gw, ipv6_enabled);
        atomic_write(&self.ppgw_ini_path(), ini_text.as_bytes())?;
        if gw.sniffbox_enable {
            let _ = fs::remove_file(self.sniffbox_disabled_marker_path());
            let snapshot = sb_ppgw::inienv::Ini::parse_lossy(&ini_text).export();
            let _ = atomic_write(&self.running_snapshot_path(), snapshot.as_bytes());
        } else {
            atomic_write(&self.sniffbox_disabled_marker_path(), b"1\n")?;
            let _ = fs::remove_file(self.running_snapshot_path());
        }

        // 4. Render & persist /etc/ppgw/nftables.conf
        let cn_file = self.cn_ipv4_nft_path();
        let nft_text = render_nftables(&gw, Some(&cn_file));
        let nft_path = self.nftables_conf_path();
        atomic_write(&nft_path, nft_text.as_bytes())?;

        // 5. Write reload timestamp marker (/tmp/ppgw_reload.ts)
        let now_ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(1);
        let _ = atomic_write(&self.reload_marker_path(), format!("{now_ts}\n").as_bytes());

        // 6. Execute kernel policy routing + nftables + sniffbox lifecycle orchestration when not in dry-run
        if !self.dry_run {
            ensure_policy_routing();
            run_checked("/usr/sbin/nft", &["-f", &nft_path.to_string_lossy()])?;

            if !gw.sniffbox_enable {
                // Stop synchronously so :53 / :1080 / :1081 are released before Mihomo reloads
                let _ = Command::new("systemctl")
                    .args(["stop", "ppgw-sniffbox.service"])
                    .status();
                stop_process_by_comm("sniffbox");
            } else if !prev.sniffbox_enable || cold_restart {
                let _ = Command::new("systemctl")
                    .args(["restart", "ppgw-sniffbox.service"])
                    .status();
            } else {
                // Send SIGHUP to running sniffbox process for zero-drop hot reload
                if !sighup_process_by_comm("sniffbox") {
                    let _ = Command::new("systemctl")
                        .args(["--no-block", "reload-or-restart", "ppgw-sniffbox.service"])
                        .status();
                }
            }
        }

        let reload_type = if !gw.sniffbox_enable {
            "mihomo_tproxy"
        } else if cold_restart {
            "cold_restart"
        } else {
            "hot_reload"
        };
        Ok(ApplyResult {
            ok: true,
            reload_type: reload_type.into(),
            message: format!("Gateway configuration applied ({reload_type})"),
        })
    }

    pub fn apply_network(&self, net: NetworkConfig) -> Result<ApplyResult, String> {
        net.validate()?;
        self.ensure_dirs().map_err(|e| format!("mkdir failed: {e}"))?;

        let nics = discover_nics();
        let phys: Vec<String> = nics
            .iter()
            .filter(|n| n.is_physical)
            .map(|n| n.name.clone())
            .collect();

        // Persist network.json & ipv6_enabled flag
        let net_json = serde_json::to_string_pretty(&net).map_err(|e| e.to_string())?;
        atomic_write(&self.network_json_path(), net_json.as_bytes())?;
        let ipv6_flag = if net.ipv6_mode != "disabled" || net.ula_enable {
            "1\n"
        } else {
            "0\n"
        };
        let _ = atomic_write(&self.resolve_path("/etc/ppgw/ipv6_enabled"), ipv6_flag.as_bytes());

        // Clean old 10-ppgw-* / 11-ppgw-* / 12-ppgw-* files in /etc/systemd/network
        let netd_dir = self.networkd_dir();
        if let Ok(entries) = fs::read_dir(&netd_dir) {
            for ent in entries.flatten() {
                let name = ent.file_name();
                let s = name.to_string_lossy();
                if s.starts_with("10-ppgw-")
                    || s.starts_with("11-ppgw-")
                    || s.starts_with("12-ppgw-")
                {
                    let _ = fs::remove_file(ent.path());
                }
            }
        }

        let rendered = render_networkd_files(&net, &phys);
        for (fname, content) in &rendered {
            atomic_write(&netd_dir.join(fname), content.as_bytes())?;
        }

        if !self.dry_run {
            let _ = Command::new("systemctl")
                .args(["start", "systemd-networkd.service"])
                .status();

            // Bring physical ports administratively UP so carrier detection and networkd work reliably
            bring_physical_nics_up();

            // If switching away from bridge mode, delete stale br0 link if present
            if net.mode != "bridge" {
                let _ = Command::new("ip").args(["link", "del", "br0"]).status();
            }

            let target_iface = if net.mode == "bridge" {
                "br0".to_string()
            } else if !net.primary_nic.trim().is_empty() {
                net.primary_nic.trim().to_string()
            } else if let Some(first) = phys.first() {
                first.clone()
            } else {
                "eth0".to_string()
            };

            let _ = Command::new("networkctl").arg("reload").status();
            let _ = Command::new("ip")
                .args(["link", "set", "dev", &target_iface, "up"])
                .status();

            let mut reconf_targets = phys.clone();
            if !reconf_targets.contains(&target_iface) {
                reconf_targets.push(target_iface.clone());
            }
            if !reconf_targets.is_empty() {
                let _ = Command::new("networkctl")
                    .arg("reconfigure")
                    .args(&reconf_targets)
                    .status();
            }

            // Wait briefly (up to ~1.5s) for systemd-networkd netlink address assignment to converge
            let expected_static = net.ipv4_address.trim();
            for _ in 0..15 {
                let addrs = query_ip_addrs();
                let has_expected = addrs
                    .get(&target_iface)
                    .map(|(v4, _)| {
                        if net.ipv4_mode == "static" && !expected_static.is_empty() {
                            v4.iter().any(|a| a == expected_static)
                        } else {
                            !v4.is_empty()
                        }
                    })
                    .unwrap_or(false);
                if has_expected {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }

            // Deterministic kernel fallback if static IPv4 was still not applied by systemd-networkd
            if net.ipv4_mode == "static" && !expected_static.is_empty() {
                let still_missing = !query_ip_addrs()
                    .get(&target_iface)
                    .map(|(v4, _)| v4.iter().any(|a| a == expected_static))
                    .unwrap_or(false);
                if still_missing {
                    let _ = Command::new("ip")
                        .args(["link", "set", "dev", &target_iface, "up"])
                        .status();
                    let _ = Command::new("ip")
                        .args(["-4", "addr", "flush", "dev", &target_iface])
                        .status();
                    let _ = Command::new("ip")
                        .args(["-4", "addr", "replace", expected_static, "dev", &target_iface])
                        .status();
                    let gw = net.ipv4_gateway.trim();
                    if !gw.is_empty() {
                        let _ = Command::new("ip")
                            .args([
                                "-4",
                                "route",
                                "replace",
                                "default",
                                "via",
                                gw,
                                "dev",
                                &target_iface,
                                "onlink",
                            ])
                            .status();
                    }
                }
            }
        }

        Ok(ApplyResult {
            ok: true,
            reload_type: "networkd_reload".into(),
            message: format!(
                "Network configuration applied (mode={}, ipv4={})",
                net.mode, net.ipv4_mode
            ),
        })
    }

    pub fn reset_dhcp(&self) -> Result<ApplyResult, String> {
        let mut net = NetworkConfig::default();
        let nics = discover_nics();
        let phys_count = nics.iter().filter(|n| n.is_physical).count();
        // Emergency reset: if multi-NIC box, bridge all physical NICs onto br0 with DHCP so any port works!
        if phys_count > 1 {
            net.mode = "bridge".into();
        } else {
            net.mode = "single".into();
        }
        net.ipv4_mode = "dhcp".into();
        self.apply_network(net)
    }

    pub fn apply_ssh(&self, req: SshRequest) -> Result<ApplyResult, String> {
        self.ensure_dirs().map_err(|e| e.to_string())?;
        let marker = self.resolve_path("/etc/ppgw/ssh_enabled");
        atomic_write(&marker, if req.enabled { b"1\n" } else { b"0\n" })?;

        if let Some(keys) = &req.authorized_keys {
            let ssh_dir = self.resolve_path("/root/.ssh");
            fs::create_dir_all(&ssh_dir).map_err(|e| e.to_string())?;
            let ak_path = ssh_dir.join("authorized_keys");
            atomic_write(&ak_path, format!("{}\n", keys.trim()).as_bytes())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&ssh_dir, fs::Permissions::from_mode(0o700));
                let _ = fs::set_permissions(&ak_path, fs::Permissions::from_mode(0o600));
            }
        }

        if !self.dry_run {
            if let Some(pw) = &req.root_password
                && !pw.is_empty()
            {
                let mut child = Command::new("chpasswd")
                    .stdin(Stdio::piped())
                    .spawn()
                    .map_err(|e| format!("spawn chpasswd: {e}"))?;
                if let Some(mut stdin) = child.stdin.take() {
                    stdin
                        .write_all(format!("root:{pw}\n").as_bytes())
                        .map_err(|e| format!("write chpasswd: {e}"))?;
                }
                let st = child.wait().map_err(|e| format!("wait chpasswd: {e}"))?;
                if !st.success() {
                    return Err("chpasswd returned non-zero status".into());
                }
            }

            let action = if req.enabled {
                ["enable", "--now", "ssh.service"]
            } else {
                ["disable", "--now", "ssh.service"]
            };
            let _ = Command::new("systemctl").args(action).status();
        }

        Ok(ApplyResult {
            ok: true,
            reload_type: "service".into(),
            message: format!("SSH service {}", if req.enabled { "enabled" } else { "disabled" }),
        })
    }

    /// Exports `/etc/ppgw`, `/var/lib/clash-party`, and `/var/lib/ppgw/.config/mihomo-party`
    /// (including `sub-store-data`, excluding transient caches) into an in-memory `.tar.gz` byte buffer.
    pub fn export_backup(&self) -> Result<Vec<u8>, String> {
        self.ensure_dirs().map_err(|e| e.to_string())?;
        let mut buf = Vec::new();
        {
            let enc = GzEncoder::new(&mut buf, Compression::default());
            let mut tar = tar::Builder::new(enc);

            let ppgw = self.ppgw_dir();
            if ppgw.is_dir() {
                tar.append_dir_all("etc/ppgw", &ppgw)
                    .map_err(|e| format!("archive etc/ppgw: {e}"))?;
            }
            let cp = self.clash_party_data_dir();
            if cp.is_dir() {
                tar.append_dir_all("var/lib/clash-party", &cp)
                    .map_err(|e| format!("archive var/lib/clash-party: {e}"))?;
            }
            let user_data = self.clash_party_user_data_dir();
            if user_data.is_dir() {
                let entries = fs::read_dir(&user_data)
                    .map_err(|e| format!("read {}: {e}", user_data.display()))?;
                for ent in entries {
                    let ent = ent.map_err(|e| format!("dir entry: {e}"))?;
                    let name = ent.file_name();
                    let name_str = name.to_string_lossy();
                    if is_transient_user_data_entry(&name_str) {
                        continue;
                    }
                    let src_path = ent.path();
                    let ft = ent
                        .file_type()
                        .map_err(|e| format!("stat {}: {e}", src_path.display()))?;
                    if ft.is_symlink() {
                        continue;
                    }
                    let tar_rel = format!("var/lib/ppgw/.config/mihomo-party/{name_str}");
                    if ft.is_dir() {
                        tar.append_dir_all(&tar_rel, &src_path)
                            .map_err(|e| format!("archive {tar_rel}: {e}"))?;
                    } else if ft.is_file() {
                        tar.append_path_with_name(&src_path, &tar_rel)
                            .map_err(|e| format!("archive {tar_rel}: {e}"))?;
                    }
                }
            }
            let enc = tar.into_inner().map_err(|e| format!("finish tar: {e}"))?;
            enc.finish().map_err(|e| format!("finish gzip: {e}"))?;
        }
        Ok(buf)
    }

    /// Imports a `.tar.gz` backup archive safely (rejecting path traversal) and re-applies gateway config.
    pub fn import_backup(&self, archive_bytes: &[u8]) -> Result<ApplyResult, String> {
        self.ensure_dirs().map_err(|e| e.to_string())?;
        let dec = GzDecoder::new(archive_bytes);
        let mut archive = tar::Archive::new(dec);
        let mut restored_user_data = false;

        let entries = archive
            .entries()
            .map_err(|e| format!("invalid backup tar.gz: {e}"))?;
        for entry_res in entries {
            let mut entry = entry_res.map_err(|e| format!("corrupt tar entry: {e}"))?;
            if entry.header().entry_type().is_symlink() || entry.header().entry_type().is_hard_link() {
                continue;
            }
            let rel_path = entry
                .path()
                .map_err(|e| format!("invalid entry path: {e}"))?
                .into_owned();

            // Strict path whitelist & traversal check
            if rel_path
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::RootDir))
            {
                return Err(format!("unsafe path in backup archive: {}", rel_path.display()));
            }
            let rel_str = rel_path.to_string_lossy();
            let mapped_rel: Option<String> = if rel_str == "etc/ppgw"
                || rel_str.starts_with("etc/ppgw/")
                || rel_str == "var/lib/clash-party"
                || rel_str.starts_with("var/lib/clash-party/")
            {
                Some(rel_str.into_owned())
            } else if let Some(rest) = rel_str.strip_prefix("var/lib/ppgw/.config/mihomo-party/") {
                let top = rest.split('/').next().unwrap_or("");
                if top.is_empty() || is_transient_user_data_entry(top) {
                    None
                } else {
                    restored_user_data = true;
                    Some(rel_str.into_owned())
                }
            } else if rel_str == "data/auth/gateway.json" {
                Some("etc/ppgw/gateway.json".into())
            } else if let Some(rest) = rel_str.strip_prefix("data/") {
                let top = rest.split('/').next().unwrap_or("");
                if top.is_empty() || is_transient_user_data_entry(top) {
                    None
                } else {
                    restored_user_data = true;
                    Some(format!("var/lib/ppgw/.config/mihomo-party/{rest}"))
                }
            } else {
                None
            };

            let Some(target_rel) = mapped_rel else {
                continue;
            };
            let dest = self.resolve_path(&format!("/{target_rel}"));
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            entry
                .unpack(&dest)
                .map_err(|e| format!("unpack {}: {e}", dest.display()))?;
        }

        if restored_user_data && !self.dry_run {
            let user_dir = self.clash_party_user_data_dir();
            if user_dir.exists() {
                let _ = Command::new("chown")
                    .args(["-R", "ppgw:mihomo"])
                    .arg(&user_dir)
                    .status();
            }
        }

        // Re-apply restored gateway config
        let gw = self.load_gateway_config();
        self.apply_gateway(gw)?;

        Ok(ApplyResult {
            ok: true,
            reload_type: "backup_restore".into(),
            message: "Configuration backup restored and applied".into(),
        })
    }

    /// Verifies and stages a `.upd` firmware upgrade bundle.
    ///
    /// Wire format of `.upd`:
    /// - Magic: `PPGWUPD1\n` (9 bytes)
    /// - Header line: `<64-hex-sha256> <version>\n`
    /// - Payload: SquashFS rootfs image (`hsqs` magic at payload start)
    pub fn stage_upgrade(&self, upd_bytes: &[u8]) -> Result<ApplyResult, String> {
        const MAGIC: &[u8] = b"PPGWUPD1\n";
        if !upd_bytes.starts_with(MAGIC) {
            return Err("invalid .upd file: missing PPGWUPD1 header magic".into());
        }
        let rest = &upd_bytes[MAGIC.len()..];
        let Some(nl_pos) = rest.iter().position(|&b| b == b'\n') else {
            return Err("invalid .upd file: malformed manifest line".into());
        };
        let header_line = std::str::from_utf8(&rest[..nl_pos])
            .map_err(|_| "invalid .upd manifest UTF-8")?
            .trim();
        let payload = &rest[nl_pos + 1..];

        let mut parts = header_line.split_whitespace();
        let expected_sha = parts
            .next()
            .ok_or("invalid .upd manifest: missing sha256")?
            .to_ascii_lowercase();
        let version = parts.next().unwrap_or("unknown");

        if payload.len() < 4 || &payload[..4] != b"hsqs" {
            return Err("invalid .upd payload: missing SquashFS (hsqs) superblock magic".into());
        }

        let mut hasher = Sha256::new();
        hasher.update(payload);
        let actual_sha = hex::encode(hasher.finalize());
        if actual_sha != expected_sha {
            return Err(format!(
                ".upd payload SHA-256 mismatch: expected {expected_sha}, got {actual_sha}"
            ));
        }

        self.ensure_dirs().map_err(|e| e.to_string())?;
        let stage_dir = self.resolve_path("/data/upgrade");
        atomic_write(&stage_dir.join("rootfs.squashfs.new"), payload)?;
        atomic_write(
            &stage_dir.join("pending.json"),
            serde_json::json!({
                "version": version,
                "sha256": actual_sha,
                "size": payload.len(),
            })
            .to_string()
            .as_bytes(),
        )?;

        Ok(ApplyResult {
            ok: true,
            reload_type: "reboot_required".into(),
            message: format!(
                "Firmware {version} verified (SHA-256 OK) and staged for lossless upgrade on next reboot"
            ),
        })
    }

    pub fn factory_reset(&self) -> Result<ApplyResult, String> {
        self.ensure_dirs().map_err(|e| e.to_string())?;
        let marker = self.resolve_path("/data/.factory-reset");
        atomic_write(&marker, b"1\n")?;

        if self.dry_run {
            // In dry-run/sandbox mode, also reset configs to defaults immediately so tests can verify
            let _ = fs::remove_file(self.gateway_json_path());
            let _ = fs::remove_file(self.network_json_path());
        }

        Ok(ApplyResult {
            ok: true,
            reload_type: "factory_reset".into(),
            message: "已写入恢复出厂标记，重启系统后将自动清空 OverlayFS 数据层并恢复初始状态".into(),
        })
    }

    pub fn reboot(&self) -> Result<ApplyResult, String> {
        if !self.dry_run {
            std::thread::spawn(|| {
                std::thread::sleep(std::time::Duration::from_millis(450));
                let status = Command::new("systemctl").arg("reboot").status();
                if !matches!(status, Ok(s) if s.success()) {
                    let _ = Command::new("/sbin/reboot").status();
                }
            });
        }

        Ok(ApplyResult {
            ok: true,
            reload_type: "reboot".into(),
            message: "系统正在重启，请等待约 15~30 秒后重新连接".into(),
        })
    }

    pub fn query_nftables(&self, raw_args: &[String]) -> Result<NftablesResponse, String> {
        let args = validate_readonly_nft_args(raw_args)?;
        if self.dry_run {
            let stdout = fs::read_to_string(self.nftables_conf_path())
                .unwrap_or_else(|_| "# dry-run: no /etc/ppgw/nftables.conf rendered yet\n".into());
            return Ok(NftablesResponse {
                ok: true,
                exit_code: 0,
                stdout,
                stderr: String::new(),
            });
        }

        let nft_bin = if Path::new("/usr/sbin/nft").exists() {
            "/usr/sbin/nft"
        } else {
            "nft"
        };
        let out = Command::new(nft_bin)
            .args(&args)
            .output()
            .map_err(|e| format!("failed to execute {nft_bin}: {e}"))?;
        let exit_code = out.status.code().unwrap_or(1);
        Ok(NftablesResponse {
            ok: out.status.success(),
            exit_code,
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        })
    }
}

pub fn validate_readonly_nft_args(raw_args: &[String]) -> Result<Vec<String>, String> {
    if raw_args.is_empty() {
        return Ok(vec!["list".into(), "ruleset".into()]);
    }
    if raw_args.len() > 16 {
        return Err("too many nft arguments".into());
    }

    let mut validated = Vec::with_capacity(raw_args.len());
    let mut non_flag_tokens: Vec<&str> = Vec::new();
    let mut info_only_flag = false;

    for arg in raw_args {
        let trimmed = arg.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.contains([';', '\n', '\r', '\0']) {
            return Err(format!("forbidden character in nft argument {trimmed:?}"));
        }

        if non_flag_tokens.is_empty() && trimmed.starts_with('-') {
            if trimmed.starts_with("--") {
                match trimmed {
                    "--handle"
                    | "--numeric"
                    | "--stateless"
                    | "--terse"
                    | "--json"
                    | "--numeric-priority"
                    | "--numeric-protocol"
                    | "--numeric-time"
                    | "--reversedns"
                    | "--guid"
                    | "--service" => {}
                    "--version" | "--help" => {
                        info_only_flag = true;
                    }
                    _ => {
                        return Err(format!(
                            "disallowed nft option {trimmed:?} (only read-only list options are permitted)"
                        ));
                    }
                }
            } else {
                let flags = &trimmed[1..];
                if flags.is_empty() {
                    return Err("invalid bare '-' nft argument".into());
                }
                for ch in flags.chars() {
                    match ch {
                        'a' | 'n' | 's' | 't' | 'j' | 'y' | 'p' | 'T' | 'N' | 'u' | 'S' => {}
                        'v' | 'h' => {
                            info_only_flag = true;
                        }
                        _ => {
                            return Err(format!(
                                "disallowed nft short flag '-{ch}' (only read-only list flags are permitted)"
                            ));
                        }
                    }
                }
            }
            validated.push(trimmed.to_string());
        } else {
            non_flag_tokens.push(trimmed);
            validated.push(trimmed.to_string());
        }
    }

    if non_flag_tokens.is_empty() {
        if info_only_flag {
            return Ok(validated);
        }
        validated.push("list".into());
        validated.push("ruleset".into());
        return Ok(validated);
    }

    if non_flag_tokens[0] != "list" {
        return Err(format!(
            "only read-only 'nft list ...' queries are allowed via sb-agent (got {:?})",
            non_flag_tokens[0]
        ));
    }

    Ok(validated)
}

pub fn atomic_write(path: &Path, data: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
    }
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    {
        let mut f = fs::File::create(&tmp).map_err(|e| format!("create {}: {e}", tmp.display()))?;
        f.write_all(data)
            .map_err(|e| format!("write {}: {e}", tmp.display()))?;
        let _ = f.sync_all();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Explicitly set 0644 regardless of service UMask so unprivileged daemons
        // such as systemd-networkd (User=systemd-network) can always read rendered units.
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o644));
    }
    fs::rename(&tmp, path).map_err(|e| format!("rename -> {}: {e}", path.display()))
}

fn bring_physical_nics_up() {
    let Ok(entries) = fs::read_dir("/sys/class/net") else {
        return;
    };
    for ent in entries.flatten() {
        let name = ent.file_name().to_string_lossy().to_string();
        if name == "lo"
            || name.starts_with("veth")
            || name.starts_with("docker")
            || name.starts_with("tun")
        {
            continue;
        }
        let base = ent.path();
        let is_bridge = base.join("bridge").is_dir();
        let is_physical = base.join("device").exists() && !is_bridge;
        if is_physical {
            let _ = Command::new("ip")
                .args(["link", "set", "dev", &name, "up"])
                .status();
        }
    }
}

fn ensure_policy_routing() {
    for mark in ["1", "2"] {
        let _ = Command::new("ip")
            .args(["rule", "del", "fwmark", mark, "table", "100"])
            .stderr(Stdio::null())
            .status();
        let _ = Command::new("ip")
            .args(["rule", "add", "fwmark", mark, "table", "100"])
            .status();
    }
    let _ = Command::new("ip")
        .args(["route", "replace", "local", "0.0.0.0/0", "dev", "lo", "table", "100"])
        .status();
}

fn run_checked(bin: &str, args: &[&str]) -> Result<(), String> {
    let out = Command::new(bin)
        .args(args)
        .output()
        .map_err(|e| format!("exec {bin}: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("{bin} failed: {}", stderr.trim()));
    }
    Ok(())
}

fn find_pids_by_comm(target_comm: &str) -> Vec<i32> {
    let Ok(entries) = fs::read_dir("/proc") else {
        return Vec::new();
    };
    let mut pids = Vec::new();
    for ent in entries.flatten() {
        let Ok(pid) = ent.file_name().to_string_lossy().parse::<i32>() else {
            continue;
        };
        if pid <= 1 {
            continue;
        }
        let comm_path = ent.path().join("comm");
        if let Ok(comm) = fs::read_to_string(comm_path)
            && comm.trim() == target_comm
        {
            pids.push(pid);
        }
    }
    pids
}

fn sighup_process_by_comm(target_comm: &str) -> bool {
    let mut signaled = false;
    for pid in find_pids_by_comm(target_comm) {
        unsafe {
            if libc::kill(pid, libc::SIGHUP) == 0 {
                signaled = true;
            }
        }
    }
    signaled
}

fn stop_process_by_comm(target_comm: &str) {
    let pids = find_pids_by_comm(target_comm);
    if pids.is_empty() {
        return;
    }
    for &pid in &pids {
        unsafe {
            let _ = libc::kill(pid, libc::SIGTERM);
        }
    }
    for _ in 0..20 {
        if find_pids_by_comm(target_comm).is_empty() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    for pid in find_pids_by_comm(target_comm) {
        unsafe {
            let _ = libc::kill(pid, libc::SIGKILL);
        }
    }
    for _ in 0..10 {
        if find_pids_by_comm(target_comm).is_empty() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

fn is_transient_user_data_entry(name: &str) -> bool {
    matches!(
        name,
        "work" | "test" | "cache" | "logs" | "substore" | ".factory-reset" | "auth"
    )
}

fn probe_services(env: &AgentEnv) -> ServiceStates {
    let sniffbox_running = proc_exists(&["sniffbox"]);
    let mihomo_running = proc_exists(&["mihomo-smart", "mihomo", "mihomo-alpha", "clash", "clash-meta"]);
    let ssh_running = proc_exists(&["sshd"]);
    let ssh_enabled = fs::read_to_string(env.resolve_path("/etc/ppgw/ssh_enabled"))
        .map(|s| s.trim() == "1")
        .unwrap_or(ssh_running);
    ServiceStates {
        sniffbox_running,
        mihomo_running,
        ssh_enabled,
        ssh_running,
    }
}

fn proc_exists(names: &[&str]) -> bool {
    let Ok(entries) = fs::read_dir("/proc") else {
        return false;
    };
    for ent in entries.flatten() {
        if ent.file_name().to_string_lossy().parse::<u32>().is_err() {
            continue;
        }
        if let Ok(comm) = fs::read_to_string(ent.path().join("comm")) {
            let c = comm.trim();
            if names.contains(&c) {
                return true;
            }
        }
    }
    false
}

fn read_trimmed(path: &str) -> Option<String> {
    fs::read_to_string(path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn read_kernel_release() -> String {
    read_trimmed("/proc/sys/kernel/osrelease").unwrap_or_else(|| "linux".into())
}

fn read_uptime_secs() -> u64 {
    fs::read_to_string("/proc/uptime")
        .ok()
        .and_then(|s| s.split_whitespace().next()?.split('.').next()?.parse().ok())
        .unwrap_or(0)
}

fn read_default_route() -> Option<(String, String)> {
    let content = fs::read_to_string("/proc/net/route").ok()?;
    for line in content.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() >= 3 && cols[1] == "00000000" {
            let iface = cols[0].to_string();
            if let Ok(gw_le) = u32::from_str_radix(cols[2], 16)
                && gw_le != 0
            {
                let b = gw_le.to_le_bytes();
                return Some((iface, format!("{}.{}.{}.{}", b[0], b[1], b[2], b[3])));
            }
            return Some((iface, String::new()));
        }
    }
    None
}

pub fn discover_nics() -> Vec<NicInfo> {
    let addr_map = query_ip_addrs();
    let Ok(entries) = fs::read_dir("/sys/class/net") else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n != "lo" && !n.starts_with("veth") && !n.starts_with("docker") && !n.starts_with("tun"))
        .collect();
    names.sort();

    let mut out = Vec::new();
    for name in names {
        let base = PathBuf::from("/sys/class/net").join(&name);
        let mac = read_trimmed(&base.join("address").to_string_lossy())
            .unwrap_or_else(|| "00:00:00:00:00:00".into());
        let operstate = read_trimmed(&base.join("operstate").to_string_lossy())
            .unwrap_or_else(|| "unknown".into());
        let carrier = read_trimmed(&base.join("carrier").to_string_lossy())
            .map(|s| s == "1")
            .unwrap_or(operstate == "up");
        let speed_mbps = read_trimmed(&base.join("speed").to_string_lossy())
            .and_then(|s| s.parse::<i32>().ok())
            .filter(|&v| v > 0)
            .map(|v| v as u32);
        let duplex = read_trimmed(&base.join("duplex").to_string_lossy());
        let is_bridge = base.join("bridge").is_dir();
        let is_physical = base.join("device").exists() && !is_bridge;
        let driver = fs::read_link(base.join("device/driver"))
            .ok()
            .and_then(|p| p.file_name().map(|f| f.to_string_lossy().to_string()));
        let master = fs::read_link(base.join("master"))
            .ok()
            .and_then(|p| p.file_name().map(|f| f.to_string_lossy().to_string()));

        let (ipv4, ipv6) = addr_map.get(&name).cloned().unwrap_or_default();

        out.push(NicInfo {
            name,
            mac,
            operstate,
            carrier,
            speed_mbps,
            duplex,
            driver,
            is_physical,
            is_bridge,
            master,
            ipv4,
            ipv6,
        });
    }
    out
}

fn query_ip_addrs() -> std::collections::HashMap<String, (Vec<String>, Vec<String>)> {
    let mut map: std::collections::HashMap<String, (Vec<String>, Vec<String>)> =
        std::collections::HashMap::new();
    let Ok(out) = Command::new("ip").args(["-j", "addr", "show"]).output() else {
        return map;
    };
    let Ok(val) = serde_json::from_slice::<serde_json::Value>(&out.stdout) else {
        return map;
    };
    let Some(arr) = val.as_array() else {
        return map;
    };
    for item in arr {
        let Some(ifname) = item["ifname"].as_str() else {
            continue;
        };
        let mut v4 = Vec::new();
        let mut v6 = Vec::new();
        if let Some(infos) = item["addr_info"].as_array() {
            for info in infos {
                let family = info["family"].as_str().unwrap_or("");
                let scope = info["scope"].as_str().unwrap_or("");
                if scope == "host" {
                    continue;
                }
                if let (Some(local), Some(prefix)) = (info["local"].as_str(), info["prefixlen"].as_u64()) {
                    let cidr = format!("{local}/{prefix}");
                    match family {
                        "inet" => v4.push(cidr),
                        "inet6" if scope != "link" => v6.push(cidr),
                        _ => {}
                    }
                }
            }
        }
        map.insert(ifname.to_string(), (v4, v6));
    }
    map
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sandbox_gateway_network_backup_and_upgrade_roundtrip() {
        let tmp = tempfile::tempdir().unwrap();
        let env = AgentEnv {
            root_dir: tmp.path().to_path_buf(),
            dry_run: true,
        };

        // 1. Apply gateway config
        let mut gw = GatewayConfig::default();
        gw.topology = "standalone".into();
        gw.direct_domains = vec!["corp.internal".into(), "nas.home.arpa".into()];
        let res = env.apply_gateway(gw.clone()).expect("apply gateway");
        assert!(res.ok);
        assert!(env.ppgw_ini_path().is_file());
        assert!(env.nftables_conf_path().is_file());
        assert!(env.direct_domains_path().is_file());

        // Second apply without changing fake_cidr/udp is a hot_reload
        let mut gw2 = gw.clone();
        gw2.proxy_cidr = "192.168.1.0/24".into();
        let res2 = env.apply_gateway(gw2.clone()).expect("hot reload gateway");
        assert_eq!(res2.reload_type, "hot_reload");

        // Changing fake_cidr triggers cold_restart
        let mut gw3 = gw2.clone();
        gw3.fake_cidr = "198.18.0.0/15".into();
        let res3 = env.apply_gateway(gw3.clone()).expect("cold restart gateway");
        assert_eq!(res3.reload_type, "cold_restart");

        // 2. Apply network config & reset_dhcp
        let mut net = NetworkConfig::default();
        net.mode = "bridge".into();
        net.ipv4_mode = "static".into();
        net.ipv4_address = "10.0.0.2/24".into();
        net.ipv4_gateway = "10.0.0.1".into();
        env.apply_network(net).expect("apply network");
        assert!(env.networkd_dir().join("10-ppgw-br0.netdev").is_file());
        assert!(env.networkd_dir().join("12-ppgw-br0.network").is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let netdev_mode = fs::metadata(env.networkd_dir().join("10-ppgw-br0.netdev"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            let network_mode = fs::metadata(env.networkd_dir().join("12-ppgw-br0.network"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(netdev_mode, 0o644, "netdev must be world-readable for systemd-networkd");
            assert_eq!(network_mode, 0o644, "network must be world-readable for systemd-networkd");
        }

        // 3. Export & Import backup
        let archive = env.export_backup().expect("export backup");
        assert!(!archive.is_empty());

        let tmp2 = tempfile::tempdir().unwrap();
        let env2 = AgentEnv {
            root_dir: tmp2.path().to_path_buf(),
            dry_run: true,
        };
        env2.import_backup(&archive).expect("import backup");
        assert_eq!(env2.load_gateway_config().fake_cidr, "198.18.0.0/15");

        // 4. Stage valid & invalid .upd firmware
        let fake_squashfs = b"hsqs_dummy_squashfs_payload_bytes_for_test";
        let mut hasher = Sha256::new();
        hasher.update(fake_squashfs);
        let sha = hex::encode(hasher.finalize());
        let mut upd = Vec::new();
        upd.extend_from_slice(b"PPGWUPD1\n");
        upd.extend_from_slice(format!("{sha} v1.2.0\n").as_bytes());
        upd.extend_from_slice(fake_squashfs);

        let up_res = env.stage_upgrade(&upd).expect("valid .upd");
        assert!(up_res.ok);
        assert!(env.resolve_path("/data/upgrade/rootfs.squashfs.new").is_file());

        // Tampered payload must be rejected
        let mut bad_upd = upd.clone();
        *bad_upd.last_mut().unwrap() ^= 0xff;
        assert!(env.stage_upgrade(&bad_upd).is_err());
    }

    #[test]
    fn sniffbox_toggle_lifecycle_and_legacy_json_default() {
        let tmp = tempfile::tempdir().unwrap();
        let env = AgentEnv {
            root_dir: tmp.path().to_path_buf(),
            dry_run: true,
        };
        env.ensure_dirs().unwrap();

        // Legacy gateway.json without `sniffbox_enable` must default to true
        atomic_write(&env.gateway_json_path(), br#"{"topology":"static_route","fake_cidr":"7.0.0.0/8"}"#).unwrap();
        let loaded = env.load_gateway_config();
        assert!(loaded.sniffbox_enable);

        // Enabling sniffbox creates running snapshot and keeps disabled marker absent
        let res_on = env.apply_gateway(loaded.clone()).unwrap();
        assert_eq!(res_on.reload_type, "hot_reload");
        assert!(env.running_snapshot_path().is_file());
        assert!(!env.sniffbox_disabled_marker_path().exists());

        // Disabling sniffbox writes disabled marker, removes running snapshot, returns mihomo_tproxy
        let mut disabled = loaded.clone();
        disabled.sniffbox_enable = false;
        assert!(disabled.requires_cold_restart(&loaded));
        let res_off = env.apply_gateway(disabled.clone()).unwrap();
        assert_eq!(res_off.reload_type, "mihomo_tproxy");
        assert!(env.sniffbox_disabled_marker_path().is_file());
        assert!(!env.running_snapshot_path().exists());

        // Backup export & import preserves sniffbox_enable=false and disabled marker
        let archive = env.export_backup().unwrap();
        let tmp2 = tempfile::tempdir().unwrap();
        let env2 = AgentEnv {
            root_dir: tmp2.path().to_path_buf(),
            dry_run: true,
        };
        env2.import_backup(&archive).unwrap();
        assert!(!env2.load_gateway_config().sniffbox_enable);
        assert!(env2.sniffbox_disabled_marker_path().is_file());

        // Re-enabling sniffbox removes disabled marker and restores running snapshot
        let mut reenabled = disabled.clone();
        reenabled.sniffbox_enable = true;
        let res_back = env2.apply_gateway(reenabled).unwrap();
        assert_eq!(res_back.reload_type, "cold_restart");
        assert!(!env2.sniffbox_disabled_marker_path().exists());
        assert!(env2.running_snapshot_path().is_file());
    }

    #[test]
    fn reboot_factory_reset_and_nftables_readonly_validation() {
        let tmp = tempfile::tempdir().unwrap();
        let env = AgentEnv {
            root_dir: tmp.path().to_path_buf(),
            dry_run: true,
        };
        env.apply_gateway(GatewayConfig::default()).unwrap();

        assert_eq!(
            validate_readonly_nft_args(&[]).unwrap(),
            vec!["list".to_string(), "ruleset".to_string()]
        );
        assert_eq!(
            validate_readonly_nft_args(&[
                "-an".into(),
                "list".into(),
                "table".into(),
                "ip".into(),
                "ppgw".into()
            ])
            .unwrap(),
            vec!["-an", "list", "table", "ip", "ppgw"]
        );
        assert!(validate_readonly_nft_args(&["flush".into(), "ruleset".into()]).is_err());
        assert!(validate_readonly_nft_args(&["-f".into(), "/etc/ppgw/nftables.conf".into()]).is_err());
        assert!(validate_readonly_nft_args(&["list".into(), "table;flush".into()]).is_err());

        let nft_res = env
            .query_nftables(&["list".into(), "table".into(), "ip".into(), "ppgw".into()])
            .unwrap();
        assert!(nft_res.ok);
        assert_eq!(nft_res.exit_code, 0);
        assert!(nft_res.stdout.contains("table ip ppgw"));

        let fr_res = env.factory_reset().unwrap();
        assert!(fr_res.ok);
        assert_eq!(fr_res.reload_type, "factory_reset");
        assert!(env.resolve_path("/data/.factory-reset").is_file());

        let rb_res = env.reboot().unwrap();
        assert!(rb_res.ok);
        assert_eq!(rb_res.reload_type, "reboot");
    }

    #[test]
    fn substore_and_user_data_backup_roundtrip_excludes_transient_dirs() {
        let tmp = tempfile::tempdir().unwrap();
        let env = AgentEnv {
            root_dir: tmp.path().to_path_buf(),
            dry_run: true,
        };
        env.apply_gateway(GatewayConfig::default()).unwrap();

        let user_data = env.clash_party_user_data_dir();
        let substore_data = user_data.join("sub-store-data");
        let substore_runtime = user_data.join("substore");
        let cache_dir = user_data.join("cache");
        fs::create_dir_all(&substore_data).unwrap();
        fs::create_dir_all(&substore_runtime).unwrap();
        fs::create_dir_all(&cache_dir).unwrap();

        fs::write(user_data.join("config.yaml"), "useSubStore: true\nsubStoreToken: abc123\n").unwrap();
        fs::write(
            substore_data.join("sub-store.json"),
            r#"{"subs":[{"name":"airport-a","url":"https://example.com/sub"}]}"#,
        )
        .unwrap();
        fs::write(substore_runtime.join("sub-store.bundle.js"), "// transient bundle").unwrap();
        fs::write(cache_dir.join("CacheData"), "transient").unwrap();

        let archive = env.export_backup().expect("export backup");

        let tmp2 = tempfile::tempdir().unwrap();
        let env2 = AgentEnv {
            root_dir: tmp2.path().to_path_buf(),
            dry_run: true,
        };
        env2.import_backup(&archive).expect("import backup");

        let restored_user = env2.clash_party_user_data_dir();
        assert!(restored_user.join("config.yaml").is_file());
        assert!(restored_user.join("sub-store-data/sub-store.json").is_file());
        assert!(!restored_user.join("substore/sub-store.bundle.js").exists());
        assert!(!restored_user.join("cache/CacheData").exists());
    }
}
