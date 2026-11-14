# TODO - 后续改进清单

本文档记录「透明网关模式（Sniffbox × Mihomo 原生 TPROXY）与 Clash Party 原生配置/界面整合」中已识别的 4 项后续优化任务。

---

## 1. 网关沙盒对 `PATCH /configs` 热更新请求的拦截与过滤

- [ ] **任务描述**：在非 Docker 网关模式（`PPGW_DOCKER !== '1'`）下，确保对运行中 Mihomo 内核下发的 `PATCH /configs` 热更新载荷与 `generateProfile()` 的沙盒约束保持一致。
- **当前现状**：
  - `clash-party/src/main/config/controledMihomo.ts` 中的 `patchControledMihomoConfig()` 虽然会先调用 `generateProfile(nextConfig)` 生成受控的 `work/config.yaml`，但紧接着会直接把未经过滤的 `nextPatch` 传入 `patchMihomoConfig(nextPatch)`（`clash-party/src/main/core/mihomoApi.ts`），绕过了 `generateProfile()` 中的沙盒硬锁。
  - 若用户在开启热重载时修改 `/mihomo` 页面端口为网关保留端口（`53, 80, 1079, 1080, 1081, 1082, 17880`），或通过直接访问 `/tun` 路由 / 历史 `siderOrder` 卡片切换 `tun.enable: true`，`PATCH /configs` 会直接作用于当前运行态内核。
- **建议方案**：
  - 抽取公共沙盒过滤函数（覆盖 `tun.enable = false`、`redir-port = 0`、`tproxy-port = 0`、`routing-mark = 255`，以及保留端口回退至 `7890 / 7891 / 7892`），在 `patchControledMihomoConfig()` 下发 `patchMihomoConfig()`（或内部拦截 `patchMihomoConfig()`）前同步清洗增量补丁；当 `sniffbox_enable === false` 时，对 `dns` / `sniffer` 的核心锁定字段亦做同样保护或触发重建。
- **涉及文件**：
  - `clash-party/src/main/config/controledMihomo.ts`（`patchControledMihomoConfig`）
  - `clash-party/src/main/core/mihomoApi.ts`（`patchMihomoConfig`）
  - `clash-party/src/main/core/factory.ts`（`generateProfile`）

---

## 2. Clash Party 原生「DNS / 域名嗅探」侧边栏卡片与设置页的状态同步及锁定提示

- [ ] **任务描述**：在非 Docker 模式且停用 Sniffbox（`sniffbox_enable === false`，由 Mihomo 原生接管 `:53` DNS 与 `:1081` TPROXY）时，消除原生 UI 状态显示与实际运行时配置不一致的误导。
- **当前现状**：
  - 非 Docker 默认 `controlDns = false`，导致即便 Mihomo 实际已强行开启 `:53` FakeIP DNS，侧边栏 `DNS` 卡片开关仍显示关闭。
  - 若用户开启 `controlDns` 并在 `/dns` 页修改 `enhanced-mode`（如切为 `redir-host` 或 `normal`）、`fake-ip-range`、`ipv6` 或关闭 `dns.enable`，或在侧边栏/`/sniffer` 页关闭嗅探开关：前端可保存至 `mihomo.yaml` 并提示成功，但后台生成配置时会被 `applyMihomoTproxyGatewayProfile()` 静默覆写回网关锁定值（`enable: true`、`listen: '0.0.0.0:53'`、`ipv6: false`、`enhanced-mode: 'fake-ip'`、`sniffer.enable: true`）。
- **建议方案**：
  - 前端在非 Docker 模式下读取网关状态（`sniffbox_enable`）：当处于 Mihomo 原生 TPROXY 模式时，在 `/dns`、`/sniffer` 页面及对应侧边栏卡片展示明确提示（如“当前由网关 TPROXY 模式接管”），并对被网关锁定的字段（`dns.enable`、`dns.ipv6`、`enhanced-mode`、`fake-ip-range`、`fake-ip-filter-mode`、`sniffer.enable` 等）设为禁用态或直接同步展示当前生效的网关值与跳转「透明网关引擎」页入口。
