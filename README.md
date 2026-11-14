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
3. **双构建目标与多端管理界面 (`kiosk` 完整版 / `web` 纯 Web 精简版)**
   - **HDMI/VGA 本地屏幕 Kiosk 模式 (`--edition kiosk`，默认)**：`LightDM + Openbox + Electron` 开机免密全屏直入 Clash Party，支持 `Ctrl + Alt + R` 一键急救重置回 DHCP。
   - **纯 Web 极简无头网关模式 (`--edition web`)**：彻底移除 `Electron / Chromium / Xorg / LightDM / GTK3 / Mesa / CJK 字体`，使用纯 **Node.js 24** 运行完整 Clash Party 后端（Smart 内核编排、订阅/覆写/规则、SQLite 流量统计、MCP、WebDAV、Web PTY、遥测反代），大幅缩减固件体积与内存占用。
   - **HDMI / 虚拟机控制台交互式配网终端 (`tty1` `ppgw-console-tui`)**：接上 HDMI 显示器键盘或打开 Hyper-V / PVE / VMware 控制台窗口即可实时查看物理网卡链路与 IP 状态，交互式配置**网卡静态 IPv4（IP/掩码/网关/DNS 及单网口/`br0` 网桥）**、一键切回 DHCP、Ping 连通性测试、重置 Web 密码、进入 Root Shell 或安全重启/关机。
   - **`:80` 局域网原生浏览器 Web 模式**：主进程内置 Express 5 + WebSocket IPC 网关 (`/ws/ipc`)、交互式终端 (`/ws/pty`) 及 `sb-web` 反向代理 (`/sb-web/*`)，首次访问强制引导设置 Web 管理密码并支持 `admin_cidr` 源 IP 白名单。
4. **OverlayFS 只读固件与一键无损升级 (`image-builder`)**
   - 启动自动检测并扩容数据分区 (`growpart` + `resize2fs`)，底层 SquashFS 只读防掉电损坏，原生支持 `.img.gz`（GPT + Hybrid MBR，BIOS + UEFI 双引导）、`.iso`（轻量自包含安装器镜像，UEFI + Legacy BIOS + Ventoy + 串口安装，支持选盘擦除写入、单盘自动安装与自动扩容 `PPGW_DATA`）、`.qcow2`（PVE/KVM）、`.vmdk`（VMware/ESXi）、`.vhdx`（Microsoft Hyper-V 第一代/第二代，含 `hv_*` 驱动与 `hyperv-daemons` 集成服务）及 `.upd` 在线无损升级包。

## 仓库目录结构

- `sniffbox/`：精简后的 Rust 数据面 (`crates/sniffbox`, `crates/sb-dns`, `crates/sb-ppgw`, `crates/sb-web`) 与特权管理守护进程 (`crates/sb-agent`)
- `clash-party/`：硬 Fork 定制版 Clash Party（默认启用 `mihomo-smart` 内核与 Smart 覆写、预置 `extra/sidecar/` 与 `extra/files/Model.bin`，含 `src/main/gateway/`, `src/main/webserver/`, `src/renderer/src/utils/webIpc.ts` 及 `login` / `gateway` / `sysnet` / `sbweb` / `appliance` 五大新增页面）
- `image-builder/`：Debian 12 SquashFS + OverlayFS 固件构建脚本、systemd 服务单元、initramfs 钩子与 Openbox Kiosk 配置
- `.github/workflows/build-appliance.yml`：GitHub Actions 全自动构建发布流水线

## 本地开发与构建命令

### 方式一：一键增量极速构建（推荐本地开发调试）

`build-local.sh` 会自动维护 Docker 增量编译卷（Cargo 依赖与增量缓存、pnpm/Electron 缓存）、Debian 12 基础系统快照（`image-builder/.cache/`）及源码哈希指纹，未改动模块毫秒级跳过，二次打包仅需 **10～40 秒**：

```bash
# 构建纯 Web + HDMI 终端配网精简版 (.vhdx / .qcow2 / .iso，无 Electron/X11，体积最小)
./image-builder/scripts/build-local.sh --edition web -f vhdx
./image-builder/scripts/build-local.sh --edition web -f iso

# 构建完整 HDMI Kiosk 图形界面 + Web 版 (.vhdx / .iso)
./image-builder/scripts/build-local.sh --edition kiosk -f vhdx
./image-builder/scripts/build-local.sh --edition hdmi -f iso

# 本地极速增量生成 Hyper-V .vhdx、KVM/PVE .qcow2 或物理机安装器 .iso（自动跳过未变更模块，启用快速压缩）
./image-builder/scripts/build-local.sh --edition web --fast -f qcow2
./image-builder/scripts/build-local.sh -f qcow2,vhdx,iso
```

### 方式二：分步手动构建（与 GitHub Actions 流水线一致）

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

# 3. 使用 Docker 构建完整 Debian 12 多格式虚拟机与物理机镜像 (.img.gz / .iso / .qcow2 / .vmdk / .vhdx / .upd)
cd ..
docker build -t ppgw-appliance-builder -f image-builder/Dockerfile.builder image-builder

# 3a. 构建全部镜像格式（GitHub Actions 默认行为）
docker run --rm --privileged -v /dev:/dev -v "$PWD:/workspace" ppgw-appliance-builder \
  /bin/bash -euxc "./image-builder/scripts/build-rootfs.sh && ./image-builder/scripts/build-images.sh"

# 3b. 本地仅按需生成单个或多个指定格式（支持: img.gz, iso, qcow2, vmdk, vhdx, upd, all）
docker run --rm --privileged -v /dev:/dev -v "$PWD:/workspace" ppgw-appliance-builder \
  /bin/bash -euxc "./image-builder/scripts/build-rootfs.sh --fast && ./image-builder/scripts/build-images.sh --format vhdx"
# 若 rootfs 已构建完成，也可单独快速打包 qcow2、vhdx 或 iso：
docker run --rm --privileged -v /dev:/dev -v "$PWD:/workspace" ppgw-appliance-builder \
  ./image-builder/scripts/build-images.sh --format iso
```

## Hyper-V 部署说明

- 直接使用构建产物中的动态扩容虚拟磁盘 `ppgw-clash-party-<ver>-amd64.vhdx`（无需再从 `.qcow2` 手动转换）。
- **第二代虚拟机（UEFI，推荐）**：创建虚拟机挂载 `.vhdx` 后，在 **虚拟机设置 → 安全 (Security)** 中取消勾选 **启用安全启动 (Enable Secure Boot)** 即可正常引导。
- **第一代虚拟机（Legacy BIOS）**：将 `.vhdx` 挂载至 IDE 控制器即可直接引导。
- 如需扩大数据分区容量，可在 Hyper-V 管理器中编辑磁盘扩容 `.vhdx`，下次开机时 `initramfs` 会自动将 `PPGW_DATA` 分区扩容至 100%。
