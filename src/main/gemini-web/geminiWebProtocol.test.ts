import { describe, expect, it } from 'vitest'
import {
  buildBatchexecuteBody,
  buildDeleteConversationPayload,
  buildGeminiWebBatchexecuteUrl,
  buildGeminiWebSapisidHeader,
  buildGetConversationPayload,
  buildListConversationsPayload,
  buildRenameConversationPayload,
  buildStreamGeneratePayload,
  extractGeminiWebBootstrap,
  extractGeminiWebInitData,
  GEMINI_WEB_ORIGIN,
  GEMINI_WEB_RPC_IDS,
  GeminiWebBatchexecuteParser,
  GeminiWebStreamAccumulator,
  geminiWebAppUrl,
  geminiWebAuthUserFromUrl,
  isAllowedGeminiWebMediaUrl,
  isAllowedGeminiWebUrl,
  isGeminiWebAppUrl,
  parseGeminiWebConversation,
  parseGeminiWebConversations,
  parseJsLiteral
} from './geminiWebProtocol'

function encodeBatchexecuteChunk(rows: unknown[]): string {
  const json = JSON.stringify(rows)
  return `${json.length}\n${json}\n`
}

function wrbFrame(rpcId: string, payload: unknown): string {
  return encodeBatchexecuteChunk([['wrb.fr', rpcId, JSON.stringify(payload), null, null, null, 'generic']])
}

describe('geminiWebProtocol URL & auth helpers', () => {
  it('allows Gemini Web and Google auth hosts while rejecting lookalikes and non-http schemes', () => {
    expect(isAllowedGeminiWebUrl('https://gemini.google.com/app')).toBe(true)
    expect(isAllowedGeminiWebUrl('https://accounts.google.com/v3/signin/identifier')).toBe(true)
    expect(isAllowedGeminiWebUrl('https://lh3.googleusercontent.com/image')).toBe(true)
    expect(isAllowedGeminiWebUrl('about:blank')).toBe(true)
    expect(isAllowedGeminiWebUrl('https://gemini.google.com.evil.example/app')).toBe(false)
    expect(isAllowedGeminiWebUrl('https://evilgoogle.com/')).toBe(false)
    expect(isAllowedGeminiWebUrl('javascript:alert(1)')).toBe(false)
  })

  it('identifies Gemini app URLs and extracts multi-account authuser indices', () => {
    expect(isGeminiWebAppUrl('https://gemini.google.com/app')).toBe(true)
    expect(isGeminiWebAppUrl('https://gemini.google.com/gem/coding-helper')).toBe(true)
    expect(isGeminiWebAppUrl('https://gemini.google.com/u/2/app')).toBe(true)
    expect(isGeminiWebAppUrl('https://accounts.google.com/ServiceLogin')).toBe(false)
    expect(geminiWebAuthUserFromUrl('https://gemini.google.com/app?authuser=3')).toBe('3')
    expect(geminiWebAuthUserFromUrl('https://gemini.google.com/u/2/app')).toBe('2')
    expect(geminiWebAuthUserFromUrl('https://evil.com/app?authuser=1')).toBeUndefined()
    expect(geminiWebAppUrl('c_abc', '2')).toBe('https://gemini.google.com/u/2/app/c_abc?authuser=2')
    expect(geminiWebAppUrl(undefined, undefined, 'gem-helper')).toBe('https://gemini.google.com/gem/gem-helper')
  })

  it('computes deterministic SAPISIDHASH headers bound to gemini.google.com', () => {
    const header = buildGeminiWebSapisidHeader(
      [
        { name: 'SAPISID', value: 'fixture-sapisid' },
        { name: '__Secure-1PAPISID', value: 'fixture-1p' },
        { name: '__Secure-3PAPISID', value: 'fixture-3p' }
      ],
      1700000000
    )
    expect(header).toBeTruthy()
    const parts = header!.split(' ')
    expect(parts).toHaveLength(6)
    expect(parts[0]).toBe('SAPISIDHASH')
    expect(parts[1]).toMatch(/^1700000000_[0-9a-f]{40}$/)
    expect(buildGeminiWebSapisidHeader([{ name: 'NID', value: 'x' }])).toBeNull()
  })
})

