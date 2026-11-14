import React, { useEffect, useMemo, useState } from 'react'
import { Button, Card, CardBody, Chip, Spinner, Tab, Tabs } from '@heroui/react'
import { IoAlertCircleOutline, IoOpenOutline, IoRefreshOutline } from 'react-icons/io5'
import BasePage from '@renderer/components/base/base-page'
import { isBrowserMode } from '@renderer/utils/webIpc'

type SbWebSection = 'netrec' | 'probe' | 'tunnel'
type SbWebStatus = 'checking' | 'ready' | 'offline'

const SbWebPage: React.FC = () => {
  const [section, setSection] = useState<SbWebSection>('netrec')
  const [reloadKey, setReloadKey] = useState(0)
  const [status, setStatus] = useState<SbWebStatus>('checking')
  const [errorDetail, setErrorDetail] = useState<string>('')

  const baseUrl = useMemo(() => {
    if (isBrowserMode) {
      return '/ui/'
    }
    return 'http://127.0.0.1:17880/ui/'
  }, [])

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), 2000)

    setStatus('checking')
    setErrorDetail('')

    const probe = async (): Promise<void> => {
      try {
        if (isBrowserMode) {
          const res = await fetch('/api/sbweb/health', {
            cache: 'no-store',
            signal: controller.signal
          })
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`)
          }
          const data = (await res.json()) as { ok?: boolean; error?: string }
          if (!cancelled) {
            if (data?.ok) {
              setStatus('ready')
            } else {
              setStatus('offline')
              setErrorDetail(data?.error || '127.0.0.1:17880 未响应')
            }
          }
        } else {
          await fetch('http://127.0.0.1:17880/ui/', {
            mode: 'no-cors',
            cache: 'no-store',
            signal: controller.signal
          })
          if (!cancelled) {
            setStatus('ready')
          }
        }
      } catch (err) {
        if (!cancelled) {
          setStatus('offline')
          setErrorDetail(err instanceof Error ? err.message : String(err))
        }
      } finally {
        window.clearTimeout(timer)
      }
    }

    void probe()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [reloadKey])

  const iframeSrc = useMemo(() => {
    const hashMap: Record<SbWebSection, string> = {
      netrec: '#traffic',
      probe: '#rules',
      tunnel: '#tunnel'
    }
    return `${baseUrl}${hashMap[section]}`
  }, [baseUrl, section])

  return (
    <BasePage
      title="流量审计与规则探测 (Sniffbox Telemetry)"
      header={
        <div className="flex items-center gap-2 shrink-0 app-nodrag">
          <Tabs
            size="sm"
            selectedKey={section}
            onSelectionChange={(k) => setSection(k as SbWebSection)}
          >
            <Tab key="netrec" title="域名流量统计" />
            <Tab key="probe" title="规则与 DNS 探测" />
            <Tab key="tunnel" title="Cloudflared 隧道日志" />
          </Tabs>

          <Chip
            size="sm"
            variant="flat"
            color={status === 'ready' ? 'success' : status === 'checking' ? 'default' : 'warning'}
          >
            {status === 'ready'
              ? 'Loopback 127.0.0.1:17880'
              : status === 'checking'
                ? '正在检测 127.0.0.1:17880'
                : 'Sniffbox 未连接'}
          </Chip>

          <Button
            size="sm"
            variant="flat"
            isIconOnly
            title="刷新监控面板"
            onPress={() => setReloadKey((n) => n + 1)}
          >
            <IoRefreshOutline className="text-lg" />
          </Button>

          {isBrowserMode && status === 'ready' && (
            <Button
              size="sm"
              variant="flat"
              isIconOnly
              title="在新标签页打开"
              onPress={() => window.open(baseUrl, '_blank', 'noopener,noreferrer')}
            >
              <IoOpenOutline className="text-lg" />
            </Button>
          )}
        </div>
      }
    >
      <div className="w-full h-[calc(100vh-52px)] bg-content1 flex items-center justify-center">
        {status === 'checking' && (
          <div className="flex flex-col items-center gap-3 text-default-500">
            <Spinner size="md" />
            <span className="text-sm">正在连接 Sniffbox Telemetry (127.0.0.1:17880)...</span>
          </div>
        )}
        {status === 'offline' && (
          <Card className="max-w-lg mx-4">
            <CardBody className="flex flex-col items-center text-center gap-3 p-6">
              <IoAlertCircleOutline className="text-4xl text-warning" />
              <div className="text-base font-semibold">Sniffbox 流量审计服务暂未就绪</div>
              <div className="text-sm text-default-500">
                无法连接本地遥测后端 <code className="text-xs">127.0.0.1:17880</code>
                {errorDetail ? `（${errorDetail}）` : ''}。请确认网关服务{' '}
                <code className="text-xs">ppgw-sniffbox.service</code> 已启动后重试。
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
        {status === 'ready' && (
          <iframe
            key={`${section}-${reloadKey}`}
            src={iframeSrc}
            title="Sniffbox Telemetry Dashboard"
            className="w-full h-full border-0"
          />
        )}
      </div>
    </BasePage>
  )
}

export default SbWebPage
