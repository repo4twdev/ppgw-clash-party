import { join } from 'path'
import { readFileSync } from 'fs'
import { BrowserWindow, Menu, screen, shell, type IpcMainEvent } from 'electron'
import { is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { getAppConfig } from './config'
import { quitWithoutCore } from './core/manager'
import { hideDockIcon, showDockIcon } from './resolve/tray'
import { dataDir } from './utils/dirs'
import { mainWindowLogger } from './utils/logger'
import { atomicWriteFileSync } from './utils/safeFile'
import { isHttpUrl } from './utils/url'
import { broadcastWebEvent, hasWebEventSubscribers } from './webserver/eventBus'
import { getActiveWebServerPort, KIOSK_INTERNAL_TOKEN } from './webserver'

interface WindowState {
  width: number
  height: number
  x?: number
  y?: number
  isMaximized?: boolean
}

// 内存态，最大化期间保留上次普通尺寸（#1954）。
let windowState: WindowState = { width: 800, height: 600 }

function windowStateFile(): string {
  return join(dataDir(), 'window-state.json')
}

// 拒绝 NaN/Infinity/0/负/小数；坐标副屏可为负。
function isValidSize(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n > 0
}

function isValidCoord(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n)
}

function loadWindowState(): WindowState {
  try {
    const parsed = JSON.parse(readFileSync(windowStateFile(), 'utf-8')) as Partial<WindowState>
    if (isValidSize(parsed.width) && isValidSize(parsed.height)) {
      return {
        width: parsed.width,
        height: parsed.height,
        x: isValidCoord(parsed.x) ? parsed.x : undefined,
        y: isValidCoord(parsed.y) ? parsed.y : undefined,
        isMaximized: parsed.isMaximized === true
      }
    }
  } catch {
    // 缺失/损坏，回退默认
  }
  return { width: 800, height: 600 }
}

function isNormalWindow(window: BrowserWindow): boolean {
  return !window.isMaximized() && !window.isMinimized() && !window.isFullScreen()
}

// 仅可见时采集（隐藏态 bounds 脏）。getContentBounds 防 Win DPI 逐次变大（#1857）；
// trackBounds=false 只记最大化标志（unmaximize 尺寸未稳定）（#1954）。
function updateWindowState(window: BrowserWindow, trackBounds = true): void {
  if (window.isDestroyed() || !window.isVisible()) return
  try {
    if (trackBounds && isNormalWindow(window)) {
      const bounds = window.getContentBounds()
      windowState.width = bounds.width
      windowState.height = bounds.height
      windowState.x = bounds.x
      windowState.y = bounds.y
    }
    windowState.isMaximized = window.isMaximized()
  } catch {
    // 窗口销毁中
  }
}

function persistWindowState(): void {
  try {
    atomicWriteFileSync(windowStateFile(), JSON.stringify(windowState))
  } catch (error) {
    void mainWindowLogger.error('Failed to persist window state', error)
  }
}

// 采集 + 落盘。仅关窗/退出/会话结束调用（resize 只入内存）。
function saveWindowState(window: BrowserWindow): void {
  updateWindowState(window)
  persistWindowState()
}

function ensureVisibleOnScreen(state: WindowState): WindowState {
  const { x, y } = state
  if (x === undefined || y === undefined) return state
  const visible = screen.getAllDisplays().some((d) => {
    const b = d.bounds
    return x >= b.x && y >= b.y && x < b.x + b.width && y < b.y + b.height
  })
  if (visible) return state
  // 屏外：丢坐标居中，留尺寸/最大化。
  return { width: state.width, height: state.height, isMaximized: state.isMaximized }
}

export let mainWindow: BrowserWindow | null = null
let quitTimeout: NodeJS.Timeout | null = null
let createWindowPromise: Promise<void> | null = null
let initialRendererReady = false