describe('parseJsLiteral & bootstrap extraction', () => {
  it('parses single-quoted JS object literals, sparse arrays, escapes, and void 0 without eval', () => {
    const src = `{key: 'ds:1', hash: 'abc', data: [null, ['hello\\nworld', , '\\u4f60\\u597d'], true, void 0, {a: "x\\\"y"}], sideChannel: {}}`
    const { value, end } = parseJsLiteral(src)
    expect(end).toBe(src.length)
    expect(value).toEqual({
      key: 'ds:1',
      hash: 'abc',
      data: [null, ['hello\nworld', null, '你好'], true, null, { a: 'x"y' }],
      sideChannel: {}
    })
    expect(() => parseJsLiteral('{unterminated: [1, 2')).toThrow()
  })

  it('extracts WIZ_global_data session tokens, profile, plan, and AF_initDataCallback conversations', () => {
    const html = `<!doctype html><html><body>
      <script>window.WIZ_global_data = {"SNlM0e":"fixture-at-token:1700000000","FdrFJe":"-8675658056195183585","cfb2h":"boq_bard-chat-ui_20261201.01_p0","qNYULb":"-9123456789012345678","opf0pb":"user@example.com"};</script>
      <div>Google AI Pro</div>
      <script>AF_initDataCallback({key: 'ds:0', hash: '11', data:[null, [["c_0123456789abcdef", "Trip planning", [1700000100, 0]]], null], sideChannel: {}});</script>
      <script>AF_initDataCallback({key: 'ds:1', hash: '12', data:[["c_fedcba9876543210", "Code review", [1700000200, 0]]], sideChannel: {}});</script>
    </body></html>`
    const bootstrap = extractGeminiWebBootstrap(html, 'https://gemini.google.com/u/1/app?authuser=1')
    expect(bootstrap.signedIn).toBe(true)
    expect(bootstrap.atToken).toBe('fixture-at-token:1700000000')
    expect(bootstrap.buildLabel).toBe('-8675658056195183585')
    expect(bootstrap.sessionId).toBe('-9123456789012345678')
    expect(bootstrap.authUser).toBe('1')
    expect(bootstrap.profile).toMatchObject({
      email: 'user@example.com',
      displayName: 'user',
      planDisplayName: 'Google AI Pro'
    })
    expect(bootstrap.initData).toHaveLength(2)
    expect(bootstrap.conversations.map((c) => c.conversationId)).toEqual([
      'c_fedcba9876543210',
      'c_0123456789abcdef'
    ])
  })

  it('marks sign-in redirects and missing SNlM0e tokens as signed out', () => {
    const redirectHtml = '<html><body><a href="https://accounts.google.com/ServiceLogin?continue=...">Sign in</a></body></html>'
    expect(extractGeminiWebBootstrap(redirectHtml, 'https://accounts.google.com/ServiceLogin').signedIn).toBe(false)
    expect(extractGeminiWebBootstrap('<script>WIZ_global_data = {"FdrFJe":"123"};</script>').signedIn).toBe(false)
    expect(extractGeminiWebInitData('<script>AF_initDataCallback({broken: [});</script>')).toEqual([])
  })
})

describe('batchexecute request encoding', () => {
  it('builds BardChatUi batchexecute URLs and form-encoded f.req / at bodies', () => {
    const url = new URL(buildGeminiWebBatchexecuteUrl({
      rpcId: GEMINI_WEB_RPC_IDS.STREAM_GENERATE,
      bootstrap: { sessionId: '-42', buildLabel: 'bl-1', authUser: '2' },
      sourcePath: '/gem/helper',
      requestId: 123000
    }))
    expect(url.origin + url.pathname).toBe(`${GEMINI_WEB_ORIGIN}/_/BardChatUi/data/batchexecute`)
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      rpcids: 'hNvQHb',
      'source-path': '/gem/helper',
      'f.sid': '-42',
      bl: 'bl-1',
      hl: 'en',
      _reqid: '123000',
      rt: 'c',
      authuser: '2'
    })

    const body = buildBatchexecuteBody(
      [{ rpcId: 'hNvQHb', payload: buildStreamGeneratePayload({ text: 'Hello "Gemini"' }) }],
      'token+abc=='
    )
    const params = new URLSearchParams(body)
    expect(params.get('at')).toBe('token+abc==')
    const freq = JSON.parse(params.get('f.req')!)
    expect(freq).toHaveLength(1)
    expect(freq[0][0][0]).toBe('hNvQHb')
    expect(freq[0][0][3]).toBe('generic')
    const payload = JSON.parse(freq[0][0][1])
    expect(JSON.parse(payload[1])).toEqual([['Hello "Gemini"'], null, [null, null, null]])
  })

  it('threads follow-up turns onto the last (conversationId, responseId, candidateId) cursor', () => {
    const [_, inner] = buildStreamGeneratePayload({
      text: 'Follow up',
      conversationId: 'c_abc',
      responseId: 'r_def',
      candidateId: 'rc_ghi',
      gemId: 'helper'
    }) as [null, string]
    const parsed = JSON.parse(inner)
    expect(parsed[0]).toEqual(['Follow up'])
    expect(parsed[2]).toEqual(['c_abc', 'r_def', 'rc_ghi'])
    expect(parsed[8][0]).toBe('helper')
    expect(buildListConversationsPayload(500)).toEqual([100, null, null])
    expect(buildGetConversationPayload('c_1')).toEqual(['c_1'])
    expect(buildRenameConversationPayload('c_1', ' New title ')).toEqual(['c_1', 'New title'])
    expect(buildDeleteConversationPayload('c_1')).toEqual(['c_1'])
  })
})

