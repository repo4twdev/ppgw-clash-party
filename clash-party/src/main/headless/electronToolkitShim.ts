export const is = {
  dev: false
}

export const electronApp = {
  setAppUserModelId: (_id: string): void => {}
}

export const optimizer = {
  watchWindowShortcuts: (_window: unknown, _shortcutOptions?: unknown): void => {}
}

export const platform = {
  isWindows: process.platform === 'win32',
  isMacOS: process.platform === 'darwin',
  isLinux: process.platform === 'linux'
}