// 窗口在 renderer 首屏内容（路由 + 侧边栏）就绪后再显示，避免 lazy chunk 未加载完就展示空白主区。
function waitForInitialContent(window: BrowserWindow): Promise<void> {
  let resolvePromise!: () => void
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve
  })
  const { webContents } = window
  let finished = false
  const finish = (): void => {
    if (finished) return
    finished = true
    clearTimeout(timeout)
    webContents.off('ipc-message', onIpcMessage)
    window.off('closed', onClosed)
    resolvePromise()
  }
  const onIpcMessage = (_event: IpcMainEvent, channel: string): void => {
    if (channel === 'rendererFirstContentReady') finish()
  }
  const onClosed = (): void => finish()
  // 内容就绪信号的兜底超时，避免 renderer 异常时窗口永不显示。
  const timeout = setTimeout(finish, 5000)
  webContents.on('ipc-message', onIpcMessage)
  window.once('closed', onClosed)
  return promise
}

// 主窗口 renderer 崩溃自动恢复的防抖，避免崩溃循环时无限重建
const MAIN_WINDOW_CRASH_WINDOW = 60 * 1000
const MAIN_WINDOW_MAX_CRASH_RECOVERIES = 3
let mainWindowCrashTimestamps: number[] = []
let kioskLoopbackAuthRegistered = false

function ensureKioskLoopbackAuthHeader(window: BrowserWindow): void {
  if (kioskLoopbackAuthRegistered) return
  const webRequest = window.webContents?.session?.webRequest
  if (!webRequest?.onBeforeSendHeaders) return
  kioskLoopbackAuthRegistered = true
  webRequest.onBeforeSendHeaders(
    { urls: ['http://127.0.0.1/*', 'http://localhost/*'] },
    (details, callback) => {
      try {
        if (mainWindow && !mainWindow.isDestroyed() && details.webContentsId === mainWindow.webContents.id) {
          const u = new URL(details.url)
          const reqPort = u.port ? Number(u.port) : 80
          if (reqPort === getActiveWebServerPort()) {
            details.requestHeaders['x-ppgw-kiosk-token'] = KIOSK_INTERNAL_TOKEN
          }
        }
      } catch {
        // ignore malformed URL
      }
      callback({ requestHeaders: details.requestHeaders })
    }
  )
}
type AutoQuitWithoutCoreMode = NonNullable<IAppConfig['autoQuitWithoutCoreMode']>

export async function createWindow(): Promise<void> {
  if (mainWindow && !mainWindow.isDestroyed()) return
  if (createWindowPromise) return createWindowPromise

  createWindowPromise = createWindowWithRecovery().finally(() => {
    createWindowPromise = null
  })
  return createWindowPromise
}

export function markInitialRendererReady(): void {
  initialRendererReady = true
}

async function createWindowWithRecovery(): Promise<void> {
  const maxCreateAttempts = 3
  for (let attempt = 1; attempt <= maxCreateAttempts; attempt++) {
    try {
      await createWindowInternal()
      return
    } catch (error) {
      const crashRecoveryExhausted =
        mainWindowCrashTimestamps.length > MAIN_WINDOW_MAX_CRASH_RECOVERIES
      if (attempt === maxCreateAttempts || crashRecoveryExhausted) throw error

      const failedWindow = mainWindow
      mainWindow = null
      if (failedWindow && !failedWindow.isDestroyed()) failedWindow.destroy()
      await mainWindowLogger.warn(
        `Main window creation failed (attempt ${attempt}/${maxCreateAttempts}), recreating`,
        error
      )
      await new Promise((resolve) => setTimeout(resolve, attempt * 250))
    }
  }
}

