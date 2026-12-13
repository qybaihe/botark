import { BrowserWindow, ipcMain } from 'electron'
import {
  ORCA_CHANNELS,
  type OrcaAuthStatus,
  type OrcaConfigureRequest,
  type OrcaLocalDetection,
  type OrcaMainEvent,
  type OrcaRpcRequest,
  type OrcaRpcResponse
} from '@shared/ipc'
import { createId } from '@shared/id'
import { OrcaCliClient, OrcaCliError, resolveOrcaBinary } from './orcaClient'
import {
  clearOrcaAccount,
  getOrcaAccount,
  listOrcaAccounts,
  orcaHandle,
  saveOrcaAccount,
  type StoredOrcaAccount
} from './orcaStore'

let registered = false
const activeRuns = new Map<string, AbortController>()

function broadcast(payload: OrcaMainEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    win.webContents.send(ORCA_CHANNELS.event, payload)
  }
}

function clientFor(account: StoredOrcaAccount): OrcaCliClient {
  return new OrcaCliClient({ binaryPath: account.binaryPath, environment: account.environment })
}

async function statusFor(accountId: string, verifyLive = true): Promise<OrcaAuthStatus> {
  const account = getOrcaAccount(accountId)
  if (!account) return { accountId, signedIn: false }
  const base: OrcaAuthStatus = {
    accountId,
    signedIn: true,
    binaryPath: account.binaryPath,
    environment: account.environment,
    botName: account.botName,
    handle: orcaHandle(account),
    displayName: account.displayName || account.botName
  }
  if (!verifyLive) return base
  try {
    const client = clientFor(account)
    const [status, bots] = await Promise.all([client.status(), client.listBots()])
    const known = bots.some((bot) => bot.name === account.botName)
    return {
      ...base,
      signedIn: known,
      version: status.version,
      error: known
        ? undefined
        : `Orca bot "${account.botName}" not found on this host (found: ${bots.map((b) => b.name).join(', ') || 'none'})`
    }
  } catch (error) {
    return {
      ...base,
      signedIn: false,
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

function rpcError(error: unknown): OrcaRpcResponse {
  if (error instanceof OrcaCliError) {
    return {
      ok: false,
      status: error.code === 'cli-missing' || error.code === 'no-chat' ? 404 : 502,
      code: error.code,
      message: error.message
    }
  }
  return {
    ok: false,
    status: 500,
    message: error instanceof Error ? error.message : String(error)
  }
}

async function runOrcaRpc(req: OrcaRpcRequest): Promise<OrcaRpcResponse> {
  const account = getOrcaAccount(req.accountId)
  if (!account) {
    return { ok: false, status: 401, code: 'not-configured', message: 'Orca account is not configured' }
  }
  const client = clientFor(account)
  try {
    switch (req.op) {
      case 'status':
        return { ok: true, data: await client.status() }
      case 'listBots':
        return { ok: true, data: await client.listBots() }
      case 'listChats':
        return { ok: true, data: await client.listChats(req.botName?.trim() || account.botName) }
      case 'getHistory':
        return { ok: true, data: await client.getHistory(account.botName) }
      case 'stopRun': {
        activeRuns.get(req.accountId)?.abort()
        activeRuns.delete(req.accountId)
        return { ok: true, data: { stopped: true } }
      }
      case 'sendMessage': {
        const requestId = req.requestId || createId('orcareq')
        const controller = new AbortController()
        activeRuns.set(req.accountId, controller)
        broadcast({
          type: 'activity',
          accountId: req.accountId,
          requestId,
          activityCode: 'orca-waiting',
          activityText: `Waiting for ${account.botName}`,
          busy: true
        })
        try {
          const result = await client.sendAndWait({
            botName: account.botName,
            sessionId: req.sessionId,
            text: req.text,
            waitTimeoutSeconds: req.waitTimeoutSeconds,
            signal: controller.signal,
            onAccepted: () => broadcast({ type: 'accepted', accountId: req.accountId, requestId })
          })
          if (result.replyText) {
            broadcast({
              type: 'stream',
              accountId: req.accountId,
              requestId,
              conversationId: req.botId,
              sessionId: result.sessionId,
              messageId: createId('orcam'),
              text: result.replyText,
              done: true
            })
          }
          return {
            ok: true,
            data: {
              messageId: result.requestId || createId('orcam'),
              sessionId: result.sessionId,
              replyText: result.replyText,
              noReply: result.noReply,
              waitOutcome: result.waitOutcome
            }
          }
        } finally {
          if (activeRuns.get(req.accountId) === controller) activeRuns.delete(req.accountId)
          broadcast({
            type: 'activity',
            accountId: req.accountId,
            requestId,
            activityCode: 'orca-idle',
            busy: false
          })
        }
      }
    }
  } catch (error) {
    return rpcError(error)
  }
}

export function cancelAllOrcaRuns(accountId: string): void {
  if (accountId === '*') {
    for (const controller of activeRuns.values()) controller.abort()
    activeRuns.clear()
    return
  }
  activeRuns.get(accountId)?.abort()
  activeRuns.delete(accountId)
}

export function registerOrcaIpc(): void {
  if (registered) return
  registered = true

  ipcMain.handle(
    ORCA_CHANNELS.detectLocal,
    async (_event, request?: unknown): Promise<OrcaLocalDetection> => {
      const req = (typeof request === 'object' && request !== null ? request : {}) as {
        binaryPath?: unknown
        environment?: unknown
      }
      const binaryPath = typeof req.binaryPath === 'string' ? req.binaryPath.trim() || undefined : undefined
      const environment =
        typeof req.environment === 'string' ? req.environment.trim() || undefined : undefined
      const client = new OrcaCliClient({ binaryPath, environment })
      try {
        const [status, bots] = await Promise.all([client.status(), client.listBots()])
        return {
          reachable: true,
          binaryPath: resolveOrcaBinary({ binaryPath }),
          environment,
          version: status.version,
          bots
        }
      } catch (error) {
        return {
          reachable: false,
          binaryPath: resolveOrcaBinary({ binaryPath }),
          environment,
          bots: [],
          error: error instanceof Error ? error.message : String(error)
        }
      }
    }
  )

  ipcMain.handle(ORCA_CHANNELS.configure, async (_event, request: unknown): Promise<OrcaAuthStatus> => {
    if (typeof request !== 'object' || request === null) {
      throw new TypeError('Invalid orca configure request')
    }
    const req = request as OrcaConfigureRequest
    const accountId = typeof req.accountId === 'string' ? req.accountId.trim() : ''
    const botName = typeof req.botName === 'string' ? req.botName.trim() : ''
    if (!accountId) throw new TypeError('accountId required')
    if (!botName) throw new TypeError('botName required')
    const account = saveOrcaAccount({
      accountId,
      binaryPath: typeof req.binaryPath === 'string' ? req.binaryPath.trim() || undefined : undefined,
      environment: typeof req.environment === 'string' ? req.environment.trim() || undefined : undefined,
      botName,
      displayName: typeof req.displayName === 'string' ? req.displayName.trim() || undefined : undefined,
      updatedAtMs: Date.now()
    })
    const status = await statusFor(accountId)
    broadcast({
      type: 'login',
      accountId,
      signedIn: status.signedIn,
      ...(status.signedIn
        ? { handle: status.handle, displayName: status.displayName }
        : {})
    } as OrcaMainEvent)
    void account
    return status
  })

  ipcMain.handle(ORCA_CHANNELS.authStatus, async (_event, accountId: unknown): Promise<OrcaAuthStatus> => {
    return statusFor(typeof accountId === 'string' ? accountId : '')
  })

  ipcMain.handle(ORCA_CHANNELS.listAccounts, async (): Promise<OrcaAuthStatus[]> => {
    return Promise.all(listOrcaAccounts().map((account) => statusFor(account.accountId, false)))
  })

  ipcMain.handle(ORCA_CHANNELS.clearAuth, async (_event, accountId: unknown): Promise<OrcaAuthStatus> => {
    const id = typeof accountId === 'string' ? accountId : ''
    cancelAllOrcaRuns(id)
    clearOrcaAccount(id)
    broadcast({ type: 'login', accountId: id, signedIn: false })
    return { accountId: id, signedIn: false }
  })

  ipcMain.handle(ORCA_CHANNELS.rpc, async (_event, request: unknown): Promise<OrcaRpcResponse> => {
    if (typeof request !== 'object' || request === null) {
      return { ok: false, status: 400, message: 'Invalid orca rpc request' }
    }
    return runOrcaRpc(request as OrcaRpcRequest)
  })
}