describe('GeminiWebBatchexecuteParser', () => {
  const streamPayload1 = [
    [[['c_conv1', 'r_resp1', 'rc_cand1', null, [1700000000, 0]], ['# Hello\n']]]
  ]
  const streamPayload2 = [
    [[['c_conv1', 'r_resp1', 'rc_cand1', null, [1700000001, 0]], ['# Hello\n\n```ts\nconst x = "]]>\\n";\n```']]]
  ]
  const wire = `)]}'\n\n${wrbFrame('hNvQHb', streamPayload1)}${wrbFrame('hNvQHb', streamPayload2)}${encodeBatchexecuteChunk([['di', 42], ['af.httprm', 1, 'ok']])}`

  it('decodes wrb.fr inner JSON payloads and skips housekeeping envelopes', () => {
    const parser = new GeminiWebBatchexecuteParser()
    const events = [...parser.push(wire), ...parser.finish()]
    expect(events).toEqual([
      { kind: 'rpc', rpcId: 'hNvQHb', payload: streamPayload1 },
      { kind: 'rpc', rpcId: 'hNvQHb', payload: streamPayload2 }
    ])
  })

  it('produces identical events across every single-character chunk split', () => {
    const expected = [
      { kind: 'rpc', rpcId: 'hNvQHb', payload: streamPayload1 },
      { kind: 'rpc', rpcId: 'hNvQHb', payload: streamPayload2 }
    ]
    for (let split = 0; split <= wire.length; split++) {
      const parser = new GeminiWebBatchexecuteParser()
      const events = [...parser.push(wire.slice(0, split)), ...parser.push(wire.slice(split)), ...parser.finish()]
      expect(events).toEqual(expected)
    }
  })

  it('surfaces batchexecute error envelopes and rejects truncated or oversized frames', () => {
    const errParser = new GeminiWebBatchexecuteParser()
    const errEvents = errParser.push(`)]}'\n${encodeBatchexecuteChunk([['e', 16, 'Unauthenticated']])}`)
    expect(errEvents).toEqual([{ kind: 'error', code: 16, message: 'Gemini Web batchexecute error 16' }])

    const nullParser = new GeminiWebBatchexecuteParser()
    expect(nullParser.push(`)]}'\n${encodeBatchexecuteChunk([['wrb.fr', 'hNvQHb', null, null, null, 403]])}`)).toEqual([
      { kind: 'error', code: 403, rpcId: 'hNvQHb', message: expect.stringContaining('hNvQHb') }
    ])

    const truncated = new GeminiWebBatchexecuteParser()
    truncated.push(")]}'\n120\n[[\"wrb.fr\"")
    expect(() => truncated.finish()).toThrow('Truncated')

    const oversized = new GeminiWebBatchexecuteParser(16)
    expect(() => oversized.push(")]}'\n9999\n[]\n")).toThrow('size limit')
  })
})

