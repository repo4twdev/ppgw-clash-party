import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Button, Card, CardBody, Chip, Spinner } from '@heroui/react'
import {
  IoAlertCircleOutline,
  IoCloudDownloadOutline,
  IoCopyOutline,
  IoOpenOutline,
  IoPowerOutline,
  IoRefreshOutline,
  IoSettingsOutline
} from 'react-icons/io5'
import BasePage from '@renderer/components/base/base-page'
import { toast } from '@renderer/components/base/toast'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import {
  downloadSubStore,
  getSubStoreStatus,
  getWebServerPort,
  startSubStoreServer
} from '@renderer/utils/ipc'
import { isBrowserMode } from '@renderer/utils/webIpc'
import { useTranslation } from 'react-i18next'

type SubStoreViewState = 'checking' | 'ready' | 'offline' | 'disabled'

const SubStorePage: React.FC = () => {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { appConfig, patchAppConfig } = useAppConfig()
  const [reloadKey, setReloadKey] = useState(0)
  const [viewState, setViewState] = useState<SubStoreViewState>('checking')
  const [statusInfo, setStatusInfo] = useState<ISubStoreStatus | null>(null)
  const [webPort, setWebPort] = useState<number>(80)
  const [errorDetail, setErrorDetail] = useState('')
  const [updating, setUpdating] = useState(false)

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), 6000)

    setViewState('checking')
    setErrorDetail('')

    const probe = async (): Promise<void> => {
      try {
        let info = await getSubStoreStatus()
        if (!info.enabled) {
          if (!cancelled) {
            setStatusInfo(info)
            setViewState('disabled')
          }
          return
        }

        if (!info.running && !info.useCustomBackend) {
          await startSubStoreServer()
          info = await getSubStoreStatus()
        }

        let resolvedWebPort = 80
        if (!isBrowserMode) {
          try {
            resolvedWebPort = await getWebServerPort()
          } catch {
            resolvedWebPort = 80
          }
        }

        const healthUrl = isBrowserMode
          ? '/api/substore/health'
          : `http://127.0.0.1${resolvedWebPort === 80 ? '' : `:${resolvedWebPort}`}/api/substore/health`

        const res = await fetch(healthUrl, {
          cache: 'no-store',
          signal: controller.signal
        })
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`)
        }
        const health = (await res.json()) as {
          ok?: boolean
          enabled?: boolean
          error?: string
        }

        if (cancelled) return
        setStatusInfo(info)
        setWebPort(resolvedWebPort)

        if (health.enabled === false) {
          setViewState('disabled')
        } else if (health.ok || info.useCustomBackend) {
          setViewState('ready')
        } else {
          setViewState('offline')
          setErrorDetail(health.error || 'Sub-Store backend did not respond')
        }
      } catch (err) {
        if (!cancelled) {
          setViewState('offline')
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
  }, [
    reloadKey,
    appConfig?.useSubStore,
    appConfig?.useCustomSubStore,
    appConfig?.customSubStoreUrl,
    appConfig?.subStoreToken
  ])

  const portSuffix = webPort === 80 ? '' : `:${webPort}`

  const iframeSrc = useMemo(() => {
    if (!statusInfo) return ''
    const frontendBase = isBrowserMode
      ? `${window.location.origin}/sub-store-frontend/`
      : `http://127.0.0.1${portSuffix}/sub-store-frontend/`
    const apiBase =
      statusInfo.useCustomBackend && statusInfo.customBackendUrl
        ? statusInfo.customBackendUrl.trim().replace(/\/+$/, '')
        : isBrowserMode
          ? `${window.location.origin}/sub-store-api/${statusInfo.token}`
          : `http://127.0.0.1${portSuffix}/sub-store-api/${statusInfo.token}`
    return `${frontendBase}?api=${encodeURIComponent(apiBase)}`
  }, [statusInfo, portSuffix])

  const lanApiPrefix = useMemo(() => {
    if (!statusInfo || statusInfo.useCustomBackend || !statusInfo.token) return ''
    if (isBrowserMode) {
      return `${window.location.origin}/sub-store-api/${statusInfo.token}`
    }
    const host = (statusInfo.activeLanIp || '127.0.0.1').split('/')[0].trim() || '127.0.0.1'
    return `http://${host}${portSuffix}/sub-store-api/${statusInfo.token}`
  }, [statusInfo, portSuffix])

  const handleCopyLanApi = useCallback(async () => {
    if (!lanApiPrefix) return
    try {
      await navigator.clipboard.writeText(lanApiPrefix)
      toast.success(t('common.copied'))
    } catch (err) {
      toast.error(String(err))
    }
  }, [lanApiPrefix, t])

  const handleUpdateSubStore = useCallback(async () => {
    setUpdating(true)
    try {
      await downloadSubStore()
      toast.success(t('substore.updateCompleted'))
      setReloadKey((n) => n + 1)
    } catch (err) {
      toast.error(`${t('substore.updateFailed')}: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setUpdating(false)
    }
  }, [t])

  const statusChipLabel = useMemo(() => {
    if (viewState === 'checking') return t('common.loading')
    if (viewState === 'disabled') return t('substore.status.disabled')
    if (viewState === 'offline') return t('substore.status.offline')
    if (statusInfo?.useCustomBackend) return t('substore.status.custom')
    const base = `127.0.0.1:${statusInfo?.backendPort ?? 38324}`
    return statusInfo?.allowLan ? `${base} · LAN` : base
  }, [viewState, statusInfo, t])

  return (
    <BasePage
      title={t('substore.title')}
      header={
        <div className="flex items-center gap-2 shrink-0 app-nodrag">
          <Chip
            size="sm"
            variant="flat"
            color={
              viewState === 'ready'
                ? 'success'
                : viewState === 'disabled'
                  ? 'secondary'
                  : viewState === 'checking'
                    ? 'default'
                    : 'warning'
            }
          >
            {statusChipLabel}
          </Chip>

          {viewState === 'ready' && lanApiPrefix && statusInfo?.allowLan && (
            <Button
              size="sm"
              variant="flat"
              isIconOnly
              title={t('substore.copyLanApi')}
              onPress={handleCopyLanApi}
            >
              <IoCopyOutline className="text-lg" />
            </Button>
          )}

          {!statusInfo?.useCustomBackend && viewState !== 'disabled' && (
            <Button
              size="sm"
              variant="flat"
              isIconOnly
              isLoading={updating}
              title={t('substore.checkUpdate')}
              onPress={handleUpdateSubStore}
            >
              <IoCloudDownloadOutline className="text-lg" />
            </Button>
          )}

          <Button
            size="sm"
            variant="flat"
            isIconOnly
            title={t('common.refresh')}
            onPress={() => setReloadKey((n) => n + 1)}
          >
            <IoRefreshOutline className="text-lg" />
          </Button>

          <Button
            size="sm"
            variant="flat"
            isIconOnly
            title={t('common.settings')}
            onPress={() => navigate('/settings')}
          >
            <IoSettingsOutline className="text-lg" />
          </Button>

          {isBrowserMode && viewState === 'ready' && iframeSrc && (
            <Button
              size="sm"
              variant="flat"
              isIconOnly
              title={t('substore.openInBrowser')}
              onPress={() => window.open(iframeSrc, '_blank', 'noopener,noreferrer')}
            >
              <IoOpenOutline className="text-lg" />
            </Button>
          )}
        </div>
      }
    >
      <div className="w-full h-[calc(100vh-52px)] bg-content1 flex items-center justify-center">
        {viewState === 'checking' && (
          <div className="flex flex-col items-center gap-3 text-default-500">
            <Spinner size="md" />
            <span className="text-sm">{t('common.loading')}</span>
          </div>
        )}

        {viewState === 'disabled' && (
          <Card className="max-w-lg mx-4">
            <CardBody className="flex flex-col items-center text-center gap-3 p-6">
              <IoPowerOutline className="text-4xl text-secondary" />
              <div className="text-base font-semibold">{t('substore.disabledCard.title')}</div>
              <div className="text-sm text-default-500 leading-relaxed">
                {t('substore.disabledCard.description')}
              </div>
              <div className="flex items-center gap-2 mt-1">
                <Button size="sm" variant="flat" onPress={() => navigate('/settings')}>
                  {t('common.settings')}
                </Button>
                <Button
                  size="sm"
                  color="primary"
                  onPress={async () => {
                    await patchAppConfig({ useSubStore: true })
                    await startSubStoreServer()
                    setReloadKey((n) => n + 1)
                  }}
                >
                  {t('substore.enable')}
                </Button>
              </div>
            </CardBody>
          </Card>
        )}

        {viewState === 'offline' && (
          <Card className="max-w-lg mx-4">
            <CardBody className="flex flex-col items-center text-center gap-3 p-6">
              <IoAlertCircleOutline className="text-4xl text-warning" />
              <div className="text-base font-semibold">{t('substore.offlineCard.title')}</div>
              <div className="text-sm text-default-500 leading-relaxed">
                {t('substore.offlineCard.description')}
                {errorDetail ? ` (${errorDetail})` : ''}
              </div>
              <div className="flex items-center gap-2 mt-1">
                <Button size="sm" variant="flat" onPress={() => navigate('/settings')}>
                  {t('common.settings')}
                </Button>
                <Button
                  size="sm"
                  color="primary"
                  startContent={<IoRefreshOutline className="text-base" />}
                  onPress={async () => {
                    await startSubStoreServer().catch(() => {})
                    setReloadKey((n) => n + 1)
                  }}
                >
                  {t('common.refresh')}
                </Button>
              </div>
            </CardBody>
          </Card>
        )}

        {viewState === 'ready' && iframeSrc && (
          <iframe
            key={reloadKey}
            src={iframeSrc}
            title="Sub-Store"
            className="w-full h-full border-0"
          />
        )}
      </div>
    </BasePage>
  )
}

export default SubStorePage
