import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Button,
  Card,
  CardBody,
  Chip,
  Input,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Spinner,
  Switch
} from '@heroui/react'
import {
  IoAlertCircleOutline,
  IoCopyOutline,
  IoKeyOutline,
  IoLayersOutline,
  IoOpenOutline,
  IoRefreshOutline
} from 'react-icons/io5'
import BasePage from '@renderer/components/base/base-page'
import { toast } from '@renderer/components/base/toast'
import {
  gatewayApplyConfig,
  gatewayGetConfig,
  gatewayGetStatus,
  getWebServerPort
} from '@renderer/utils/ipc'
import { isBrowserMode, isDockerRuntime } from '@renderer/utils/webIpc'
import {
  DEFAULT_GATEWAY_CONFIG,
  type IGatewayConfig,
  type ISystemStatus
} from '../../../shared/gateway'

type TesseraPanelStatus = 'checking' | 'not_installed' | 'disabled' | 'ready' | 'offline'

const TesseraPage: React.FC = () => {
  const navigate = useNavigate()
  const [gwCfg, setGwCfg] = useState<IGatewayConfig>(DEFAULT_GATEWAY_CONFIG)
  const [sysStatus, setSysStatus] = useState<ISystemStatus | null>(null)
  const [panelStatus, setPanelStatus] = useState<TesseraPanelStatus>('checking')
  const [errorDetail, setErrorDetail] = useState('')
  const [saving, setSaving] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [expressPort, setExpressPort] = useState(80)
  const [lanAuthModalOpen, setLanAuthModalOpen] = useState(false)
  const [passwordDraft, setPasswordDraft] = useState('')

  const webPort = gwCfg.tessera_web_port || 19090
  const socksPort = gwCfg.tessera_socks_port || 10800
  const dockerMode = Boolean(sysStatus?.docker_mode || isDockerRuntime())
  const activeLanIp = sysStatus?.active_ipv4?.split('/')[0]?.trim() || ''
  const lanConnectHost = dockerMode ? '<宿主机IP>' : activeLanIp || '<网关局域网IP>'
  const clashSubUrl = `http://127.0.0.1:${webPort}/api/clash/proxies`
  const expressPortSuffix = expressPort === 80 ? '' : `:${expressPort}`
  const iframeSrc = useMemo(
    () => (isBrowserMode ? '/tessera/' : `http://127.0.0.1${expressPortSuffix}/tessera/`),
    [expressPortSuffix]
  )

  const handleCopyClashSubUrl = async (): Promise<void> => {
    const savedToken = (() => {
      try {
        return (
          window.sessionStorage?.getItem('tessera.webToken') ||
          window.localStorage?.getItem('tessera.webToken') ||
          ''
        ).trim()
      } catch {
        return ''
      }
    })()
    const effectiveSubUrl = savedToken
      ? `${clashSubUrl}?token=${encodeURIComponent(savedToken)}`
      : clashSubUrl

    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(effectiveSubUrl)
      } else {
        const input = document.createElement('textarea')
        input.value = effectiveSubUrl
        input.setAttribute('readonly', '')
        input.style.position = 'fixed'
        input.style.opacity = '0'
        document.body.appendChild(input)
        input.select()
        document.execCommand('copy')
        document.body.removeChild(input)
      }
      toast.success(
        `已复制 TESSERA Clash 订阅地址：${effectiveSubUrl}（可直接导入 Sub-Store、本地配置或订阅配置）`
      )
    } catch {
      toast.info(`TESSERA Clash 订阅地址：${effectiveSubUrl}`)
    }
  }

  const probe = useCallback(async () => {
    setPanelStatus('checking')
    setErrorDetail('')
    try {
      const [rawCfg, st] = await Promise.all([gatewayGetConfig(), gatewayGetStatus()])
      const cfg = { ...DEFAULT_GATEWAY_CONFIG, ...rawCfg }
      setGwCfg(cfg)
      setSysStatus(st)

      if (!st.dry_run && !st.services.tessera_installed) {
        setPanelStatus('not_installed')
        return
      }
      if (!cfg.tessera_enable) {
        setPanelStatus('disabled')
        return
      }

      let resolvedExpressPort = 80
      if (!isBrowserMode) {
        try {
          resolvedExpressPort = await getWebServerPort()
        } catch {
          resolvedExpressPort = 80
        }
        setExpressPort(resolvedExpressPort)
      }
      const suffix = resolvedExpressPort === 80 ? '' : `:${resolvedExpressPort}`
      const healthUrl = isBrowserMode
        ? '/api/tessera/health'
        : `http://127.0.0.1${suffix}/api/tessera/health`

      const res = await fetch(healthUrl, { cache: 'no-store' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = (await res.json()) as { ok?: boolean; error?: string }
      if (data?.ok) {
        setPanelStatus('ready')
      } else {
        setPanelStatus('offline')
        setErrorDetail(data?.error || `127.0.0.1:${cfg.tessera_web_port} 未响应`)
      }
    } catch (err) {
      setPanelStatus('offline')
      setErrorDetail(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    void probe()
  }, [probe, reloadKey])

  const updateGatewayPatch = async (patch: Partial<IGatewayConfig>, msg: string): Promise<void> => {
    setSaving(true)
    try {
      await gatewayApplyConfig(patch)
      toast.success(msg)
      setReloadKey((n) => n + 1)
    } catch (err) {
      toast.detailedError(err instanceof Error ? err.message : String(err), '更新 TESSERA 配置失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <BasePage
      title="TESSERA 多路网络编码隧道"
      header={
        <div className="flex flex-wrap items-center justify-end gap-2 app-nodrag">
          <div className="flex items-center gap-1.5 text-xs">
            <span className="text-foreground-500">启用服务</span>
            <Switch
              size="sm"
              isDisabled={saving}
              isSelected={gwCfg.tessera_enable}
              onValueChange={(v) =>
                void updateGatewayPatch(
                  {
                    tessera_enable: v,
                    ...(!v && gwCfg.sniffbox_backend === 'tessera'
                      ? { sniffbox_backend: 'mihomo' }
                      : {})
                  },
                  v ? '已启用 TESSERA 服务' : '已停用 TESSERA 服务'
                )
              }
            />
          </div>

          <div className="flex items-center gap-1.5 text-xs">
            <span className="text-foreground-500">注入 Mihomo 节点</span>
            <Switch
              size="sm"
              isDisabled={saving || !gwCfg.tessera_enable}
              isSelected={gwCfg.tessera_mihomo_node}
              onValueChange={(v) =>
                void updateGatewayPatch(
                  { tessera_mihomo_node: v },
                  v
                    ? '已将 TESSERA 总节点及各独立解码机节点注入 Mihomo 策略组'
                    : '已从 Mihomo 策略组移除 TESSERA 节点'
                )
              }
            />
          </div>

          <div className="flex items-center gap-1.5 text-xs">
            <span className="text-foreground-500">局域网 SOCKS5</span>
            <Switch
              size="sm"
              isDisabled={saving || !gwCfg.tessera_enable}
              isSelected={Boolean(gwCfg.tessera_allow_lan)}
              onValueChange={(v) =>
                void updateGatewayPatch(
                  { tessera_allow_lan: v },
                  v
                    ? `已开放局域网直连 TESSERA SOCKS5 (${lanConnectHost}:${socksPort})`
                    : `已恢复 TESSERA SOCKS5 仅限本机回环 (127.0.0.1:${socksPort})`
                )
              }
            />
          </div>

          {gwCfg.tessera_enable && gwCfg.tessera_allow_lan && (
            <Button
              size="sm"
              variant="flat"
              color={gwCfg.tessera_socks_password ? 'success' : 'warning'}
              startContent={<IoKeyOutline className="text-sm" />}
              title="设置局域网直连 TESSERA SOCKS5 的鉴权密码（本机 Mihomo 与 Sniffbox 回环免密不受影响）"
              onPress={() => {
                setPasswordDraft(gwCfg.tessera_socks_password || '')
                setLanAuthModalOpen(true)
              }}
            >
              {gwCfg.tessera_socks_password ? '局域网已设密' : '局域网免密'}
            </Button>
          )}

          <Chip
            size="sm"
            variant="flat"
            color={
              panelStatus === 'ready'
                ? 'success'
                : panelStatus === 'disabled'
                  ? 'secondary'
                  : panelStatus === 'checking'
                    ? 'default'
                    : 'warning'
            }
          >
            {panelStatus === 'ready'
              ? `SOCKS5 ${gwCfg.tessera_allow_lan ? '0.0.0.0' : '127.0.0.1'}:${socksPort} · Web :${webPort}`
              : panelStatus === 'not_installed'
                ? '未安装 tessera-client'
                : panelStatus === 'disabled'
                  ? '已停用'
                  : panelStatus === 'checking'
                    ? '正在检测...'
                    : '未连接'}
          </Chip>

          {panelStatus === 'ready' && (
            <Button
              size="sm"
              variant="flat"
              title={`复制本地 Clash YAML 订阅地址 (${clashSubUrl})，可导入 Sub-Store、本地配置或订阅配置`}
              startContent={<IoCopyOutline className="text-base" />}
              onPress={() => void handleCopyClashSubUrl()}
            >
              复制 Clash 订阅
            </Button>
          )}

          <Button
            size="sm"
            variant="flat"
            isIconOnly
            title="刷新控制面板"
            onPress={() => setReloadKey((n) => n + 1)}
          >
            <IoRefreshOutline className="text-lg" />
          </Button>

          {isBrowserMode && panelStatus === 'ready' && (
            <Button
              size="sm"
              variant="flat"
              isIconOnly
              title="在新标签页打开 TESSERA 控制台"
              onPress={() => window.open(iframeSrc, '_blank', 'noopener,noreferrer')}
            >
              <IoOpenOutline className="text-lg" />
            </Button>
          )}
        </div>
      }
    >
      <div className="w-full h-[calc(100vh-52px)] bg-content1 flex items-center justify-center">
        {panelStatus === 'checking' && (
          <div className="flex flex-col items-center gap-3 text-default-500">
            <Spinner size="md" />
            <span className="text-sm">正在连接 tessera-client 控制平面 (127.0.0.1:{webPort})...</span>
          </div>
        )}

        {panelStatus === 'not_installed' && (
          <Card className="max-w-lg mx-4">
            <CardBody className="flex flex-col items-center text-center gap-3 p-6">
              <IoAlertCircleOutline className="text-4xl text-warning" />
              <div className="text-base font-semibold">
                {dockerMode ? '当前容器镜像尚未内置 tessera-client 二进制' : '固件尚未包含 tessera-client 二进制'}
              </div>
              <div className="text-sm text-default-500 leading-relaxed">
                未检测到 <code className="text-xs">/usr/local/bin/tessera-client</code>。
                {dockerMode ? (
                  <>
                    请在构建 Docker 镜像时通过 <code className="text-xs">scripts/build-docker.sh</code>（自动编译本地 <code className="text-xs">tessera</code>）或传入 <code className="text-xs">TESSERA_REPO</code> 重新构建镜像。
                  </>
                ) : (
                  <>
                    请在构建固件时提供 <code className="text-xs">TESSERA_SRC</code> 或预置二进制后重新打包。
                  </>
                )}
              </div>
            </CardBody>
          </Card>
        )}

        {panelStatus === 'disabled' && (
          <Card className="max-w-lg mx-4">
            <CardBody className="flex flex-col items-center text-center gap-3 p-6">
              <IoLayersOutline className="text-4xl text-secondary" />
              <div className="text-base font-semibold">TESSERA 多路网络编码隧道尚未启用</div>
              <div className="text-sm text-default-500 leading-relaxed">
                启用后将运行内置 <code className="text-xs">tessera-client</code>（SOCKS5{' '}
                <code className="text-xs">127.0.0.1:{socksPort}</code>，Web 控制台{' '}
                <code className="text-xs">127.0.0.1:{webPort}</code>），支持：
                <br />
                1. 在 Mihomo 中自动创建独立 <code className="text-xs">TESSERA</code> 聚合策略组，并按地区无冲突融入各手动选择（<code className="text-xs">select</code>）业务组，同时提供本地 Clash 订阅 <code className="text-xs">{clashSubUrl}</code>（可直接导入 Sub-Store 或本地配置）；
                {dockerMode ? (
                  <>
                    <br />
                    2. 配置持久化至 <code className="text-xs">/data/tessera/client.json</code>，支持备份导入导出与恢复出厂设置；
                    <br />
                    3. 映射 <code className="text-xs">10800:10800</code> 并开启「局域网 SOCKS5」即可对外直接提供代理；若需绑定宿主机多物理网口/多 IP，请在 Docker 中使用 <code className="text-xs">network_mode: host</code>。
                  </>
                ) : (
                  <>
                    <br />
                    2. 在「透明网关引擎」将 Sniffbox 出口直切为 TESSERA 全局路由或指定单台解码机；
                    <br />
                    3. 在「网口与 IP」配置双宽带多网卡多网关或单网卡多 IP 策略路由。
                  </>
                )}
              </div>
              <div className="flex items-center gap-2 mt-1">
                <Button
                  size="sm"
                  color="primary"
                  isLoading={saving}
                  onPress={() =>
                    void updateGatewayPatch({ tessera_enable: true }, '已启用 TESSERA 服务')
                  }
                >
                  立即启用 TESSERA
                </Button>
                {!dockerMode && (
                  <>
                    <Button size="sm" variant="flat" onPress={() => navigate('/sysnet')}>
                      配置多网口/多 IP
                    </Button>
                    <Button size="sm" variant="flat" onPress={() => navigate('/gateway')}>
                      透明网关引擎
                    </Button>
                  </>
                )}
              </div>
            </CardBody>
          </Card>
        )}

        {panelStatus === 'offline' && (
          <Card className="max-w-lg mx-4">
            <CardBody className="flex flex-col items-center text-center gap-3 p-6">
              <IoAlertCircleOutline className="text-4xl text-warning" />
              <div className="text-base font-semibold">TESSERA 控制平面暂未就绪</div>
              <div className="text-sm text-default-500">
                无法连接 <code className="text-xs">127.0.0.1:{webPort}</code>
                {errorDetail ? `（${errorDetail}）` : ''}。
                {sysStatus && !sysStatus.services.tessera_running
                  ? dockerMode
                    ? '请确认容器内 tessera-client 子进程已正常启动后重试。'
                    : '请确认 ppgw-tessera.service 已启动后重试。'
                  : ''}
              </div>
              <Button
                size="sm"
                color="primary"
                startContent={<IoRefreshOutline className="text-base" />}
                onPress={() => setReloadKey((n) => n + 1)}
              >
                重试连接
              </Button>
            </CardBody>
          </Card>
        )}

        {panelStatus === 'ready' && (
          <iframe
            key={`${webPort}-${reloadKey}`}
            src={iframeSrc}
            title="TESSERA Client Console"
            className="w-full h-full border-0"
          />
        )}
      </div>

      <Modal isOpen={lanAuthModalOpen} onOpenChange={setLanAuthModalOpen}>
        <ModalContent>
          {(onClose) => (
            <>
              <ModalHeader>局域网 TESSERA SOCKS5 直连与鉴权设置</ModalHeader>
              <ModalBody className="gap-3">
                <div className="text-xs text-default-500 leading-relaxed space-y-1">
                  <div>
                    当前局域网连接地址：<code>{`${lanConnectHost}:${socksPort}`}</code>
                    {dockerMode && activeLanIp ? (
                      <>
                        （容器内网 IP：<code>{activeLanIp}</code>，
                      </>
                    ) : (
                      <>（</>
                    )}
                    支持 TCP + UDP，
                    {dockerMode ? (
                      <>
                        需在容器配置中映射 <code>-p {socksPort}:{socksPort}/tcp -p {socksPort}:{socksPort}/udp</code>
                      </>
                    ) : (
                      <>
                        受「透明网关引擎」的 <code>proxy_cidr</code> 白名单保护
                      </>
                    )}
                    ）
                  </div>
                  <div>
                    • <strong>全局智能路由</strong>：用户名留空或填 <code>auto</code>
                  </div>
                  <div>
                    • <strong>严格锁定单台解码机/解码机组</strong>：用户名填解码机名（如 <code>hk</code>）
                  </div>
                  <div>
                    • 本机回环（<code>127.0.0.1</code> 上的 Mihomo 与 Sniffbox）自动免密，不受此密码影响。
                  </div>
                </div>
                <Input
                  size="sm"
                  type="password"
                  label="局域网 SOCKS5 鉴权密码（留空表示局域网免密）"
                  placeholder="输入密码（上限 255 字符）"
                  value={passwordDraft}
                  onValueChange={setPasswordDraft}
                />
              </ModalBody>
              <ModalFooter>
                <Button variant="light" onPress={onClose}>
                  取消
                </Button>
                {gwCfg.tessera_socks_password && (
                  <Button
                    color="warning"
                    variant="flat"
                    isLoading={saving}
                    onPress={async () => {
                      await updateGatewayPatch(
                        { tessera_socks_password: '' },
                        '已清除局域网 TESSERA SOCKS5 密码（恢复局域网免密）'
                      )
                      setPasswordDraft('')
                      onClose()
                    }}
                  >
                    清除密码
                  </Button>
                )}
                <Button
                  color="primary"
                  isLoading={saving}
                  onPress={async () => {
                    await updateGatewayPatch(
                      { tessera_socks_password: passwordDraft },
                      passwordDraft
                        ? '已更新局域网 TESSERA SOCKS5 鉴权密码'
                        : '已设为局域网免密模式'
                    )
                    onClose()
                  }}
                >
                  保存应用
                </Button>
              </ModalFooter>
            </>
          )}
        </ModalContent>
      </Modal>
    </BasePage>
  )
}

export default TesseraPage
