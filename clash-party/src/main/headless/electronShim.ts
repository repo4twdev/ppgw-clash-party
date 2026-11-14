import { EventEmitter } from 'events'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'

process.env.PPGW_HEADLESS = '1'
process.env.PPGW_PURE_NODE = '1'

const moduleDir =
  typeof __dirname !== 'undefined' ? __dirname : path.dirname(fileURLToPath(import.meta.url))

class HeadlessApp extends EventEmitter {
  isPackaged = true
  private appName = 'mihomo-party'
  private ready = false
  private readyPromise: Promise<void> | null = null
  private customPaths = new Map<string, string>()
  private exiting = false

  commandLine = {
    appendSwitch: (_sw: string, _val?: string): void => { },
    hasSwitch: (_sw: string): boolean => false,
    getSwitchValue: (_sw: string): string => ''
  }

  getAppPath(): string {
    if (process.env.PPGW_APP_DIR) {
      return process.env.PPGW_APP_DIR
    }
    // out/main/headless-server.cjs -> ../.. -> /opt/clash-party
    return path.resolve(moduleDir, '../..')
  }

  setName(name: string): void {
    this.appName = name
  }

  getName(): string {
    return this.appName
  }

  getVersion(): string {
    return process.env.PPGW_APP_VERSION || '2.0.4'
  }

  getLocale(): string {
    const lang = process.env.LC_ALL || process.env.LANG || 'zh-CN'
    return lang.toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN'
  }

  getPreferredSystemLanguages(): string[] {
    return [this.getLocale(), 'zh-CN', 'en-US']
  }

  setPath(name: string, target: string): void {
    this.customPaths.set(name, target)
  }

  getPath(name: string): string {
    const custom = this.customPaths.get(name)
    if (custom) return custom

    const dataDirOverride = process.env.PPGW_DATA_DIR?.trim()
    const home = process.env.HOME || os.homedir() || dataDirOverride || '/var/lib/ppgw'
    const appData =
      this.customPaths.get('appData') || dataDirOverride || path.join(home, '.config')
    const userData =
      this.customPaths.get('userData') || dataDirOverride || path.join(appData, this.appName)

    switch (name) {
      case 'home':
        return home
      case 'appData':
        return appData
      case 'userData':
        return userData
      case 'sessionData':
        return path.join(userData, 'cache')
      case 'logs':
        return path.join(userData, 'logs')
      case 'temp':
        return os.tmpdir()
      case 'exe':
        return process.execPath
      default:
        return path.join(userData, name)
    }
  }

  isReady(): boolean {
    return this.ready
  }

  whenReady(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = new Promise<void>((resolve) => {
        setImmediate(() => {
          this.ready = true
          this.emit('ready')
          resolve()
        })
      })
    }
    return this.readyPromise
  }

  requestSingleInstanceLock(): boolean {
    return true
  }

  disableHardwareAcceleration(): void { }

  setAsDefaultProtocolClient(_protocol: string): boolean {
    return false
  }

  removeAsDefaultProtocolClient(_protocol: string): boolean {
    return false
  }

  isDefaultProtocolClient(_protocol: string): boolean {
    return false
  }

  setLoginItemSettings(_settings: Record<string, unknown>): void { }

  getLoginItemSettings(): { openAtLogin: boolean } {
    return { openAtLogin: false }
  }

  relaunch(): void {
    this.quit()
  }

  quit(): void {
    if (this.exiting) return
    const event = {
      defaultPrevented: false,
      preventDefault(): void {
        this.defaultPrevented = true
      }
    }
    this.emit('before-quit', event)
    if (!event.defaultPrevented) {
      this.exit(0)
    }
  }

  exit(exitCode = 0): void {
    if (this.exiting) return
    this.exiting = true
    const willQuitEvent = { preventDefault: (): void => { } }
    this.emit('will-quit', willQuitEvent)
    this.emit('quit', willQuitEvent, exitCode)
    process.exit(exitCode)
  }
}

export const app = new HeadlessApp()

process.once('SIGTERM', () => app.quit())
process.once('SIGINT', () => app.quit())

class HeadlessIpcMain extends EventEmitter {
  private handlers = new Map<string, (...args: unknown[]) => unknown>()

  handle(channel: string, listener: (...args: unknown[]) => unknown): void {
    this.handlers.set(channel, listener)
  }

  removeHandler(channel: string): void {
    this.handlers.delete(channel)
  }
}

export const ipcMain = new HeadlessIpcMain()

export const net = {
  isOnline: (): boolean => true,
  fetch: (...args: Parameters<typeof globalThis.fetch>): ReturnType<typeof globalThis.fetch> =>
    globalThis.fetch(...args)
}

const dummySession = {
  setProxy: async (_config: unknown): Promise<void> => { },
  clearCache: async (): Promise<void> => { }
}

export const session = {
  defaultSession: dummySession,
  fromPartition: (_partition: string, _options?: unknown): typeof dummySession => dummySession
}

export const safeStorage = {
  isEncryptionAvailable: (): boolean => false,
  getSelectedStorageBackend: (): string => 'basic_text',
  encryptString: (plainText: string): Buffer => Buffer.from(plainText, 'utf8'),
  decryptString: (encrypted: Buffer): string => encrypted.toString('utf8')
}

