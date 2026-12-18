import { describe, expect, it, vi } from 'vitest'
import {
  createCursorChecksum,
  GrokConnectClient,
  GrokConnectError,
  GROK_BOT_ATTACHMENT_UPLOAD_MODE,
  GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL,
  GROK_SAND_CLIENT_VERSION,
  GROK_SERVICES,
  GROK_USER_MESSAGE_INITIATOR,
  parseAttachmentUploadMode,
  parseAttachmentUploadRefusal,
  sandUserAgent,
  sendableDeviceTimeZone
} from './connectClient'

function encodeConnectFrame(flag: number, payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  const header = Buffer.alloc(5)
  header[0] = flag
  header.writeUInt32BE(body.length, 1)
  return Buffer.concat([header, body])
}

describe('GrokConnectClient (Sand 0.79.3 wire protocol)', () => {
  it('builds authentic Sand/0.79.3 User-Agent without fake Chrome/Electron suffixes', () => {
    const ua = sandUserAgent('darwin', '0.79.3')
    expect(ua).toBe(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Sand/0.79.3 Safari/537.36'
    )
    expect(ua).not.toContain('Chrome/')
    expect(ua).not.toContain('Electron/')
  })

  it('generates valid x-cursor-checksum prefixed with obfuscated 6-byte timestamp', () => {
    const machineId = '8b1d4567-e89b-12d3-a456-426614174000'
    const checksum = createCursorChecksum(machineId, 1_762_000_000_000)
    expect(checksum.endsWith(machineId)).toBe(true)
    expect(checksum.slice(0, checksum.length - machineId.length)).toHaveLength(8)
  })

  it('sends Sand 0.79.3 headers, x-sand-box-namespace: prod, and valid SendGrokBotUserMessage enum', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} })
      return new Response(JSON.stringify({ dispatched: true, delivery: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    })

    const client = new GrokConnectClient({
      fetchImpl: mockFetch as unknown as typeof fetch,
      auth: {
        accessToken: 'tok_redacted_test',
        machineId: 'machine-uuid-1',
        teamId: 'team-42'
      }
    })

    const res = await client.sendUserMessage({
      agentId: 'agent-1',
      messageId: 'msg-1',
      text: 'Hello Grok',
      sentAtMs: 1_762_000_000_000,
      attachmentPaths: ['att://alias-1']
    })

    expect(res['dispatched']).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(
      'https://api2.cursor.sh/aiserver.v1.GrokBotService/SendGrokBotUserMessage'
    )

    const headers = calls[0]!.init.headers as Record<string, string>
    expect(headers['authorization']).toBe('Bearer tok_redacted_test')
    expect(headers['x-cursor-client-type']).toBe('sand')
    expect(headers['x-cursor-client-version']).toBe(GROK_SAND_CLIENT_VERSION)
    expect(headers['x-sand-box-namespace']).toBe('prod')
    expect(headers['x-cursor-team-id']).toBe('team-42')
    expect(headers['x-cursor-client-source']).toBe('sand-desktop')
    expect(headers['x-cursor-client-app']).toBeUndefined()
    expect(headers['x-amzn-trace-id']).toBeUndefined()
    expect(headers['x-cursor-client-arch']).toBeUndefined()
    expect(headers['x-cursor-client-device-type']).toBeUndefined()
    expect(headers['accept']).toBeUndefined()
    expect(headers['accept-language']).toBeUndefined()
    expect(headers['sec-fetch-site']).toBeUndefined()

    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>
    expect(body['initiator']).toBe(GROK_USER_MESSAGE_INITIATOR.USER)
    expect(body['initiator']).not.toBe('composer')
    expect(body['attachment_paths']).toEqual(['att://alias-1'])
    expect(body['renders_mcp_elicitation_forms']).toBe(true)
    expect(body).not.toHaveProperty('rendered_card_kinds')
  })

  describe('sendableDeviceTimeZone', () => {
    it('returns undefined for empty, invalid, and UTC zones', () => {
      expect(sendableDeviceTimeZone()).toBeUndefined()
      expect(sendableDeviceTimeZone('')).toBeUndefined()
      expect(sendableDeviceTimeZone('UTC')).toBeUndefined()
      expect(sendableDeviceTimeZone('Etc/UTC')).toBeUndefined()
      expect(sendableDeviceTimeZone('Not/AZone')).toBeUndefined()
    })

    it('returns the zone for a valid non-UTC zone', () => {
      expect(sendableDeviceTimeZone('America/New_York')).toBe('America/New_York')
      expect(sendableDeviceTimeZone('Asia/Shanghai')).toBe('Asia/Shanghai')
    })
  })

  it('sends x-cursor-timezone only on SendGrokBotUserMessage for a non-UTC zone', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} })
      return new Response(JSON.stringify({ dispatched: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    })

    const client = new GrokConnectClient({
      fetchImpl: mockFetch as unknown as typeof fetch,
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-uuid-1' },
      timeZone: 'America/New_York'
    })

    await client.sendUserMessage({ agentId: 'agent-1', messageId: 'msg-1', text: 'hi' })
    await client.listAgents()

    const sendCall = calls.find((c) => c.url.endsWith('/SendGrokBotUserMessage'))
    const listCall = calls.find((c) => c.url.endsWith('/ListGrokBotAgents'))
    expect(sendCall).toBeDefined()
    expect(listCall).toBeDefined()
    expect((sendCall!.init.headers as Record<string, string>)['x-cursor-timezone']).toBe('America/New_York')
    expect((listCall!.init.headers as Record<string, string>)['x-cursor-timezone']).toBeUndefined()
  })

  it('routes SandBoxService and AgentStoreService calls to their respective service paths', async () => {
    const urls: string[] = []
    const client = new GrokConnectClient({
      fetchImpl: (async (input: string | URL | Request) => {
        urls.push(String(input))
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as typeof fetch,
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' }
    })

    await client.unary('GetSandBoxRunState', {}, 'sandbox')
    await client.unary(
      'ReadAgentStoreFile',
      { store_id: 's1', relative_path: 'doc.md' },
      'agentstore'
    )

    expect(urls).toEqual([
      `https://api2.cursor.sh/${GROK_SERVICES.sandbox}/GetSandBoxRunState`,
      `https://api2.cursor.sh/${GROK_SERVICES.agentstore}/ReadAgentStoreFile`
    ])
  })

  it('completes 3-step SINGLE_PUT attachment upload and returns attachment alias', async () => {
    const methods: string[] = []
    const client = new GrokConnectClient({
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        methods.push(method)
        if (url.endsWith('/BeginGrokBotAttachmentUpload')) {
          return new Response(
            JSON.stringify({
              mode: 2,
              uploadToken: 'up_tok_1',
              put: {
                url: 'https://storage.cursor.sh/put-part-1',
                headers: { 'x-amz-acl': 'private' }
              }
            }),
            { status: 200 }
          )
        }
        if (url === 'https://storage.cursor.sh/put-part-1') {
          return new Response('', { status: 200, headers: { etag: '"etag-part-1"' } })
        }
        if (url.endsWith('/CompleteGrokBotAttachmentUpload')) {
          return new Response(
            JSON.stringify({
              alias: 'store://agent-1/uploads/diagram.png',
              fileName: 'diagram.png',
              sizeBytes: 4,
              contentType: 'image/png'
            }),
            { status: 200 }
          )
        }
        throw new Error(`Unexpected URL ${url}`)
      }) as typeof fetch,
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' }
    })

    const out = await client.uploadAttachment({
      agentId: 'agent-1',
      fileName: 'diagram.png',
      mimeType: 'image/png',
      bytes: Buffer.from([137, 80, 78, 71])
    })

    expect(out.alias).toBe('store://agent-1/uploads/diagram.png')
    expect(methods).toEqual(['POST', 'PUT', 'POST'])
  })

  it('streams Connect length-prefixed frames in watchTranscripts until end-of-stream', async () => {
    const f1 = encodeConnectFrame(0x00, {
      agentState: { agentId: 'agent-1', isRunning: true }
    })
    const f2 = encodeConnectFrame(0x00, {
      rows: {
        agentId: 'agent-1',
        entries: [{ seq: '5', entryKind: 'send-message', entryId: 'tbs0' }]
      }
    })
    const endFrame = encodeConnectFrame(0x02, {})
    const wire = Buffer.concat([f1, f2, endFrame])

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(wire.subarray(0, 11))
        controller.enqueue(wire.subarray(11))
        controller.close()
      }
    })

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init)
      expect(request.headers.get('content-type')).toBe('application/connect+json')
      const requestBytes = Buffer.from(await request.arrayBuffer())
      expect(requestBytes).toEqual(encodeConnectFrame(0, {
        cursors: [{ agent_id: 'agent-1', after_updated_seq: '4' }],
        include_unlisted_agents: true,
        inline_body_max_bytes: 262_144
      }))
      return new Response(stream, { status: 200 })
    })
    const client = new GrokConnectClient({
      fetchImpl,
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' }
    })

    const seen: Array<Record<string, unknown>> = []
    for await (const frame of client.watchTranscripts({
      cursors: [{ agent_id: 'agent-1', after_updated_seq: '4' }]
    })) {
      seen.push(frame)
    }

    expect(seen).toHaveLength(2)
    expect(seen[0]).toEqual({ agentState: { agentId: 'agent-1', isRunning: true } })
    expect((seen[1]!['rows'] as Record<string, unknown>)['agentId']).toBe('agent-1')
  })

  it.each(['break', 'trailer', 'abort'])('cancels the unread body before unlocking the reader on %s', async (mode) => {
    const cancel = vi.fn()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (mode === 'break') controller.enqueue(encodeConnectFrame(0, { ping: {} }))
        if (mode === 'trailer') controller.enqueue(encodeConnectFrame(2, {}))
      },
      cancel
    })
    const client = new GrokConnectClient({ auth: { accessToken: 'fixture' }, fetchImpl: async () => new Response(stream) })
    const controller = new AbortController()
    const frames = client.watchTranscripts({ cursors: [] }, controller.signal)
    if (mode === 'abort') {
      const pending = frames.next()
      const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      await vi.waitFor(() => expect(stream.locked).toBe(true))
      controller.abort()
      await rejected
    } else if (mode === 'break') {
      for await (const _frame of frames) break
    } else {
      await expect(frames.next()).resolves.toMatchObject({ done: true })
    }
    expect(cancel).toHaveBeenCalledOnce()
    expect(stream.locked).toBe(false)
  })

  it('rejects an oversized frame length from the 5-byte header alone and cancels the stream', async () => {
    const header = Buffer.alloc(5)
    header[0] = 0x00
    header.writeUInt32BE(0xffff_ffff, 1)
    let fallbackClose: ReturnType<typeof setTimeout> | undefined
    const cancel = vi.fn(() => {
      if (fallbackClose) clearTimeout(fallbackClose)
    })
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(header)
        fallbackClose = setTimeout(() => controller.close(), 50)
      },
      cancel
    })
    const client = new GrokConnectClient({
      auth: { accessToken: 'fixture' },
      fetchImpl: async () => new Response(stream)
    })

    const frames = client.watchTranscripts({ cursors: [] })
    await expect(frames.next()).rejects.toBeInstanceOf(GrokConnectError)
    expect(cancel).toHaveBeenCalledOnce()
    expect(stream.locked).toBe(false)
  })

  it('decodes a 2 MiB JSON frame delivered in 1 KiB chunks within 500 ms', async () => {
    const text = 'x'.repeat(2 * 1024 * 1024)
    const expected = { agentId: 'agent-large', text }
    const wire = encodeConnectFrame(0x00, expected)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < wire.length; offset += 1024) {
          controller.enqueue(wire.subarray(offset, offset + 1024))
        }
        controller.enqueue(encodeConnectFrame(0x02, {}))
        controller.close()
      }
    })
    const client = new GrokConnectClient({
      auth: { accessToken: 'fixture' },
      fetchImpl: async () => new Response(stream)
    })

    const started = performance.now()
    const seen: Array<Record<string, unknown>> = []
    for await (const frame of client.watchTranscripts({ cursors: [] })) {
      seen.push(frame)
    }
    const elapsedMs = performance.now() - started

    expect(seen).toEqual([expected])
    expect(elapsedMs).toBeLessThan(500)
  })

  it('surfaces Retry-After and Connect RetryInfo on rate-limited stream calls and trailers', async () => {
    const rateLimited = new GrokConnectClient({
      auth: { accessToken: 'fixture' },
      fetchImpl: async () => new Response(
        JSON.stringify({
          code: 'resource_exhausted',
          details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '7.5s' }]
        }),
        { status: 429, headers: { 'retry-after': '4', 'content-type': 'application/json' } }
      )
    })
    const httpErr = await rateLimited.watchTranscripts({ cursors: [] }).next().catch((error: unknown) => error)
    expect(httpErr).toBeInstanceOf(GrokConnectError)
    expect((httpErr as GrokConnectError).retryAfterMs).toBe(4000)

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encodeConnectFrame(0x02, {
          error: {
            code: 'resource_exhausted',
            message: 'quota',
            details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '9s' }]
          }
        }))
        controller.close()
      }
    })
    const streamClient = new GrokConnectClient({
      auth: { accessToken: 'fixture' },
      fetchImpl: async () => new Response(stream)
    })
    const streamErr = await (async () => {
      try {
        for await (const _frame of streamClient.watchTranscripts({ cursors: [] })) { /* drain */ }
        return undefined
      } catch (error) {
        return error
      }
    })()
    expect(streamErr).toBeInstanceOf(GrokConnectError)
    expect((streamErr as GrokConnectError).retryAfterMs).toBe(9000)
  })

  it.each([
    ['unauthenticated', 401],
    ['permission_denied', 403],
    ['resource_exhausted', 429]
  ])('maps Connect stream trailer code %s to HTTP %s so auth retry and rate-limit checks apply', async (code, status) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encodeConnectFrame(0x00, { ping: {} }))
        controller.enqueue(encodeConnectFrame(0x02, { error: { code, message: `${code} from trailer` } }))
        controller.close()
      }
    })
    const client = new GrokConnectClient({
      auth: { accessToken: 'fixture' },
      fetchImpl: async () => new Response(stream)
    })
    const err = await (async () => {
      try {
        for await (const _frame of client.watchTranscripts({ cursors: [] })) { /* drain */ }
        return undefined
      } catch (error) {
        return error
      }
    })()
    expect(err).toBeInstanceOf(GrokConnectError)
    expect(err).toMatchObject({ status, code })
  })
})

