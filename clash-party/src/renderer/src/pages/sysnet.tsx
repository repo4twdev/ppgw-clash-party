import React, { useCallback, useEffect, useState } from 'react'
import {
  Button,
  Card,
  CardBody,
  Checkbox,
  CheckboxGroup,
  Chip,
  Divider,
  Input,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Select,
  SelectItem,
  Switch,
  Textarea
} from '@heroui/react'
import {
  IoAddOutline,
  IoGitNetworkOutline,
  IoHardwareChipOutline,
  IoMedkitOutline,
  IoRefreshOutline,
  IoSaveOutline,
  IoTrashOutline
} from 'react-icons/io5'
import BasePage from '@renderer/components/base/base-page'
import SettingCard from '@renderer/components/base/base-setting-card'
import SettingItem from '@renderer/components/base/base-setting-item'
import { toast } from '@renderer/components/base/toast'
import {
  gatewayGetStatus,
  sysnetApplyConfig,
  sysnetGetConfig,
  sysnetResetDhcp
} from '@renderer/utils/ipc'
import {
  DEFAULT_NETWORK_CONFIG,
  type IExtraUplinkConfig,
  type INetworkConfig,
  type Ipv4Mode,
  type Ipv6Mode,
  type ISystemStatus
} from '../../../shared/gateway'

function formatUptime(secs: number): string {
  const days = Math.floor(secs / 86400)
  const hours = Math.floor((secs % 86400) / 3600)
  const mins = Math.floor((secs % 3600) / 60)
  if (days > 0) return `${days}d ${hours}h ${mins}m`
  if (hours > 0) return `${hours}h ${mins}m`
  return `${mins}m`
}

