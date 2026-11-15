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
  IoPowerOutline,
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
  applianceReboot,
  applianceSetSsh,
  applianceSetWebPassword,
  gatewayApplyConfig,
  gatewayGetStatus,
  getKioskInternalToken,
  getWebServerPort,
  ptyClose,
  ptyStart,
  ptyWrite
} from '@renderer/utils/ipc'
import {
  getWebPortRuntime,
  isBrowserMode,
  isDockerRuntime,
  isWebAuthDisabledRuntime
} from '@renderer/utils/webIpc'
import type { ISystemStatus } from '../../../shared/gateway'

type TermStatus = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'error'
type RebootModalReason = 'manual' | 'factory_reset' | 'firmware_upgrade'

/* eslint-disable no-control-regex */
const ANSI_OSC_RE = new RegExp('\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)', 'g')
const ANSI_CSI_RE = new RegExp('\\u001b\\[[0-?]*[ -/]*[@-~]', 'g')
const ANSI_ESC_RE = new RegExp('\\u001b[@-Z\\\\-_]', 'g')
/* eslint-enable no-control-regex */

function sanitizePtyChunk(raw: string): string {
  return raw
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '')
}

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
  const [resettingFactory, setResettingFactory] = useState(false)
  const [rebootModalOpen, setRebootModalOpen] = useState(false)
  const [rebootReason, setRebootReason] = useState<RebootModalReason>('manual')
  const [rebooting, setRebooting] = useState(false)

  // Embedded Web Terminal state
  const [termOpen, setTermOpen] = useState(false)
  const [termStatus, setTermStatus] = useState<TermStatus>('idle')
  const [termReconnectSeq, setTermReconnectSeq] = useState(0)
  const [termOutput, setTermOutput] = useState('')
  const [termCmd, setTermCmd] = useState('')
  const termSendRef = useRef<((data: string) => void) | null>(null)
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
    const timer = window.setInterval(() => {
      void gatewayGetStatus()
        .then((st) => setStatus(st))
        .catch(() => {})
    }, 5000)
    return () => window.clearInterval(timer)
  }, [refreshStatus])

  useEffect(() => {
    if (termPreRef.current) {
      termPreRef.current.scrollTop = termPreRef.current.scrollHeight
    }
  }, [termOutput])

  useEffect(() => {
    if (!termOpen) {
      termSendRef.current = null
      setTermStatus('idle')
      return
    }

    let cancelled = false
    let cleanupSession: (() => void) | null = null
    setTermStatus('connecting')

    const appendOutput = (chunk: string): void => {
      const clean = sanitizePtyChunk(chunk)
      if (!clean) return
      setTermOutput((prev) => (prev + clean).slice(-64000))
    }

    const startOverIpc = async (): Promise<void> => {
      const sessionId = `pty-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const offOut = window.electron.ipcRenderer.on('ptyOutput', (_ev, payload) => {
        const msg = payload as { sessionId?: string; data?: string } | undefined
        if (!cancelled && msg?.sessionId === sessionId && typeof msg.data === 'string') {
          appendOutput(msg.data)
        }
      })
      const offExit = window.electron.ipcRenderer.on('ptyExit', (_ev, payload) => {
        const msg = payload as { sessionId?: string; code?: number } | undefined
        if (!cancelled && msg?.sessionId === sessionId) {
          termSendRef.current = null
          setTermStatus('disconnected')
          appendOutput(`\n[终端会话已退出 (code ${msg.code ?? 0})]\n`)
        }
      })

      cleanupSession = () => {
        offOut()
        offExit()
        termSendRef.current = null
        void ptyClose(sessionId).catch(() => {})
      }

      try {
        await ptyStart(sessionId)
        if (cancelled) {
          cleanupSession()
          return
        }
        termSendRef.current = (input: string) => {
          void ptyWrite(sessionId, input).catch(() => {})
        }
        setTermStatus('connected')
        appendOutput('[已连接本地网关终端]\n')
      } catch (err) {
        offOut()
        offExit()
        cleanupSession = null
        if (!cancelled) {
          setTermStatus('error')
          appendOutput(`\n[终端连接失败: ${err instanceof Error ? err.message : String(err)}]\n`)
        }
      }
    }

    if (!isBrowserMode) {
      void startOverIpc()
    } else {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      const wsUrl = `${proto}//${window.location.host}/ws/pty`
      let opened = false
      let fallbackTriggered = false
      let socket: WebSocket | null = null

      const triggerIpcFallback = (): void => {
        if (cancelled || fallbackTriggered) return
        fallbackTriggered = true
        try {
          socket?.close()
        } catch {
          // ignore
        }
        socket = null
        void startOverIpc()
      }

      try {
        socket = new WebSocket(wsUrl)
        const connectTimer = window.setTimeout(() => {
          if (!opened) {
            triggerIpcFallback()
          }
        }, 4000)

        cleanupSession = () => {
          window.clearTimeout(connectTimer)
          termSendRef.current = null
          try {
            socket?.close()
          } catch {
            // ignore
          }
          socket = null
        }

        socket.onopen = () => {
          window.clearTimeout(connectTimer)
          if (cancelled) return
          opened = true
          termSendRef.current = (input: string) => {
            if (socket && socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: 'input', data: input }))
            }
          }
          setTermStatus('connected')
          appendOutput('[已连接本地网关终端]\n')
        }

        socket.onmessage = (ev) => {
          try {
            const parsed = JSON.parse(String(ev.data)) as {
              type?: string
              data?: string
              code?: number
            }
            if (parsed.type === 'output' && typeof parsed.data === 'string') {
              appendOutput(parsed.data)
            } else if (parsed.type === 'exit') {
              termSendRef.current = null
              setTermStatus('disconnected')
              appendOutput(`\n[终端会话已退出 (code ${parsed.code ?? 0})]\n`)
            }
          } catch {
            // ignore malformed frame
          }
        }

        socket.onerror = () => {
          window.clearTimeout(connectTimer)
          if (!opened) {
            triggerIpcFallback()
          }
        }

        socket.onclose = () => {
          window.clearTimeout(connectTimer)
          if (cancelled || fallbackTriggered) return
          if (!opened) {
            triggerIpcFallback()
            return
          }
          termSendRef.current = null
          setTermStatus('disconnected')
          appendOutput('\n[终端连接已断开]\n')
        }
      } catch {
        triggerIpcFallback()
      }
    }

    return () => {
      cancelled = true
      cleanupSession?.()
    }
  }, [termOpen, termReconnectSeq])

  const sendTermInput = (input: string): void => {
    termSendRef.current?.(input)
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

  const dockerMode = Boolean(status?.docker_mode || isDockerRuntime())
  const authDisabled = isWebAuthDisabledRuntime()
  const webPort = getWebPortRuntime()

  const openRebootModal = (reason: RebootModalReason): void => {
    setRebootReason(reason)
    setRebootModalOpen(true)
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
      if (!dockerMode) {
        openRebootModal('firmware_upgrade')
      }
    } catch (err) {
      toast.detailedError(
        err instanceof Error ? err.message : String(err),
        '.upd 固件升级包校验失败'
      )
    } finally {
      setUploadingUpd(false)
      if (updInputRef.current) updInputRef.current.value = ''
    }
  }

  const handleFactoryReset = async (): Promise<void> => {
    setResettingFactory(true)
    try {
      const res = await applianceFactoryReset()
      setFactoryModalOpen(false)
      toast.warning(res.message || '已写入恢复出厂标记，下次启动将清空 OverlayFS 数据层')
      if (!dockerMode) {
        window.setTimeout(() => {
          openRebootModal('factory_reset')
        }, 150)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setResettingFactory(false)
    }
  }

  const handleRebootSystem = async (): Promise<void> => {
    setRebooting(true)
    try {
      const res = await applianceReboot()
      setRebootModalOpen(false)
      toast.warning(res.message || '系统正在重启，请等待约 15~30 秒后重新连接')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRebooting(false)
    }
  }
  const termQuickCmds = dockerMode
    ? [
        { label: '监听端口状态', cmd: 'ss -tunlp 2>/dev/null || netstat -tunlp\n' },
        {
          label: '测试 SOCKS5 (:7890)',
          cmd: 'curl -sv --socks5-hostname 127.0.0.1:7890 http://cp.cloudflare.com/generate_204\n'
        },
        { label: '容器网络与 DNS', cmd: 'ip -br addr; cat /etc/resolv.conf\n' },
        { label: '查看 /data 磁盘用量', cmd: 'ls -lh /data; df -h /data\n' }
      ]
    : [
        { label: '查看网卡与 IP', cmd: 'ip -br addr\n' },
        { label: '查看 nftables 规则表', cmd: 'nft list table ip ppgw\n' },
        { label: '查看策略路由', cmd: 'ip rule show; ip route show table 100\n' },
        { label: '监听端口状态', cmd: 'ss -tunlp\n' }
      ]

  return (
    <BasePage
      title={dockerMode ? '安全控制、容器终端与数据备份' : '固件维护、安全与系统终端'}
      header={
        <div className="flex items-center gap-2 app-nodrag">
          <Chip size="sm" variant="flat" color="primary">
            {dockerMode
              ? `Docker 代理版 ${status?.version || '0.1.0'} · ${status?.kernel || 'Linux'}`
              : `固件版本 ${status?.version || '0.1.0'} · Kernel ${status?.kernel || 'Debian 12'}`}
          </Chip>
          {!dockerMode && (
            <Button
              size="sm"
              color="warning"
              variant="flat"
              onPress={() => openRebootModal('manual')}
              startContent={<IoPowerOutline className="text-base" />}
            >
              重启系统
            </Button>
          )}
          {isBrowserMode && !authDisabled && (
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
      <SettingCard title={`一、:${webPort} Web 控制台密码与管理网段白名单`}>
        {authDisabled && (
          <div className="mb-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-600 dark:text-warning-400">
            当前容器已通过环境变量 <code>PPGW_DISABLE_AUTH</code> 禁用 Web
            登录鉴权。若需重新启用密码保护，请移除该环境变量并重建容器。
          </div>
        )}
        <SettingItem
          title="管理界面允许访问的源 IP 网段 (admin_cidr，留空允许局域网全网段)"
          divider
        >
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

      {/* 2. SSH Service & Keys (Appliance only) */}
      {!dockerMode && (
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
      )}

      {/* 3. Embedded Interactive Web Terminal */}
      <Card className="m-2">
        <CardBody className="gap-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <IoTerminalOutline className="text-primary text-xl" />
              <span className="text-sm font-bold">
                {dockerMode
                  ? '二、内置容器交互式终端 (Web PTY Shell)'
                  : '三、内置网关交互式终端 (Web PTY Shell)'}
              </span>
              {termOpen && (
                <Chip
                  size="sm"
                  color={
                    termStatus === 'connected'
                      ? 'success'
                      : termStatus === 'connecting'
                        ? 'warning'
                        : termStatus === 'error'
                          ? 'danger'
                          : 'default'
                  }
                  variant="flat"
                >
                  {termStatus === 'connected'
                    ? '已连接 PTY'
                    : termStatus === 'connecting'
                      ? '连接中...'
                      : termStatus === 'error'
                        ? '连接失败'
                        : '已断开'}
                </Chip>
              )}
            </div>
            <div className="flex items-center gap-2">
              {termOpen && (termStatus === 'disconnected' || termStatus === 'error') && (
                <Button
                  size="sm"
                  color="primary"
                  variant="flat"
                  onPress={() => setTermReconnectSeq((n) => n + 1)}
                >
                  重新连接
                </Button>
              )}
              <Button
                size="sm"
                color={termOpen ? 'danger' : 'primary'}
                variant="flat"
                onPress={() => setTermOpen((v) => !v)}
              >
                {termOpen ? '关闭终端会话' : '打开本地终端'}
              </Button>
            </div>
          </div>

          {termOpen && (
            <>
              <div className="flex flex-wrap gap-1.5">
                {termQuickCmds.map((item) => (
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
          <h3 className="text-sm font-bold">
            {dockerMode
              ? '三、全量数据备份恢复 & 容器重置'
              : '四、一键全量备份恢复、.upd 固件无损升级与系统控制'}
          </h3>
          <p className="text-xs text-foreground-500">
            {dockerMode ? (
              '全量备份包含 Mihomo 订阅节点、覆写规则、代理配置以及 Web 管理密码与 ACL（打包自 /data 持久化卷），可用于容器迁移或灾备恢复。'
            ) : (
              <>
                全量备份包含 Mihomo 订阅节点、覆写规则、网关 <code>ppgw.ini</code>、物理网口与静态
                IP 配置。<code>.upd</code> 固件升级采用 SquashFS
                原子只读替换技术，升级底层内核/Sniffbox/Clash Party 时 100% 保留您的全部数据。
              </>
            )}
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
          {!dockerMode && (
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
          )}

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

            {!dockerMode && (
              <Button
                size="sm"
                color="secondary"
                isLoading={uploadingUpd}
                onPress={() => updInputRef.current?.click()}
                startContent={<IoRocketOutline className="text-base" />}
              >
                上传 .upd 固件无损升级包
              </Button>
            )}

            <Divider orientation="vertical" className="h-6 mx-1 hidden sm:block" />

            {!dockerMode && (
              <Button
                size="sm"
                color="warning"
                variant="flat"
                onPress={() => openRebootModal('manual')}
                startContent={<IoPowerOutline className="text-base" />}
              >
                重启系统
              </Button>
            )}

            <Button
              size="sm"
              color="danger"
              variant="flat"
              onPress={() => setFactoryModalOpen(true)}
              startContent={<IoTrashBinOutline className="text-base" />}
            >
              {dockerMode ? '清空数据并重置' : '恢复出厂设置'}
            </Button>
          </div>
        </CardBody>
      </Card>

      <Modal isOpen={factoryModalOpen} onOpenChange={setFactoryModalOpen}>
        <ModalContent>
          {(onClose) => (
            <>
              <ModalHeader className="text-danger">
                {dockerMode ? '确认清空 /data 并恢复默认设置？' : '确认恢复出厂设置？'}
              </ModalHeader>
              <ModalBody>
                <p className="text-sm text-foreground-600">
                  {dockerMode
                    ? '该操作会清空容器 /data 目录下的订阅节点、Web 密码、ACL 与自定义规则，并重新初始化默认 SOCKS/HTTP (:7890) 代理配置，建议操作前先导出全量备份。'
                    : '恢复出厂设置将写入重置标记，并在重启系统时自动清空 OverlayFS 数据读写层（包括所有导入的机场订阅、Web 密码、固定 IP 与自定义规则），使网关回到初始首次开机 DHCP 状态。建议操作前先导出全量备份。'}
                </p>
              </ModalBody>
              <ModalFooter>
                <Button variant="light" isDisabled={resettingFactory} onPress={onClose}>
                  取消
                </Button>
                <Button color="danger" isLoading={resettingFactory} onPress={handleFactoryReset}>
                  {dockerMode ? '确认清空并重置' : '确认恢复出厂设置'}
                </Button>
              </ModalFooter>
            </>
          )}
        </ModalContent>
      </Modal>

      {!dockerMode && (
        <Modal isOpen={rebootModalOpen} onOpenChange={setRebootModalOpen}>
          <ModalContent>
            {(onClose) => (
              <>
                <ModalHeader
                  className={rebootReason === 'factory_reset' ? 'text-danger' : 'text-warning'}
                >
                  {rebootReason === 'factory_reset'
                    ? '恢复出厂已就绪，确认立即重启系统？'
                    : rebootReason === 'firmware_upgrade'
                      ? '固件升级包已就绪，确认立即重启系统？'
                      : '确认立即重启网关系统？'}
                </ModalHeader>
                <ModalBody>
                  <p className="text-sm text-foreground-600">
                    {rebootReason === 'factory_reset'
                      ? '已成功写入恢复出厂标记（/data/.factory-reset）。立即重启系统将清空 OverlayFS 数据读写层（包括机场订阅、Web 密码、固定 IP 与自定义规则）并恢复至初始 DHCP 状态，期间局域网代理与管理界面将短暂中断约 15~30 秒。'
                      : rebootReason === 'firmware_upgrade'
                        ? '.upd 固件包已通过 SHA-256 校验并暂存。立即重启系统将原子切换至新版本底层固件并完整保留您的所有配置数据，期间局域网代理与管理界面将短暂中断约 15~30 秒。'
                        : '重启网关系统期间，局域网透明代理、DNS 解析与 Web 管理界面将短暂中断约 15~30 秒（若已暂存固件升级或标记恢复出厂，将在本次启动时一并生效）。'}
                  </p>
                </ModalBody>
                <ModalFooter>
                  <Button variant="light" isDisabled={rebooting} onPress={onClose}>
                    {rebootReason === 'manual' ? '取消' : '稍后手动重启'}
                  </Button>
                  <Button
                    color={rebootReason === 'factory_reset' ? 'danger' : 'warning'}
                    isLoading={rebooting}
                    onPress={handleRebootSystem}
                  >
                    {rebootReason === 'factory_reset'
                      ? '立即重启并恢复出厂'
                      : rebootReason === 'firmware_upgrade'
                        ? '立即重启完成升级'
                        : '确认立即重启'}
                  </Button>
                </ModalFooter>
              </>
            )}
          </ModalContent>
        </Modal>
      )}
    </BasePage>
  )
}

export default AppliancePage
