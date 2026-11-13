# PaoPaoGateWay × Clash Party 混血透明网关固件 (Gateway Appliance Edition)

本项目将 **PaoPaoGateWay (`sniffbox` Rust 高性能透明数据面)** 与硬 Fork 定制版 **Clash Party (原生双端 Kiosk 桌面 + `:80` 局域网 Web 控制台)** 深度融合于统一的 **Debian 12 (Bookworm)** 固件体系中。

## 核心架构特性

1. **纯粹 Mihomo Smart 单一出口数据面 (`sniffbox` × `mihomo-smart`)**
   - 移除传统 `ovpn` / `free` / 外部 `socks5` 历史分支，`sniffbox` 接管局域网 `0.0.0.0:53` 高并发 DNS 与 `nftables` `TPROXY`（TCP + UDP），出口固定指向本机沙盒化的 Clash Party **Smart 内核 (`mihomo-smart` + 预置离线 LightGBM `Model.bin`，同时内置 `mihomo` 正式版 / `mihomo-alpha` 预览版可随时切换)**（`127.0.0.1:1080`, `routing-mark: 255`），双方共享 `/tmp/ppgw-mihomo.sock` 控制套接字。
   - **双拓扑模式自由切换**：
     - **主路由静态路由 / 纯 FakeIP 模式（默认）**：主路由写静态路由将 `fake_cidr` (`7.0.0.0/8` / `198.18.0.0/15`) 指回本网关，国内直连流量走主路由硬件转发，不经过旁路由 CPU。
     - **独立旁路由模式（CN 域名前置分流）**：免改主路由静态路由表，`sniffbox` 在 `:53` 前置匹配 `GeoSite.dat` 及自定义直连域名返回真实国内 IP，非 CN 域名返回 FakeIP。
2. **特权系统守护进程 (`sb-agent`)**
   - 监听 `/run/ppgw-agent.sock` Unix 套接字，提供物理网卡状态探测、单网口 / 多网口一键 `br0` 盲插交换机网桥 (`systemd-networkd`)、IPv4 DHCP/Static、IPv6/ULA、原子 `nftables` 规则生成、热/冷重载编排、SSH 开关与公钥写入、全量 `.tar.gz` 备份恢复、`.upd` SquashFS 固件 SHA-256 校验与无损暂存，以及恢复出厂设置。
3. **双显示原生管理界面 (`clash-party`)**
   - **HDMI/VGA 本地屏幕 Kiosk 模式**：`LightDM + Openbox` 开机免密全屏直入 Clash Party，支持 `Ctrl + Alt + R` 一键急救重置回 DHCP。
   - **`:80` 局域网原生浏览器 Web 模式**：主进程内置 Express 5 + WebSocket IPC 网关 (`/ws/ipc`)、交互式终端 (`/ws/pty`) 及 `sb-web` 反向代理 (`/sb-web/*`)，首次访问强制引导设置 Web 管理密码并支持 `admin_cidr` 源 IP 白名单。
4. **OverlayFS 只读固件与一键无损升级 (`image-builder`)**
   - 首次启动自动扩容数据分区 (`growpart` + `resize2fs`)，底层 SquashFS 只读防掉电损坏，支持 `.img.gz`（GPT + Hybrid MBR，BIOS + UEFI 双引导）、`.qcow2`（PVE/KVM）、`.vmdk`（VMware/ESXi）及 `.upd` 在线无损升级包。

## 仓库目录结构

- `sniffbox/`：精简后的 Rust 数据面 (`crates/sniffbox`, `crates/sb-dns`, `crates/sb-ppgw`, `crates/sb-web`) 与特权管理守护进程 (`crates/sb-agent`)
- `clash-party/`：硬 Fork 定制版 Clash Party（默认启用 `mihomo-smart` 内核与 Smart 覆写、预置 `extra/sidecar/` 与 `extra/files/Model.bin`，含 `src/main/gateway/`, `src/main/webserver/`, `src/renderer/src/utils/webIpc.ts` 及 `login` / `gateway` / `sysnet` / `sbweb` / `appliance` 五大新增页面）
- `image-builder/`：Debian 12 SquashFS + OverlayFS 固件构建脚本、systemd 服务单元、initramfs 钩子与 Openbox Kiosk 配置
- `.github/workflows/build-appliance.yml`：GitHub Actions 全自动构建发布流水线

## 本地开发与构建命令

```bash
# 1. 编译并测试 Rust 数据面与特权守护进程
cd sniffbox
cargo test -p sb-dns -p sb-ppgw -p sb-web -p sb-agent
cargo build --release --bin sniffbox --bin sb-agent

# 2. 拉取 Smart/Mihomo 内核与规则模型并构建 Clash Party (Electron Kiosk + :80 Web Renderer)
cd ../clash-party
pnpm install --ignore-scripts
node scripts/prepare.mjs
pnpm run typecheck
npx electron-vite build

# 3. 使用 Docker 构建完整 Debian 12 多格式虚拟机与物理机镜像 (.img.gz / .qcow2 / .vmdk / .upd)
cd ..
docker build -t ppgw-appliance-builder -f image-builder/Dockerfile.builder image-builder
docker run --rm --privileged -v /dev:/dev -v "$PWD:/workspace" ppgw-appliance-builder \
  /bin/bash -euxc "./image-builder/scripts/build-rootfs.sh && ./image-builder/scripts/build-images.sh"
```