const SysnetPage: React.FC = () => {
  const [status, setStatus] = useState<ISystemStatus | null>(null)
  const [form, setForm] = useState<INetworkConfig>(DEFAULT_NETWORK_CONFIG)
  const [dnsText, setDnsText] = useState('223.5.5.5, 119.29.29.29')
  const [extraIpsText, setExtraIpsText] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [resetModalOpen, setResetModalOpen] = useState(false)

  const loadAll = useCallback(async () => {
    setLoading(true)
    try {
      const [st, netCfg] = await Promise.all([gatewayGetStatus(), sysnetGetConfig()])
      setStatus(st)
      const normalizedNet: INetworkConfig = {
        ...DEFAULT_NETWORK_CONFIG,
        ...netCfg,
        extra_ipv4_addresses: netCfg.extra_ipv4_addresses || [],
        extra_uplinks: netCfg.extra_uplinks || []
      }
      setForm(normalizedNet)
      setDnsText((normalizedNet.ipv4_dns || []).join(', '))
      setExtraIpsText((normalizedNet.extra_ipv4_addresses || []).join('\n'))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  const physicalNics = (status?.nics || []).filter((n) => n.is_physical)
  const uplinkIfaceChoices = Array.from(
    new Set([
      ...(form.mode === 'bridge' ? ['br0'] : []),
      ...physicalNics.map((n) => n.name),
      ...(form.extra_uplinks || []).map((u) => u.interface).filter(Boolean)
    ])
  )

  const addExtraUplink = (): void => {
    const usedTables = new Set((form.extra_uplinks || []).map((u) => Number(u.route_table)))
    let nextTable = 201
    while (usedTables.has(nextTable) && nextTable <= 250) {
      nextTable++
    }
    const defaultIface =
      physicalNics.find((n) => n.name !== form.primary_nic)?.name ||
      physicalNics[0]?.name ||
      (form.mode === 'bridge' ? 'br0' : 'eth1')
    const next: IExtraUplinkConfig = {
      name: `wan-${(form.extra_uplinks || []).length + 1}`,
      interface: defaultIface,
      ipv4_address: '',
      ipv4_gateway: '',
      route_table: Math.min(nextTable, 250),
      fwmark: Math.min(nextTable, 250)
    }
    setForm({ ...form, extra_uplinks: [...(form.extra_uplinks || []), next] })
  }

  const updateExtraUplink = (idx: number, patch: Partial<IExtraUplinkConfig>): void => {
    const list = [...(form.extra_uplinks || [])]
    list[idx] = { ...list[idx], ...patch }
    setForm({ ...form, extra_uplinks: list })
  }

  const removeExtraUplink = (idx: number): void => {
    const list = [...(form.extra_uplinks || [])]
    list.splice(idx, 1)
    setForm({ ...form, extra_uplinks: list })
  }

  const handleSave = async (): Promise<void> => {
    setSaving(true)
    try {
      const payload: INetworkConfig = {
        ...form,
        ipv4_dns: dnsText
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        extra_ipv4_addresses: extraIpsText
          .split(/[\n,]/)
          .map((s) => s.trim())
          .filter(Boolean),
        extra_uplinks: (form.extra_uplinks || []).map((u) => ({
          ...u,
          name: u.name.trim(),
          interface: u.interface.trim(),
          ipv4_address: u.ipv4_address.trim(),
          ipv4_gateway: u.ipv4_gateway.trim(),
          route_table: Number(u.route_table) || 201,
          fwmark: Number(u.fwmark) || 0
        }))
      }
      const res = await sysnetApplyConfig(payload)
      toast.success(res.message || '网络与网口配置已写入 systemd-networkd 并重新加载')
      await loadAll()
    } catch (err) {
      toast.detailedError(err instanceof Error ? err.message : String(err), '网络配置应用失败')
    } finally {
      setSaving(false)
    }
  }

  const handleEmergencyDhcp = async (): Promise<void> => {
    setResetModalOpen(false)
    setSaving(true)
    try {
      const res = await sysnetResetDhcp()
      toast.success(res.message || '已重置回单网口 DHCP 自动获取 IP')
      await loadAll()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <BasePage
      title="系统网络与多网口管理"
      header={
        <div className="flex items-center gap-2 app-nodrag">
          <Button
            size="sm"
            color="warning"
            variant="flat"
            onPress={() => setResetModalOpen(true)}
            startContent={<IoMedkitOutline className="text-base" />}
          >
            急救重置 DHCP
          </Button>
          <Button size="sm" variant="flat" isIconOnly isLoading={loading} onPress={loadAll}>
            <IoRefreshOutline className="text-lg" />
          </Button>
          <Button
            size="sm"
            color="primary"
            isLoading={saving}
            onPress={handleSave}
            startContent={<IoSaveOutline className="text-base" />}
          >
            应用网络设置
          </Button>
        </div>
      }
    >
      {/* Active IP / Gateway / MAC Hero Card */}
      <Card className="m-2 border border-primary/30 bg-primary/5">
        <CardBody className="grid grid-cols-2 sm:grid-cols-4 gap-3 py-3.5">
          <div>
            <p className="text-xs text-foreground-500">当前生效管理 IPv4</p>
            <p className="text-lg font-bold text-primary font-mono mt-0.5">
              {status?.active_ipv4 ||
                ((status?.network?.ipv4_mode ?? form.ipv4_mode) === 'dhcp'
                  ? '未获取到 IP (无 DHCP)'
                  : status?.network?.ipv4_mode === 'static' && status?.network?.ipv4_address
                    ? `${status.network.ipv4_address} (正在同步网卡)`
                    : '待应用静态 IP')}
            </p>
          </div>
          <div>
            <p className="text-xs text-foreground-500">上级主路由网关</p>
            <p className="text-base font-semibold font-mono mt-0.5">
              {status?.active_gateway || status?.network?.ipv4_gateway || form.ipv4_gateway || '自动路由'}
            </p>
          </div>
          <div>
            <p className="text-xs text-foreground-500">主工作接口 / MAC</p>
            <p className="text-sm font-semibold font-mono mt-0.5">
              {status?.active_interface || (form.mode === 'bridge' ? 'br0' : 'eth0')}
              <span className="block text-[11px] text-foreground-400">
                {status?.active_mac || '--'}
              </span>
            </p>
          </div>
          <div>
            <p className="text-xs text-foreground-500">主机信息 / 运行时长</p>
            <p className="text-sm font-semibold mt-0.5">
              {status?.hostname || 'ppgw-gateway'} ({status?.arch || 'x86_64'})
              <span className="block text-[11px] text-foreground-400">
                Uptime: {status ? formatUptime(status.uptime_secs) : '--'} · Ctrl+Alt+R 快捷键急救
              </span>
            </p>
          </div>
        </CardBody>
      </Card>

      {/* Physical NIC Ports Matrix */}
      <Card className="m-2">
        <CardBody className="gap-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold flex items-center gap-1.5">
              <IoHardwareChipOutline className="text-primary text-lg" />
              硬件网口实时链路矩阵 ({status?.nics.length || 0} 个接口)
            </h3>
            <span className="text-xs text-foreground-400">支持 Intel i225/i226 2.5G、VirtIO、USB 网卡</span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {(status?.nics || []).map((nic) => (
              <div
                key={nic.name}
                className={`p-3 rounded-xl border ${
                  nic.carrier
                    ? 'border-success/40 bg-success/5'
                    : 'border-default-200 bg-content2/50'
                }`}
              >
                <div className="flex items-center justify-between mb-1">
                  <div className="flex items-center gap-2">
                    <span
                      className={`w-2.5 h-2.5 rounded-full ${
                        nic.carrier ? 'bg-success' : 'bg-default-400'
                      }`}
                    />
                    <span className="font-bold font-mono text-sm">{nic.name}</span>
                    {nic.is_bridge && (
                      <Chip size="sm" color="secondary" variant="flat" className="text-[10px] h-5">
                        网桥 Bridge
                      </Chip>
                    )}
                    {nic.master && (
                      <Chip size="sm" variant="flat" className="text-[10px] h-5">
                        从属 {nic.master}
                      </Chip>
                    )}
                  </div>
                  <Chip
                    size="sm"
                    color={nic.carrier ? 'success' : 'default'}
                    variant="flat"
                    className="text-[10px] h-5"
                  >
                    {nic.carrier
                      ? nic.speed_mbps
                        ? `${nic.speed_mbps} Mbps`
                        : '已插线 UP'
                      : '未插线 DOWN'}
                  </Chip>
                </div>
                <div className="text-[11px] text-foreground-500 font-mono space-y-0.5">
                  <div>MAC: {nic.mac}</div>
                  {nic.driver && <div>驱动: {nic.driver}</div>}
                  {nic.ipv4.length > 0 && (
                    <div className="text-primary font-semibold">IPv4: {nic.ipv4.join(', ')}</div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </CardBody>
      </Card>

      {/* Single NIC vs One-Click br0 Blind-Plug Bridge */}
      <Card className="m-2">
        <CardBody className="gap-3">
          <h3 className="text-sm font-bold flex items-center gap-1.5">
            <IoGitNetworkOutline className="text-primary text-lg" />
            多网口工作模式（单网口 vs 软路由多网口一键盲插交换机）
          </h3>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => setForm({ ...form, mode: 'single' })}
              className={`text-left p-3.5 rounded-xl border transition-all ${
                form.mode === 'single'
                  ? 'border-primary bg-primary/10'
                  : 'border-default-200 hover:border-default-400'
              }`}
            >
              <div className="font-bold text-sm mb-1">单网口旁路由模式 (Single NIC)</div>
              <p className="text-xs text-foreground-500">
                适合 PVE / ESXi / VMware 单虚拟网卡虚拟机或单口小主机，仅绑定选定的主物理网口。
              </p>
            </button>

            <button
              type="button"
              onClick={() => setForm({ ...form, mode: 'bridge' })}
              className={`text-left p-3.5 rounded-xl border transition-all ${
                form.mode === 'bridge'
                  ? 'border-primary bg-primary/10'
                  : 'border-default-200 hover:border-default-400'
              }`}
            >
              <div className="flex items-center justify-between mb-1">
                <span className="font-bold text-sm">多网口一键 br0 盲插网桥 (Blind-Plug)</span>
                <Chip size="sm" color="success" variant="flat">
                  多口工控机推荐
                </Chip>
              </div>
              <p className="text-xs text-foreground-500">
                适合 2~6 网口软路由小主机：自动创建二层网桥 <code>br0</code>{' '}
                纳管多个物理网口，网线插任意网口均可访问网关，剩余网口还可直插 AP/NAS 当交换机用！
              </p>
            </button>
          </div>

          <Divider className="my-1" />

          {form.mode === 'single' ? (
            <SettingItem title="指定主工作物理网口 (留空自动选择首个物理网口)">
              <Select
                size="sm"
                className="w-56"
                selectedKeys={[form.primary_nic || '__auto__']}
                onSelectionChange={(keys) => {
                  const val = String(Array.from(keys)[0] || '__auto__')
                  setForm({ ...form, primary_nic: val === '__auto__' ? '' : val })
                }}
              >
                {[
                  <SelectItem key="__auto__">自动选择首个物理网口</SelectItem>,
                  ...physicalNics.map((n) => (
                    <SelectItem key={n.name}>
                      {`${n.name} (${n.carrier ? '已插线' : '未插线'} · ${n.mac})`}
                    </SelectItem>
                  ))
                ]}
              </Select>
            </SettingItem>
          ) : (
            <div className="flex flex-col gap-2">
              <span className="text-sm font-medium">
                纳入 <code>br0</code> 盲插网桥的物理网口（不勾选则默认桥接全部物理网口）：
              </span>
              <CheckboxGroup
                orientation="horizontal"
                value={form.bridge_nics}
                onValueChange={(vals) => setForm({ ...form, bridge_nics: vals })}
              >
                {physicalNics.map((n) => (
                  <Checkbox key={n.name} value={n.name}>
                    <span className="text-xs font-mono">
                      {n.name} ({n.carrier ? 'UP' : 'DOWN'})
                    </span>
                  </Checkbox>
                ))}
              </CheckboxGroup>
            </div>
          )}
        </CardBody>
      </Card>

      {/* IPv4 Settings */}
      <SettingCard title="IPv4 地址与路由网关配置">
        <SettingItem title="IPv4 地址分配方式" divider>
          <Select
            size="sm"
            className="w-56"
            selectedKeys={[form.ipv4_mode]}
            onSelectionChange={(keys) => {
              const val = Array.from(keys)[0] as Ipv4Mode | undefined
              if (val) setForm({ ...form, ipv4_mode: val })
            }}
          >
            <SelectItem key="dhcp">DHCP 动态获取（首次排障推荐）</SelectItem>
            <SelectItem key="static">Static 静态固定 IP（旁路由正式部署必选）</SelectItem>
          </Select>
        </SettingItem>

        {form.ipv4_mode === 'static' && (
          <>
            <SettingItem title="静态 IPv4 地址与掩码 (CIDR 格式，如 192.168.1.2/24)" divider>
              <Input
                size="sm"
                className="w-64"
                placeholder="192.168.1.2/24"
                value={form.ipv4_address}
                onValueChange={(v) => setForm({ ...form, ipv4_address: v })}
              />
            </SettingItem>

            <SettingItem title="上级主路由网关 IPv4 (如 192.168.1.1)" divider>
              <Input
                size="sm"
                className="w-64"
                placeholder="192.168.1.1"
                value={form.ipv4_gateway}
                onValueChange={(v) => setForm({ ...form, ipv4_gateway: v })}
              />
            </SettingItem>
          </>
        )}

        <SettingItem title="网关宿主机上游 DNS (逗号分隔)">
          <Input
            size="sm"
            className="w-72"
            placeholder="223.5.5.5, 119.29.29.29"
            value={dnsText}
            onValueChange={setDnsText}
          />
        </SettingItem>
      </SettingCard>

      {/* Extra Static IPs & Multi-WAN Policy Routing */}
      <Card className="m-2">
        <CardBody className="gap-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold">
                多 IP 与多网卡多网关策略路由（适配双宽带 / TESSERA 多出口）
              </h3>
              <p className="text-xs text-foreground-500 mt-0.5">
                支持「单网卡多内网 IP（配合主路由源 IP 分流）」及「多物理网卡 / 多子网独立网关（策略路由表{' '}
                <code>201~250</code>；表 <code>100</code> 与 fwmark <code>1/2/255</code> 为 TPROXY 保留）」。
              </p>
            </div>
            <Button
              size="sm"
              color="primary"
              variant="flat"
              startContent={<IoAddOutline className="text-base" />}
              onPress={addExtraUplink}
            >
              添加策略路由出口
            </Button>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold text-foreground-600">
              主接口 / br0 附加静态 IPv4 CIDR（每行或逗号分隔，供 TESSERA <code>mode: &quot;local_ip&quot;</code> 使用）
            </span>
            <Textarea
              minRows={2}
              maxRows={4}
              placeholder={'192.168.1.51/24\n192.168.1.52/24'}
              value={extraIpsText}
              onValueChange={setExtraIpsText}
            />
          </div>

          {(form.extra_uplinks || []).length > 0 && (
            <>
              <Divider />
              <div className="space-y-3">
                {(form.extra_uplinks || []).map((uplink, idx) => (
                  <div
                    key={idx}
                    className="p-3 rounded-xl border border-default-200 bg-content2/40 grid grid-cols-1 md:grid-cols-6 gap-2.5 items-end"
                  >
                    <Input
                      size="sm"
                      label="出口标签"
                      placeholder="telecom"
                      value={uplink.name}
                      onValueChange={(v) => updateExtraUplink(idx, { name: v })}
                    />
                    <Select
                      size="sm"
                      label="绑定接口"
                      selectedKeys={uplink.interface ? [uplink.interface] : []}
                      onSelectionChange={(keys) => {
                        const val = String(Array.from(keys)[0] || '')
                        if (val) updateExtraUplink(idx, { interface: val })
                      }}
                    >
                      {uplinkIfaceChoices.map((name) => (
                        <SelectItem key={name}>{name}</SelectItem>
                      ))}
                    </Select>
                    <Input
                      size="sm"
                      label="静态 IPv4 CIDR"
                      placeholder="192.168.10.2/24"
                      value={uplink.ipv4_address}
                      onValueChange={(v) => updateExtraUplink(idx, { ipv4_address: v })}
                    />
                    <Input
                      size="sm"
                      label="网关 IPv4 (可选)"
                      placeholder="192.168.10.1"
                      value={uplink.ipv4_gateway}
                      onValueChange={(v) => updateExtraUplink(idx, { ipv4_gateway: v })}
                    />
                    <div className="grid grid-cols-2 gap-2">
                      <Input
                        size="sm"
                        type="number"
                        label="路由表 (201-250)"
                        value={String(uplink.route_table)}
                        onValueChange={(v) =>
                          updateExtraUplink(idx, { route_table: Number(v) || 201 })
                        }
                      />
                      <Input
                        size="sm"
                        type="number"
                        label="fwmark (0/201-250)"
                        value={String(uplink.fwmark)}
                        onValueChange={(v) => updateExtraUplink(idx, { fwmark: Number(v) || 0 })}
                      />
                    </div>
                    <div className="flex justify-end">
                      <Button
                        size="sm"
                        color="danger"
                        variant="flat"
                        isIconOnly
                        title="删除该出口"
                        onPress={() => removeExtraUplink(idx)}
                      >
                        <IoTrashOutline className="text-base" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </CardBody>
      </Card>

      {/* IPv6 & ULA Settings */}
      <SettingCard title="IPv6 协议栈与局域网 ULA 通告">
        <SettingItem title="IPv6 工作模式 (透明网关推荐关闭以防直连绕过)" divider>
          <Select
            size="sm"
            className="w-64"
            selectedKeys={[form.ipv6_mode]}
            onSelectionChange={(keys) => {
              const val = Array.from(keys)[0] as Ipv6Mode | undefined
              if (val) setForm({ ...form, ipv6_mode: val })
            }}
          >
            <SelectItem key="disabled">禁用 IPv6 (防分流绕过 · 推荐)</SelectItem>
            <SelectItem key="slaac">SLAAC 无状态自动配置</SelectItem>
            <SelectItem key="dhcpv6">DHCPv6 客户端</SelectItem>
            <SelectItem key="static">静态 IPv6 地址</SelectItem>
          </Select>
        </SettingItem>

        {form.ipv6_mode === 'static' && (
          <>
            <SettingItem title="静态 IPv6 地址/前缀 (如 240e::2/64)" divider>
              <Input
                size="sm"
                className="w-64"
                placeholder="240e::2/64"
                value={form.ipv6_address}
                onValueChange={(v) => setForm({ ...form, ipv6_address: v })}
              />
            </SettingItem>
            <SettingItem title="IPv6 默认网关" divider>
              <Input
                size="sm"
                className="w-64"
                placeholder="fe80::1"
                value={form.ipv6_gateway}
                onValueChange={(v) => setForm({ ...form, ipv6_gateway: v })}
              />
            </SettingItem>
          </>
        )}

        <SettingItem title="启用 ULA 局域网本地唯一地址与 RA 路由通告 (fd00:7070:6777::1/64)">
          <Switch
            size="sm"
            isSelected={form.ula_enable}
            onValueChange={(v) => setForm({ ...form, ula_enable: v })}
          />
        </SettingItem>
      </SettingCard>

      {/* Emergency DHCP Reset Confirmation Modal */}
      <Modal isOpen={resetModalOpen} onOpenChange={setResetModalOpen}>
        <ModalContent>
          {(onClose) => (
            <>
              <ModalHeader>确认急救重置网络回 DHCP？</ModalHeader>
              <ModalBody>
                <p className="text-sm text-foreground-600">
                  此操作将立即把网关网络恢复为「单网口自动 DHCP
                  获取地址」，适合改错静态网段前测试或恢复管理连接。在物理机接显示器时，您也可随时按下键盘{' '}
                  <code>Ctrl + Alt + R</code> 执行相同急救重置。
                </p>
              </ModalBody>
              <ModalFooter>
                <Button variant="light" onPress={onClose}>
                  取消
                </Button>
                <Button color="warning" onPress={handleEmergencyDhcp}>
                  立即重置为 DHCP
                </Button>
              </ModalFooter>
            </>
          )}
        </ModalContent>
      </Modal>
    </BasePage>
  )
}

export default SysnetPage
