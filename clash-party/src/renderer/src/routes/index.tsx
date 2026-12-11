import { Navigate } from 'react-router-dom'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { getSiderCardRoute } from '@renderer/utils/sider'
import { isDockerRuntime } from '@renderer/utils/webIpc'
import {
  Appliance,
  Connections,
  DNS,
  Gateway,
  Logs,
  Mihomo,
  NetworkPageComponent,
  Override,
  Profiles,
  Proxies,
  Resources,
  Rules,
  SbWeb,
  Settings,
  Sniffer,
  SubStore,
  Sysnet,
  Sysproxy,
  Tessera,
  Traffic,
  Tun
} from './route-pages'

export { useDeferredRoutePreload } from './route-pages'

function DockerHiddenRoute({ children }: { children: React.ReactElement }): React.ReactElement {
  if (isDockerRuntime()) {
    return <Navigate to="/proxies" replace />
  }
  return children
}

const HomeRedirect: React.FC = () => {
  const { appConfig } = useAppConfig()

  if (!appConfig) return null
  const defaultCard = isDockerRuntime() ? 'proxy' : 'gateway'
  const dest = appConfig.rememberSelectedSiderCard ? appConfig.lastSelectedSiderCard : defaultCard
  return <Navigate to={getSiderCardRoute(dest)} replace />
}

const routes = [
  {
    path: '/gateway',
    element: (
      <DockerHiddenRoute>
        <Gateway />
      </DockerHiddenRoute>
    )
  },
  {
    path: '/sysnet',
    element: (
      <DockerHiddenRoute>
        <Sysnet />
      </DockerHiddenRoute>
    )
  },
  {
    path: '/sbweb',
    element: (
      <DockerHiddenRoute>
        <SbWeb />
      </DockerHiddenRoute>
    )
  },
  {
    path: '/tessera',
    element: (
      <DockerHiddenRoute>
        <Tessera />
      </DockerHiddenRoute>
    )
  },
  {
    path: '/appliance',
    element: <Appliance />
  },
  {
    path: '/network',
    element: <NetworkPageComponent />
  },
  {
    path: '/mihomo',
    element: <Mihomo />
  },
  {
    path: '/sysproxy',
    element: <Sysproxy />
  },
  {
    path: '/tun',
    element: <Tun />
  },
  {
    path: '/proxies',
    element: <Proxies />
  },
  {
    path: '/rules',
    element: <Rules />
  },
  {
    path: '/resources',
    element: <Resources />
  },
  {
    path: '/dns',
    element: <DNS />
  },
  {
    path: '/sniffer',
    element: <Sniffer />
  },
  {
    path: '/logs',
    element: <Logs />
  },
  {
    path: '/connections',
    element: <Connections />
  },
  {
    path: '/override',
    element: <Override />
  },
  {
    path: '/profiles',
    element: <Profiles />
  },
  {
    path: '/substore',
    element: <SubStore />
  },
  {
    path: '/settings',
    element: <Settings />
  },
  {
    path: '/traffic',
    element: <Traffic />
  },
  {
    path: '/',
    element: <HomeRedirect />
  }
]

export default routes
