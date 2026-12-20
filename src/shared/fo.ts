/** Types shared by the Fo (Wajo) adapter, preload bridge and main-process client. */

export interface FoAuthStatus {
  accountId: string
  signedIn: boolean
  displayName?: string
  handle?: string
  detail?: string
  /** Last Fo conversation used by this account, to continue the thread. */
  conversationId?: string
}

export interface FoConfigureRequest {
  accountId: string
  /** Wajo API key (`wak_…`). Sent once to Main and stored in the encrypted vault. */
  apiKey: string
  displayName?: string
}

export interface FoAskRequest {
  accountId: string
  text: string
  /** Continue an existing Fo conversation; omit to reuse the account's last one. */
  conversationId?: string
  /** Start a fresh Fo conversation instead of continuing. */
  newConversation?: boolean
}

export type FoTurnStatus = 'working' | 'complete' | 'failed'

export type FoAskResult =
  | {
      ok: true
      status: FoTurnStatus
      conversationId?: string
      /** Final reply text when complete; one-line progress while working. */
      reply?: string
    }
  | { ok: false; status: number; message: string }

export interface FoReplyRequest {
  accountId: string
  conversationId?: string
  /** Server-side wait, 0-40 seconds. */
  waitSeconds?: number
}

export interface FoConversationView {
  id: string
  title?: string
  channel?: string
  updatedAt?: string
}

export type FoConversationsResult =
  | { ok: true; conversations: FoConversationView[] }
  | { ok: false; status: number; message: string }

export interface FoMessageView {
  id: string
  role: string
  content: string
  createdAt?: string
}

export interface FoConversationRequest {
  accountId: string
  conversationId: string
}

export type FoConversationResult =
  | { ok: true; conversation: FoConversationView; messages: FoMessageView[] }
  | { ok: false; status: number; message: string }