describe('multipart attachment upload concurrency', () => {
  it('uploads multipart parts with bounded concurrency instead of sequentially', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const putOrder: string[] = []
    const bytes = Buffer.alloc(6 * 1024 * 1024, 7)
    const client = new GrokConnectClient({
      auth: { accessToken: 'fixture' },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/BeginGrokBotAttachmentUpload')) {
          return Response.json({ mode: 3, uploadToken: 'up_multi', partSizeBytes: 1024 * 1024 })
        }
        if (url.endsWith('/PresignGrokBotAttachmentUploadParts')) {
          const body = JSON.parse(String(init?.body)) as { parts: Array<{ part_number: number }> }
          return Response.json({
            parts: body.parts.map((p) => ({
              partNumber: p.part_number,
              offsetBytes: (p.part_number - 1) * 1024 * 1024,
              sizeBytes: 1024 * 1024,
              target: { url: `https://storage.cursor.sh/part-${p.part_number}` }
            }))
          })
        }
        if (url.endsWith('/CompleteGrokBotAttachmentUpload')) {
          return Response.json({ alias: 'store://agent-1/big.bin', fileName: 'big.bin', sizeBytes: bytes.length })
        }
        if (init?.method === 'PUT') {
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          await new Promise((resolve) => setTimeout(resolve, 25))
          putOrder.push(url)
          inFlight--
          return new Response('', { status: 200 })
        }
        throw new Error(`Unexpected URL ${url}`)
      }) as typeof fetch
    })

    const out = await client.uploadAttachment({
      agentId: 'agent-1',
      fileName: 'big.bin',
      mimeType: 'application/octet-stream',
      bytes
    })
    expect(out.alias).toBe('store://agent-1/big.bin')
    expect(putOrder).toHaveLength(6)
    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(3)
  })
})


