import type {
  IApplyResult,
  IGatewayConfig,
  INetworkConfig,
  ISshRequest,
  ISystemStatus,
  IWebAuthStatus
} from '../../shared/gateway'
import {
  agentApplyGatewayConfig,
  agentApplyNetworkConfig,
  agentApplySsh,
  agentFactoryReset,
  agentGetGatewayConfig,
  agentGetNetworkConfig,
  agentGetStatus,
  agentResetNetworkDhcp
} from './agentClient'
import { getWebAuthStatus, updateWebPassword } from './auth'

export async function gatewayGetStatus(): Promise<ISystemStatus> {
  return await agentGetStatus()
}

export async function gatewayGetConfig(): Promise<IGatewayConfig> {
  return await agentGetGatewayConfig()
}

export async function gatewayApplyConfig(patch: Partial<IGatewayConfig>): Promise<IApplyResult> {
  const current = await agentGetGatewayConfig()
  const merged: IGatewayConfig = {
    ...current,
    ...patch,
    // Preserve password hash unless explicitly supplied
    clash_web_password_hash:
      patch.clash_web_password_hash !== undefined
        ? patch.clash_web_password_hash
        : current.clash_web_password_hash
  }
  return await agentApplyGatewayConfig(merged)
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
