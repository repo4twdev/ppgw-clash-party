import {
  DEFAULT_GATEWAY_CONFIG,
  type IApplyResult,
  type IGatewayConfig,
  type INetworkConfig,
  type ISshRequest,
  type ISystemStatus,
  type IWebAuthStatus
} from '../../shared/gateway'
import {
  agentApplyGatewayConfig,
  agentApplyNetworkConfig,
  agentApplySsh,
  agentFactoryReset,
  agentGetGatewayConfig,
  agentGetNetworkConfig,
  agentGetStatus,
  agentReboot,
  agentResetNetworkDhcp,
  isDockerMode
} from './agentClient'
import { getWebAuthStatus, updateWebPassword } from './auth'

function hasMihomoTproxyProfileChanged(prev: IGatewayConfig, next: IGatewayConfig): boolean {
  return (
    prev.topology !== next.topology ||
    prev.cn_dns !== next.cn_dns ||
    JSON.stringify(prev.direct_domains || []) !== JSON.stringify(next.direct_domains || []) ||
    prev.fake_cidr !== next.fake_cidr ||
    prev.udp_enable !== next.udp_enable ||
    prev.openport !== next.openport ||
    prev.openport_auth !== next.openport_auth ||
    prev.dns_burn !== next.dns_burn ||
    prev.ex_dns !== next.ex_dns ||
    prev.dns_ip !== next.dns_ip ||
    prev.dns_port !== next.dns_port
  )
}

function hasTesseraMihomoImpactChanged(prev: IGatewayConfig, next: IGatewayConfig): boolean {
  return (
    prev.tessera_enable !== next.tessera_enable ||
    prev.tessera_mihomo_node !== next.tessera_mihomo_node ||
    prev.tessera_socks_port !== next.tessera_socks_port ||
    prev.sniffbox_backend !== next.sniffbox_backend
  )
}

export async function gatewayGetStatus(): Promise<ISystemStatus> {
  return await agentGetStatus()
}

export async function gatewayGetConfig(): Promise<IGatewayConfig> {
  return await agentGetGatewayConfig()
}

async function notifyGatewayWebCacheInvalidated(): Promise<void> {
  try {
    const { invalidateWebAclCache } = await import('../webserver')
    invalidateWebAclCache()
  } catch {
    // Web server module may be uninitialized in CLI/test contexts
  }
}

export async function gatewayApplyConfig(patch: Partial<IGatewayConfig>): Promise<IApplyResult> {
  const current: IGatewayConfig = {
    ...DEFAULT_GATEWAY_CONFIG,
    ...(await agentGetGatewayConfig())
  }
  const merged: IGatewayConfig = {
    ...current,
    ...patch,
    // Preserve password hash unless explicitly supplied
    clash_web_password_hash:
      patch.clash_web_password_hash !== undefined
        ? patch.clash_web_password_hash
        : current.clash_web_password_hash
  }

  if (isDockerMode()) {
    const res = await agentApplyGatewayConfig(merged)
    await notifyGatewayWebCacheInvalidated()
    const { syncDockerTesseraProcess } = await import('./dockerTessera')
    await syncDockerTesseraProcess(merged)
    if (res.ok && hasTesseraMihomoImpactChanged(current, merged)) {
      const { hasCoreProcess, restartCore } = await import('../core/manager')
      if (hasCoreProcess()) {
        try {
          const { mihomoHotReloadConfig } = await import('../core/mihomoApi')
          await mihomoHotReloadConfig()
        } catch {
          await restartCore(true)
        }
      }
    }
    return res
  }

  const prevSb = current.sniffbox_enable !== false
  const nextSb = merged.sniffbox_enable !== false
  const { hasCoreProcess, restartCore, startCore, stopCore } = await import('../core/manager')

  if (!prevSb && nextSb) {
    // Direction A: Mihomo TPROXY -> Sniffbox
    // Release :53 / :1080 / :1081 from Mihomo before sb-agent brings up sniffbox.
    const wasRunning = hasCoreProcess()
    if (wasRunning) {
      await stopCore(true)
    }
    let res: IApplyResult
    try {
      res = await agentApplyGatewayConfig(merged)
      await notifyGatewayWebCacheInvalidated()
    } finally {
      if (wasRunning) {
        const readiness = await startCore()
        if (Array.isArray(readiness) && readiness.length > 0) {
          await Promise.all(readiness)
        }
      }
      const { syncSubStoreOutboundProxyIfNeeded } = await import('../resolve/subStore')
      void syncSubStoreOutboundProxyIfNeeded()
    }
    return res
  }

  if (prevSb && !nextSb) {
    // Direction B: Sniffbox -> Mihomo TPROXY
    // sb-agent synchronously stops sniffbox & updates nftables before Mihomo binds :53 & :1081.
    const res = await agentApplyGatewayConfig(merged)
    await notifyGatewayWebCacheInvalidated()
    if (res.ok && hasCoreProcess()) {
      await restartCore(true)
    }
    const { syncSubStoreOutboundProxyIfNeeded } = await import('../resolve/subStore')
    void syncSubStoreOutboundProxyIfNeeded()
    return res
  }

  const res = await agentApplyGatewayConfig(merged)
  await notifyGatewayWebCacheInvalidated()
  if (!res.ok || !hasCoreProcess()) {
    return res
  }

  if (!nextSb) {
    if (
      hasMihomoTproxyProfileChanged(current, merged) ||
      hasTesseraMihomoImpactChanged(current, merged)
    ) {
      await restartCore(true)
    }
  } else if (
    current.dns_burn !== merged.dns_burn ||
    current.ex_dns !== merged.ex_dns ||
    hasTesseraMihomoImpactChanged(current, merged)
  ) {
    await restartCore(hasTesseraMihomoImpactChanged(current, merged))
  }
  return res
}

export async function sysnetGetConfig(): Promise<INetworkConfig> {
  return await agentGetNetworkConfig()
}

export async function sysnetApplyConfig(cfg: INetworkConfig): Promise<IApplyResult> {
  return await agentApplyNetworkConfig(cfg)
}

export async function sysnetResetDhcp(): Promise<IApplyResult> {
  return await agentResetNetworkDhcp()
}

export async function applianceSetSsh(req: ISshRequest): Promise<IApplyResult> {
  return await agentApplySsh(req)
}

export async function applianceGetAuthStatus(): Promise<IWebAuthStatus> {
  return await getWebAuthStatus(undefined, '127.0.0.1')
}

export async function applianceSetWebPassword(
  currentPassword: string,
  newPassword: string
): Promise<IApplyResult> {
  await updateWebPassword(currentPassword, newPassword, false)
  return {
    ok: true,
    reload_type: 'auth_updated',
    message: 'Web UI password updated; all existing browser sessions invalidated'
  }
}

export async function applianceFactoryReset(): Promise<IApplyResult> {
  return await agentFactoryReset()
}

export async function applianceReboot(): Promise<IApplyResult> {
  return await agentReboot()
}
