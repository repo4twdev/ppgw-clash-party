// PPGW x Clash Party Gateway Edition — Privileged Agent Data Models

use serde::{Deserialize, Serialize};

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct GatewayConfig {
    /// Enable Rust sniffbox transparent data plane; when false, Mihomo native TPROXY takes over :53 & :1081
    #[serde(default = "default_true")]
    pub sniffbox_enable: bool,
    /// "static_route" (default) or "standalone"
    pub topology: String,
    /// Upstream domestic DNS used in standalone mode (e.g. "223.5.5.5:53")
    pub cn_dns: String,
    /// Custom direct/bypass domains in standalone mode -> /etc/ppgw/direct-domains.txt
    pub direct_domains: Vec<String>,
    /// FakeIP IPv4 CIDR (e.g. "7.0.0.0/8" or "198.18.0.0/15")
    pub fake_cidr: String,
    /// Enable transparent UDP TPROXY & SOCKS5 UDP associate
    pub udp_enable: bool,
    /// Max concurrent UDP sessions in sniffbox
    pub udp_max_sessions: usize,
    /// Sniffbox L7 protocol blocking flags
    pub block_bittorrent: bool,
    pub block_quic: bool,
    pub block_unknown: bool,
    /// Expose LAN SOCKS5/HTTP inbound port :1080 via nftables
    pub openport: bool,
    /// Optional "username:password" for LAN :1080 inbound proxy
    pub openport_auth: String,
    /// Comma-separated CIDR ACL for LAN clients allowed through proxy (empty = all)
    pub proxy_cidr: String,
    /// Comma-separated CIDR ACL for Web UI (:80) and sb-web admin access (empty = all)
    pub admin_cidr: String,
    /// Pre-resolve proxy server domains across multiple DNS servers on profile load
    pub dns_burn: bool,
    /// Comma-separated upstream DNS servers for dns_burn
    pub ex_dns: String,
    /// Trusted DNS resolver IP & port
    pub dns_ip: String,
    pub dns_port: u16,
    /// Domain/client traffic analytics in sniffbox / sb-web
    pub net_rec: bool,
    pub max_rec: usize,
    pub net_cleanday: u8,
    /// Cloudflared Zero Trust tunnel configuration
    pub cloudflared_token: String,
    /// "yes" | "no" | "both"
    pub cf_proxy: String,
    /// "auto" | "quic" | "http2"
    pub cf_protocol: String,
    /// SHA-256 / PBKDF2 password hash for Clash Party :80 Web login (empty = uninitialized)
    pub clash_web_password_hash: String,
}

impl Default for GatewayConfig {
    fn default() -> Self {
        Self {
            sniffbox_enable: true,
            topology: "static_route".into(),
            cn_dns: "223.5.5.5:53".into(),
            direct_domains: Vec::new(),
            fake_cidr: "7.0.0.0/8".into(),
            udp_enable: true,
            udp_max_sessions: 4096,
            block_bittorrent: true,
            block_quic: false,
            block_unknown: false,
            openport: false,
            openport_auth: String::new(),
            proxy_cidr: String::new(),
            admin_cidr: String::new(),
            dns_burn: true,
            ex_dns: "223.5.5.5,119.29.29.29,1.1.1.1,8.8.8.8".into(),
            dns_ip: "223.5.5.5".into(),
            dns_port: 53,
            net_rec: true,
            max_rec: 5000,
            net_cleanday: 0,
            cloudflared_token: String::new(),
            cf_proxy: "yes".into(),
            cf_protocol: "auto".into(),
            clash_web_password_hash: String::new(),
        }
    }
}

impl GatewayConfig {
    /// Returns true if transitioning from `prev` to `self` requires restarting sniffbox
    /// rather than sending SIGHUP hot-reload.
    pub fn requires_cold_restart(&self, prev: &Self) -> bool {
        self.sniffbox_enable != prev.sniffbox_enable
            || self.fake_cidr.trim() != prev.fake_cidr.trim()
            || self.udp_max_sessions != prev.udp_max_sessions
            || self.udp_enable != prev.udp_enable
            || self.net_rec != prev.net_rec
    }