async function createWindowInternal(): Promise<void> {
  const isKiosk = process.env.PPGW_KIOSK === '1'
  const {
    useWindowFrame = false,
    silentStart = false,
    autoQuitWithoutCore = false,
    autoQuitWithoutCoreDelay = 60,
    autoQuitWithoutCoreMode = 'core'
  } = await getAppConfig()

  windowState = ensureVisibleOnScreen(loadWindowState())
  const savedState = windowState

  Menu.setApplicationMenu(null)
  mainWindow = new BrowserWindow({
    minWidth: 800,
    minHeight: 600,
    width: savedState.width,
    height: savedState.height,
    x: savedState.x,
    y: savedState.y,
    show: false,
    frame: useWindowFrame,
    closable: !isKiosk,
    minimizable: !isKiosk,
    fullscreenable: false,
    titleBarStyle: useWindowFrame ? 'default' : 'hidden',
    titleBarOverlay:
      useWindowFrame || isKiosk
        ? false
        : {
            height: 47
          },
    autoHideMenuBar: true,
    // Win 显式指定 icon，避免异常/恢复路径下任务栏与窗口图标依赖默认 exe
    ...(process.platform === 'linux' || process.platform === 'win32' ? { icon: icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      spellcheck: false,
      sandbox: false,
      devTools: true
    }
  })

  if (isKiosk || (savedState.isMaximized && !silentStart)) {
    mainWindow.maximize()
  }

  setupWindowEvents(mainWindow)
  ensureKioskLoopbackAuthHeader(mainWindow)

  if (is.dev) {
    mainWindow.webContents.openDevTools()
  }

  const initialContentPromise = waitForInitialContent(mainWindow)

  // 仅主框架加载失败时有限次重试；忽略 iframe 子框架加载失败和 ERR_ABORTED(-3)，避免子页面不可达触发整页死循环刷新
  let mainFrameRetryCount = 0
  mainWindow.webContents.on('did-finish-load', () => {
    mainFrameRetryCount = 0
  })
  mainWindow.webContents.on(
    'did-fail-load',
    (_event, errorCode, _errorDescription, _validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return
      if (mainFrameRetryCount >= 3) return
      mainFrameRetryCount += 1
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.reload()
        }
      }, 500)
    }
  )

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  await initialContentPromise
  if (!mainWindow || mainWindow.isDestroyed()) return

  if (!isKiosk && autoQuitWithoutCore && !mainWindow.isVisible()) {
    scheduleQuitWithoutCore(autoQuitWithoutCoreDelay, autoQuitWithoutCoreMode)
  }

  // 开发模式或本地 Kiosk 模式下始终显示窗口
  if (isKiosk || !silentStart || is.dev) {
    clearQuitTimeout()
    mainWindow.show()
    if (isKiosk) {
      mainWindow.maximize()
    }
    mainWindow.focusOnWebView()
  }
}

export function installHeadlessWindowStub(): void {
  if (mainWindow) return
  mainWindow = {
    isDestroyed: () => false,
    isVisible: () => hasWebEventSubscribers(),
    isMaximized: () => false,
    isMinimized: () => false,
    isFullScreen: () => false,
    isAlwaysOnTop: () => false,
    setAlwaysOnTop: () => {},
    show: () => {},
    hide: () => {},
    close: () => {},
    focusOnWebView: () => {},
    webContents: {
      isCrashed: () => false,
      isLoadingMainFrame: () => false,
      getURL: () => 'http://127.0.0.1/',
      reload: () => {},
      openDevTools: () => {},
      send: (channel: string, ...args: unknown[]) => {
        broadcastWebEvent(channel, ...args)
      }
    }
  } as unknown as BrowserWindow
}

