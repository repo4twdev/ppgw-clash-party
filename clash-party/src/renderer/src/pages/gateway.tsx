import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Button,
  Card,
  CardBody,
  Chip,
  Divider,
  Input,
  Select,
  SelectItem,
  Switch,
  Textarea
} from '@heroui/react'
import {
  IoCheckmarkCircleOutline,
  IoCloudOutline,
  IoFlashOutline,
  IoRefreshOutline,
  IoSaveOutline,
  IoShieldCheckmarkOutline,
  IoWarningOutline
} from 'react-icons/io5'
import BasePage from '@renderer/components/base/base-page'
import SettingCard from '@renderer/components/base/base-setting-card'
import SettingItem from '@renderer/components/base/base-setting-item'
import { toast } from '@renderer/components/base/toast'
import { gatewayApplyConfig, gatewayGetConfig, gatewayGetStatus } from '@renderer/utils/ipc'
import {
  DEFAULT_GATEWAY_CONFIG,
  type CfProtocolMode,
  type CfProxyMode,
  type IGatewayConfig,
  type ISystemStatus,
  type SniffboxBackend
} from '../../../shared/gateway'

const GatewayPage: React.FC = () => {
  const navigate = useNavigate()
  const [savedConfig, setSavedConfig] = useState<IGatewayConfig>(DEFAULT_GATEWAY_CONFIG)
  const [form, setForm] = useState<IGatewayConfig>(DEFAULT_GATEWAY_CONFIG)
  const [directDomainsText, setDirectDomainsText] = useState('')
  const [status, setStatus] = useState<ISystemStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  const loadData = useCallback(async () => {
    setLoading(true)
    try {
      const [rawCfg, st] = await Promise.all([gatewayGetConfig(), gatewayGetStatus()])
      const cfg = { ...DEFAULT_GATEWAY_CONFIG, ...rawCfg }
      setSavedConfig(cfg)
      setForm(cfg)
      setDirectDomainsText((cfg.direct_domains || []).join('\n'))
      setStatus(st)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadData()
    const timer = window.setInterval(() => {
      void gatewayGetStatus()
        .then((st) => setStatus(st))
        .catch(() => {})
    }, 4000)
    return () => window.clearInterval(timer)
  }, [loadData])

  const sbDisabled = form.sniffbox_enable === false
  const engineChanged = form.sniffbox_enable !== savedConfig.sniffbox_enable
  const sbOnlyBadge = sbDisabled ? (
    <Chip size="sm" variant="flat" color="default" className="ml-2">
      需启用 Sniffbox
    </Chip>
  ) : undefined

  const requiresColdRestart = useMemo(() => {
    return (
      form.sniffbox_enable !== savedConfig.sniffbox_enable ||
      form.sniffbox_backend !== savedConfig.sniffbox_backend ||
      form.tessera_socks_port !== savedConfig.tessera_socks_port ||
      form.fake_cidr.trim() !== savedConfig.fake_cidr.trim() ||
      form.udp_enable !== savedConfig.udp_enable ||
      form.udp_max_sessions !== savedConfig.udp_max_sessions ||
      form.net_rec !== savedConfig.net_rec
    )
  }, [form, savedConfig])

  const hasChanges = useMemo(() => {
    const normalizedDomains = directDomainsText
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
    return (
      JSON.stringify({ ...form, direct_domains: normalizedDomains }) !==
      JSON.stringify({ ...savedConfig, direct_domains: savedConfig.direct_domains || [] })
    )
  }, [form, savedConfig, directDomainsText])

  const handleSave = async (): Promise<void> => {
    setSaving(true)
    try {
      const directDomains = directDomainsText
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !s.startsWith('#'))
      const payload: IGatewayConfig = {
        ...form,
        direct_domains: directDomains
      }
      const res = await gatewayApplyConfig(payload)
      setSavedConfig(payload)
      setForm(payload)
      toast.success(
        res.reload_type === 'mihomo_tproxy'
          ? '网关配置已保存，已切换并重载 Mihomo 原生 TPROXY (:53 / :1081)'
          : res.reload_type === 'cold_restart'
            ? '网关配置已保存并完成 sniffbox 冷重启生效'
            : '网关配置已保存并通过 SIGHUP 无感热重载生效'
      )
      const st = await gatewayGetStatus()
      setStatus(st)
    } catch (err) {
      toast.detailedError(err instanceof Error ? err.message : String(err), '网关配置保存失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <BasePage
      title="透明网关引擎 (Sniffbox × Mihomo)"
      header={
        <div className="flex items-center gap-2 app-nodrag">
          {hasChanges && (
            <Chip
              size="sm"
              variant="flat"
              color={engineChanged || sbDisabled || requiresColdRestart ? 'warning' : 'success'}
              startContent={<IoFlashOutline className="text-sm" />}
            >
              {engineChanged
                ? '需切换透明数据面引擎'
                : sbDisabled
                  ? '需重载 Mihomo TPROXY 内核'
                  : requiresColdRestart
                    ? '需冷重启 Sniffbox'
                    : 'SIGHUP 无感热重载'}
            </Chip>
          )}
          <Button
            size="sm"
            variant="flat"
            isIconOnly
            isLoading={loading}
            onPress={loadData}
            title="刷新状态"
          >
            <IoRefreshOutline className="text-lg" />
          </Button>
          <Button
            size="sm"
            color="primary"
            isLoading={saving}
            isDisabled={!hasChanges}
            onPress={handleSave}
            startContent={<IoSaveOutline className="text-base" />}
          >
            保存并应用
          </Button>
        </div>
      }
    >
      {/* No-DHCP / Unassigned IPv4 Quick Setup Banner */}
      {status && !status.active_ipv4 && (
        <Card className="m-2 border border-warning/50 bg-warning/10">
          <CardBody className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 py-3">
            <div className="flex items-center gap-3">
              <IoWarningOutline className="text-warning text-2xl shrink-0" />
              <div>
                <div className="font-bold text-sm text-warning-700 dark:text-warning">
                  当前网卡尚未获取到 IPv4 地址（无 DHCP 或尚未设置静态 IP）
                </div>
                <p className="text-xs text-foreground-600 mt-0.5">
                  若当前虚拟交换机/局域网无 DHCP 服务，请点击右侧按钮进入「系统网络与多网口管理」手动指定静态 IP、网关与 DNS。
                </p>
              </div>
            </div>
            <Button
              size="sm"
              color="warning"
              variant="solid"
              className="shrink-0 font-semibold"
              onPress={() => navigate('/sysnet')}
            >
              前往手动配置静态 IP
            </Button>
          </CardBody>
        </Card>
      )}

      {/* Top Engine Status Banner & Dynamic Sniffbox Toggle */}
      <Card className="m-2 border border-default-200/60">
        <CardBody className="flex flex-col gap-3 py-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-primary/15 text-primary flex items-center justify-center shrink-0">
                <IoShieldCheckmarkOutline className="text-2xl" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-bold text-base">数据面透明劫持状态</span>
                  <Chip
                    size="sm"
                    color={
                      savedConfig.sniffbox_enable === false
                        ? 'default'
                        : status?.services.sniffbox_running
                          ? 'success'
                          : 'warning'
                    }
                    variant="flat"
                  >
                    Sniffbox:{' '}
                    {savedConfig.sniffbox_enable === false
                      ? '已停用'
                      : status?.services.sniffbox_running
                        ? '运行中 (:53 / TPROXY)'
                        : '待命'}
                  </Chip>
                  <Chip
                    size="sm"
                    color={status?.services.mihomo_running ? 'success' : 'default'}
                    variant="flat"
                  >
                    {savedConfig.sniffbox_enable === false
                      ? `Mihomo TPROXY: ${status?.services.mihomo_running ? '运行中 (:53 / :1081)' : '初始化中'}`
                      : `Mihomo 沙盒: ${status?.services.mihomo_running ? '已连接 (:1080)' : '初始化中'}`}
                  </Chip>
                  <Chip
                    size="sm"
                    color={
                      !savedConfig.tessera_enable
                        ? 'default'
                        : status?.services.tessera_running
                          ? 'success'
                          : 'warning'
                    }
                    variant="flat"
                  >
                    TESSERA:{' '}
                    {!savedConfig.tessera_enable
                      ? '已停用'
                      : status?.services.tessera_running
                        ? `运行中 (:${savedConfig.tessera_socks_port})`
                        : '待命'}
                  </Chip>
                </div>
                <p className="text-xs text-foreground-500 mt-0.5">
                  {savedConfig.sniffbox_enable === false ? (
                    <>
                      当前由 Mihomo 原生接管 <code>:53</code> DNS 与 <code>127.0.0.1:1081</code>{' '}
                      TPROXY，完整保留局域网客户端真实源 IP（支持 <code>SRC-IP-CIDR</code> 规则分流）
                    </>
                  ) : savedConfig.sniffbox_backend === 'tessera' ? (
                    <>
                      Sniffbox 出口直连本地 TESSERA <code>127.0.0.1:{savedConfig.tessera_socks_port}</code>{' '}
                      {savedConfig.tessera_target ? (
                        <>
                          (严格锁定目标: <code>{savedConfig.tessera_target}</code>，离线不串机)
                        </>
                      ) : (
                        <>(全局智能路由，由 TESSERA 自动分流与故障转移)</>
                      )}
                    </>
                  ) : (
                    <>
                      出口固定锁定本地 Mihomo <code>127.0.0.1:1080</code> (routing-mark 255)，共享控制套接字{' '}
                      <code>/tmp/ppgw-mihomo.sock</code>
                    </>
                  )}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 text-xs text-foreground-500 shrink-0">
              <IoCheckmarkCircleOutline className="text-success text-base" />
              <span>FakeIP 网段: {savedConfig.fake_cidr}</span>
            </div>
          </div>

          <Divider />

          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-sm font-semibold flex items-center gap-2">
                <span>启用 Sniffbox 高性能透明数据面</span>
                <Chip
                  size="sm"
                  variant="flat"
                  color={form.sniffbox_enable !== false ? 'primary' : 'secondary'}
                >
                  {form.sniffbox_enable !== false
                    ? 'Sniffbox × Mihomo 串联模式'
                    : 'Mihomo 原生 TPROXY 模式 (支持 SRC-IP-CIDR)'}
                </Chip>
              </div>
              <p className="text-xs text-foreground-500 mt-0.5">
                {form.sniffbox_enable !== false
                  ? '开启时由 Rust Sniffbox 接管 :53 DNS、TPROXY、BT/未知协议阻断、域名流量审计与 Cloudflared 隧道（Mihomo 侧连接源 IP 统一显示为 127.0.0.1）。'
                  : '关闭后停止 Sniffbox，由 Mihomo 直接接管 :53 DNS 与 :1081 TPROXY，局域网设备真实源 IP 原生透传至内核（可在 Clash 规则中使用 SRC-IP-CIDR 按设备 IP 选节点）。'}
              </p>
            </div>
            <Switch
              size="sm"
              isSelected={form.sniffbox_enable !== false}
              onValueChange={(v) => setForm({ ...form, sniffbox_enable: v })}
            />
          </div>

          {form.sniffbox_enable !== false && (
            <>
              <Divider />
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <div className="text-sm font-semibold">Sniffbox 出口上游后端</div>
                  <p className="text-xs text-foreground-500 mt-0.5">
                    {form.sniffbox_backend === 'tessera'
                      ? '直连 TESSERA SOCKS5：绕过 Clash 规则分流，直接交由 TESSERA 多路径/RLNC 调度出口（会自动启用 TESSERA 服务）。'
                      : '默认经 Mihomo Smart 分流；若在「TESSERA 隧道」启用服务，也可将 TESSERA 作为单个 SOCKS5 节点交给 Clash 规则调度。'}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Select
                    size="sm"
                    className="w-60"
                    selectedKeys={[form.sniffbox_backend || 'mihomo']}
                    onSelectionChange={(keys) => {
                      const val = Array.from(keys)[0] as SniffboxBackend | undefined
                      if (!val) return
                      setForm({
                        ...form,
                        sniffbox_backend: val,
                        ...(val === 'tessera' ? { tessera_enable: true } : {})
                      })
                    }}
                  >
                    <SelectItem key="mihomo">Mihomo Smart (127.0.0.1:1080)</SelectItem>
                    <SelectItem key="tessera">
                      {`TESSERA 直通 (127.0.0.1:${form.tessera_socks_port || 10800})`}
                    </SelectItem>
                  </Select>
                  <Button size="sm" variant="flat" onPress={() => navigate('/tessera')}>
                    配置 TESSERA
                  </Button>
                </div>
              </div>

              {form.sniffbox_backend === 'tessera' && (
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
                  <div>
                    <div className="text-sm font-semibold">TESSERA 目标解码机 / 策略池</div>
                    <p className="text-xs text-foreground-500 mt-0.5">
                      {form.tessera_target
                        ? `已固定锁定「${form.tessera_target}」：仅使用该解码机（或解码机组）内部多路径 RLNC 传输，离线时严格断路不串机。`
                        : '默认走 TESSERA 全局路由引擎（按 domain_rules、大流量卸载与备用链自动故障转移）。'}
                    </p>
                  </div>
                  <Select
                    size="sm"
                    aria-label="TESSERA 目标解码机"
                    className="w-72 shrink-0"
                    selectedKeys={[form.tessera_target || '__auto__']}
                    onSelectionChange={(keys) => {
                      const val = String(Array.from(keys)[0] || '__auto__')
                      setForm({
                        ...form,
                        tessera_target: val === '__auto__' ? '' : val
                      })
                    }}
                  >
                    {[
                      {
                        key: '__auto__',
                        label: '全局智能路由 (自动分流 + 故障转移)'
                      },
                      ...(status?.tessera_decoders || []).map((dec) => ({
                        key: dec,
                        label: `解码机: ${dec} (严格锁定)`
                      })),
                      ...(status?.tessera_groups || [])
                        .filter((grp) => !(status?.tessera_decoders || []).includes(grp))
                        .map((grp) => ({
                          key: grp,
                          label: `解码机组: ${grp} (组内调度)`
                        })),
                      ...(form.tessera_target &&
                      !(status?.tessera_decoders || []).includes(form.tessera_target) &&
                      !(status?.tessera_groups || []).includes(form.tessera_target)
                        ? [
                            {
                              key: form.tessera_target,
                              label: `指定目标: ${form.tessera_target}`
                            }
                          ]
                        : [])
                    ].map((opt) => (
                      <SelectItem key={opt.key}>{opt.label}</SelectItem>
                    ))}
                  </Select>
                </div>
              )}
            </>
          )}
        </CardBody>
      </Card>

      {/* Topology Mode Selector */}
      <Card className="m-2">
        <CardBody className="gap-3">
          <h3 className="text-sm font-bold text-foreground">一、局域网透明部署拓扑模式</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => setForm({ ...form, topology: 'static_route' })}
              className={`text-left p-3.5 rounded-xl border transition-all ${
                form.topology === 'static_route'
                  ? 'border-primary bg-primary/10 shadow-sm'
                  : 'border-default-200 hover:border-default-400'
              }`}
            >
              <div className="flex items-center justify-between mb-1">
                <span className="font-bold text-sm">主路由静态路由 / 纯 FakeIP 模式</span>
                <Chip size="sm" color="primary" variant="flat">
                  推荐 · 最高性能
                </Chip>
              </div>
              <p className="text-xs text-foreground-500 leading-relaxed">
                在主路由添加静态路由将 <code>{form.fake_cidr}</code> 下一跳指向本网关，并将主路由
                DNS 设为本机 IP。国内直连流量走主路由硬件转发，完全不经过旁路由网卡与 CPU！
              </p>
            </button>

            <button
              type="button"
              onClick={() => setForm({ ...form, topology: 'standalone' })}
              className={`text-left p-3.5 rounded-xl border transition-all ${
                form.topology === 'standalone'
                  ? 'border-primary bg-primary/10 shadow-sm'
                  : 'border-default-200 hover:border-default-400'
              }`}
            >
              <div className="flex items-center justify-between mb-1">
                <span className="font-bold text-sm">独立旁路由模式（CN 域名前置分流）</span>
                <Chip size="sm" color="secondary" variant="flat">
                  免改主路由静态路由
                </Chip>
              </div>
              <p className="text-xs text-foreground-500 leading-relaxed">
                适用于不支持静态路由的家用光猫/路由器：局域网设备直接将默认网关和 DNS
                指向本机。网关前置识别国内域名返回真实国内 IP，国外域名分配 FakeIP。
              </p>
            </button>
          </div>

          {form.topology === 'standalone' && (
            <>
              <Divider className="my-1" />
              <SettingItem title="国内前置解析 DNS (cn_dns)" divider>
                <Input
                  size="sm"
                  className="w-64"
                  placeholder="223.5.5.5:53"
                  value={form.cn_dns}
                  onValueChange={(v) => setForm({ ...form, cn_dns: v })}
                />
              </SettingItem>
              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium">
                  自定义前置直连域名列表 (每行一个域名，匹配域名及子域名返回真实国内 IP)
                </span>
                <Textarea
                  minRows={3}
                  maxRows={6}
                  placeholder={'example.cn\nnas.home.arpa\npt.mycompany.com'}
                  value={directDomainsText}
                  onValueChange={setDirectDomainsText}
                />
              </div>
            </>
          )}
        </CardBody>
      </Card>

      {/* TPROXY & L7 Sniffing */}
      <SettingCard title="二、TPROXY 透明劫持与 L7 协议嗅探阻断">
        <SettingItem title="FakeIP 映射网段 (fake_cidr，修改将冷重启)" divider>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant={form.fake_cidr === '7.0.0.0/8' ? 'solid' : 'flat'}
              color={form.fake_cidr === '7.0.0.0/8' ? 'primary' : 'default'}
              onPress={() => setForm({ ...form, fake_cidr: '7.0.0.0/8' })}
            >
              7.0.0.0/8
            </Button>
            <Button
              size="sm"
              variant={form.fake_cidr === '198.18.0.0/15' ? 'solid' : 'flat'}
              color={form.fake_cidr === '198.18.0.0/15' ? 'primary' : 'default'}
              onPress={() => setForm({ ...form, fake_cidr: '198.18.0.0/15' })}
            >
              198.18.0.0/15
            </Button>
            <Input
              size="sm"
              className="w-40"
              value={form.fake_cidr}
              onValueChange={(v) => setForm({ ...form, fake_cidr: v })}
            />
          </div>
        </SettingItem>

        <SettingItem title="启用 UDP 透明代理转发 (TPROXY UDP -> SOCKS5 Associate)" divider>
          <Switch
            size="sm"
            isSelected={form.udp_enable}
            onValueChange={(v) => setForm({ ...form, udp_enable: v })}
          />
        </SettingItem>

        <SettingItem
          title="最大并发 UDP 会话数 (udp_max_sessions)"
          actions={sbOnlyBadge}
          divider
        >
          <Input
            size="sm"
            type="number"
            className="w-36"
            isDisabled={sbDisabled}
            value={String(form.udp_max_sessions)}
            onValueChange={(v) =>
              setForm({ ...form, udp_max_sessions: Math.max(256, Number(v) || 4096) })
            }
          />
        </SettingItem>

        <SettingItem
          title="嗅探阻断 BitTorrent / P2P 协议流量 (防机场节点封禁)"
          actions={sbOnlyBadge}
          divider
        >
          <Switch
            size="sm"
            isDisabled={sbDisabled}
            isSelected={form.block_bittorrent}
            onValueChange={(v) => setForm({ ...form, block_bittorrent: v })}
          />
        </SettingItem>

        <SettingItem title="阻断 QUIC (UDP 443) 迫使浏览器回退标准 TLS 分流" divider>
          <Switch
            size="sm"
            isSelected={form.block_quic}
            onValueChange={(v) => setForm({ ...form, block_quic: v })}
          />
        </SettingItem>

        <SettingItem title="阻断未知非标七层协议流量 (block_unknown)" actions={sbOnlyBadge}>
          <Switch
            size="sm"
            isDisabled={sbDisabled}
            isSelected={form.block_unknown}
            onValueChange={(v) => setForm({ ...form, block_unknown: v })}
          />
        </SettingItem>
      </SettingCard>

      {/* DNS Burn & Upstream DNS */}
      <SettingCard title="三、节点域名预解析 (dns_burn) 与可信基础 DNS">
        <SettingItem title="启用节点域名多 DNS 并发预解析 (dns_burn，防网关冷启动死锁)" divider>
          <Switch
            size="sm"
            isSelected={form.dns_burn}
            onValueChange={(v) => setForm({ ...form, dns_burn: v })}
          />
        </SettingItem>

        <SettingItem title="并发预解析 DNS 列表 (ex_dns，逗号分隔)" divider>
          <Input
            size="sm"
            className="w-80"
            placeholder="223.5.5.5,119.29.29.29,1.1.1.1,8.8.8.8"
            value={form.ex_dns}
            onValueChange={(v) => setForm({ ...form, ex_dns: v })}
          />
        </SettingItem>

        <SettingItem title="基础可信上游 DNS (dns_ip : dns_port)">
          <div className="flex items-center gap-2">
            <Input
              size="sm"
              className="w-44"
              value={form.dns_ip}
              onValueChange={(v) => setForm({ ...form, dns_ip: v })}
            />
            <Input
              size="sm"
              type="number"
              className="w-24"
              value={String(form.dns_port)}
              onValueChange={(v) => setForm({ ...form, dns_port: Number(v) || 53 })}
            />
          </div>
        </SettingItem>
      </SettingCard>

      {/* LAN ACL & OpenPort :1080 */}
      <SettingCard title="四、局域网代理白名单与 :1080 主动代理端口">
        <SettingItem title="透明代理客户端 CIDR 白名单 (proxy_cidr，留空允许全网段)" divider>
          <Input
            size="sm"
            className="w-72"
            placeholder="例如 192.168.1.0/24, 10.0.0.10"
            value={form.proxy_cidr}
            onValueChange={(v) => setForm({ ...form, proxy_cidr: v })}
          />
        </SettingItem>

        <SettingItem title="向局域网开放 :1080 混合 SOCKS5/HTTP 主动代理端口 (openport)" divider>
          <Switch
            size="sm"
            isSelected={form.openport}
            onValueChange={(v) => setForm({ ...form, openport: v })}
          />
        </SettingItem>

        <SettingItem title=":1080 局域网代理账号密码认证 (格式 user:pass，留空免密)">
          <Input
            size="sm"
            className="w-64"
            placeholder="user:password"
            isDisabled={!form.openport}
            value={form.openport_auth}
            onValueChange={(v) => setForm({ ...form, openport_auth: v })}
          />
        </SettingItem>
      </SettingCard>

      {/* Traffic Analytics & Cloudflared */}
      <SettingCard title="五、流量审计统计 (net_rec) 与 Cloudflare Zero Trust 隧道">
        <SettingItem
          title="启用域名与客户端流量明细记录 (供流量审计面板展示)"
          actions={sbOnlyBadge}
          divider
        >
          <Switch
            size="sm"
            isDisabled={sbDisabled}
            isSelected={form.net_rec}
            onValueChange={(v) => setForm({ ...form, net_rec: v })}
          />
        </SettingItem>

        <SettingItem title="最大保留会话审计条数 (max_rec)" actions={sbOnlyBadge} divider>
          <Input
            size="sm"
            type="number"
            className="w-36"
            isDisabled={sbDisabled}
            value={String(form.max_rec)}
            onValueChange={(v) => setForm({ ...form, max_rec: Math.max(100, Number(v) || 5000) })}
          />
        </SettingItem>

        <SettingItem
          title={
            <span className="flex items-center gap-1.5">
              <IoCloudOutline className="text-primary" />
              Cloudflared Tunnel Token (留空不启动远程内网穿透)
            </span>
          }
          actions={sbOnlyBadge}
          divider
        >
          <Input
            size="sm"
            type="password"
            className="w-80"
            placeholder="eyJhIjoi..."
            isDisabled={sbDisabled}
            value={form.cloudflared_token}
            onValueChange={(v) => setForm({ ...form, cloudflared_token: v })}
          />
        </SettingItem>

        <SettingItem title="Cloudflared 隧道出站容灾策略 (cf_proxy)" actions={sbOnlyBadge} divider>
          <Select
            size="sm"
            className="w-64"
            isDisabled={sbDisabled}
            selectedKeys={[form.cf_proxy]}
            onSelectionChange={(keys) => {
              const val = Array.from(keys)[0] as CfProxyMode | undefined
              if (val) setForm({ ...form, cf_proxy: val })
            }}
          >
            <SelectItem key="yes">通过 Mihomo 代理出站 (yes)</SelectItem>
            <SelectItem key="no">ISP 原生直连出站 (no)</SelectItem>
            <SelectItem key="both">直连 + 代理双副本高可用容灾 (both)</SelectItem>
          </Select>
        </SettingItem>

        <SettingItem title="Cloudflared 传输层协议 (cf_protocol)" actions={sbOnlyBadge}>
          <Select
            size="sm"
            className="w-48"
            isDisabled={sbDisabled}
            selectedKeys={[form.cf_protocol]}
            onSelectionChange={(keys) => {
              const val = Array.from(keys)[0] as CfProtocolMode | undefined
              if (val) setForm({ ...form, cf_protocol: val })
            }}
          >
            <SelectItem key="auto">自动探测 (auto)</SelectItem>
            <SelectItem key="quic">QUIC 高速传输 (quic)</SelectItem>
            <SelectItem key="http2">HTTP/2 稳定穿透 (http2)</SelectItem>
          </Select>
        </SettingItem>
      </SettingCard>
    </BasePage>
  )
}

export default GatewayPage
