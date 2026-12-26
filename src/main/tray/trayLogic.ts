import type { LaunchAtLoginUnsupportedReason } from '@shared/tray'

export const HIDDEN_LAUNCH_ARG = '--hidden'

export type CloseAction = 'allow-close' | 'hide-to-dock' | 'hide-to-tray'

export interface CloseDecisionInput {
  platform: NodeJS.Platform | string
  isQuitting: boolean
  minimizeToTrayOnClose: boolean
  trayAlive: boolean
}

/**
 * Decide what closing the main window should do:
 * - Explicit quit (`isQuitting`) always closes so `Cmd+Q` / tray Quit / OS shutdown never get trapped.
 * - With minimize-to-tray enabled and a live tray, hide to the tray on every platform.
 * - Otherwise keep the existing macOS hide-to-Dock behavior, and let Windows/Linux close (and quit).
 *   A failed tray creation therefore degrades safely instead of stranding the window.
 */
export function decideCloseAction(input: CloseDecisionInput): CloseAction {
  if (input.isQuitting) return 'allow-close'
  if (input.minimizeToTrayOnClose && input.trayAlive) return 'hide-to-tray'
  if (input.platform === 'darwin') return 'hide-to-dock'
  return 'allow-close'
}

export interface LaunchAtLoginSupport {
  supported: boolean
  reason?: LaunchAtLoginUnsupportedReason
}

/** Login items are supported on packaged macOS and Windows builds only. */
export function getLaunchAtLoginSupport(input: {
  platform: NodeJS.Platform | string
  isPackaged: boolean
}): LaunchAtLoginSupport {
  if (input.platform === 'linux') return { supported: false, reason: 'linux' }
  if (input.platform !== 'darwin' && input.platform !== 'win32') {
    return { supported: false, reason: 'unsupported-platform' }
  }
  if (!input.isPackaged) return { supported: false, reason: 'unpackaged' }
  return { supported: true }
}

export interface LoginItemWriteSettings {
  openAtLogin: boolean
  /** Legacy macOS hint (removed from Electron 33+ types; ignored by newer runtimes). */
  openAsHidden?: boolean
  path?: string
  args?: string[]
}

export interface LoginItemReadSettings {
  openAtLogin?: boolean
  wasOpenedAtLogin?: boolean
  wasOpenedAsHidden?: boolean
  executableWillLaunchAtLogin?: boolean
}

export function buildLoginItemSettings(input: {
  platform: NodeJS.Platform | string
  isPackaged: boolean
  enabled: boolean
  startMinimizedToTray: boolean
  execPath?: string
}): LoginItemWriteSettings | null {
  if (!getLaunchAtLoginSupport(input).supported) return null
  const hidden = input.enabled && input.startMinimizedToTray
  if (input.platform === 'darwin') {
    return { openAtLogin: input.enabled, openAsHidden: hidden }
  }
  return {
    openAtLogin: input.enabled,
    ...(input.execPath ? { path: input.execPath } : {}),
    args: hidden ? [HIDDEN_LAUNCH_ARG] : []
  }
}

export interface LoginLaunchContext {
  launchedAtLogin: boolean
  hiddenSignal: boolean
}

/** Detect a login-item launch from macOS `wasOpenedAtLogin` / legacy `wasOpenedAsHidden` or Windows `--hidden`. */
export function parseLoginLaunchContext(input: {
  platform: NodeJS.Platform | string
  argv: readonly string[] | undefined
  loginItemSettings?: LoginItemReadSettings | null
}): LoginLaunchContext {
  const argv = Array.isArray(input.argv) ? input.argv : []
  const hasHiddenArg = argv.some((arg) => arg === HIDDEN_LAUNCH_ARG)
  const settings = input.loginItemSettings ?? undefined
  const wasOpenedAtLogin = settings?.wasOpenedAtLogin === true
  const wasOpenedAsHidden = settings?.wasOpenedAsHidden === true
  const macLoginLaunch = input.platform === 'darwin' && wasOpenedAtLogin
  return {
    launchedAtLogin: macLoginLaunch || wasOpenedAsHidden || hasHiddenArg,
    hiddenSignal: hasHiddenArg || wasOpenedAsHidden || macLoginLaunch
  }
}

/** Start hidden only when the sub-option is on, the tray is alive, and this process was launched at login. */
export function shouldStartHidden(input: {
  startMinimizedToTray: boolean
  trayAlive: boolean
  platform: NodeJS.Platform | string
  argv: readonly string[] | undefined
  loginItemSettings?: LoginItemReadSettings | null
}): boolean {
  if (!input.startMinimizedToTray || !input.trayAlive) return false
  return parseLoginLaunchContext(input).launchedAtLogin
}

/**
 * First read (no stored preference) reflects the OS login-item state; once the
 * user has chosen a value in BotArk, that stored choice wins. Unsupported
 * platforms always report `false`.
 */
export function reconcileLaunchAtLogin(input: {
  stored: boolean | undefined
  supported: boolean
  osOpenAtLogin: boolean | undefined
}): boolean {
  if (!input.supported) return false
  if (typeof input.stored === 'boolean') return input.stored
  return input.osOpenAtLogin === true
}

export function readOsOpenAtLogin(
  settings: LoginItemReadSettings | null | undefined,
  platform: NodeJS.Platform | string
): boolean | undefined {
  if (!settings) return undefined
  if (typeof settings.openAtLogin === 'boolean') return settings.openAtLogin
  if (platform === 'win32' && typeof settings.executableWillLaunchAtLogin === 'boolean') {
    return settings.executableWillLaunchAtLogin
  }
  return undefined
}
