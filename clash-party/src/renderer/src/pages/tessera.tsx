import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Button, Card, CardBody, Chip, Spinner, Switch } from '@heroui/react'
import {
  IoAlertCircleOutline,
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
import { isBrowserMode } from '@renderer/utils/webIpc'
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

  const webPort = gwCfg.tessera_web_port || 19090
  const socksPort = gwCfg.tessera_socks_port || 10800
  const expressPortSuffix = expressPort === 80 ? '' : `:${expressPort}`
  const iframeSrc = useMemo(
    () => (isBrowserMode ? '/tessera/' : `http://127.0.0.1${expressPortSuffix}/tessera/`),
    [expressPortSuffix]
  )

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
        <div className="flex items-center gap-3 shrink-0 app-nodrag">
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
              ? `SOCKS5 :${socksPort} · Web :${webPort}`
              : panelStatus === 'not_installed'
                ? '未安装 tessera-client'
                : panelStatus === 'disabled'
                  ? '已停用'
                  : panelStatus === 'checking'
                    ? '正在检测...'
                    : '未连接'}
          </Chip>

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
              <div className="text-base font-semibold">固件尚未包含 tessera-client 二进制</div>
              <div className="text-sm text-default-500 leading-relaxed">
                未检测到 <code className="text-xs">/usr/local/bin/tessera-client</code>。
                请在构建固件时提供 <code className="text-xs">TESSERA_SRC</code> 或预置二进制后重新打包。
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
                启用后将在本机运行 <code className="text-xs">tessera-client</code>（SOCKS5{' '}
                <code className="text-xs">127.0.0.1:{socksPort}</code>，Web 控制台{' '}
                <code className="text-xs">127.0.0.1:{webPort}</code>），支持：
                <br />
                1. 自动注入 <code className="text-xs">TESSERA</code> 总节点及每台独立解码机节点（
                <code className="text-xs">TESSERA-&lt;解码机名&gt;</code>）至 Mihomo 策略组参与独立测速与分流；
                <br />
                2. 在「透明网关引擎」将 Sniffbox 出口直切为 TESSERA 全局路由或指定单台解码机；
                <br />
                3. 在「网口与 IP」配置双宽带多网卡多网关或单网卡多 IP 策略路由。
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
                <Button size="sm" variant="flat" onPress={() => navigate('/sysnet')}>
                  配置多网口/多 IP
                </Button>
                <Button size="sm" variant="flat" onPress={() => navigate('/gateway')}>
                  透明网关引擎
                </Button>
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
                  ? '请确认 ppgw-tessera.service 已启动后重试。'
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
    </BasePage>
  )
}

export default TesseraPage