describe('GeminiWebStreamAccumulator', () => {
  it('reassembles cumulative snapshots and delta chunks while picking the primary draft', () => {
    const acc = new GeminiWebStreamAccumulator()
    acc.push([
      [[['c_1', 'r_1', 'rc_primary', null, [1700000000, 0]], ['Here is ']]],
      [[['c_1', 'r_1', 'rc_alt', null, [1700000000, 0]], ['Alternate draft']]]
    ])
    acc.push([
      [[['c_1', 'r_1', 'rc_primary', null, [1700000000, 0]], ['Here is **markdown**:\n\n```py\nprint(1)']]]
    ])
    // Shorter out-of-order snapshot must not truncate accumulated text.
    acc.push([[[['c_1', 'r_1', 'rc_primary']], ['Here is ']]])
    // Delta continuation (non-cumulative chunk).
    acc.push([[[['c_1', 'r_1', 'rc_primary'], ['\n```']]]])

    const snap = acc.snapshot(true)
    expect(snap).toMatchObject({
      conversationId: 'c_1',
      responseId: 'r_1',
      candidateId: 'rc_primary',
      text: 'Here is **markdown**:\n\n```py\nprint(1)\n```'
    })
  })

  it('extracts thought summaries, search tool badges, and generated image metadata', () => {
    const acc = new GeminiWebStreamAccumulator()
    const candidate: unknown[] = [[['c_2', 'r_2', 'rc_img']], ['Generated image below:']]
    candidate[37] = ['Comparing image styles']
    candidate[8] = [['weather in Shanghai', 'https://www.google.com/search?q=weather']]
    candidate[20] = [[[['https://lh3.googleusercontent.com/generated-image-1=png', 1024, 768, 'diagram.png']]]]
    acc.push([candidate])

    const snap = acc.snapshot(true)
    expect(snap?.thought).toBe('Comparing image styles')
    expect(snap?.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'Thinking', status: 'completed', summary: 'Comparing image styles' }),
      expect.objectContaining({ name: 'Google Search', status: 'completed', summary: 'weather in Shanghai' })
    ]))
    expect(snap?.media).toEqual([
      expect.objectContaining({
        kind: 'image',
        path: 'https://lh3.googleusercontent.com/generated-image-1=png',
        name: 'diagram.png',
        mimeType: 'image/png'
      })
    ])
  })
})

describe('Gemini Web conversation list & history normalization', () => {
  it('normalizes MaZiqc conversation lists with pagination tokens and chronological sorting', () => {
    const raw = [
      [
        ['c_older123456789', 'Older chat', [1700000000, 0]],
        ['c_newer123456789', 'Newer chat', [1700000500, 0], [1700000400, 0], null, 'gem_chef']
      ],
      'next-page-token'
    ]
    const parsed = parseGeminiWebConversations(raw)
    expect(parsed.nextPageToken).toBe('next-page-token')
    expect(parsed.conversations).toEqual([
      {
        conversationId: 'c_newer123456789',
        title: 'Newer chat',
        updatedAtMs: 1700000500000,
        createdAtMs: 1700000400000,
        gemId: 'gem_chef'
      },
      {
        conversationId: 'c_older123456789',
        title: 'Older chat',
        updatedAtMs: 1700000000000,
        createdAtMs: undefined,
        gemId: undefined
      }
    ])
  })

  it('normalizes multi-turn AF_initDataCallback history with attachments, code blocks, drafts, and follow-up cursor', () => {
    const markdownReply = 'Use `it.each`:\n\n```ts\nexpect(sum(1, 2)).toBe(3)\n```'
    const initData = [
      {
        key: 'ds:1',
        data: [
          null,
          [
            [
              ['r_user1', ['Summarize this file', null, [['att1', 'notes.txt', 'text/plain']]], null, [1700000000, 0]],
              [
                ['rc_ans1', ['Here is the summary.'], null, [1700000002, 0]],
                ['rc_ans1_draft2', ['Alternate draft.'], null, [1700000002, 0]]
              ]
            ],
            [
              ['r_user2', ['Show a test'], null, [1700000010, 0]],
              [
                ['rc_ans2', [markdownReply], null, [1700000012, 0]]
              ]
            ]
          ]
        ]
      }
    ]
    const transcript = parseGeminiWebConversation(initData, 'c_history1')
    expect(transcript.conversationId).toBe('c_history1')
    expect(transcript.messages.map((m) => [m.id, m.role])).toEqual([
      ['r_user1', 'user'],
      ['rc_ans1', 'assistant'],
      ['r_user2', 'user'],
      ['rc_ans2', 'assistant']
    ])
    expect(transcript.messages[0]).toMatchObject({
      text: 'Summarize this file',
      media: [{ kind: 'file', name: 'notes.txt', mimeType: 'text/plain' }]
    })
    expect(transcript.messages[3]?.text).toBe(markdownReply)
    expect(transcript.lastTurn).toEqual({
      conversationId: 'c_history1',
      responseId: 'r_user2',
      candidateId: 'rc_ans2'
    })
  })

  it('keeps the trailing user turn cursor when the last prompt has no assistant reply yet', () => {
    const transcript = parseGeminiWebConversation(
      [[['r_pending', ['Unanswered prompt'], null, [1700000100, 0]]]],
      'c_pending'
    )
    expect(transcript.messages).toHaveLength(1)
    expect(transcript.messages[0]).toMatchObject({ id: 'r_pending', role: 'user', text: 'Unanswered prompt' })
    expect(transcript.lastTurn).toEqual({ conversationId: 'c_pending', responseId: 'r_pending', candidateId: '' })
  })
})

