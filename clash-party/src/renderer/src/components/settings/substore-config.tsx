import React, { useEffect, useMemo, useState } from 'react'
import { Button, Input, Switch, Tooltip } from '@heroui/react'
import { IoCopyOutline, IoInformationCircleOutline, IoRefreshOutline } from 'react-icons/io5'
import { isValidCron } from 'cron-validator'
import { useTranslation } from 'react-i18next'
import SettingCard from '@renderer/components/base/base-setting-card'
import SettingItem from '@renderer/components/base/base-setting-item'
import BaseConfirmModal from '@renderer/components/base/base-confirm-modal'
import { toast } from '@renderer/components/base/toast'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import {
  getSubStoreStatus,
  getWebServerPort,
  resetSubStoreToken,
  restartSubStoreServer
} from '@renderer/utils/ipc'
import { isBrowserMode } from '@renderer/utils/webIpc'

function validateSubStoreCron(expr: string): boolean {
  const trimmed = expr.trim()
  if (!trimmed) return true
  const baseOpts = { alias: true, allowBlankDay: true, allowSevenAsSunday: true }
  return (
    isValidCron(trimmed, { ...baseOpts, seconds: false }) ||
    isValidCron(trimmed, { ...baseOpts, seconds: true })
  )
}

const SubStoreConfig: React.FC = () => {
  const { t } = useTranslation()
  const { appConfig, patchAppConfig, mutateAppConfig } = useAppConfig()
  const {
    useSubStore = true,
    subStoreAllowLan = true,
    subStoreToken = '',
    useCustomSubStore = false,
    customSubStoreUrl = '',
    useProxyInSubStore = false,
    subStoreBackendSyncCron = '',
    subStoreBackendDownloadCron = '',
    subStoreBackendUploadCron = ''
  } = appConfig || {}

  const [customUrlInput, setCustomUrlInput] = useState(customSubStoreUrl)
  const [syncCronInput, setSyncCronInput] = useState(subStoreBackendSyncCron)
  const [downloadCronInput, setDownloadCronInput] = useState(subStoreBackendDownloadCron)
  const [uploadCronInput, setUploadCronInput] = useState(subStoreBackendUploadCron)
  const [activeLanIp, setActiveLanIp] = useState('')
  const [webPort, setWebPort] = useState(80)
  const [confirmResetOpen, setConfirmResetOpen] = useState(false)
  const [resettingToken, setResettingToken] = useState(false)

  useEffect(() => {
    setCustomUrlInput(customSubStoreUrl)
  }, [customSubStoreUrl])

  useEffect(() => {
    setSyncCronInput(subStoreBackendSyncCron)
  }, [subStoreBackendSyncCron])

  useEffect(() => {
    setDownloadCronInput(subStoreBackendDownloadCron)
  }, [subStoreBackendDownloadCron])

  useEffect(() => {
    setUploadCronInput(subStoreBackendUploadCron)
  }, [subStoreBackendUploadCron])

  useEffect(() => {
    if (!useSubStore || useCustomSubStore) return
    let active = true
    Promise.all([
      getSubStoreStatus().catch(() => null),
      isBrowserMode ? Promise.resolve(80) : getWebServerPort().catch(() => 80)
    ]).then(([st, port]) => {
      if (!active) return
      if (st?.activeLanIp) {
        setActiveLanIp(st.activeLanIp.split('/')[0].trim())
      }
      setWebPort(port)
    })
    return () => {
      active = false
    }
  }, [useSubStore, useCustomSubStore, subStoreToken])

  const lanApiPrefix = useMemo(() => {
    if (!subStoreToken) return ''
    if (isBrowserMode) {
      return `${window.location.origin}/sub-store-api/${subStoreToken}`
    }
    const host = activeLanIp || '127.0.0.1'
    const portSuffix = webPort === 80 ? '' : `:${webPort}`
    return `http://${host}${portSuffix}/sub-store-api/${subStoreToken}`
  }, [subStoreToken, activeLanIp, webPort])

  const saveCronField = async (
    key: 'subStoreBackendSyncCron' | 'subStoreBackendDownloadCron' | 'subStoreBackendUploadCron',
    rawVal: string
  ): Promise<void> => {
    const trimmed = rawVal.trim()
    if (!validateSubStoreCron(trimmed)) {
      toast.warning(t('common.error.invalidCron'))
      return
    }
    try {
      await patchAppConfig({ [key]: trimmed })
      await restartSubStoreServer()
      toast.success(t('substore.cronSaved'))
    } catch (err) {
      toast.error(String(err))
    }
  }

  return (
    <>
      {confirmResetOpen && (
        <BaseConfirmModal
          isOpen={confirmResetOpen}
          title={t('substore.lanToken.resetConfirmTitle')}
          content={t('substore.lanToken.resetConfirmContent')}
          onCancel={() => setConfirmResetOpen(false)}
          onConfirm={async () => {
            setResettingToken(true)
            try {
              await resetSubStoreToken()
              mutateAppConfig()
              toast.success(t('substore.lanToken.resetSuccess'))
            } catch (err) {
              toast.error(String(err))
            } finally {
              setResettingToken(false)
              setConfirmResetOpen(false)
            }
          }}
        />
      )}

      <SettingCard title={t('substore.title')}>
        <SettingItem title={t('substore.enable')} divider={useSubStore}>
          <Switch
            size="sm"
            isSelected={useSubStore}
            onValueChange={async (v) => {
              try {
                await patchAppConfig({ useSubStore: v })
              } catch (err) {
                toast.error(String(err))
              }
            }}
          />
        </SettingItem>

        {useSubStore && (
          <>
            <SettingItem title={t('substore.useCustomBackend')} divider>
              <Switch
                size="sm"
                isSelected={useCustomSubStore}
                onValueChange={async (v) => {
                  try {
                    await patchAppConfig({ useCustomSubStore: v })
                  } catch (err) {
                    toast.error(String(err))
                  }
                }}
              />
            </SettingItem>

            {useCustomSubStore ? (
              <SettingItem title={t('substore.customBackendUrl.title')} divider>
                <div className="flex w-[60%] gap-2">
                  {customUrlInput.trim() !== customSubStoreUrl && (
                    <Button
                      size="sm"
                      color="primary"
                      onPress={async () => {
                        const trimmed = customUrlInput.trim()
                        if (trimmed && !/^https?:\/\//i.test(trimmed)) {
                          toast.warning(t('substore.customBackendUrl.placeholder'))
                          return
                        }
                        try {
                          await patchAppConfig({ customSubStoreUrl: trimmed })
                          await restartSubStoreServer()
                        } catch (err) {
                          toast.error(String(err))
                        }
                      }}
                    >
                      {t('common.confirm')}
                    </Button>
                  )}
                  <Input
                    size="sm"
                    value={customUrlInput}
                    placeholder={t('substore.customBackendUrl.placeholder')}
                    onValueChange={setCustomUrlInput}
                  />
                </div>
              </SettingItem>
            ) : (
              <>
                <SettingItem
                  title={t('substore.allowLan')}
                  actions={
                    <Tooltip content={t('substore.allowLanTooltip')}>
                      <Button isIconOnly size="sm" variant="light">
                        <IoInformationCircleOutline className="text-lg text-default-500" />
                      </Button>
                    </Tooltip>
                  }
                  divider
                >
                  <Switch
                    size="sm"
                    isSelected={subStoreAllowLan}
                    onValueChange={async (v) => {
                      try {
                        await patchAppConfig({ subStoreAllowLan: v })
                      } catch (err) {
                        toast.error(String(err))
                      }
                    }}
                  />
                </SettingItem>

                <SettingItem title={t('substore.lanToken.title')} divider>
                  <div className="flex items-center gap-2 w-[65%] justify-end">
                    <Input
                      size="sm"
                      type="password"
                      isReadOnly
                      value={subStoreToken}
                      className="max-w-[260px]"
                    />
                    <Button
                      size="sm"
                      variant="flat"
                      isIconOnly
                      isDisabled={!lanApiPrefix}
                      title={t('substore.copyLanApi')}
                      onPress={async () => {
                        if (!lanApiPrefix) return
                        try {
                          await navigator.clipboard.writeText(lanApiPrefix)
                          toast.success(t('common.copied'))
                        } catch (err) {
                          toast.error(String(err))
                        }
                      }}
                    >
                      <IoCopyOutline className="text-base" />
                    </Button>
                    <Button
                      size="sm"
                      variant="flat"
                      color="warning"
                      isIconOnly
                      isLoading={resettingToken}
                      title={t('substore.lanToken.reset')}
                      onPress={() => setConfirmResetOpen(true)}
                    >
                      <IoRefreshOutline className="text-base" />
                    </Button>
                  </div>
                </SettingItem>

                <SettingItem
                  title={t('substore.useProxy')}
                  actions={
                    <Tooltip content={t('substore.useProxyTooltip')}>
                      <Button isIconOnly size="sm" variant="light">
                        <IoInformationCircleOutline className="text-lg text-default-500" />
                      </Button>
                    </Tooltip>
                  }
                  divider
                >
                  <Switch
                    size="sm"
                    isSelected={useProxyInSubStore}
                    onValueChange={async (v) => {
                      try {
                        await patchAppConfig({ useProxyInSubStore: v })
                      } catch (err) {
                        toast.error(String(err))
                      }
                    }}
                  />
                </SettingItem>
              </>
            )}

            <SettingItem title={t('substore.sync.title')} divider>
              <div className="flex w-[60%] gap-2">
                {syncCronInput !== subStoreBackendSyncCron && (
                  <Button
                    size="sm"
                    color="primary"
                    onPress={() => saveCronField('subStoreBackendSyncCron', syncCronInput)}
                  >
                    {t('common.confirm')}
                  </Button>
                )}
                <Input
                  size="sm"
                  value={syncCronInput}
                  placeholder={t('substore.sync.placeholder')}
                  onValueChange={setSyncCronInput}
                />
              </div>
            </SettingItem>

            <SettingItem title={t('substore.restore.title')} divider>
              <div className="flex w-[60%] gap-2">
                {downloadCronInput !== subStoreBackendDownloadCron && (
                  <Button
                    size="sm"
                    color="primary"
                    onPress={() => saveCronField('subStoreBackendDownloadCron', downloadCronInput)}
                  >
                    {t('common.confirm')}
                  </Button>
                )}
                <Input
                  size="sm"
                  value={downloadCronInput}
                  placeholder={t('substore.restore.placeholder')}
                  onValueChange={setDownloadCronInput}
                />
              </div>
            </SettingItem>

            <SettingItem title={t('substore.backup.title')}>
              <div className="flex w-[60%] gap-2">
                {uploadCronInput !== subStoreBackendUploadCron && (
                  <Button
                    size="sm"
                    color="primary"
                    onPress={() => saveCronField('subStoreBackendUploadCron', uploadCronInput)}
                  >
                    {t('common.confirm')}
                  </Button>
                )}
                <Input
                  size="sm"
                  value={uploadCronInput}
                  placeholder={t('substore.backup.placeholder')}
                  onValueChange={setUploadCronInput}
                />
              </div>
            </SettingItem>
          </>
        )}
      </SettingCard>
    </>
  )
}

export default SubStoreConfig