export const dialog = {
  showErrorBox: (title: string, content: string): void => {
    console.error(`[HeadlessDialog] ${title}: ${content}`)
  },
  showMessageBox: async (
    _windowOrOptions?: unknown,
    _maybeOptions?: unknown
  ): Promise<{ response: number; checkboxChecked: boolean }> => ({
    response: 0,
    checkboxChecked: false
  }),
  showOpenDialog: async (
    _windowOrOptions?: unknown,
    _maybeOptions?: unknown
  ): Promise<{ canceled: boolean; filePaths: string[] }> => ({
    canceled: true,
    filePaths: []
  }),
  showSaveDialog: async (
    _windowOrOptions?: unknown,
    _maybeOptions?: unknown
  ): Promise<{ canceled: boolean; filePath: string }> => ({
    canceled: true,
    filePath: ''
  })
}

export class BrowserWindow extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), {
    send: (_channel: string, ..._args: unknown[]): void => { },
    isDestroyed: (): boolean => true,
    isLoadingMainFrame: (): boolean => false,
    getURL: (): string => '',
    setWindowOpenHandler: (): void => { }
  })

  static getAllWindows(): BrowserWindow[] {
    return []
  }

  static getFocusedWindow(): BrowserWindow | null {
    return null
  }

  static fromWebContents(_wc: unknown): BrowserWindow | null {
    return null
  }

  isDestroyed(): boolean {
    return true
  }

  isMinimized(): boolean {
    return false
  }

  isVisible(): boolean {
    return false
  }

  isFocused(): boolean {
    return false
  }

  show(): void { }
  hide(): void { }
  focus(): void { }
  close(): void { }
  destroy(): void { }
  maximize(): void { }
  minimize(): void { }
  restore(): void { }
  setAlwaysOnTop(_flag: boolean): void { }
  loadURL(_url: string): Promise<void> {
    return Promise.resolve()
  }
  loadFile(_filePath: string): Promise<void> {
    return Promise.resolve()
  }
}

export const Menu = {
  buildFromTemplate: (_template: unknown[]): { popup: () => void; closePopup: () => void } => ({
    popup: () => { },
    closePopup: () => { }
  }),
  setApplicationMenu: (_menu: unknown): void => { }
}

export class Tray extends EventEmitter {
  constructor(_image?: unknown) {
    super()
  }
  setToolTip(_toolTip: string): void { }
  setTitle(_title: string): void { }
  setContextMenu(_menu: unknown): void { }
  setImage(_image: unknown): void { }
  destroy(): void { }
}

function makeStubImage(): {
  isEmpty: () => boolean
  resize: () => ReturnType<typeof makeStubImage>
  setTemplateImage: (_opt: boolean) => void
  toDataURL: () => string
} {
  const img = {
    isEmpty: () => true,
    resize: () => img,
    setTemplateImage: (_opt: boolean) => { },
    toDataURL: () => ''
  }
  return img
}

export const nativeImage = {
  createEmpty: makeStubImage,
  createFromPath: (_p: string) => makeStubImage(),
  createFromDataURL: (_dataUrl: string) => makeStubImage(),
  createFromBuffer: (_buf: Buffer) => makeStubImage()
}

class HeadlessNativeTheme extends EventEmitter {
  themeSource: 'system' | 'light' | 'dark' = 'dark'
  shouldUseDarkColors = true
}

export const nativeTheme = new HeadlessNativeTheme()

export class Notification extends EventEmitter {
  constructor(_options?: unknown) {
    super()
  }
  static isSupported(): boolean {
    return false
  }
  show(): void { }
  close(): void { }
}

export const globalShortcut = {
  register: (_accelerator: string, _callback: () => void): boolean => false,
  unregister: (_accelerator: string): void => { },
  unregisterAll: (): void => { },
  isRegistered: (_accelerator: string): boolean => false
}

export const powerMonitor = new EventEmitter()

export const screen = {
  getPrimaryDisplay: () => ({
    id: 0,
    bounds: { x: 0, y: 0, width: 1280, height: 800 },
    workArea: { x: 0, y: 0, width: 1280, height: 800 },
    workAreaSize: { width: 1280, height: 800 },
    size: { width: 1280, height: 800 },
    scaleFactor: 1
  }),
  getAllDisplays: () => [],
  getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  getDisplayNearestPoint: () => ({
    id: 0,
    bounds: { x: 0, y: 0, width: 1280, height: 800 },
    workArea: { x: 0, y: 0, width: 1280, height: 800 },
    workAreaSize: { width: 1280, height: 800 },
    size: { width: 1280, height: 800 },
    scaleFactor: 1
  })
}

export const shell = {
  openExternal: async (_url: string): Promise<void> => { },
  openPath: async (_path: string): Promise<string> => '',
  showItemInFolder: (_fullPath: string): void => { }
}

export const clipboard = {
  readText: (): string => '',
  writeText: (_text: string): void => { }
}

class HeadlessSystemPreferences extends EventEmitter {
  isAeroGlassEnabled(): boolean {
    return false
  }
  getEffectiveAppearance(): string {
    return 'dark'
  }
}

export const systemPreferences = new HeadlessSystemPreferences()

export type IpcMainEvent = Record<string, unknown>

export default {
  app,
  ipcMain,
  net,
  session,
  safeStorage,
  dialog,
  BrowserWindow,
  Menu,
  Tray,
  nativeImage,
  nativeTheme,
  Notification,
  globalShortcut,
  powerMonitor,
  screen,
  shell,
  clipboard,
  systemPreferences
}