describe('PR #146 review regressions (protocol)', () => {
  it('does not mutate prototypes or read inherited __proto__ fields from WIZ_global_data or AF_initDataCallback', () => {
    const { value } = parseJsLiteral('{"__proto__": {"SNlM0e": "injected-token", "polluted": true}, "safe": 1}')
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.hasOwn(value as object, '__proto__')).toBe(true)

    const injected = extractGeminiWebBootstrap(
      '<script>WIZ_global_data = {"__proto__": {"SNlM0e": "injected-token", "opf0pb": "evil@example.com"}};</script>'
    )
    expect(injected.signedIn).toBe(false)
    expect(injected.atToken).toBeUndefined()
    expect(injected.profile.email).toBeUndefined()

    const initData = extractGeminiWebInitData(
      "<script>AF_initDataCallback({key: 'ds:1', __proto__: {data: [['injected']]}, safe: 1});</script>"
    )
    expect(initData).toEqual([])
  })

  it('extracts account email from data-email and single/double-quoted aria-label attributes', () => {
    const wiz = '<script>WIZ_global_data = {"SNlM0e":"tok"};</script>'
    expect(extractGeminiWebBootstrap(`${wiz}<div data-email="alice@example.com"></div>`).profile).toMatchObject({
      email: 'alice@example.com', displayName: 'alice'
    })
    expect(extractGeminiWebBootstrap(`${wiz}<div data-email='bob@example.com'></div>`).profile).toMatchObject({
      email: 'bob@example.com', displayName: 'bob'
    })
    expect(extractGeminiWebBootstrap(`${wiz}<div aria-label="Google Account: carol@example.com"></div>`).profile).toMatchObject({
      email: 'carol@example.com', displayName: 'carol'
    })
  })

  it('accepts CRLF batchexecute frames split between \\r and \\n and caps incomplete header buffering', () => {
    const payload = [[[['c_crlf', 'r_1', 'rc_1']], ['ok']]]
    const rows = [['wrb.fr', 'hNvQHb', JSON.stringify(payload), null]]
    const json = JSON.stringify(rows)
    const wire = `)]}'\r\n${json.length}\r\n${json}\r\n`
    const expected = [{ kind: 'rpc', rpcId: 'hNvQHb', payload }]
    for (let split = 0; split <= wire.length; split++) {
      const parser = new GeminiWebBatchexecuteParser()
      const events = [...parser.push(wire.slice(0, split)), ...parser.push(wire.slice(split)), ...parser.finish()]
      expect(events).toEqual(expected)
    }

    const unbounded = new GeminiWebBatchexecuteParser()
    expect(() => unbounded.push(")]}'\n12" + ' '.repeat(80))).toThrow('Invalid Gemini Web batchexecute frame header')
  })

  it('includes the HTTP status code in null-payload wrb.fr errors', () => {
    const parser = new GeminiWebBatchexecuteParser()
    const events = parser.push(`)]}'\n${encodeBatchexecuteChunk([['wrb.fr', 'hNvQHb', null, null, null, 401]])}`)
    expect(events).toEqual([
      { kind: 'error', code: 401, rpcId: 'hNvQHb', message: 'Gemini Web RPC hNvQHb returned no payload (HTTP 401)' }
    ])
  })

  it('restricts Gemini Web media URLs to https on exact or subdomain Google media hosts without credentials', () => {
    for (const url of [
      'https://lh3.googleusercontent.com/abc=png',
      'https://googleusercontent.com/abc',
      'https://lh3.ggpht.com/abc',
      'https://www.gstatic.com/gemini/a.png',
      'https://storage.googleapis.com/bucket/generated.png'
    ]) {
      expect(isAllowedGeminiWebMediaUrl(url)).toBe(true)
    }
    for (const url of [
      'http://lh3.googleusercontent.com/abc',
      'https://googleusercontent.com.evil.com/abc',
      'https://evilgoogleusercontent.com/abc',
      'https://storage.googleapis.com.evil.org/a.png',
      'https://user:pass@lh3.googleusercontent.com/abc',
      'https://gemini.google.com/app',
      'https://example.com/image.png',
      'javascript:alert(1)',
      ''
    ]) {
      expect(isAllowedGeminiWebMediaUrl(url)).toBe(false)
    }
  })
})
