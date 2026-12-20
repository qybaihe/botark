import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { FO_CHANNELS } from '@shared/ipc'
import type {
  FoAskRequest,
  FoConfigureRequest,
  FoConversationRequest,
  FoReplyRequest
} from '@shared/fo'
import {
  foAsk,
  foAuthStatus,
  foClearAuth,
  foConfigure,
  foGetConversation,
  foListAccounts,
  foListConversations,
  foReply
} from './foClient'

let registered = false

export function registerFoIpc(getWindow: () => BrowserWindow | null): void {
  if (registered) return
  registered = true
  const guard = (event: IpcMainInvokeEvent): void => {
    const win = getWindow()
    if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error('Desktop window required')
    }
  }
  const handle = (channel: string, listener: (event: IpcMainInvokeEvent, ...args: never[]) => unknown): void => {
    ipcMain.handle(channel, (event, ...args) => {
      guard(event)
      return (listener as (event: IpcMainInvokeEvent, ...rest: unknown[]) => unknown)(event, ...args)
    })
  }
  const accountIdOf = (request: { accountId?: unknown } | null | undefined): string => {
    const accountId = request && typeof request.accountId === 'string' ? request.accountId : ''
    if (!accountId) throw new TypeError('accountId must be a string')
    return accountId
  }

  handle(FO_CHANNELS.authStatus, (_event, accountId: unknown) => {
    if (typeof accountId !== 'string' || !accountId) throw new TypeError('accountId must be a string')
    return foAuthStatus(accountId)
  })
  handle(FO_CHANNELS.listAccounts, () => foListAccounts())
  handle(FO_CHANNELS.configure, (_event, request: FoConfigureRequest) => {
    const accountId = accountIdOf(request)
    const apiKey = typeof request?.apiKey === 'string' ? request.apiKey : ''
    return foConfigure(accountId, apiKey, request?.displayName)
  })
  handle(FO_CHANNELS.clearAuth, (_event, accountId: unknown) => {
    if (typeof accountId !== 'string' || !accountId) throw new TypeError('accountId must be a string')
    return foClearAuth(accountId)
  })
  handle(FO_CHANNELS.ask, (_event, request: FoAskRequest) => {
    const accountId = accountIdOf(request)
    const text = typeof request?.text === 'string' ? request.text : ''
    if (!text.trim()) throw new TypeError('text must be a non-empty string')
    return foAsk(accountId, text, {
      conversationId: request?.conversationId,
      newConversation: request?.newConversation
    })
  })
  handle(FO_CHANNELS.reply, (_event, request: FoReplyRequest) => {
    const accountId = accountIdOf(request)
    return foReply(accountId, {
      conversationId: request?.conversationId,
      waitSeconds: request?.waitSeconds
    })
  })
  handle(FO_CHANNELS.listConversations, (_event, accountId: unknown) => {
    if (typeof accountId !== 'string' || !accountId) throw new TypeError('accountId must be a string')
    return foListConversations(accountId)
  })
  handle(FO_CHANNELS.getConversation, (_event, request: FoConversationRequest) => {
    const accountId = accountIdOf(request)
    const conversationId = typeof request?.conversationId === 'string' ? request.conversationId : ''
    if (!conversationId) throw new TypeError('conversationId must be a string')
    return foGetConversation(accountId, conversationId)
  })
}
