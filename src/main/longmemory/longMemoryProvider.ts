/**
 * Optional native LongMemory provider (https://www.npmjs.com/package/longmemory).
 *
 * This integration is opt-in and has no effect on the default memory path.
 * The official `longmemory` package is loaded lazily on first use, so builds
 * and existing providers work even when the optional dependency is absent.
 *
 * Runtime requirements:
 * - Node.js >= 20 (BotArk targets Node.js >= 22.19)
 * - npm package `longmemory@2.1.6` (declared under `optionalDependencies`)
 *
 * Actual setup:
 *   npm install longmemory@2.1.6
 *
 * Only the verified SDK surface is wrapped: `createMemory`, `ingest`,
 * `recall`, and `close`, with the documented `store`, `db_path`, `tenant_id`,
 * and `user_id` create options. Callers construct this provider explicitly
 * when they want native LongMemory-backed storage.
 */

export interface LongMemoryProviderOptions {
  store?: 'sqlite'
  db_path?: string
  tenant_id?: string
  user_id?: string
}

export interface LongMemoryIngestInput {
  user_id: string
  text: string
}

export interface LongMemoryRecallInput {
  text: string
  mode?: 'strict'
}

export interface LongMemoryProvider {
  ingest(input: LongMemoryIngestInput): Promise<unknown>
  recall(input: LongMemoryRecallInput): Promise<unknown>
  close(): Promise<void>
}

interface LongMemoryRuntime {
  ingest(input: LongMemoryIngestInput): Promise<unknown>
  recall(input: LongMemoryRecallInput): Promise<unknown>
  close(): Promise<void>
}

const OPTION_KEYS = ['store', 'db_path', 'tenant_id', 'user_id'] as const

export class NativeLongMemoryProvider implements LongMemoryProvider {
  private runtime?: Promise<LongMemoryRuntime>

  constructor(private readonly options: LongMemoryProviderOptions = {}) {}

  private sdkOptions(): LongMemoryProviderOptions | undefined {
    const out: LongMemoryProviderOptions = {}
    for (const key of OPTION_KEYS) {
      const value = this.options[key]
      if (value !== undefined) Object.assign(out, { [key]: value })
    }
    return Object.keys(out).length > 0 ? out : undefined
  }

  private load(): Promise<LongMemoryRuntime> {
    if (!this.runtime) {
      this.runtime = import('longmemory').then(async ({ createMemory }) => {
        const options = this.sdkOptions()
        return (options ? await createMemory(options) : await createMemory()) as LongMemoryRuntime
      })
    }
    return this.runtime
  }

  async ingest(input: LongMemoryIngestInput): Promise<unknown> {
    return (await this.load()).ingest(input)
  }

  async recall(input: LongMemoryRecallInput): Promise<unknown> {
    return (await this.load()).recall(input)
  }

  async close(): Promise<void> {
    if (!this.runtime) return
    const runtime = await this.runtime
    this.runtime = undefined
    await runtime.close()
  }
}

/** Creates a lazy, opt-in LongMemory provider without loading the package yet. */
export function createLongMemoryProvider(
  options: LongMemoryProviderOptions = {}
): LongMemoryProvider {
  return new NativeLongMemoryProvider(options)
}
