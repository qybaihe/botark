import { describe, expect, it, vi } from 'vitest'
import { downloadFsRawFile, fetchFsRawPreview, fetchHttpWorkspaceFile, guessMime } from './fs'
import type { MuseNativeGateway } from './gateway'

const MiB = 1024 * 1024

it('downloads the entire 9 MiB file separately from its marked 8 MiB preview', async () => {
  const sample = new Uint8Array(9 * MiB).fill(42)
  sample[sample.length - 1] = 9
  const requestBinary = vi.fn<MuseNativeGateway['requestBinary']>()
    .mockResolvedValueOnce({
      status: 206, contentRange: `bytes 0-${8 * MiB - 1}/${9 * MiB}`,
      body: sample.subarray(0, 8 * MiB), truncated: false
    })
    .mockResolvedValueOnce({ status: 200, body: sample, contentLength: sample.length, truncated: false })
  const gateway = { requestBinary } as unknown as MuseNativeGateway
  const path = 'workspace/report.bin'
  const preview = await fetchFsRawPreview(gateway, path)
  expect(preview).toMatchObject({ byteLength: 8 * MiB, truncated: true })
  expect(requestBinary).toHaveBeenNthCalledWith(1, 'fs.raw', { path, _range: { start: 0, end: 8 * MiB - 1 } }, 120_000, 8 * MiB)
  const download = await downloadFsRawFile(gateway, path)
  expect(download).toMatchObject({ byteLength: 9 * MiB, truncated: false })
  expect(Buffer.from(download.dataBase64, 'base64').at(-1)).toBe(9)
  expect(requestBinary).toHaveBeenNthCalledWith(2, 'fs.raw', { path }, 120_000, undefined)
})

it('rejects partial and unexpectedly short download responses', async () => {
  const requestBinary = vi.fn<MuseNativeGateway['requestBinary']>()
    .mockResolvedValueOnce({ status: 206, body: new Uint8Array(5), truncated: false })
    .mockResolvedValueOnce({ status: 200, body: new Uint8Array(5), contentLength: 9, truncated: false })
  const gateway = { requestBinary } as unknown as MuseNativeGateway
  await expect(downloadFsRawFile(gateway, 'workspace/a')).rejects.toThrow('complete file')
  await expect(downloadFsRawFile(gateway, 'workspace/a')).rejects.toThrow('complete file')
})

it('cancels an HTTP preview stream at its byte limit even without Content-Length', async () => {
  let pulls = 0
  const cancel = vi.fn()
  const response = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++
      controller.enqueue(new Uint8Array(3 * MiB))
    },
    cancel
  }))
  const preview = await fetchHttpWorkspaceFile(async () => response, 'https://muse.ai/file.bin', false)
  expect(preview).toMatchObject({ byteLength: 8 * MiB, truncated: true })
  expect(pulls).toBeLessThanOrEqual(4)
  expect(cancel).toHaveBeenCalledOnce()
})

describe('guessMime', () => {
  it.each([
    ['workspace/report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['workspace/Q4.XLSX?sig=1', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['workspace/deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['workspace/archive.zip', 'application/zip'],
    ['workspace/photo.avif', 'image/avif'],
    ['workspace/photo.bmp', 'image/bmp'],
    ['workspace/voice.aac', 'audio/aac'],
    ['workspace/voice.m4a', 'audio/mp4'],
    ['workspace/voice.flac', 'audio/flac'],
    ['workspace/voice.opus', 'audio/opus'],
    ['workspace/movie.mkv', 'video/x-matroska'],
    ['workspace/movie.avi', 'video/x-msvideo'],
    ['workspace/notes.txt', 'text/plain'],
    ['workspace/unknown.bin', undefined]
  ])('maps %s → %s', (path, mime) => {
    expect(guessMime(path)).toBe(mime)
  })

  it('infers OOXML MIME for .xlsx downloads served as application/octet-stream', async () => {
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])
    const requestBinary = vi.fn<MuseNativeGateway['requestBinary']>().mockResolvedValue({
      status: 200,
      contentType: 'application/octet-stream',
      body: zipBytes,
      contentLength: zipBytes.length,
      truncated: false
    })
    const gateway = { requestBinary } as unknown as MuseNativeGateway
    const file = await downloadFsRawFile(gateway, 'workspace/outputs/budget.xlsx')
    expect(file.mimeType).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  })

  it.each(['workspace/voice.opus', 'workspace/voice.aac'])(
    'uses the 32 MiB media preview limit for %s',
    async (path) => {
      const requestBinary = vi.fn<MuseNativeGateway['requestBinary']>().mockResolvedValue({
        status: 206,
        contentRange: 'bytes 0-3/4',
        body: new Uint8Array(4),
        truncated: false
      })
      const gateway = { requestBinary } as unknown as MuseNativeGateway
      await fetchFsRawPreview(gateway, path)
      expect(requestBinary).toHaveBeenCalledWith(
        'fs.raw', { path, _range: { start: 0, end: 32 * MiB - 1 } }, 120_000, 32 * MiB
      )
    }
  )
})
