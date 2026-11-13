import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  Button,
  Card,
  CardBody,
  Chip,
  Divider,
  Input,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Switch,
  Textarea
} from '@heroui/react'
import {
  IoCloudDownloadOutline,
  IoCloudUploadOutline,
  IoKeyOutline,
  IoLogOutOutline,
  IoRocketOutline,
  IoTerminalOutline,
  IoTrashBinOutline
} from 'react-icons/io5'
import BasePage from '@renderer/components/base/base-page'
import SettingCard from '@renderer/components/base/base-setting-card'
import SettingItem from '@renderer/components/base/base-setting-item'
import { toast } from '@renderer/components/base/toast'
import {
  applianceFactoryReset,
  applianceSetSsh,
  applianceSetWebPassword,
  gatewayApplyConfig,
  gatewayGetStatus,
  getKioskInternalToken,
  getWebServerPort
} from '@renderer/utils/ipc'
import { isBrowserMode } from '@renderer/utils/webIpc'
import type { ISystemStatus } from '../../../shared/gateway'

async function buildApplianceHttpEndpoint(urlPath: string): Promise<{
  url: string
  headers: Record<string, string>
}> {
  if (isBrowserMode) {
    return { url: urlPath, headers: {} }
  }
  const [port, token] = await Promise.all([getWebServerPort(), getKioskInternalToken()])
  return {
    url: `http://127.0.0.1:${port}${urlPath}`,
    headers: token ? { 'X-PPGW-Kiosk-Token': token } : {}
  }
}

