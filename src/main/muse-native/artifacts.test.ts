import { describe, expect, it, vi } from 'vitest'
import {
  MuseArtifactUnavailableError,
  buildMuseArtifactUri,
  extractArtifactCandidates,
  isSafeMuseDownloadUrl,
  parseMuseArtifactRef,
  resolveMuseArtifactFile,
  sanitizeDownloadFilename,
  selectArtifactCandidate,
  type MuseArtifactResolverDeps
} from './artifacts'
import { parseMediaParts, parseRichWidgets } from './chatExtractors'

const TXT = 'http://127.0.0.1:17901 | 节点A\nhttp://127.0.0.1:17902 | 节点B\n'

function makeDeps(overrides: Partial<MuseArtifactResolverDeps> = {}): MuseArtifactResolverDeps {
  return {
    download: false,
    request: vi.fn(async () => ({})),
    requestBinary: vi.fn(async () => {
      throw Object.assign(new Error('HTTP 404'), { status: 404 })
    }),
    httpFetch: vi.fn(async () => new Response('not found', { status: 404 })),
    ...overrides
  }
}

describe('Muse artifact reference & filename helpers (#166)', () => {
  it('parses muse-artifact URIs, workspace paths, and explicit metadata', () => {
    expect(parseMuseArtifactRef('muse-artifact://art_123', { name: '节点列表' })).toEqual({
      path: undefined, artifactId: 'art_123', name: '节点列表', mimeType: undefined, sessionId: undefined
    })
    expect(parseMuseArtifactRef(buildMuseArtifactUri({ name: '节点列表' }))).toMatchObject({ name: '节点列表' })
    expect(parseMuseArtifactRef('workspace/out/nodes.txt')).toMatchObject({ path: 'workspace/out/nodes.txt', name: 'nodes.txt' })
  })

  it('sanitizes download filenames, infers text extension, and blocks traversal/reserved names', () => {
    expect(sanitizeDownloadFilename('节点列表', 'workspace/generated/nodes_1.txt', 'text/plain')).toBe('节点列表.txt')
    expect(sanitizeDownloadFilename('../../etc/passwd', undefined, 'text/plain')).toBe('passwd.txt')
    expect(sanitizeDownloadFilename('..\\..\\evil?.txt')).toBe('evil_.txt')
    expect(sanitizeDownloadFilename('CON', undefined, 'text/plain')).toBe('_CON.txt')
    expect(sanitizeDownloadFilename('.hidden')).toBe('hidden')
    const long = sanitizeDownloadFilename(`${'文'.repeat(200)}.txt`)
    expect(Array.from(long).length).toBeLessThanOrEqual(120)
    expect(long.endsWith('.txt')).toBe(true)
  })

  it.each([
    ['video/mp4', '.mp4'],
    ['video/quicktime', '.mov'],
    ['video/webm', '.webm'],
    ['audio/mpeg', '.mp3'],
    ['audio/mp4', '.m4a'],
    ['audio/wav', '.wav'],
    ['audio/ogg', '.ogg'],
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx'],
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx'],
    ['application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pptx']
  ])('restores a missing extension from the artifact MIME type %s', (mimeType, extension) => {
    expect(sanitizeDownloadFilename('artifact', undefined, mimeType)).toBe(`artifact${extension}`)
    expect(sanitizeDownloadFilename('artifact', undefined, mimeType.toUpperCase() + '; charset=binary'))
      .toBe(`artifact${extension}`)
    expect(sanitizeDownloadFilename('explicit.bin', undefined, mimeType)).toBe('explicit.bin')
    const long = sanitizeDownloadFilename('x'.repeat(200), undefined, mimeType)
    expect(long.length).toBeLessThanOrEqual(120)
    expect(long.endsWith(extension)).toBe(true)
  })

  it('accepts only credential-free HTTPS download URLs and blocks loopback/private hosts', () => {
    expect(isSafeMuseDownloadUrl('https://muse.ai/api/artifacts/download?id=1')).toBe(true)
    expect(isSafeMuseDownloadUrl('https://cdn.example.com/exports/nodes.txt?sig=abc')).toBe(true)
    expect(isSafeMuseDownloadUrl('http://muse.ai/insecure')).toBe(false)
    expect(isSafeMuseDownloadUrl('https://user:pass@muse.ai/file')).toBe(false)
    expect(isSafeMuseDownloadUrl('file:///etc/passwd')).toBe(false)
    expect(isSafeMuseDownloadUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeMuseDownloadUrl('https://127.0.0.1:8080/steal')).toBe(false)
    expect(isSafeMuseDownloadUrl('https://192.168.1.5/internal')).toBe(false)
    expect(isSafeMuseDownloadUrl('https://localhost/file')).toBe(false)
    expect(isSafeMuseDownloadUrl('https://[::1]/file')).toBe(false)
  })
})

