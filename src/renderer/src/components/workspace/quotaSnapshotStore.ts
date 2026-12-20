import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import type { MuseMainEvent, MuseQuotaSnapshot } from '@shared/ipc'
import { getBridge } from '@/lib/bridge'
import { isOnlineAccountStatus } from '@/lib/sidebarCompat'
import { useBotStore } from '@/store/botStore'
import type { BotAccount } from '@/types'
import { memoizeWorkspaceSelector } from '@/workspace/canvasModel'
import {
  collectQuotaOverview,
  QUOTA_SUPPORTED_PLATFORMS,
  type AccountQuotaSummary,
  type AntigravityModelQuota,
  type AntigravityQuotaData,
  type DotRateLimitsData,
  type QuotaSourceData
} from '@/workspace/quotaOverview'

export interface QuotaSnapshotState {
  muse: Record<string, MuseQuotaSnapshot | null | undefined>
  antigravity: Record<string, AntigravityQuotaData | null | undefined>
  dot: Record<string, DotRateLimitsData | null | undefined>
  loading: Record<string, boolean | undefined>
  loadedAt: Record<string, number | undefined>
  loadAccount: (account: BotAccount, opts?: { force?: boolean }) => Promise<void>
  refreshAccounts: (accounts: readonly BotAccount[]) => Promise<void>
  applyMuseEvent: (event: MuseMainEvent) => void
  prune: (activeAccountIds: ReadonlySet<string>) => void
  reset: () => void
}

const AUTO_REFRESH_TTL_MS = 60_000
const inFlight = new Map<string, Promise<void>>()

function setLoading(accountId: string, loading: boolean) {
  useQuotaSnapshotStore.setState((s) => ({ loading: { ...s.loading, [accountId]: loading } }))
}

async function fetchAccountQuota(account: BotAccount, force: boolean): Promise<void> {
  const bridge = getBridge()
  const accountId = account.id
  if (!bridge || !QUOTA_SUPPORTED_PLATFORMS.has(account.platformId)) return
  const online = isOnlineAccountStatus(account.status)
  if (!online && !(account.platformId === 'meta-muse' && !force)) return

  try {
    if (account.platformId === 'meta-muse') {
      const muse = bridge.muse
      const snap = force
        ? await muse?.refreshQuota?.(accountId)
        : ((await muse?.getQuota?.(accountId)) ?? null)
      if (snap !== undefined) {
        useQuotaSnapshotStore.setState((s) => ({
          muse: { ...s.muse, [accountId]: snap },
          loadedAt: { ...s.loadedAt, [accountId]: Date.now() }
        }))
      }
      return
    }
    if (account.platformId === 'antigravity') {
      const res = await bridge.antigravity?.rpc?.({ accountId, action: 'models' })
      if (res?.ok && res.data && typeof res.data === 'object') {
        const data = res.data as { models?: AntigravityModelQuota[]; selectedModelEnum?: number }
        useQuotaSnapshotStore.setState((s) => ({
          antigravity: {
            ...s.antigravity,
            [accountId]: {
              models: Array.isArray(data.models) ? data.models : [],
              ...(typeof data.selectedModelEnum === 'number' ? { selectedModelEnum: data.selectedModelEnum } : {})
            }
          },
          loadedAt: { ...s.loadedAt, [accountId]: Date.now() }
        }))
      }
      return
    }
    if (account.platformId === 'dot') {
      const res = await bridge.dot?.rpc?.({ accountId, op: 'rateLimits' })
      if (res?.ok && res.data && typeof res.data === 'object') {
        useQuotaSnapshotStore.setState((s) => ({
          dot: { ...s.dot, [accountId]: res.data as DotRateLimitsData },
          loadedAt: { ...s.loadedAt, [accountId]: Date.now() }
        }))
      }
    }
  } catch {
    // Quota stays unknown on transport failure; never guess remaining usage.
  }
}

