import { describe, expect, it, vi } from 'vitest'
import {
  OrcaCliClient,
  OrcaCliError,
  defaultOrcaBinary,
  resolveOrcaBinary,
  parseOrcaBotList,
  parseOrcaChatList,
  parseOrcaHistory,
  parseOrcaReadReply,
  parseOrcaSendReceipt,
  parseOrcaStatus,
  parseOrcaWait,
  type OrcaRunner
} from './orcaClient'

describe('parseOrcaBotList (assumed CLI schema)', () => {
  it('parses a bare array of bot objects', () => {
    expect(
      parseOrcaBotList([
        { name: 'scout', id: 'bot-1', model: 'anthropic/claude', description: 'Reviews PRs' },
        { name: 'ops' }
      ])
    ).toEqual([
      { name: 'scout', id: 'bot-1', model: 'anthropic/claude', description: 'Reviews PRs' },
      { name: 'ops', id: undefined, model: undefined, description: undefined }
    ])
  })

  it('parses wrapped { bots: [...] } and string entries', () => {
    expect(parseOrcaBotList({ bots: ['scout', { id: 'ops' }] })).toEqual([
      { name: 'scout' },
      { name: 'ops', id: 'ops', model: undefined, description: undefined }
    ])
  })

  it('parses a { result: [...] } envelope and ignores junk', () => {
    expect(parseOrcaBotList({ ok: true, result: [{ name: 'scout' }, 42, null, {}] })).toEqual([
      { name: 'scout', id: undefined, model: undefined, description: undefined }
    ])
    expect(parseOrcaBotList(undefined)).toEqual([])
    expect(parseOrcaBotList('nope')).toEqual([])
  })
})

describe('parseOrcaChatList (assumed CLI schema)', () => {
  it('parses chats with session ids and strips the orca_session_id: prefix', () => {
    expect(
      parseOrcaChatList({
        chats: [
          {
            id: 'chat-1',
            orcaSessionId: 'orca_session_id:abc-123',
            title: 'PR review',
            updatedAt: '2026-12-13T10:00:00Z'
          }
        ]
      })
    ).toEqual([
      { id: 'chat-1', sessionId: 'abc-123', title: 'PR review', updatedAt: '2026-12-13T10:00:00Z' }
    ])
  })

  it('accepts snake_case fields and bare arrays', () => {
    expect(parseOrcaChatList([{ chat_id: 'c2', session_id: 's2', updated_at: 123 }])).toEqual([
      { id: 'c2', sessionId: 's2', title: undefined, updatedAt: 123 }
    ])
  })
})