- **涉及文件**：
  - `clash-party/src/renderer/src/components/sider/dns-card.tsx`
  - `clash-party/src/renderer/src/components/sider/sniff-card.tsx`
  - `clash-party/src/renderer/src/pages/dns.tsx`
  - `clash-party/src/renderer/src/pages/sniffer.tsx`

---

## 3. Mihomo 原生 TPROXY 模式下 `fake-ip-filter` 支持合并保留订阅/用户自定义黑名单

- [ ] **任务描述**：在 `sniffbox_enable === false` 时，保留原订阅及 Clash Party 受控配置中的黑名单形式 `fake-ip-filter` 规则，避免直接覆盖丢失。
- **当前现状**：
  - `clash-party/src/main/core/factory.ts` 中的 `applyMihomoTproxyGatewayProfile()` 目前直接用 `BASE_GATEWAY_FAKE_IP_FILTER`（以及 `standalone` 模式下的 `geosite:cn`、`direct_domains`）覆盖 `profile.dns['fake-ip-filter']`。
  - 如果原订阅或用户在 `/dns` 页额外添加了游戏、网银、STUN 等黑名单跳过域名，会在启用 Mihomo 原生 TPROXY 模式后被丢弃。
- **建议方案**：
  - 在 `applyMihomoTproxyGatewayProfile()` 中检查原有 `profile.dns?.['fake-ip-filter']`（当原有 `fake-ip-filter-mode` 未显式设置为不兼容的 `whitelist` 或 `rule` 时），将原有合法黑名单条目与 `BASE_GATEWAY_FAKE_IP_FILTER`（以及 `standalone` 的 `geosite:cn` / `direct_domains`）去重合并。
  - 同时补充对应的单元测试，覆盖自定义条目保留、`whitelist`/`rule` 兼容降级及真实 `mihomo -t` 校验。
- **涉及文件**：
  - `clash-party/src/main/core/factory.ts`（`applyMihomoTproxyGatewayProfile`、`BASE_GATEWAY_FAKE_IP_FILTER`）
  - `clash-party/src/main/gateway/sniffboxToggle.test.ts`

---

## 4. 修复网关页「基础可信上游 DNS (`dns_ip : dns_port`)」被 `DEFAULT_MIHOMO_DNS_CONFIG` 遮蔽的问题

- [ ] **任务描述**：让用户在「透明网关引擎」页面配置的 `dns_ip` / `dns_port` 在 Mihomo 原生 TPROXY 模式下能够作为默认上游 DNS 真正生效。
- **当前现状**：
  - 在 `applyMihomoTproxyGatewayProfile()` 中，代码先构造了 `baseDns = { ...DEFAULT_MIHOMO_DNS_CONFIG, ...(profile.dns || {}) }`。
  - 由于 `DEFAULT_MIHOMO_DNS_CONFIG`（位于 `clash-party/src/shared/appConfig.ts`）自带非空的 `default-nameserver` 和 `nameserver` 数组，后续检查 `baseDns['default-nameserver']` 和 `baseDns.nameserver` 是否非空时始终为真，导致 `trustedDns`（由 `gwCfg.dns_ip` 与 `gwCfg.dns_port` 拼出）在未显式配置订阅 DNS 或未开启 `controlDns` 时实际上被默认数组遮蔽而不会生效。
- **建议方案**：
  - 在展开 `DEFAULT_MIHOMO_DNS_CONFIG` 之前先读取 `profile.dns?.['default-nameserver']` 与 `profile.dns?.nameserver`：仅当原订阅/受控配置确实提供了非空列表时优先保留，否则回退使用 `[trustedDns]`（由网关页 `dns_ip : dns_port` 生成），确保修改网关基础可信上游 DNS 对流量即时有效。
- **涉及文件**：
  - `clash-party/src/main/core/factory.ts`（`applyMihomoTproxyGatewayProfile`）
  - `clash-party/src/shared/appConfig.ts`（`DEFAULT_MIHOMO_DNS_CONFIG`）
  - `clash-party/src/main/gateway/sniffboxToggle.test.ts`