describe('Muse artifact filename hardening (#391 review)', () => {
  const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

  it('bounds long CJK, emoji, and mixed titles by UTF-8 bytes while preserving the extension', () => {
    const cjk = sanitizeDownloadFilename('文'.repeat(200), undefined, 'video/mp4')
    expect(Buffer.byteLength(cjk, 'utf8')).toBeLessThanOrEqual(240)
    expect(Array.from(cjk).length).toBeLessThanOrEqual(120)
    expect(cjk).toBe(`${'文'.repeat(78)}.mp4`)

    const emoji = sanitizeDownloadFilename(`${'😀'.repeat(200)}.mp4`)
    expect(Buffer.byteLength(emoji, 'utf8')).toBe(240)
    expect(emoji).toBe(`${'😀'.repeat(59)}.mp4`)
    expect(emoji).not.toMatch(LONE_SURROGATE)

    const mixed = sanitizeDownloadFilename(`${'季度报表📊Q4'.repeat(30)}.xlsx`)
    expect(Buffer.byteLength(mixed, 'utf8')).toBeLessThanOrEqual(240)
    expect(mixed.endsWith('.xlsx')).toBe(true)
    expect(mixed).not.toMatch(LONE_SURROGATE)
  })

  it('keeps multi-code-point grapheme clusters intact when truncating', () => {
    const family = '👨‍👩‍👧'
    const out = sanitizeDownloadFilename(family.repeat(40), undefined, 'image/png')
    const stem = out.slice(0, -'.png'.length)
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(240)
    expect(stem).toBe(family.repeat(13))
    expect(stem.endsWith('\u200d')).toBe(false)
  })

  it('blocks Windows device names even when padded with spaces/dots or mixed case', () => {
    expect(sanitizeDownloadFilename('CON .mp4', undefined, 'video/mp4')).toBe('_CON .mp4')
    expect(sanitizeDownloadFilename('com1 .TXT')).toBe('_com1 .TXT')
    expect(sanitizeDownloadFilename('  Lpt9  ', undefined, 'text/plain')).toBe('_Lpt9.txt')
    expect(sanitizeDownloadFilename('aux.', undefined, 'application/pdf')).toBe('_aux.pdf')
    expect(sanitizeDownloadFilename('console.mp4', undefined, 'video/mp4')).toBe('console.mp4')
  })

  it('strips trailing dots/spaces before appending a restored extension', () => {
    expect(sanitizeDownloadFilename('clip.', undefined, 'video/mp4')).toBe('clip.mp4')
    expect(sanitizeDownloadFilename('clip.  ', undefined, 'video/mp4')).toBe('clip.mp4')
    expect(sanitizeDownloadFilename('clip.mp4', undefined, 'video/mp4')).toBe('clip.mp4')
  })

  it('strips bidi/format controls and lone surrogates from suggested save names', () => {
    expect(sanitizeDownloadFilename('video\u202Emoc.mp4', undefined, 'video/mp4')).toBe('videomoc.mp4')
    expect(sanitizeDownloadFilename('clip\u202Egpj', undefined, 'image/jpeg')).toBe('clipgpj.jpg')
    expect(sanitizeDownloadFilename('\ufeff\u200b节点\u2066列表\u2069\u200e\u2060', undefined, 'text/plain')).toBe(
      '节点列表.txt'
    )
    const surrogate = sanitizeDownloadFilename('a\ud800b\udc00😀', undefined, 'text/plain')
    expect(surrogate).toBe('ab😀.txt')
    expect(surrogate).not.toMatch(LONE_SURROGATE)
  })

  it('preserves ZWNJ in Persian/Malayalam titles, blocks joiner-disguised device names, and strips all Bidi_Control', () => {
    expect(sanitizeDownloadFilename('می\u200cروم', undefined, 'video/mp4')).toBe('می\u200cروم.mp4')
    expect(sanitizeDownloadFilename('അവന്\u200c.mp4')).toBe('അവന്\u200c.mp4')
    expect(sanitizeDownloadFilename('CO\u200cN', undefined, 'text/plain')).toBe('_CO\u200cN.txt')
    expect(sanitizeDownloadFilename('CO\u200dN', undefined, 'text/plain')).toBe('_CO\u200dN.txt')
    const allBidi = '\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069'
    expect(sanitizeDownloadFilename(`a${allBidi}b`, undefined, 'text/plain')).not.toMatch(/\p{Bidi_Control}/u)
  })

  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])(
    'ignores Object.prototype key %s as a MIME type',
    (mime) => {
      expect(sanitizeDownloadFilename('clip', undefined, mime)).toBe('clip')
      expect(sanitizeDownloadFilename('clip', undefined, `${mime}; charset=utf-8`)).toBe('clip')
    }
  )

  it.each([
    ['audio/x-wav', '.wav'],
    ['audio/wave', '.wav'],
    ['audio/vnd.wave', '.wav'],
    ['audio/x-m4a', '.m4a'],
    ['audio/mp3', '.mp3'],
    ['audio/opus', '.opus'],
    ['audio/aac', '.aac'],
    ['audio/flac', '.flac'],
    ['video/x-quicktime', '.mov'],
    ['video/x-matroska', '.mkv'],
    ['video/x-msvideo', '.avi'],
    ['image/jpg', '.jpg'],
    ['image/avif', '.avif'],
    ['image/bmp', '.bmp'],
    ['application/zip', '.zip']
  ])('maps common MIME alias %s → %s', (mime, ext) => {
    expect(sanitizeDownloadFilename('artifact', undefined, mime)).toBe(`artifact${ext}`)
  })
})