    pub fn validate(&self) -> Result<(), String> {
        let cidr: ipnet::Ipv4Net = self
            .fake_cidr
            .trim()
            .parse()
            .map_err(|e| format!("invalid fake_cidr {:?}: {e}", self.fake_cidr))?;
        if cidr.prefix_len() > 24 {
            return Err("fake_cidr prefix length must be <= /24".into());
        }
        if !matches!(self.topology.as_str(), "static_route" | "standalone") {
            return Err(format!("invalid topology {:?}", self.topology));
        }
        for item in self.proxy_cidr.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            if item.parse::<ipnet::Ipv4Net>().is_err() && item.parse::<std::net::Ipv4Addr>().is_err() {
                return Err(format!("invalid proxy_cidr entry {item:?}"));
            }
        }
        for item in self.admin_cidr.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            if item.parse::<ipnet::Ipv4Net>().is_err() && item.parse::<std::net::Ipv4Addr>().is_err() {
                return Err(format!("invalid admin_cidr entry {item:?}"));
            }
        }
        if !self.openport_auth.is_empty() && !self.openport_auth.contains(':') {
            return Err("openport_auth must be empty or 'username:password'".into());
        }
        if !matches!(self.cf_proxy.as_str(), "yes" | "no" | "both") {
            return Err(format!("invalid cf_proxy {:?}", self.cf_proxy));
        }
        if !matches!(self.cf_protocol.as_str(), "auto" | "quic" | "http2") {
            return Err(format!("invalid cf_protocol {:?}", self.cf_protocol));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct NetworkConfig {
    /// "single" (single primary NIC) or "bridge" (1-click br0 blind-plug bridge across physical NICs)
    pub mode: String,
    /// Selected NIC when mode == "single" (empty = first physical NIC)
    pub primary_nic: String,
    /// Physical NICs to enslave when mode == "bridge" (empty = all physical NICs)
    pub bridge_nics: Vec<String>,
    /// "dhcp" or "static"
    pub ipv4_mode: String,
    /// CIDR format e.g. "192.168.1.2/24" when ipv4_mode == "static"
    pub ipv4_address: String,
    /// Gateway IPv4 e.g. "192.168.1.1" when ipv4_mode == "static"
    pub ipv4_gateway: String,
    /// Upstream DNS servers for host OS resolution
    pub ipv4_dns: Vec<String>,
    /// "disabled" | "slaac" | "dhcpv6" | "static"
    pub ipv6_mode: String,
    /// CIDR format e.g. "240e::2/64" when ipv6_mode == "static"
    pub ipv6_address: String,
    pub ipv6_gateway: String,
    /// Assign ULA address fd00:7070:6777::1/64 and advertise RA on LAN
    pub ula_enable: bool,
}

impl Default for NetworkConfig {
    fn default() -> Self {
        Self {
            mode: "single".into(),
            primary_nic: String::new(),
            bridge_nics: Vec::new(),
            ipv4_mode: "dhcp".into(),
            ipv4_address: String::new(),
            ipv4_gateway: String::new(),
            ipv4_dns: vec!["223.5.5.5".into(), "119.29.29.29".into()],
            ipv6_mode: "disabled".into(),
            ipv6_address: String::new(),
            ipv6_gateway: String::new(),
            ula_enable: false,
        }
    }
}

impl NetworkConfig {
    pub fn validate(&self) -> Result<(), String> {
        if !matches!(self.mode.as_str(), "single" | "bridge") {
            return Err(format!("invalid network mode {:?}", self.mode));
        }
        if !matches!(self.ipv4_mode.as_str(), "dhcp" | "static") {
            return Err(format!("invalid ipv4_mode {:?}", self.ipv4_mode));
        }
        if self.ipv4_mode == "static" {
            self.ipv4_address
                .trim()
                .parse::<ipnet::Ipv4Net>()
                .map_err(|e| format!("invalid ipv4_address {:?} (use IP/mask e.g. 192.168.1.2/24): {e}", self.ipv4_address))?;
            if !self.ipv4_gateway.trim().is_empty() {
                self.ipv4_gateway
                    .trim()
                    .parse::<std::net::Ipv4Addr>()
                    .map_err(|e| format!("invalid ipv4_gateway {:?}: {e}", self.ipv4_gateway))?;
            }
        }
        if !matches!(self.ipv6_mode.as_str(), "disabled" | "slaac" | "dhcpv6" | "static") {
            return Err(format!("invalid ipv6_mode {:?}", self.ipv6_mode));
        }
        if self.ipv6_mode == "static" && !self.ipv6_address.trim().is_empty() {
            self.ipv6_address
                .trim()
                .parse::<ipnet::Ipv6Net>()
                .map_err(|e| format!("invalid ipv6_address {:?}: {e}", self.ipv6_address))?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NicInfo {
    pub name: String,
    pub mac: String,
    pub operstate: String,
    pub carrier: bool,
    pub speed_mbps: Option<u32>,
    pub duplex: Option<String>,
    pub driver: Option<String>,
    pub is_physical: bool,
    pub is_bridge: bool,
    pub master: Option<String>,
    pub ipv4: Vec<String>,
    pub ipv6: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceStates {
    pub sniffbox_running: bool,
    pub mihomo_running: bool,
    pub ssh_enabled: bool,
    pub ssh_running: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SystemStatus {
    pub version: String,
    pub hostname: String,
    pub kernel: String,
    pub arch: String,
    pub uptime_secs: u64,
    pub active_interface: Option<String>,
    pub active_ipv4: Option<String>,
    pub active_gateway: Option<String>,
    pub active_mac: Option<String>,
    pub nics: Vec<NicInfo>,
    pub services: ServiceStates,
    pub gateway: GatewayConfig,
    pub network: NetworkConfig,
    pub dry_run: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct SshRequest {
    pub enabled: bool,
    /// Optional new root/admin password to set via chpasswd
    pub root_password: Option<String>,
    /// Optional SSH authorized_keys content for root
    pub authorized_keys: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplyResult {
    pub ok: bool,
    pub reload_type: String,
    pub message: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct NftablesRequest {
    pub args: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct NftablesResponse {
    pub ok: bool,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}