const AppliancePage: React.FC = () => {
  const [status, setStatus] = useState<ISystemStatus | null>(null)
  const [adminCidr, setAdminCidr] = useState('')
  const [currentPwd, setCurrentPwd] = useState('')
  const [newPwd, setNewPwd] = useState('')
  const [sshEnabled, setSshEnabled] = useState(false)
  const [sshRootPwd, setSshRootPwd] = useState('')
  const [sshAuthKeys, setSshAuthKeys] = useState('')
  const [savingAuth, setSavingAuth] = useState(false)
  const [savingSsh, setSavingSsh] = useState(false)
  const [uploadingBackup, setUploadingBackup] = useState(false)
  const [uploadingUpd, setUploadingUpd] = useState(false)
  const [factoryModalOpen, setFactoryModalOpen] = useState(false)

  // Embedded Web Terminal state
  const [termOpen, setTermOpen] = useState(false)
  const [termConnected, setTermConnected] = useState(false)
  const [termOutput, setTermOutput] = useState('')
  const [termCmd, setTermCmd] = useState('')
  const termWsRef = useRef<WebSocket | null>(null)
  const termPreRef = useRef<HTMLPreElement | null>(null)

  const backupInputRef = useRef<HTMLInputElement | null>(null)
  const updInputRef = useRef<HTMLInputElement | null>(null)

  const refreshStatus = useCallback(async () => {
    try {
      const st = await gatewayGetStatus()
      setStatus(st)
      setAdminCidr(st.gateway.admin_cidr || '')
      setSshEnabled(st.services.ssh_enabled)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    void refreshStatus()
  }, [refreshStatus])

  useEffect(() => {
    if (termPreRef.current) {
      termPreRef.current.scrollTop = termPreRef.current.scrollHeight
    }
  }, [termOutput])

  useEffect(() => {
    if (!termOpen) {
      termWsRef.current?.close()
      termWsRef.current = null
      setTermConnected(false)
      return
    }

    let cancelled = false
    void (async () => {
      let wsUrl: string
      if (isBrowserMode) {
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
        wsUrl = `${proto}//${window.location.host}/ws/pty`
      } else {
        const [port, token] = await Promise.all([getWebServerPort(), getKioskInternalToken()])
        wsUrl = `ws://127.0.0.1:${port}/ws/pty?kioskToken=${encodeURIComponent(token)}`
      }
      if (cancelled) return

      const socket = new WebSocket(wsUrl)
      termWsRef.current = socket
      socket.onopen = () => {
        setTermConnected(true)
        setTermOutput((prev) => prev + '[Connected to local gateway shell]\n')
      }
      socket.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(String(ev.data)) as { type?: string; data?: string }
          if (parsed.type === 'output' && typeof parsed.data === 'string') {
            setTermOutput((prev) => (prev + parsed.data!).slice(-64000))
          }
        } catch {
          // ignore
        }
      }
      socket.onclose = () => {
        setTermConnected(false)
      }
    })()

    return () => {
      cancelled = true
      termWsRef.current?.close()
      termWsRef.current = null
    }
  }, [termOpen])

  const sendTermInput = (input: string): void => {
    if (termWsRef.current && termWsRef.current.readyState === WebSocket.OPEN) {
      termWsRef.current.send(JSON.stringify({ type: 'input', data: input }))
    }
  }

  const handleSaveAdminAcl = async (): Promise<void> => {
    setSavingAuth(true)
    try {
      await gatewayApplyConfig({ admin_cidr: adminCidr.trim() })
      toast.success('Web 管理源 IP 白名单已保存生效')
      await refreshStatus()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingAuth(false)
    }
  }

  const handleChangeWebPassword = async (): Promise<void> => {
    if (newPwd.length < 4) {
      toast.error('新密码长度至少 4 位')
      return
    }
    setSavingAuth(true)
    try {
      await applianceSetWebPassword(currentPwd, newPwd)
      setCurrentPwd('')
      setNewPwd('')
      toast.success('Web 管理密码已更新，所有旧浏览器会话已吊销')
      if (isBrowserMode) {
        window.dispatchEvent(new CustomEvent('ppgw-web-unauthenticated'))
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingAuth(false)
    }
  }

  const handleLogoutWeb = async (): Promise<void> => {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {})
    window.dispatchEvent(new CustomEvent('ppgw-web-unauthenticated'))
  }

  const handleApplySsh = async (): Promise<void> => {
    setSavingSsh(true)
    try {
      const res = await applianceSetSsh({
        enabled: sshEnabled,
        root_password: sshRootPwd.trim() ? sshRootPwd.trim() : undefined,
        authorized_keys: sshAuthKeys.trim() ? sshAuthKeys.trim() : undefined
      })
      setSshRootPwd('')
      toast.success(res.message || 'SSH 服务配置已更新')
      await refreshStatus()
    } catch (err) {
      toast.detailedError(err instanceof Error ? err.message : String(err), 'SSH 配置失败')
    } finally {
      setSavingSsh(false)
    }
  }

  const handleExportBackup = async (): Promise<void> => {
    try {
      const { url, headers } = await buildApplianceHttpEndpoint('/api/appliance/backup.tar.gz')
      const res = await fetch(url, { headers, credentials: 'same-origin' })
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`)
      }
      const blob = await res.blob()
      const dlUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = dlUrl
      a.download = `ppgw-clash-backup-${new Date().toISOString().slice(0, 10)}.tar.gz`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(dlUrl)
      toast.success('全量备份压缩包已生成并开始下载')
    } catch (err) {
      toast.error(`导出备份失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const handleImportBackupFile = async (file: File): Promise<void> => {
    setUploadingBackup(true)
    try {
      const { url, headers } = await buildApplianceHttpEndpoint('/api/appliance/backup')
      const buf = await file.arrayBuffer()
      const res = await fetch(url, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/gzip' },
        credentials: 'same-origin',
        body: buf
      })
      const data = (await res.json()) as { ok?: boolean; message?: string; error?: string }
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`)
      }
      toast.success(data.message || '全量备份已恢复并重新应用')
      await refreshStatus()
    } catch (err) {
      toast.detailedError(err instanceof Error ? err.message : String(err), '恢复全量备份失败')
    } finally {
      setUploadingBackup(false)
      if (backupInputRef.current) backupInputRef.current.value = ''
    }
  }

  const handleUploadUpdFirmware = async (file: File): Promise<void> => {
    setUploadingUpd(true)
    try {
      const { url, headers } = await buildApplianceHttpEndpoint('/api/appliance/upgrade')
      const buf = await file.arrayBuffer()
      const res = await fetch(url, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/octet-stream' },
        credentials: 'same-origin',
        body: buf
      })
      const data = (await res.json()) as { ok?: boolean; message?: string; error?: string }
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`)
      }
      toast.success(data.message || '.upd 固件校验通过并已暂存，重启网关后无损切换新底层系统')
    } catch (err) {
      toast.detailedError(err instanceof Error ? err.message : String(err), '.upd 固件升级包校验失败')
    } finally {
      setUploadingUpd(false)
      if (updInputRef.current) updInputRef.current.value = ''
    }
  }

  const handleFactoryReset = async (): Promise<void> => {
    setFactoryModalOpen(false)
    try {
      const res = await applianceFactoryReset()
      toast.warning(res.message || '已写入恢复出厂标记，下次启动将清空 OverlayFS 数据层')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <BasePage
      title="固件维护、安全与系统终端"
      header={
        <div className="flex items-center gap-2 app-nodrag">
          <Chip size="sm" variant="flat" color="primary">
            固件版本 {status?.version || '0.1.0'} · Kernel {status?.kernel || 'Debian 12'}
          </Chip>
          {isBrowserMode && (
            <Button
              size="sm"
              color="danger"
              variant="flat"
              onPress={handleLogoutWeb}
              startContent={<IoLogOutOutline className="text-base" />}
            >
              退出登录
            </Button>
          )}
        </div>
      }
    >
      {/* 1. Web UI Auth & ACL */}
      <SettingCard title="一、:80 Web 控制台密码与管理网段白名单">
        <SettingItem title="管理界面允许访问的源 IP 网段 (admin_cidr，留空允许局域网全网段)" divider>
          <div className="flex items-center gap-2">
            <Input
              size="sm"
              className="w-64"
              placeholder="例如 192.168.1.0/24"
              value={adminCidr}
              onValueChange={setAdminCidr}
            />
            <Button size="sm" color="primary" isLoading={savingAuth} onPress={handleSaveAdminAcl}>
              保存 ACL
            </Button>
          </div>
        </SettingItem>

        <div className="flex flex-col sm:flex-row sm:items-end gap-2 pt-1">
          <Input
            size="sm"
            type="password"
            label="当前 Web 密码 (未初始化时留空)"
            className="sm:w-56"
            value={currentPwd}
            onValueChange={setCurrentPwd}
          />
          <Input
            size="sm"
            type="password"
            label="新 Web 管理密码 (至少 4 位)"
            className="sm:w-56"
            value={newPwd}
            onValueChange={setNewPwd}
          />
          <Button
            size="sm"
            color="primary"
            variant="flat"
            isLoading={savingAuth}
            onPress={handleChangeWebPassword}
            startContent={<IoKeyOutline />}
          >
            更新 Web 密码
          </Button>
        </div>
      </SettingCard>

      {/* 2. SSH Service & Keys */}
      <SettingCard title="二、SSH 远程调试服务 (默认关闭提升安全性)">
        <SettingItem
          title={
            <span className="flex items-center gap-2">
              启用 OpenSSH Server (:22)
              <Chip
                size="sm"
                color={status?.services.ssh_running ? 'success' : 'default'}
                variant="flat"
              >
                {status?.services.ssh_running ? '运行中' : '已停止'}
              </Chip>
            </span>
          }
          divider
        >
          <Switch size="sm" isSelected={sshEnabled} onValueChange={setSshEnabled} />
        </SettingItem>

        <SettingItem title="重设系统 root 登录密码 (留空保持不变)" divider>
          <Input
            size="sm"
            type="password"
            className="w-64"
            placeholder="留空不修改密码"
            value={sshRootPwd}
            onValueChange={setSshRootPwd}
          />
        </SettingItem>

        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium">
            SSH 公钥 (<code>/root/.ssh/authorized_keys</code>，留空不覆盖)
          </span>
          <Textarea
            minRows={2}
            maxRows={4}
            placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI..."
            value={sshAuthKeys}
            onValueChange={setSshAuthKeys}
          />
          <div className="flex justify-end">
            <Button size="sm" color="primary" isLoading={savingSsh} onPress={handleApplySsh}>
              保存并应用 SSH 设置
            </Button>
          </div>
        </div>
      </SettingCard>

      {/* 3. Embedded Interactive Web Terminal */}
      <Card className="m-2">
        <CardBody className="gap-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <IoTerminalOutline className="text-primary text-xl" />
              <span className="text-sm font-bold">三、内置网关交互式终端 (Web PTY Shell)</span>
              {termOpen && (
                <Chip size="sm" color={termConnected ? 'success' : 'warning'} variant="flat">
                  {termConnected ? '已连接 PTY' : '连接中...'}
                </Chip>
              )}
            </div>
            <Button
              size="sm"
              color={termOpen ? 'danger' : 'primary'}
              variant="flat"
              onPress={() => setTermOpen((v) => !v)}
            >
              {termOpen ? '关闭终端会话' : '打开本地终端'}
            </Button>
          </div>

          {termOpen && (
            <>
              <div className="flex flex-wrap gap-1.5">
                {[
                  { label: '查看网卡与 IP', cmd: 'ip -br addr\n' },
                  { label: '查看 nftables 规则表', cmd: 'nft list table ip ppgw\n' },
                  { label: '查看策略路由', cmd: 'ip rule show; ip route show table 100\n' },
                  { label: '监听端口状态', cmd: 'ss -tunlp\n' }
                ].map((item) => (
                  <Button
                    key={item.label}
                    size="sm"
                    variant="bordered"
                    className="text-xs h-7"
                    onPress={() => sendTermInput(item.cmd)}
                  >
                    {item.label}
                  </Button>
                ))}
                <Button
                  size="sm"
                  variant="light"
                  className="text-xs h-7"
                  onPress={() => setTermOutput('')}
                >
                  清屏
                </Button>
              </div>

              <pre
                ref={termPreRef}
                className="bg-zinc-950 text-emerald-400 font-mono text-xs p-3 rounded-xl h-64 overflow-y-auto whitespace-pre-wrap select-text border border-zinc-800"
              >
                {termOutput || 'Waiting for shell output...'}
              </pre>

              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  sendTermInput(`${termCmd}\n`)
                  setTermCmd('')
                }}
                className="flex gap-2"
              >
                <Input
                  size="sm"
                  placeholder="输入 Linux 命令回车执行 (如 ping -c 3 223.5.5.5)"
                  className="font-mono"
                  value={termCmd}
                  onValueChange={setTermCmd}
                />
                <Button size="sm" type="submit" color="primary">
                  发送
                </Button>
                <Button
                  size="sm"
                  variant="flat"
                  color="warning"
                  onPress={() => sendTermInput('\x03')}
                >
                  Ctrl+C
                </Button>
              </form>
            </>
          )}
        </CardBody>
      </Card>

      {/* 4. Full Backup & .upd Lossless Firmware Upgrade */}
      <Card className="m-2">
        <CardBody className="gap-3">
          <h3 className="text-sm font-bold">四、一键全量备份恢复 & .upd 固件无损升级</h3>
          <p className="text-xs text-foreground-500">
            全量备份包含 Mihomo 订阅节点、覆写规则、网关 <code>ppgw.ini</code>、物理网口与静态 IP
            配置。<code>.upd</code> 固件升级采用 SquashFS 原子只读替换技术，升级底层内核/Sniffbox/Clash
            Party 时 100% 保留您的全部数据。
          </p>

          <input
            ref={backupInputRef}
            type="file"
            accept=".gz,.tgz,application/gzip"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) void handleImportBackupFile(file)
            }}
          />
          <input
            ref={updInputRef}
            type="file"
            accept=".upd,application/octet-stream"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) void handleUploadUpdFirmware(file)
            }}
          />

          <div className="flex flex-wrap items-center gap-2.5">
            <Button
              size="sm"
              color="primary"
              variant="flat"
              onPress={handleExportBackup}
              startContent={<IoCloudDownloadOutline className="text-base" />}
            >
              导出全量备份 (.tar.gz)
            </Button>

            <Button
              size="sm"
              variant="bordered"
              isLoading={uploadingBackup}
              onPress={() => backupInputRef.current?.click()}
              startContent={<IoCloudUploadOutline className="text-base" />}
            >
              上传并恢复全量备份
            </Button>

            <Button
              size="sm"
              color="secondary"
              isLoading={uploadingUpd}
              onPress={() => updInputRef.current?.click()}
              startContent={<IoRocketOutline className="text-base" />}
            >
              上传 .upd 固件无损升级包
            </Button>

            <Divider orientation="vertical" className="h-6 mx-1 hidden sm:block" />

            <Button
              size="sm"
              color="danger"
              variant="flat"
              onPress={() => setFactoryModalOpen(true)}
              startContent={<IoTrashBinOutline className="text-base" />}
            >
              恢复出厂设置
            </Button>
          </div>
        </CardBody>
      </Card>

      <Modal isOpen={factoryModalOpen} onOpenChange={setFactoryModalOpen}>
        <ModalContent>
          {(onClose) => (
            <>
              <ModalHeader className="text-danger">确认恢复出厂设置？</ModalHeader>
              <ModalBody>
                <p className="text-sm text-foreground-600">
                  恢复出厂设置将在下次启动时自动清空 OverlayFS 数据读写层（包括所有导入的机场订阅、Web
                  密码、固定 IP 与自定义规则），网关将回到初始首次开机 DHCP 状态。建议操作前先导出全量备份。
                </p>
              </ModalBody>
              <ModalFooter>
                <Button variant="light" onPress={onClose}>
                  取消
                </Button>
                <Button color="danger" onPress={handleFactoryReset}>
                  确认标记恢复出厂
                </Button>
              </ModalFooter>
            </>
          )}
        </ModalContent>
      </Modal>
    </BasePage>
  )
}

export default AppliancePage