describe('Muse artifact presentation extraction (#166)', () => {
  it('turns a pathless artifact presentation ("节点列表") into a downloadable file part instead of dropping it', () => {
    const payload = {
      display_text: '节点列表',
      presentations: [
        {
          kind: 'artifact',
          widget_id: 'w_art',
          title: '节点列表',
          data: { artifact_id: 'art_123', title: '节点列表', mime_type: 'text/plain' }
        }
      ]
    }
    expect(parseMediaParts(payload)).toEqual([
      { kind: 'file', path: 'muse-artifact://art_123', name: '节点列表', mimeType: 'text/plain', imageId: 'art_123' }
    ])
    expect(parseRichWidgets(payload)).toEqual([])
  })

  it('supports name-only generated_file widgets and keeps inline markdown documents as rich widgets', () => {
    expect(parseMediaParts({
      widgets: [{ kind: 'generated_file', widget_id: 'w2', data: { name: '节点列表' } }]
    })).toMatchObject([
      { kind: 'file', path: buildMuseArtifactUri({ name: '节点列表' }), name: '节点列表' }
    ])
    const mdPayload = {
      widgets: [{ kind: 'document', widget_id: 'w3', data: { title: 'Report', markdown: '# Hello' } }]
    }
    expect(parseMediaParts(mdPayload)).toEqual([])
    expect(parseRichWidgets(mdPayload)).toMatchObject([{ kind: 'markdown', title: 'Report', markdown: '# Hello' }])
  })
})