describe('Grok attachment upload mode and refusal (0.78.5)', () => {
  it('parses numeric and JSON-name upload modes', () => {
    expect(parseAttachmentUploadMode(0)).toBe(GROK_BOT_ATTACHMENT_UPLOAD_MODE.UNSPECIFIED)
    expect(parseAttachmentUploadMode(1)).toBe(GROK_BOT_ATTACHMENT_UPLOAD_MODE.USE_BOX)
    expect(parseAttachmentUploadMode(2)).toBe(GROK_BOT_ATTACHMENT_UPLOAD_MODE.SINGLE_PUT)
    expect(parseAttachmentUploadMode(3)).toBe(GROK_BOT_ATTACHMENT_UPLOAD_MODE.MULTIPART)
    expect(parseAttachmentUploadMode(4)).toBe(GROK_BOT_ATTACHMENT_UPLOAD_MODE.REFUSED)
    expect(parseAttachmentUploadMode('GROK_BOT_ATTACHMENT_UPLOAD_MODE_SINGLE_PUT')).toBe(
      GROK_BOT_ATTACHMENT_UPLOAD_MODE.SINGLE_PUT
    )
    expect(parseAttachmentUploadMode('MULTIPART')).toBe(GROK_BOT_ATTACHMENT_UPLOAD_MODE.MULTIPART)
  })

  it('rejects unknown or out-of-range upload modes', () => {
    expect(parseAttachmentUploadMode(5)).toBeUndefined()
    expect(parseAttachmentUploadMode(-1)).toBeUndefined()
    expect(parseAttachmentUploadMode(1.5)).toBeUndefined()
    expect(parseAttachmentUploadMode('GROK_BOT_ATTACHMENT_UPLOAD_MODE_UNKNOWN')).toBeUndefined()
    expect(parseAttachmentUploadMode(null)).toBeUndefined()
  })

  it('parses numeric and JSON-name refusals', () => {
    expect(parseAttachmentUploadRefusal(0)).toBe(GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL.UNSPECIFIED)
    expect(parseAttachmentUploadRefusal(1)).toBe(GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL.TOO_LARGE)
    expect(parseAttachmentUploadRefusal(8)).toBe(GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL.UNSUPPORTED_TYPE)
    expect(parseAttachmentUploadRefusal('GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_TARGET_CHANGED')).toBe(
      GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL.TARGET_CHANGED
    )
    expect(parseAttachmentUploadRefusal('SIZE_MISMATCH')).toBe(
      GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL.SIZE_MISMATCH
    )
    expect(parseAttachmentUploadRefusal(9)).toBeUndefined()
  })
})


