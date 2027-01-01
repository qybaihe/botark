import { afterEach, describe, expect, it } from 'vitest'
import {
  createLongMemoryProvider,
  type LongMemoryProvider,
  type LongMemoryProviderOptions
} from './longMemoryProvider'

describe('NativeLongMemoryProvider', () => {
  const opened: LongMemoryProvider[] = []

  function provider(options?: LongMemoryProviderOptions): LongMemoryProvider {
    const memory = createLongMemoryProvider(options)
    opened.push(memory)
    return memory
  }

  afterEach(async () => {
    await Promise.all(opened.splice(0).map((memory) => memory.close()))
  })

  it('ingests and recalls through the installed longmemory package', async () => {
    const memory = provider()

    const ingested = await memory.ingest({ user_id: 'alice', text: 'I prefer TypeScript' })
    expect(ingested).toBeTruthy()

    const recalled = await memory.recall({ text: 'What language?', mode: 'strict' })
    expect(JSON.stringify(recalled)).toContain('I prefer TypeScript')
  })

  it('accepts the documented persistent options without loading the package until first use', async () => {
    const memory = provider({
      store: 'sqlite',
      db_path: './longmemory.db',
      tenant_id: 'acme',
      user_id: 'alice'
    })

    await expect(memory.close()).resolves.toBeUndefined()
  })
})
