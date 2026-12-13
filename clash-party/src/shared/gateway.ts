export type GatewayTopology = 'static_route' | 'standalone'
export type SniffboxBackend = 'mihomo' | 'tessera'
export type CfProxyMode = 'yes' | 'no' | 'both'
export type CfProtocolMode = 'auto' | 'quic' | 'http2'
export type NetworkMode = 'single' | 'bridge'
export type Ipv4Mode = 'dhcp' | 'static'
export type Ipv6Mode = 'disabled' | 'slaac' | 'dhcpv6' | 'static'

export interface IGatewayConfig {
  sniffbox_enable: boolean
  sniffbox_backend: SniffboxBackend
  tessera_target: string
  tessera_enable: boolean
  tessera_mihomo_node: boolean
  tessera_allow_lan: boolean
  tessera_socks_password: string
  tessera_socks_port: number
  tessera_web_port: number
  topology: GatewayTopology
  cn_dns: string
  direct_domains: string[]
  fake_cidr: string
  udp_enable: boolean
  udp_max_sessions: number
  block_bittorrent: boolean
  block_quic: boolean
  block_unknown: boolean
  openport: boolean
  openport_auth: string
  proxy_cidr: string
  admin_cidr: string
  dns_burn: boolean
  ex_dns: string
  dns_ip: string
  dns_port: number
  net_rec: boolean
  max_rec: number
  net_cleanday: number
  cloudflared_token: string
  cf_proxy: CfProxyMode
  cf_protocol: CfProtocolMode
  clash_web_password_hash: string
}

export interface IExtraUplinkConfig {
  name: string
  interface: string
  ipv4_address: string
  ipv4_gateway: string
  route_table: number
  fwmark: number
}

export interface INetworkConfig {
  mode: NetworkMode
  primary_nic: string
  bridge_nics: string[]
  ipv4_mode: Ipv4Mode
  ipv4_address: string
  ipv4_gateway: string
  ipv4_dns: string[]
  extra_ipv4_addresses: string[]
  extra_uplinks: IExtraUplinkConfig[]
  ipv6_mode: Ipv6Mode
  ipv6_address: string
  ipv6_gateway: string
  ula_enable: boolean
}

export interface INicInfo {
  name: string
  mac: string
  operstate: string
  carrier: boolean
  speed_mbps: number | null
  duplex: string | null
  driver: string | null
  is_physical: boolean
  is_bridge: boolean
  master: string | null
  ipv4: string[]
  ipv6: string[]
}

export interface IServiceStates {
  sniffbox_running: boolean
  mihomo_running: boolean
  tessera_running: boolean
  tessera_installed: boolean
  ssh_enabled: boolean
  ssh_running: boolean
}

export interface ISystemStatus {
  version: string
  hostname: string
  kernel: string
  arch: string
  uptime_secs: number
  active_interface: string | null
  active_ipv4: string | null
  active_gateway: string | null
  active_mac: string | null
  nics: INicInfo[]
  services: IServiceStates
  gateway: IGatewayConfig
  network: INetworkConfig
  tessera_decoders?: string[]
  tessera_groups?: string[]
  dry_run: boolean
  docker_mode?: boolean
}

export interface ISshRequest {
  enabled: boolean
  root_password?: string
  authorized_keys?: string
}

export interface IApplyResult {
  ok: boolean
  reload_type: string
  message: string
}

export interface IWebAuthStatus {
  initialized: boolean
  authenticated: boolean
  adminCidr: string
  clientIp?: string
  dockerMode?: boolean
  authDisabled?: boolean
  webPort?: number
}

export const DEFAULT_GATEWAY_CONFIG: IGatewayConfig = {
  sniffbox_enable: true,
  sniffbox_backend: 'mihomo',
  tessera_target: '',
  tessera_enable: false,
  tessera_mihomo_node: true,
  tessera_allow_lan: false,
  tessera_socks_password: '',
  tessera_socks_port: 10800,
  tessera_web_port: 19090,
  topology: 'static_route',
  cn_dns: '223.5.5.5:53',
  direct_domains: [],
  fake_cidr: '7.0.0.0/8',
  udp_enable: true,
  udp_max_sessions: 4096,
  block_bittorrent: true,
  block_quic: false,
  block_unknown: false,
  openport: false,
  openport_auth: '',
  proxy_cidr: '',
  admin_cidr: '',
  dns_burn: true,
  ex_dns: '223.5.5.5,119.29.29.29,1.1.1.1,8.8.8.8',
  dns_ip: '223.5.5.5',
  dns_port: 53,
  net_rec: true,
  max_rec: 5000,
  net_cleanday: 0,
  cloudflared_token: '',
  cf_proxy: 'yes',
  cf_protocol: 'auto',
  clash_web_password_hash: ''
}

export const DEFAULT_NETWORK_CONFIG: INetworkConfig = {
  mode: 'single',
  primary_nic: '',
  bridge_nics: [],
  ipv4_mode: 'dhcp',
  ipv4_address: '',
  ipv4_gateway: '',
  ipv4_dns: ['223.5.5.5', '119.29.29.29'],
  extra_ipv4_addresses: [],
  extra_uplinks: [],
  ipv6_mode: 'disabled',
  ipv6_address: '',
  ipv6_gateway: '',
  ula_enable: false
}