describe('Grok attachment upload refusal branch (0.78.5 enum)', () => {
  it('rejects when Begin returns a refused mode by JSON enum name', async () => {
    const client = new GrokConnectClient({
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            mode: 'GROK_BOT_ATTACHMENT_UPLOAD_MODE_REFUSED',
            refusal: 'GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_TOO_LARGE'
          }),
          { status: 200 }
        )) as typeof fetch,
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' }
    })

    await expect(
      client.uploadAttachment({
        agentId: 'agent-1',
        fileName: 'big.png',
        bytes: Buffer.from([1, 2, 3])
      })
    ).rejects.toThrow(/refused/)
  })

  it('treats an unparseable future refusal code as refused (fail safe)', async () => {
    const client = new GrokConnectClient({
      fetchImpl: (async () =>
        new Response(JSON.stringify({ mode: 0, refusal: 99 }), { status: 200 })) as typeof fetch,
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' }
    })

    await expect(
      client.uploadAttachment({
        agentId: 'agent-1',
        fileName: 'big.png',
        bytes: Buffer.from([1, 2, 3])
      })
    ).rejects.toThrow(/refused/)
  })
})


describe('Grok attachment upload abort (0.78.5)', () => {
  it('calls AbortGrokBotAttachmentUpload when the caller cancels mid-upload', async () => {
    const aborted: Array<{ url: string; body: Record<string, unknown> }> = []
    const controller = new AbortController()
    let putStarted = false

    const client = new GrokConnectClient({
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/BeginGrokBotAttachmentUpload')) {
          return new Response(
            JSON.stringify({
              mode: 2,
              uploadToken: 'up_tok_1',
              put: { url: 'https://storage/put-1', headers: {} }
            }),
            { status: 200 }
          )
        }
        if (url === 'https://storage/put-1') {
          putStarted = true
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), {
              once: true
            })
          })
        }
        if (url.endsWith('/AbortGrokBotAttachmentUpload')) {
          aborted.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> })
          return new Response('{}', { status: 200 })
        }
        throw new Error(`Unexpected URL ${url}`)
      }) as typeof fetch,
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' }
    })

    const upload = client.uploadAttachment(
      {
        agentId: 'agent-1',
        fileName: 'a.png',
        bytes: Buffer.from([1, 2, 3])
      },
      controller.signal
    )

    await vi.waitFor(() => expect(putStarted).toBe(true))
    controller.abort()

    await expect(upload).rejects.toThrow()
    await vi.waitFor(() => expect(aborted).toHaveLength(1))
    expect(aborted[0]!.url).toContain('/AbortGrokBotAttachmentUpload')
    expect(aborted[0]!.body).toEqual({ upload_token: 'up_tok_1' })
  })

  it('calls AbortGrokBotAttachmentUpload when a part PUT fails', async () => {
    const aborted: string[] = []
    const client = new GrokConnectClient({
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input)
        if (url.endsWith('/BeginGrokBotAttachmentUpload')) {
          return new Response(
            JSON.stringify({
              mode: 2,
              uploadToken: 'up_tok_1',
              put: { url: 'https://storage/put-1', headers: {} }
            }),
            { status: 200 }
          )
        }
        if (url === 'https://storage/put-1') {
          return new Response('', { status: 500 })
        }
        if (url.endsWith('/AbortGrokBotAttachmentUpload')) {
          aborted.push(url)
          return new Response('{}', { status: 200 })
        }
        throw new Error(`Unexpected URL ${url}`)
      }) as typeof fetch,
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' }
    })

    await expect(
      client.uploadAttachment({
        agentId: 'agent-1',
        fileName: 'a.png',
        bytes: Buffer.from([1, 2, 3])
      })
    ).rejects.toThrow(/PUT failed/)

    await vi.waitFor(() => expect(aborted).toHaveLength(1))
    expect(aborted[0]).toContain('/AbortGrokBotAttachmentUpload')
  })
})