export const useQuotaSnapshotStore = create<QuotaSnapshotState>()((set, get) => ({
  muse: {},
  antigravity: {},
  dot: {},
  loading: {},
  loadedAt: {},

  loadAccount: (account, opts) => {
    const force = opts?.force === true
    const loadedAt = get().loadedAt[account.id]
    if (!force && loadedAt !== undefined && Date.now() - loadedAt < AUTO_REFRESH_TTL_MS) {
      return Promise.resolve()
    }
    const key = `${account.id}:${force ? 'force' : 'auto'}`
    const pending = inFlight.get(key) ?? inFlight.get(`${account.id}:force`)
    if (pending) return pending
    const job = (async () => {
      setLoading(account.id, true)
      try {
        await fetchAccountQuota(account, force)
      } finally {
        setLoading(account.id, false)
        inFlight.delete(key)
      }
    })()
    inFlight.set(key, job)
    return job
  },

  refreshAccounts: async (accounts) => {
    const targets = accounts.filter(
      (account) => QUOTA_SUPPORTED_PLATFORMS.has(account.platformId) && isOnlineAccountStatus(account.status)
    )
    await Promise.all(targets.map((account) => get().loadAccount(account, { force: true })))
  },

  applyMuseEvent: (event) => {
    if (event.type !== 'quota') return
    set((s) => ({
      muse: { ...s.muse, [event.accountId]: event.snapshot },
      loadedAt: { ...s.loadedAt, [event.accountId]: Date.now() }
    }))
  },

  prune: (activeAccountIds) => {
    set((s) => {
      const pick = <T,>(record: Record<string, T>) =>
        Object.fromEntries(Object.entries(record).filter(([id]) => activeAccountIds.has(id)))
      return {
        muse: pick(s.muse),
        antigravity: pick(s.antigravity),
        dot: pick(s.dot),
        loading: pick(s.loading),
        loadedAt: pick(s.loadedAt)
      }
    })
  },

  reset: () => {
    inFlight.clear()
    set({ muse: {}, antigravity: {}, dot: {}, loading: {}, loadedAt: {} })
  }
}))

/** Loads cached/fresh quota snapshots for supported accounts and subscribes to Muse quota pushes. */
export function useQuotaSnapshots(accounts: readonly BotAccount[], enabled = true): void {
  const loadAccount = useQuotaSnapshotStore((s) => s.loadAccount)
  const applyMuseEvent = useQuotaSnapshotStore((s) => s.applyMuseEvent)
  const prune = useQuotaSnapshotStore((s) => s.prune)
  const signature = accounts
    .filter((account) => QUOTA_SUPPORTED_PLATFORMS.has(account.platformId))
    .map((account) => `${account.id}:${account.platformId}:${account.status}`)
    .sort()
    .join('|')

  useEffect(() => {
    if (!enabled) return
    const bridge = getBridge()
    const unsub = bridge?.muse?.onEvent?.(applyMuseEvent)
    return () => unsub?.()
  }, [enabled, applyMuseEvent])

  useEffect(() => {
    if (!enabled) return
    const supported = accounts.filter((account) => QUOTA_SUPPORTED_PLATFORMS.has(account.platformId))
    prune(new Set(supported.map((account) => account.id)))
    for (const account of supported) void loadAccount(account)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, signature, loadAccount, prune])
}

const selectQuotaOverview = memoizeWorkspaceSelector(
  (input: { accounts: Record<string, BotAccount>; data: QuotaSourceData }) =>
    collectQuotaOverview(input.accounts, input.data)
)
const selectQuotaByAccount = memoizeWorkspaceSelector((input: { list: readonly AccountQuotaSummary[] }) => {
  const map: Record<string, AccountQuotaSummary | undefined> = {}
  for (const item of input.list) map[item.accountId] = item
  return map
})

export function useNormalizedQuotas(): {
  list: AccountQuotaSummary[]
  byAccount: Record<string, AccountQuotaSummary | undefined>
} {
  const accounts = useBotStore((s) => s.accounts)
  const muse = useQuotaSnapshotStore((s) => s.muse)
  const antigravity = useQuotaSnapshotStore((s) => s.antigravity)
  const dot = useQuotaSnapshotStore((s) => s.dot)
  const list = useMemo(
    () => selectQuotaOverview({ accounts, data: { muse, antigravity, dot } }),
    [accounts, muse, antigravity, dot]
  )
  const byAccount = useMemo(() => selectQuotaByAccount({ list }), [list])
  return { list, byAccount }
}
