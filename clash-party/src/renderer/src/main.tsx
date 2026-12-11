import '@renderer/utils/webIpc'
import React, { useCallback, useEffect, useState } from 'react'
import ReactDOM from 'react-dom/client'
import { HashRouter } from 'react-router-dom'
import { ThemeProvider as NextThemesProvider } from 'next-themes'
import { HeroUIProvider } from '@heroui/react'
import { init, platform } from '@renderer/utils/init'
import {
  connectWebIpcSocket,
  fetchWebAuthStatus,
  isBrowserMode
} from '@renderer/utils/webIpc'
import '@renderer/assets/main.css'
import 'flag-icons/css/flag-icons.min.css'
import App from '@renderer/App'
import LoginPage from '@renderer/pages/login'
import BaseErrorBoundary from './components/base/base-error-boundary'
import { openDevTools, quitApp } from './utils/ipc'
import { AppConfigProvider } from './hooks/use-app-config'
import { ControledMihomoConfigProvider } from './hooks/use-controled-mihomo-config'
import { OverrideConfigProvider } from './hooks/use-override-config'
import { ProfileConfigProvider } from './hooks/use-profile-config'
import { PluginConfigProvider } from './hooks/use-plugin-config'
import { RulesProvider } from './hooks/use-rules'
import { GroupsProvider } from './hooks/use-groups'
import { ToastProvider } from './components/base/toast'
import type { IWebAuthStatus } from '../../shared/gateway'
import './i18n'

let F12Count = 0

const AuthenticatedShell: React.FC = () => (
  <HashRouter>
    <AppConfigProvider>
      <ControledMihomoConfigProvider>
        <ProfileConfigProvider>
          <PluginConfigProvider>
            <OverrideConfigProvider>
              <GroupsProvider>
                <RulesProvider>
                  <ToastProvider>
                    <App />
                  </ToastProvider>
                </RulesProvider>
              </GroupsProvider>
            </OverrideConfigProvider>
          </PluginConfigProvider>
        </ProfileConfigProvider>
      </ControledMihomoConfigProvider>
    </AppConfigProvider>
  </HashRouter>
)

const WebRootGate: React.FC = () => {
  const [authStatus, setAuthStatus] = useState<IWebAuthStatus | null>(null)
  const [ready, setReady] = useState(false)
  const [fatalError, setFatalError] = useState<string | null>(null)

  const checkAuth = useCallback(async () => {
    try {
      const st = await fetchWebAuthStatus()
      setAuthStatus(st)
      const currentHash = window.location.hash
      const isHiddenDockerHash =
        Boolean(st.dockerMode) &&
        (currentHash.startsWith('#/gateway') ||
          currentHash.startsWith('#/sysnet') ||
          currentHash.startsWith('#/sbweb') ||
          currentHash.startsWith('#/tessera'))
      if (!currentHash || currentHash === '#/' || isHiddenDockerHash) {
        window.history.replaceState(null, '', st.dockerMode ? '#/proxies' : '#/gateway')
      }
      if (st.authenticated) {
        connectWebIpcSocket()
        await init()
        setReady(true)
      } else {
        setReady(false)
      }
    } catch (err) {
      setFatalError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    void checkAuth()
    const onUnauth = (): void => {
      setReady(false)
      void checkAuth()
    }
    window.addEventListener('ppgw-web-unauthenticated', onUnauth)
    return () => window.removeEventListener('ppgw-web-unauthenticated', onUnauth)
  }, [checkAuth])

  if (fatalError) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background text-danger p-6 text-sm">
        网关连接或白名单校验失败: {fatalError}
      </div>
    )
  }

  if (!authStatus) {
    return <div className="min-h-screen bg-background" />
  }

  if (!authStatus.authenticated || !ready) {
    return (
      <LoginPage
        initialStatus={authStatus}
        onAuthenticated={() => {
          void checkAuth()
        }}
      />
    )
  }

  return <AuthenticatedShell />
}

function mountRenderer(content: React.ReactNode): void {
  ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
    <React.StrictMode>
      <HeroUIProvider>
        <NextThemesProvider attribute="class" enableSystem defaultTheme="dark">
          <BaseErrorBoundary>{content}</BaseErrorBoundary>
        </NextThemesProvider>
      </HeroUIProvider>
    </React.StrictMode>
  )
}

if (isBrowserMode) {
  mountRenderer(<WebRootGate />)
} else {
  if (!window.location.hash) {
    window.history.replaceState(null, '', '#/gateway')
  }
  init().then(() => {
    document.addEventListener('keydown', (e) => {
      if (platform !== 'darwin' && e.ctrlKey && e.key === 'q') {
        e.preventDefault()
        quitApp()
      }
      if (platform === 'darwin' && e.metaKey && e.key === 'q') {
        e.preventDefault()
        quitApp()
      }
      if (e.key === 'Escape' && !window.electron?.process?.isKiosk) {
        e.preventDefault()
        window.close()
      }
      if (e.key === 'F12') {
        e.preventDefault()
        F12Count++
        if (F12Count >= 5) {
          openDevTools()
          F12Count = 0
        }
      }
    })
    mountRenderer(<AuthenticatedShell />)
  })
}