describe('status / send / wait / read parsers (assumed CLI schema)', () => {
  it('parses status version/host variants', () => {
    expect(parseOrcaStatus({ version: '1.2.3', hostname: 'mac-mini' })).toEqual({
      version: '1.2.3',
      host: 'mac-mini'
    })
    expect(parseOrcaStatus(null)).toEqual({})
  })

  it('parses send receipts', () => {
    expect(parseOrcaSendReceipt({ accepted: true, requestId: 'req-1' })).toEqual({
      requestId: 'req-1',
      accepted: true
    })
    expect(parseOrcaSendReceipt({ status: 'accepted', request_id: 'req-2' })).toEqual({
      requestId: 'req-2',
      accepted: true
    })
    // Verified v1.4.305 shape: requestId nested under receipt/mutation.
    expect(
      parseOrcaSendReceipt({
        id: 'envelope-id',
        ok: true,
        result: {
          status: 'accepted',
          receipt: { kind: 'chat', orcaSessionId: 's1', requestId: 'req-3', delivery: 'admitted_submitted' },
          mutation: { requestId: 'req-3', replayed: false }
        },
        _meta: { runtimeId: 'r1' }
      })
    ).toEqual({ requestId: 'req-3', accepted: true })
    expect(parseOrcaSendReceipt({})).toEqual({ requestId: undefined, accepted: false })
  })

  it('parses documented wait outcomes and exit codes', () => {
    expect(parseOrcaWait({ outcome: 'done', detail: 'success' }, 0).outcome).toBe('done')
    expect(parseOrcaWait({ outcome: 'timed_out' }, 2).outcome).toBe('timed_out')
    expect(parseOrcaWait({ status: 'refused' }, 1).outcome).toBe('refused')
    expect(parseOrcaWait(undefined, 0).outcome).toBe('done')
    expect(parseOrcaWait(undefined, 2).outcome).toBe('timed_out')
    expect(parseOrcaWait({ outcome: 'done', reply: 'hello' }, 0).replyText).toBe('hello')
  })

  it('extracts the latest assistant reply from agent read', () => {
    expect(
      parseOrcaReadReply({
        messages: [
          { role: 'user', text: 'hi' },
          { role: 'assistant', text: 'first' },
          { role: 'user', text: 'again' },
          { role: 'assistant', content: 'latest reply' }
        ]
      })
    ).toBe('latest reply')
    expect(parseOrcaReadReply({ reply: 'direct' })).toBe('direct')
    expect(parseOrcaReadReply({ messages: [{ role: 'user', text: 'hi' }] })).toBeUndefined()
  })

  it('parses verified agent read entries into history, skipping tools and NO_REPLY', () => {
    // Verified v1.4.305 shape (sanitized): entries mix tool + message kinds,
    // messages carry only role/text — no ids or timestamps.
    const fixture = {
      id: 'envelope-id',
      ok: true,
      result: {
        orcaSessionId: 'chat-home',
        kind: 'chat',
        agent: 'claude',
        source: 'chat',
        entries: [
          { kind: 'tool', name: 'Bash', state: 'completed' },
          { kind: 'message', role: 'user', text: 'hello' },
          { kind: 'message', role: 'assistant', text: 'Hello. Nothing needs you right now.' },
          { kind: 'message', role: 'assistant', text: 'NO_REPLY' },
          { kind: 'message', role: 'user', text: 'hello' },
          { kind: 'message', role: 'system', text: 'ignored' },
          { kind: 'message', role: 'assistant', text: '  ' }
        ]
      },
      _meta: { runtimeId: 'runtime-1' }
    }
    const history = parseOrcaHistory(fixture, 'chat-home')
    expect(history.map(({ role, text }) => ({ role, text }))).toEqual([
      { role: 'user', text: 'hello' },
      { role: 'assistant', text: 'Hello. Nothing needs you right now.' },
      { role: 'user', text: 'hello' }
    ])
    // Stable, unique ids across re-reads; identical texts get occurrences.
    expect(new Set(history.map((m) => m.id)).size).toBe(3)
    expect(parseOrcaHistory(fixture, 'chat-home').map((m) => m.id)).toEqual(history.map((m) => m.id))
    expect(history.every((m) => m.createdAt === undefined)).toBe(true)
    expect(parseOrcaHistory(undefined)).toEqual([])
  })

  it('keeps CLI ids/timestamps when entries carry them', () => {
    expect(
      parseOrcaHistory({
        entries: [
          { kind: 'message', id: 'm1', role: 'user', text: 'hi', createdAt: 1797169334976 },
          { kind: 'message', role: 'assistant', text: 'yo', timestamp: 1797169335 }
        ]
      })
    ).toMatchObject([
      { id: 'orca_m1', role: 'user', text: 'hi', createdAt: 1797169334976 },
      { role: 'assistant', text: 'yo', createdAt: 1797169335000 }
    ])
  })
})

function fakeRunner(
  handler: (args: string[]) => { stdout?: string; stderr?: string; exitCode?: number }
): { runner: OrcaRunner; calls: Array<{ binary: string; args: string[] }> } {
  const calls: Array<{ binary: string; args: string[] }> = []
  const runner: OrcaRunner = async (binary, args) => {
    calls.push({ binary, args })
    const res = handler(args)
    return { stdout: res.stdout ?? '', stderr: res.stderr ?? '', exitCode: res.exitCode ?? 0 }
  }
  return { runner, calls }
}

