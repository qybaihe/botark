import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

vi.mock('@main/grok/grokRpc', () => ({
  runGrokRpc: vi.fn(async (req: { op: string; method?: string }) => {
    if (req.op === 'listAgents') return { ok: true, data: { agents: [{ agentId: 'agent-research', name: 'Research Bot' }] } }
    if (req.method === 'StartFreshGrokBotConversation') return { ok: true, data: { sessionId: 'sess_e2e' } }
    if (req.op === 'sendUserMessage') return { ok: true }
    if (req.op === 'watchUntilReply') return { ok: true, data: { messages: [{ text: 'grok:ok' }] } }
    return { ok: true, data: {} }
  })
}))

vi.mock('@main/grok/grokSandAuth', () => ({
  listGrokAccountIds: () => ['acc-1'],
  loadGrokCredential: async () => ({ tokens: { accessToken: 'tok', selectedTeamId: 'team-1' } }),
  extractAccountHandleFromJwt: () => 'alice@example.com'
}))

const qwenComplete = vi.hoisted(() => vi.fn())
vi.mock('@main/qwen/qwenStore', () => ({ listAccounts: () => ['qwen_1'] }))
vi.mock('@main/qwen/qwenClient', () => ({ isolatedQwenComplete: qwenComplete }))
vi.mock('@main/gemini/geminiStore', () => ({ listAccounts: () => [] }))
vi.mock('@main/doubao/doubaoStore', () => ({ listAccounts: () => [] }))

import { adapterRegistry } from '@adapters/registry'
import type { IncomingMessage, OutgoingMessage, PlatformAdapter, SendReceipt } from '@adapters/types'
import {
  registerDispatchMcpIpc,
  resetDispatchMcpForTests,
  setDispatchApprovalTimeoutMs,
  setDispatchTunnelEnabled,
  stopDispatchConnector
} from '@main/mcp/dispatchIpc'
import { resetDispatchRuntimeForTests } from '@main/mcp/dispatchRuntimeBridge'
import {
  DISPATCH_MCP_CHANNEL,
  DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL,
  DISPATCH_MCP_RUNTIME_RESULT_CHANNEL,
  type DispatchMcpRequest,
  type DispatchMcpStateView,
  type DispatchRendererRuntimeRequest
} from '@shared/dispatchMcp'
import type { CollabRoom } from '@/rooms/model'
import { flushRoomPersistence, stopRoom, useRooms } from '@/rooms/roomStore'
import { handleDispatchRuntimeRequest } from '@/services/dispatchRuntimeBridge'
import { useBotStore } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import type { Bot } from '@/types'

function ipc(request: DispatchMcpRequest): Promise<DispatchMcpStateView> {
  return electronHarness.invokeIpc(DISPATCH_MCP_CHANNEL, request)
}

async function connectMcp(url: string, token: string): Promise<Client> {
  const client = new Client({ name: 'e2e-multi-target-caller', version: '1.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }
    })
  )
  return client
}

