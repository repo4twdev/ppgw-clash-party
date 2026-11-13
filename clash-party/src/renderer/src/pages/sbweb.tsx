import React, { useMemo, useState } from 'react'
import { Button, Chip, Tab, Tabs } from '@heroui/react'
import { IoOpenOutline, IoRefreshOutline } from 'react-icons/io5'
import BasePage from '@renderer/components/base/base-page'
import { isBrowserMode } from '@renderer/utils/webIpc'

type SbWebSection = 'netrec' | 'probe' | 'tunnel'

const SbWebPage: React.FC = () => {
  const [section, setSection] = useState<SbWebSection>('netrec')
  const [reloadKey, setReloadKey] = useState(0)

  const baseUrl = useMemo(() => {
    if (isBrowserMode) {
      return '/sb-web/ui/'
    }
    return 'http://127.0.0.1:17880/ui/'
  }, [])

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
        <div className="flex items-center gap-2 app-nodrag">
          <Tabs
            size="sm"
            selectedKey={section}
            onSelectionChange={(k) => setSection(k as SbWebSection)}
          >
            <Tab key="netrec" title="域名流量统计" />
            <Tab key="probe" title="规则与 DNS 探测" />
            <Tab key="tunnel" title="Cloudflared 隧道日志" />
          </Tabs>

          <Chip size="sm" variant="flat" color="success">
            Loopback 127.0.0.1:17880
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

          {isBrowserMode && (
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
      <div className="w-full h-[calc(100vh-52px)] bg-content1">
        <iframe
          key={`${section}-${reloadKey}`}
          src={iframeSrc}
          title="Sniffbox Telemetry Dashboard"
          className="w-full h-full border-0"
        />
      </div>
    </BasePage>
  )
}

export default SbWebPage