describe('verified Orca v1.4.305 envelope', () => {
  it('parses bot list under { id, ok, result: { bots }, _meta }', () => {
    expect(
      parseOrcaBotList({
        id: 'req-1',
        ok: true,
        result: {
          bots: [
            { id: 'bot-1', name: 'Orcy', agent: 'claude', paused: false, specialty: 'General assistant', chats: { count: 3, home: true } },
            { id: 'bot-2', name: 'Richy', agent: 'grok', specialty: 'Research' }
          ]
        },
        _meta: { runtimeId: 'rt-1' }
      })
    ).toEqual([
      { name: 'Orcy', id: 'bot-1', model: 'claude', description: 'General assistant' },
      { name: 'Richy', id: 'bot-2', model: 'grok', description: 'Research' }
    ])
  })

  // Verified 2026-12-13: `orca bot chats --bot Orcy --environment mini`.
  // The most recent chat was an automation thread; the owner's Home chat
  // (home: true) was older. Sending to most-recent put the user's message
  // into the automation thread and surfaced a literal NO_REPLY.
  const verifiedChats = {
    id: 'req-2',
    ok: true,
    result: {
      bot: 'Orcy',
      chats: [
        {
          id: 'chat-automation',
          title: 'Tidy workspaces: only running in progress run 1690',
          lastActivityAt: 1797169789286,
          lastAsked: 'hello',
          lastSaid: 'NO_REPLY',
          home: false,
          self: false,
          closed: false
        },
        {
          id: 'chat-home',
          title: 'Home',
          lastActivityAt: 1797169334976,
          lastAsked: 'Check the rollout',
          lastSaid: 'Still on the previous version.',
          home: true,
          homeOf: 'owner',
          self: false,
          closed: false
        },
        {
          id: 'chat-closed-home',
          title: 'Home (old)',
          lastActivityAt: 1797169900000,
          home: true,
          self: false,
          closed: true
        }
      ]
    },
    _meta: { runtimeId: 'rt-1' }
  }

  it('parses bot chats under { id, ok, result: { bot, chats }, _meta }', () => {
    expect(parseOrcaChatList(verifiedChats)).toEqual([
      {
        id: 'chat-automation',
        sessionId: undefined,
        title: 'Tidy workspaces: only running in progress run 1690',
        updatedAt: 1797169789286,
        home: false,
        closed: false
      },
      {
        id: 'chat-home',
        sessionId: undefined,
        title: 'Home',
        updatedAt: 1797169334976,
        home: true,
        closed: false
      },
      {
        id: 'chat-closed-home',
        sessionId: undefined,
        title: 'Home (old)',
        updatedAt: 1797169900000,
        home: true,
        closed: true
      }
    ])
  })

  it('resolveBotSession prefers the open Home chat over newer automation threads', async () => {
    const { runner, calls } = fakeRunner(() => ({ stdout: JSON.stringify(verifiedChats) }))
    const client = new OrcaCliClient({ environment: 'mini' }, runner)
    await expect(client.resolveBotSession('Orcy')).resolves.toBe('chat-home')
    expect(calls[0]?.args).toEqual(['bot', 'chats', '--bot', 'Orcy', '--environment', 'mini', '--json'])
  })

  it('getHistory resolves Home then reads its transcript', async () => {
    const { runner, calls } = fakeRunner((args) => {
      if (args[1] === 'chats') return { stdout: JSON.stringify(verifiedChats) }
      if (args[1] === 'read') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              orcaSessionId: 'chat-home',
              entries: [
                { kind: 'tool', name: 'Bash', state: 'completed' },
                { kind: 'message', role: 'user', text: 'status?' },
                { kind: 'message', role: 'assistant', text: 'All green.' }
              ]
            }
          })
        }
      }
      throw new Error(`unexpected args ${args.join(' ')}`)
    })
    const client = new OrcaCliClient({ environment: 'mini' }, runner)
    const history = await client.getHistory('Orcy')
    expect(history.sessionId).toBe('chat-home')
    expect(history.messages.map((m) => m.text)).toEqual(['status?', 'All green.'])
    expect(calls[1]?.args).toEqual([
      'agent', 'read', 'orca_session_id:chat-home', '--environment', 'mini', '--json'
    ])
  })
})