describe('resolveMuseArtifactFile (#166)', () => {
  it('reads direct workspace paths via fs.raw and falls back to fs.read', async () => {
    const byteLen = Buffer.byteLength(TXT, 'utf8')
    const viaRaw = makeDeps({
      requestBinary: vi.fn(async (_m, params) => ({
        status: params['_range'] ? 206 : 200,
        contentRange: params['_range'] ? `bytes 0-${byteLen - 1}/${byteLen}` : undefined,
        contentType: 'text/plain',
        body: Buffer.from(TXT, 'utf8'),
        truncated: false
      }))
    })
    const file = await resolveMuseArtifactFile('workspace/nodes.txt', viaRaw)
    expect(file.mimeType).toBe('text/plain')
    expect(Buffer.from(file.dataBase64, 'base64').toString('utf8')).toBe(TXT)

    const viaRead = makeDeps({
      request: vi.fn(async (method) => method === 'fs.read' ? { content: TXT, mime_type: 'text/plain' } : {})
    })
    const fallback = await resolveMuseArtifactFile('workspace/nodes.txt', viaRead)
    expect(Buffer.from(fallback.dataBase64, 'base64').toString('utf8')).toBe(TXT)
  })

  it('resolves pathless artifact IDs via artifacts.fetch_url presigned HTTPS URL using partition fetch', async () => {
    const httpFetch = vi.fn(async () => new Response(TXT, {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' }
    }))
    const deps = makeDeps({
      download: true,
      request: vi.fn(async (method, params) => {
        if (method === 'artifacts.fetch_url') {
          expect(params).toEqual({ artifact_id: 'art_123', id: 'art_123' })
          return { ok: true, result: { download_url: 'https://cdn.muse.ai/artifacts/art_123/nodes.txt?sig=xyz' } }
        }
        return {}
      }),
      httpFetch
    })
    const file = await resolveMuseArtifactFile('muse-artifact://art_123', deps)
    expect(httpFetch).toHaveBeenCalledExactlyOnceWith('https://cdn.muse.ai/artifacts/art_123/nodes.txt?sig=xyz', { method: 'GET' })
    expect(Buffer.from(file.dataBase64, 'base64').toString('utf8')).toBe(TXT)
    expect(file.truncated).toBe(false)
  })

  it('falls back to artifacts.list and fs.list by artifact ID or session-scoped file name ("节点列表")', async () => {
    const depsById = makeDeps({
      request: vi.fn(async (method) => {
        if (method === 'artifacts.list') {
          return { artifacts: [{ id: 'art_123', name: '节点列表.txt', path: 'workspace/节点列表.txt' }] }
        }
        return {}
      }),
      requestBinary: vi.fn(async (_m, params) => {
        expect(params['path']).toBe('workspace/节点列表.txt')
        return { status: 200, contentType: 'text/plain', body: Buffer.from(TXT, 'utf8'), truncated: false }
      })
    })
    const byId = await resolveMuseArtifactFile({ artifactId: 'art_123', name: '节点列表' }, depsById)
    expect(Buffer.from(byId.dataBase64, 'base64').toString('utf8')).toBe(TXT)

    const candidates = extractArtifactCandidates({
      entries: [
        { name: '节点列表.txt', path: 'workspace/old/节点列表.txt', session_id: 'other', updated_at_ms: 100 },
        { name: '节点列表.txt', path: 'workspace/curr/节点列表.txt', session_id: 'sess_1', updated_at_ms: 50 }
      ]
    })
    expect(selectArtifactCandidate(candidates, { name: '节点列表', sessionId: 'sess_1' })?.path)
      .toBe('workspace/curr/节点列表.txt')
  })

  it('tries the MIME-specific extension for a name-only media artifact', async () => {
    const placeholderBytes = Buffer.from('fixture')
    const requestBinary = vi.fn(async (_method, params) => {
      if (params['path'] !== 'workspace/outputs/clip.mp4') {
        throw Object.assign(new Error('HTTP 404'), { status: 404 })
      }
      return { status: 200, contentType: 'video/mp4', body: placeholderBytes, truncated: false }
    })
    const deps = makeDeps({ requestBinary })
    const file = await resolveMuseArtifactFile({ name: 'clip', mimeType: 'video/mp4' }, deps)
    expect(file).toMatchObject({
      path: 'workspace/outputs/clip.mp4',
      mimeType: 'video/mp4',
      dataBase64: placeholderBytes.toString('base64')
    })
    expect(requestBinary).toHaveBeenCalledWith(
      'fs.raw', expect.objectContaining({ path: 'workspace/outputs/clip.mp4' }), expect.any(Number), expect.any(Number)
    )
  })

  it('rejects path traversal before any network call and surfaces a clear error when bytes are unavailable', async () => {
    const deps = makeDeps()
    await expect(resolveMuseArtifactFile('workspace/../secret.txt', deps)).rejects.toThrow('unsafe fs path')
    expect(deps.requestBinary).not.toHaveBeenCalled()
    expect(deps.httpFetch).not.toHaveBeenCalled()

    await expect(resolveMuseArtifactFile(buildMuseArtifactUri({ artifactId: 'art_missing', name: '节点列表' }), deps))
      .rejects.toThrow(MuseArtifactUnavailableError)
    await expect(resolveMuseArtifactFile({ artifactId: 'art_missing', name: '节点列表' }, deps))
      .rejects.toThrow('Muse 暂未提供产物「节点列表」的文件内容下载接口')
  })

  it('trims trailing dots before probing MIME-suffixed names instead of producing clip..mp4', async () => {
    const probed: string[] = []
    const requestBinary = vi.fn(async (_method, params) => {
      const path = String(params['path'])
      probed.push(path)
      if (path !== 'workspace/clip.mp4') throw Object.assign(new Error('HTTP 404'), { status: 404 })
      return { status: 200, contentType: 'video/mp4', body: Buffer.from('mp4'), truncated: false }
    })
    const file = await resolveMuseArtifactFile({ name: 'clip.', mimeType: 'video/mp4' }, makeDeps({ requestBinary }))
    expect(file.path).toBe('workspace/clip.mp4')
    expect(probed.slice(0, 4)).toEqual([
      'workspace/clip.',
      'workspace/outputs/clip.',
      'workspace/generated/clip.',
      'workspace/clip.mp4'
    ])
    expect(probed.some((p) => p.includes('..'))).toBe(false)
  })

  it('ignores prototype-key MIME types when probing name-only artifacts', async () => {
    const probed: string[] = []
    const requestBinary = vi.fn(async (_method, params) => {
      probed.push(String(params['path']))
      throw Object.assign(new Error('HTTP 404'), { status: 404 })
    })
    for (const mimeType of ['__proto__', 'constructor']) {
      probed.length = 0
      await expect(resolveMuseArtifactFile({ name: 'clip', mimeType }, makeDeps({ requestBinary })))
        .rejects.toThrow(MuseArtifactUnavailableError)
      expect(probed).toEqual([
        'workspace/clip', 'workspace/outputs/clip', 'workspace/generated/clip',
        'workspace/clip.txt', 'workspace/outputs/clip.txt', 'workspace/generated/clip.txt',
        'workspace/clip.md', 'workspace/outputs/clip.md', 'workspace/generated/clip.md',
        'workspace/clip.json', 'workspace/outputs/clip.json', 'workspace/generated/clip.json',
        'workspace/clip.csv', 'workspace/outputs/clip.csv', 'workspace/generated/clip.csv'
      ])
    }
  })

  it('prefers the exact name, never double-appends an explicit suffix, and keeps CJK/emoji probes verbatim', async () => {
    const exactProbed: string[] = []
    const exact = makeDeps({
      requestBinary: vi.fn(async (_m, params) => {
        exactProbed.push(String(params['path']))
        return { status: 200, contentType: 'video/mp4', body: Buffer.from('x'), truncated: false }
      })
    })
    await resolveMuseArtifactFile({ name: 'clip', mimeType: 'video/mp4' }, exact)
    expect(exactProbed).toEqual(['workspace/clip'])

    const suffixedProbed: string[] = []
    const suffixed = makeDeps({
      requestBinary: vi.fn(async (_m, params) => {
        suffixedProbed.push(String(params['path']))
        throw Object.assign(new Error('HTTP 404'), { status: 404 })
      })
    })
    await expect(resolveMuseArtifactFile({ name: 'clip.mp4', mimeType: 'video/mp4' }, suffixed))
      .rejects.toThrow(MuseArtifactUnavailableError)
    expect(suffixedProbed).toEqual(['workspace/clip.mp4', 'workspace/outputs/clip.mp4', 'workspace/generated/clip.mp4'])

    const emojiProbed: string[] = []
    const emoji = makeDeps({
      requestBinary: vi.fn(async (_m, params) => {
        emojiProbed.push(String(params['path']))
        throw Object.assign(new Error('HTTP 404'), { status: 404 })
      })
    })
    await expect(resolveMuseArtifactFile({ name: '😀节点列表' }, emoji)).rejects.toThrow(MuseArtifactUnavailableError)
    expect(emojiProbed).toContain('workspace/😀节点列表')
    expect(emojiProbed).toContain('workspace/😀节点列表.txt')
  })

  it('recovers OOXML MIME and extension for a .docx artifact served as application/octet-stream', async () => {
    // Minimal ZIP local-file header (PK\x03\x04) followed by placeholder bytes.
    const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])
    const deps = makeDeps({
      requestBinary: vi.fn(async () => ({
        status: 200,
        contentType: 'application/octet-stream',
        body: zipBytes,
        truncated: false
      }))
    })
    const file = await resolveMuseArtifactFile('workspace/outputs/季度报表.docx', deps)
    expect(file.mimeType).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    expect(sanitizeDownloadFilename('季度报表', file.path, file.mimeType)).toBe('季度报表.docx')
  })
})