function setupWindowEvents(window: BrowserWindow): void {
  const originalSend = window.webContents.send.bind(window.webContents)
  window.webContents.send = ((channel: string, ...args: unknown[]) => {
    broadcastWebEvent(channel, ...args)
    return originalSend(channel, ...args)
  }) as typeof window.webContents.send

  // renderer 崩溃时外壳仍在（isDestroyed() 为 false）、did-fail-load 不触发，会白屏；销毁并按需重建
  window.webContents.on('render-process-gone', (_event, details) => {
    mainWindowLogger.error('Main window render process gone', details.reason).catch(() => {})

    if (mainWindow !== window || window.isDestroyed()) return

    const wasVisible = window.isVisible()

    mainWindow = null
    window.destroy()

    const now = Date.now()
    mainWindowCrashTimestamps = mainWindowCrashTimestamps.filter(
      (timestamp) => now - timestamp < MAIN_WINDOW_CRASH_WINDOW
    )
    mainWindowCrashTimestamps.push(now)

    if (mainWindowCrashTimestamps.length > MAIN_WINDOW_MAX_CRASH_RECOVERIES) {
      mainWindowLogger
        .error(
          `Main window renderer crashed ${mainWindowCrashTimestamps.length} times within ${MAIN_WINDOW_CRASH_WINDOW}ms, stop auto-recovery`
        )
        .catch(() => {})
      return
    }

    // 可见时立即重建，否则留待下次 showMainWindow()，避免后台崩溃突然弹窗
    if (wasVisible || !initialRendererReady) {
      void createWindow()
        .then(() => {
          if (wasVisible) {
            clearQuitTimeout()
            mainWindow?.show()
            mainWindow?.focusOnWebView()
          }
        })
        .catch((error) => mainWindowLogger.error('Failed to recover main window', error))
    }
  })

  window.webContents.on('unresponsive', () => {
    mainWindowLogger.error('Main window unresponsive').catch(() => {})
  })

  window.on('show', () => {
    showDockIcon()
  })

  window.on('close', async (event) => {
    saveWindowState(window) // 关窗前兜底（#1954）

    event.preventDefault()
    // Openbox Kiosk 无系统托盘，禁止隐藏主窗口导致黑屏仅剩鼠标指针
    if (process.env.PPGW_KIOSK === '1') {
      return
    }
    window.hide()

    const {
      autoQuitWithoutCore = false,
      autoQuitWithoutCoreDelay = 60,
      autoQuitWithoutCoreMode = 'core',
      useDockIcon = true
    } = await getAppConfig()

    // 读配置是异步的，这期间窗口可能已被再次显示（快速点击托盘），此时不能再隐藏 Dock 图标
    if (!useDockIcon && !window.isDestroyed() && !window.isVisible()) {
      hideDockIcon()
    }

    if (autoQuitWithoutCore) {
      scheduleQuitWithoutCore(autoQuitWithoutCoreDelay, autoQuitWithoutCoreMode)
    }
  })

  window.on('closed', () => {
    if (mainWindow === window) {
      mainWindow = null
    }
  })

  // 用 resize/move（Wayland 常不触发 resized/moved），只入内存，落盘留给关窗/退出（#1954）
  window.on('resize', () => updateWindowState(window))
  window.on('move', () => updateWindowState(window))
  window.on('maximize', () => updateWindowState(window, false))
  window.on('unmaximize', () => updateWindowState(window, false))

  window.webContents.setWindowOpenHandler((details) => {
    if (isHttpUrl(details.url)) {
      void shell.openExternal(details.url)
    }
    return { action: 'deny' }
  })
}

function scheduleQuitWithoutCore(
  delaySeconds: number,
  mode: AutoQuitWithoutCoreMode = 'core'
): void {
  clearQuitTimeout()
  quitTimeout = setTimeout(async () => {
    if (mode === 'tray') {
      if (mainWindow && !mainWindow.isVisible()) {
        mainWindow.destroy()
        hideDockIcon()
      }
      return
    }

    await quitWithoutCore()
  }, delaySeconds * 1000)
}

export function clearQuitTimeout(): void {
  if (quitTimeout) {
    clearTimeout(quitTimeout)
    quitTimeout = null
  }
}

export function triggerMainWindow(force?: boolean): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    showMainWindow()
    return
  }

  getAppConfig()
    .then(({ triggerMainWindowBehavior = 'toggle' }) => {
      if (force === true || triggerMainWindowBehavior === 'toggle') {
        if (mainWindow?.isVisible()) {
          closeMainWindow()
        } else {
          showMainWindow()
        }
      } else {
        showMainWindow()
      }
    })
    .catch(showMainWindow)
}

export function showMainWindow(): void {
  clearQuitTimeout()

  if (mainWindow && !mainWindow.isDestroyed()) {
    clearQuitTimeout()
    // 兜底：renderer 已崩溃但 render-process-gone 尚未触发时，先 reload 再显示，避免白屏
    if (mainWindow.webContents.isCrashed()) {
      mainWindow.webContents.reload()
    }
    mainWindow.show()
    mainWindow.focusOnWebView()
    return
  }

  // createWindow 重试耗尽后会 throw，缺 catch 会变成主进程未捕获异常弹窗。
  void createWindow()
    .then(() => {
      clearQuitTimeout()
      mainWindow?.show()
      mainWindow?.focusOnWebView()
    })
    .catch((error) => mainWindowLogger.error('Failed to show main window', error))
}

export function closeMainWindow(): void {
  mainWindow?.close()
}

// 退出兜底：硬退出（app.exit）不触发窗口 close（#1954）。
export function saveMainWindowState(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    saveWindowState(mainWindow)
  }
}