function parseResult(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function buildRooms(): CollabRoom[] {
  return [
    {
      id: 'room-squad',
      title: 'Launch Squad',
      mode: 'auto',
      limit: 4,
      brief: '',
      members: [{ botId: 'alpha', name: 'Alpha', platform: 'qwen', accountId: 'acc_alpha', cursor: 0 }],
      messages: [{ id: 'old-1', author: 'Alpha', authorBotId: 'alpha', text: 'EARLIER PRIVATE HISTORY', createdAt: 1 }]
    },
    {
      id: 'room-secret',
      title: 'Secret Room',
      mode: 'auto',
      limit: 4,
      brief: '',
      members: [{ botId: 'beta', name: 'Beta', platform: 'qwen', accountId: 'acc_beta', cursor: 0 }],
      messages: [{ id: 'sec-1', author: 'Beta', authorBotId: 'beta', text: 'OTHER ROOM SECRET', createdAt: 1 }]
    },
    {
      id: 'room-gemini-web',
      title: 'Gemini Web Room',
      mode: 'auto',
      limit: 4,
      brief: '',
      members: [{ botId: 'gw', name: 'GeminiWeb', platform: 'gemini-web', accountId: 'acc_gw', cursor: 0 }],
      messages: []
    }
  ]
}

describe('E2E: Dispatch MCP delegation to collaboration rooms and stateless API bots (#376)', () => {
  const clients: Client[] = []
  let win: ReturnType<typeof electronHarness.ensurePrimaryWindow>
  let originalSend: ((channel: string, ...args: unknown[]) => void) | undefined
  let adapterSpy: ReturnType<typeof vi.spyOn> | undefined

  beforeEach(() => {
    // `registerDispatchMcpIpc` is idempotent per process, so keep its handler across tests.
    electronHarness.reset({ preserveIpcHandlers: true })
    resetDispatchMcpForTests()
    resetDispatchRuntimeForTests()
    qwenComplete.mockReset()
    useOutboxStore.setState({ available: false, hydrated: true, queues: {}, forceSendIds: new Set<string>(), error: null })
    useRooms.setState({
      rooms: buildRooms(),
      speakers: {},
      errors: {},
      roundLimitPauses: {},
      slackDestinations: {},
      liveReplies: {},
      turnProgress: {}
    })
    useBotStore.setState({
      bots: [
        { id: 'alpha', name: 'Alpha', platformId: 'qwen', accountIds: ['acc_alpha'], activeAccountId: 'acc_alpha' } as Bot,
        { id: 'beta', name: 'Beta', platformId: 'qwen', accountIds: ['acc_beta'], activeAccountId: 'acc_beta' } as Bot,
        { id: 'gw', name: 'GeminiWeb', platformId: 'gemini-web', accountIds: ['acc_gw'], activeAccountId: 'acc_gw' } as Bot
      ],
      accounts: {}
    })
    win = electronHarness.ensurePrimaryWindow()

    // Wire main -> renderer runtime requests to the real renderer handler backed by the real roomStore.
    originalSend = win.webContents.send.bind(win.webContents)
    win.webContents.send = (channel: string, ...args: unknown[]) => {
      originalSend?.(channel, ...args)
      if (channel !== DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL) return
      const [requestId, request] = args as [string, DispatchRendererRuntimeRequest]
      void handleDispatchRuntimeRequest(request).then((response) => {
        electronHarness.ipcListeners.get(DISPATCH_MCP_RUNTIME_RESULT_CHANNEL)?.(
          { sender: win.webContents, senderFrame: win.webContents.mainFrame },
          requestId,
          response
        )
      })
    }

    setDispatchTunnelEnabled(false)
    setDispatchApprovalTimeoutMs(60_000)
    registerDispatchMcpIpc(() => win as unknown as Electron.BrowserWindow)
  })

  afterEach(async () => {
    if (originalSend) win.webContents.send = originalSend
    for (const client of clients.splice(0)) await client.close().catch(() => undefined)
    await stopDispatchConnector()
    resetDispatchMcpForTests()
    resetDispatchRuntimeForTests()
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    adapterSpy?.mockRestore()
    adapterSpy = undefined
    setDispatchApprovalTimeoutMs(60_000)
  })

  afterAll(() => {
    electronHarness.cleanup()
  })

  it('delegates to an allowlisted room (real room loop) and a stateless Qwen bot, refusing out-of-scope and Fo targets', async () => {
    const roomSent: OutgoingMessage[] = []
    let emit!: (msg: IncomingMessage) => void
    adapterSpy = vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      getStatus: () => 'online',
      onMessage: (listener: typeof emit) => {
        emit = listener
        return () => undefined
      },
      sendMessage: async (msg: OutgoingMessage): Promise<SendReceipt> => {
        roomSent.push(msg)
        emit({ ...msg, id: `r_${roomSent.length}`, text: '[FINAL] Launch checklist ready', createdAt: Date.now() })
        return { messageId: `receipt_${roomSent.length}`, acceptedAt: Date.now() }
      }
    } as unknown as PlatformAdapter)
    qwenComplete.mockImplementation(async (_accountId: string, task: string) => `qwen:${task}`)

    await ipc({
      op: 'setAllowlist',
      targets: [
        { accountId: 'acc-1', agentId: 'agent-research' },
        { kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' },
        { kind: 'room', roomId: 'room-squad' },
        // Even if persisted into the allowlist, a Gemini Web room must stay hidden and refused (B1).
        { kind: 'room', roomId: 'room-gemini-web' }
      ]
    })
    await ipc({ op: 'setCategoryPolicy', category: 'send', policy: 'allow' })
    const started = await ipc({ op: 'start' })
    expect(started.runtime.running).toBe(true)
    const client = await connectMcp(started.runtime.mcpUrl!, started.token!)
    clients.push(client)

    // list_agents surfaces all three target kinds with metadata; un-allowlisted and Gemini Web rooms stay hidden.
    const listed = parseResult(await client.callTool({ name: 'list_agents', arguments: {} }))
    const agents = listed['agents'] as Array<{ id: string; kind: string; platform: string }>
    expect(agents.map((a) => ({ id: a.id, kind: a.kind, platform: a.platform }))).toEqual([
      { id: 'acc-1:agent-research', kind: 'bot', platform: 'grok' },
      { id: 'bot:qwen:qwen_1', kind: 'bot', platform: 'qwen' },
      { id: 'room:room-squad', kind: 'room', platform: 'room' }
    ])
    expect(JSON.stringify(listed)).not.toContain('room-secret')
    expect(JSON.stringify(listed)).not.toContain('room-gemini-web')

    // Execution-layer refusal: a persisted Gemini Web room target fails with zero adapter sends.
    const gwRoomRes = parseResult(
      await client.callTool({
        name: 'delegate_task',
        arguments: { agent_id: 'room:room-gemini-web', task: 'Browse the web' }
      })
    )
    expect(gwRoomRes['status']).toBe('failed')
    expect(String(gwRoomRes['error'])).toMatch(/excluded from external dispatch delegation/)
    expect(roomSent).toHaveLength(0)
    expect(useRooms.getState().rooms.find((r) => r.id === 'room-gemini-web')!.messages).toHaveLength(0)

    // Room delegation runs through the real room loop and returns only post-delegation replies.
    const roomRes = parseResult(
      await client.callTool({
        name: 'delegate_task',
        arguments: { agent_id: 'room:room-squad', task: 'Draft the launch checklist' }
      })
    )
    expect(roomRes['status']).toBe('completed')
    expect(roomRes['result']).toBe('Alpha: [FINAL] Launch checklist ready')
    expect(roomSent).toHaveLength(1)
    expect(roomSent[0]!.text).toContain('Draft the launch checklist')
    const roomJson = JSON.stringify(roomRes)
    expect(roomJson).not.toContain('EARLIER PRIVATE HISTORY')
    expect(roomJson).not.toContain('OTHER ROOM SECRET')
    // Other room transcripts are untouched.
    expect(useRooms.getState().rooms.find((r) => r.id === 'room-secret')!.messages).toHaveLength(1)

    // Stateless Qwen bot delegation uses the isolated completion path.
    const qwenRes = parseResult(
      await client.callTool({
        name: 'delegate_task',
        arguments: { agent_id: 'bot:qwen:qwen_1', task: 'Translate hello to French' }
      })
    )
    expect(qwenRes).toMatchObject({ status: 'completed', result: 'qwen:Translate hello to French' })
    expect(qwenComplete).toHaveBeenCalledWith('qwen_1', 'Translate hello to French', expect.any(AbortSignal))

    // Out-of-scope room and excluded Fo platform are refused.
    for (const agentId of ['room:room-secret', 'bot:fo:fo_1']) {
      const res = await client.callTool({ name: 'delegate_task', arguments: { agent_id: agentId, task: 'Nope' } })
      expect(res.isError).toBe(true)
      expect(parseResult(res)['error']).toBe('agent_not_allowed')
    }
    const audit = (await ipc({ op: 'listAuditLog' })).auditLog ?? []
    expect(audit.filter((e) => e.decision === 'out_of_scope').map((e) => e.target).sort()).toEqual([
      'bot:fo:fo_1',
      'room:room-secret'
    ])
  })

  it('aborts an in-flight stateless bot delegation and room delegation when the token is revoked', async () => {
    const qwenStarted = deferred<void>()
    let qwenSignal: AbortSignal | undefined
    qwenComplete.mockImplementation((_accountId: string, _task: string, signal: AbortSignal) => {
      qwenSignal = signal
      qwenStarted.resolve()
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      })
    })
    const roomStarted = deferred<void>()
    let emit!: (msg: IncomingMessage) => void
    adapterSpy = vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      getStatus: () => 'online',
      onMessage: (listener: typeof emit) => {
        emit = listener
        return () => undefined
      },
      sendMessage: (msg: OutgoingMessage): Promise<SendReceipt> => {
        roomStarted.resolve()
        return new Promise<SendReceipt>((_resolve, reject) => {
          msg.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        })
      }
    } as unknown as PlatformAdapter)
    void emit

    await ipc({
      op: 'setAllowlist',
      targets: [
        { kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' },
        { kind: 'room', roomId: 'room-squad' }
      ]
    })
    await ipc({ op: 'setCategoryPolicy', category: 'send', policy: 'allow' })
    const issuedQwen = await ipc({ op: 'issueToken', label: 'Qwen token', targets: [{ kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' }] })
    const issuedRoom = await ipc({ op: 'issueToken', label: 'Room token', targets: [{ kind: 'room', roomId: 'room-squad' }] })
    const started = await ipc({ op: 'start' })
    const qwenClient = await connectMcp(started.runtime.mcpUrl!, issuedQwen.issuedToken!.token)
    const roomClient = await connectMcp(started.runtime.mcpUrl!, issuedRoom.issuedToken!.token)
    clients.push(qwenClient, roomClient)

    const inflightQwen = qwenClient.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'bot:qwen:qwen_1', task: 'Long completion' }
    })
    await qwenStarted.promise
    await ipc({ op: 'revokeToken', tokenId: issuedQwen.issuedToken!.id })
    expect(qwenSignal?.aborted).toBe(true)
    await expect(inflightQwen).rejects.toThrow(/token_revoked|401/)

    const inflightRoom = roomClient.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'room:room-squad', task: 'Long room task' }
    })
    await roomStarted.promise
    await ipc({ op: 'revokeToken', tokenId: issuedRoom.issuedToken!.id })
    await expect(inflightRoom).rejects.toThrow(/token_revoked|401/)
    // The room run was stopped and is no longer busy.
    await vi.waitFor(() => expect(useRooms.getState().speakers['room-squad']).toBeUndefined())
  })
})
