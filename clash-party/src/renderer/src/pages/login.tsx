import React, { useState } from 'react'
import { Button, Card, CardBody, CardHeader, Chip, Divider, Input } from '@heroui/react'
import { IoLockClosedOutline, IoShieldCheckmarkOutline, IoWarningOutline } from 'react-icons/io5'
import type { IWebAuthStatus } from '../../../shared/gateway'

interface LoginPageProps {
  initialStatus: IWebAuthStatus
  onAuthenticated: () => void
}

const LoginPage: React.FC<LoginPageProps> = ({ initialStatus, onAuthenticated }) => {
  const [initialized, setInitialized] = useState(initialStatus.initialized)
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    setError(null)

    if (!initialized) {
      if (password.length < 4) {
        setError('密码长度不能少于 4 位 / Password must be at least 4 characters')
        return
      }
      if (password !== confirmPassword) {
        setError('两次输入的密码不一致 / Passwords do not match')
        return
      }
    } else if (!password) {
      setError('请输入管理密码 / Please enter password')
      return
    }

    setLoading(true)
    try {
      const endpoint = initialized ? '/api/auth/login' : '/api/auth/setup-password'
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ password })
      })
      const data = (await res.json()) as { ok?: boolean; error?: string }
      if (!res.ok || !data.ok) {
        setError(data.error || `HTTP ${res.status}`)
        return
      }
      setInitialized(true)
      onAuthenticated()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  const dockerMode = Boolean(initialStatus.dockerMode)
  const webPort = initialStatus.webPort || (dockerMode ? 8080 : 80)

  return (
    <div className="min-h-screen w-full flex items-center justify-center bg-background p-4">
      <Card className="w-full max-w-md shadow-2xl border border-default-200/60">
        <CardHeader className="flex flex-col items-start gap-2 px-6 pt-6 pb-2">
          <div className="flex items-center justify-between w-full">
            <div className="flex items-center gap-2.5">
              <div className="w-10 h-10 rounded-xl bg-primary/15 text-primary flex items-center justify-center">
                <IoShieldCheckmarkOutline className="text-2xl" />
              </div>
              <div>
                <h1 className="text-xl font-bold text-foreground">PPGW × Clash Party</h1>
                <p className="text-xs text-foreground-500">
                  {dockerMode
                    ? 'Docker Proxy Edition · 容器代理控制台'
                    : 'Transparent Gateway Appliance · 混血透明网关控制台'}
                </p>
              </div>
            </div>
            <Chip size="sm" variant="flat" color="primary">
              :{webPort} Web
            </Chip>
          </div>
        </CardHeader>

        <Divider className="my-2" />

        <CardBody className="px-6 pb-6 pt-3">
          {!initialized ? (
            <div className="mb-4 p-3 rounded-xl bg-warning/15 border border-warning/40 flex items-start gap-2.5">
              <IoWarningOutline className="text-warning text-xl shrink-0 mt-0.5" />
              <div className="text-xs leading-relaxed text-foreground-700">
                <p className="font-semibold text-warning mb-0.5">
                  首次登录安全初始化（尚未配置管理密码）
                </p>
                <p>
                  {dockerMode
                    ? '当前容器尚未设置 Web 访问密码。为保护 Mihomo 核心、订阅配置与容器终端权限，请立即设置管理密码。'
                    : '当前网关尚未设置 Web 访问密码。为保护 Mihomo 核心、透明防火墙与终端权限，请立即设置管理密码。'}
                </p>
              </div>
            </div>
          ) : (
            <p className="text-sm text-foreground-500 mb-4">
              {dockerMode
                ? '请输入容器控制台 Web 管理密码以解锁控制台。'
                : '请输入网关 Web 管理密码以解锁控制台。HDMI 本地屏幕 Kiosk 模式无需此密码。'}
            </p>
          )}

          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <Input
              type="password"
              label={initialized ? '管理密码 / Admin Password' : '设置新密码 / New Admin Password'}
              placeholder="请输入至少 4 位密码"
              value={password}
              onValueChange={setPassword}
              autoFocus
              startContent={<IoLockClosedOutline className="text-foreground-400" />}
              variant="bordered"
            />

            {!initialized && (
              <Input
                type="password"
                label="确认新密码 / Confirm Password"
                placeholder="再次输入新密码"
                value={confirmPassword}
                onValueChange={setConfirmPassword}
                startContent={<IoLockClosedOutline className="text-foreground-400" />}
                variant="bordered"
              />
            )}

            {error && (
              <div className="text-xs text-danger bg-danger/10 border border-danger/30 rounded-lg px-3 py-2">
                {error}
              </div>
            )}

            <Button type="submit" color="primary" isLoading={loading} className="font-semibold">
              {initialized ? '解锁并进入控制台' : '保存密码并进入控制台'}
            </Button>
          </form>

          <div className="mt-4 pt-3 border-t border-default-100 flex items-center justify-between text-[11px] text-foreground-400">
            <span>客户端 IP: {initialStatus.clientIp || 'LAN'}</span>
            <span>
              ACL: {initialStatus.adminCidr ? initialStatus.adminCidr : '局域网全放行 (All LAN)'}
            </span>
          </div>
        </CardBody>
      </Card>
    </div>
  )
}

export default LoginPage