describe('OrcaCliClient', () => {
  it('defaults the binary name per platform', () => {
    expect(defaultOrcaBinary('darwin')).toBe('orca')
    expect(defaultOrcaBinary('win32')).toBe('orca')
    expect(defaultOrcaBinary('linux')).toBe('orca-ide')
  })

  it('probes well-known locations when no binary path is set (GUI PATH)', () => {
    const only = (path: string) => (candidate: string) => candidate === path
    expect(resolveOrcaBinary({}, only('/usr/local/bin/orca'), 'darwin', '/Users/r')).toBe(
      '/usr/local/bin/orca'
    )
    expect(
      resolveOrcaBinary({}, only('/Users/r/.local/bin/orca'), 'darwin', '/Users/r')
    ).toBe('/Users/r/.local/bin/orca')
    expect(resolveOrcaBinary({}, () => false, 'darwin', '/Users/r')).toBe('orca')
    expect(resolveOrcaBinary({ binaryPath: ' /opt/orca ' }, () => true, 'darwin', '/Users/r')).toBe(
      '/opt/orca'
    )
  })

  it('runs bot list with --json and --environment, without a shell', async () => {
    const { runner, calls } = fakeRunner(() => ({ stdout: JSON.stringify([{ name: 'scout' }]) }))
    const client = new OrcaCliClient({ binaryPath: '/opt/orca', environment: 'mac-mini' }, runner)
    await expect(client.listBots()).resolves.toEqual([
      { name: 'scout', id: undefined, model: undefined, description: undefined }
    ])
    expect(calls).toEqual([
      { binary: '/opt/orca', args: ['bot', 'list', '--environment', 'mac-mini', '--json'] }
    ])
  })

  it('surfaces CLI-missing, non-zero exit, and invalid JSON distinctly', async () => {
    const missing = new OrcaCliClient({}, async () => {
      throw new OrcaCliError('cli-missing', 'Orca CLI not found')
    })
    await expect(missing.status()).rejects.toMatchObject({ code: 'cli-missing' })

    const { runner: failRunner } = fakeRunner(() => ({
      stdout: JSON.stringify({ error: 'runtime not running' }),
      exitCode: 1
    }))
    await expect(new OrcaCliClient({}, failRunner).status()).rejects.toMatchObject({
      code: 'cli-failed',
      exitCode: 1
    })

    const { runner: junkRunner } = fakeRunner(() => ({ stdout: 'not json at all' }))
    await expect(new OrcaCliClient({}, junkRunner).listBots()).rejects.toMatchObject({
      code: 'invalid-json'
    })
  })

  it('sendAndWait: resolves chat, sends, accepts, waits, reads reply', async () => {
    let readCount = 0
    const { runner, calls } = fakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'chats') {
        return {
          stdout: JSON.stringify({
            chats: [
              { id: 'old', sessionId: 'sess-old', updatedAt: '2026-12-01T00:00:00Z' },
              { id: 'new', sessionId: 'sess-new', updatedAt: '2026-12-13T00:00:00Z' }
            ]
          })
        }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return { stdout: JSON.stringify({ accepted: true, requestId: 'req-9' }) }
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return { stdout: JSON.stringify({ outcome: 'done', detail: 'success' }) }
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        readCount += 1
        const text = readCount === 1 ? 'Earlier reply.' : 'Done — PR reviewed.'
        return { stdout: JSON.stringify({ messages: [{ role: 'assistant', text }] }) }
      }
      throw new Error(`unexpected args ${args.join(' ')}`)
    })
    const onAccepted = vi.fn()
    const client = new OrcaCliClient({}, runner)
    const result = await client.sendAndWait({
      botName: 'scout',
      text: 'Review PR #1; rm -rf /',
      onAccepted
    })
    expect(onAccepted).toHaveBeenCalledWith('req-9')
    expect(result).toMatchObject({
      requestId: 'req-9',
      sessionId: 'sess-new',
      replyText: 'Done — PR reviewed.',
      noReply: false,
      waitOutcome: 'done'
    })
    // Message text travels as one argv entry — no shell interpolation.
    const sendCall = calls.find((c) => c.args[1] === 'send')
    expect(sendCall?.args).toEqual([
      'agent',
      'send',
      'orca_session_id:sess-new',
      'Review PR #1; rm -rf /',
      '--json'
    ])
  })

  it('sendAndWait: timed_out wait is a no-reply, not a failure to send', async () => {
    const { runner } = fakeRunner((args) => {
      if (args[1] === 'send') return { stdout: JSON.stringify({ accepted: true, requestId: 'r1' }) }
      if (args[1] === 'wait') {
        return { stdout: JSON.stringify({ outcome: 'timed_out' }), exitCode: 2 }
      }
      throw new Error(`unexpected args ${args.join(' ')}`)
    })
    const result = await new OrcaCliClient({}, runner).sendAndWait({
      botName: 'scout',
      sessionId: 'sess-1',
      text: 'hi',
      waitTimeoutSeconds: 5
    })
    expect(result).toMatchObject({ noReply: true, waitOutcome: 'timed_out', sessionId: 'sess-1' })
  })

  it('sendAndWait: refused turn raises no-reply after acceptance', async () => {
    const { runner } = fakeRunner((args) => {
      if (args[1] === 'send') return { stdout: JSON.stringify({ accepted: true, requestId: 'r1' }) }
      if (args[1] === 'wait') return { stdout: JSON.stringify({ outcome: 'refused' }), exitCode: 1 }
      throw new Error(`unexpected args ${args.join(' ')}`)
    })
    const onAccepted = vi.fn()
    await expect(
      new OrcaCliClient({}, runner).sendAndWait({
        botName: 'scout',
        sessionId: 'sess-1',
        text: 'hi',
        onAccepted
      })
    ).rejects.toMatchObject({ code: 'no-reply' })
    expect(onAccepted).toHaveBeenCalled()
  })

  it('sendAndWait: literal NO_REPLY from wait is a no-reply, not a message', async () => {
    const { runner, calls } = fakeRunner((args) => {
      if (args[1] === 'send') return { stdout: JSON.stringify({ accepted: true, requestId: 'r1' }) }
      if (args[1] === 'wait') {
        return { stdout: JSON.stringify({ outcome: 'done', detail: 'success', reply: 'NO_REPLY' }) }
      }
      throw new Error(`unexpected args ${args.join(' ')}`)
    })
    const result = await new OrcaCliClient({}, runner).sendAndWait({
      botName: 'Orcy',
      sessionId: 'chat-home',
      text: 'hello'
    })
    expect(result).toMatchObject({ noReply: true, waitOutcome: 'done', sessionId: 'chat-home' })
    expect(result.replyText).toBeUndefined()
    // Only the pre-send baseline read; no read-back after NO_REPLY.
    expect(calls.filter((c) => c.args[1] === 'read')).toHaveLength(1)
  })

  it('sendAndWait: literal NO_REPLY read from the transcript is a no-reply', async () => {
    const { runner } = fakeRunner((args) => {
      if (args[1] === 'send') return { stdout: JSON.stringify({ accepted: true, requestId: 'r1' }) }
      if (args[1] === 'wait') {
        return { stdout: JSON.stringify({ outcome: 'done', detail: 'success' }) }
      }
      if (args[1] === 'read') {
        return { stdout: JSON.stringify({ messages: [{ role: 'assistant', text: ' NO_REPLY ' }] }) }
      }
      throw new Error(`unexpected args ${args.join(' ')}`)
    })
    const result = await new OrcaCliClient({}, runner).sendAndWait({
      botName: 'Orcy',
      sessionId: 'chat-home',
      text: 'hello'
    })
    expect(result.noReply).toBe(true)
    expect(result.replyText).toBeUndefined()
  })

  it('resolveBotSession falls back to most recent open chat without a Home chat', async () => {
    const { runner } = fakeRunner(() => ({
      stdout: JSON.stringify({
        chats: [
          { id: 'closed-newest', lastActivityAt: 300, closed: true },
          { id: 'open-older', sessionId: 'sess-older', lastActivityAt: 100, closed: false },
          { id: 'open-newer', lastActivityAt: 200, closed: false }
        ]
      })
    }))
    // Session-id preference applies within the fallback group.
    await expect(new OrcaCliClient({}, runner).resolveBotSession('scout')).resolves.toBe('sess-older')
  })

  it('resolveBotSession fails clearly when the bot has no chats', async () => {
    const { runner } = fakeRunner(() => ({ stdout: JSON.stringify({ chats: [] }) }))
    await expect(new OrcaCliClient({}, runner).resolveBotSession('scout')).rejects.toMatchObject({
      code: 'no-chat'
    })
  })
})
