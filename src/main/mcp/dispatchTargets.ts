/**
 * Multi-platform Dispatch MCP target catalog and execution router (#376).
 *
 * Phase 1 delegates to:
 * - Grok Bot agents (`{ accountId, agentId }`) via `runDelegatedGrokTask` (fresh conversation)
 * - Stateless API-key bots (`gemini` / `qwen` / `doubao`) via the existing `isolated*Complete`
 *   helpers (history-free, tool-free, file-free, ephemeral; fail-closed per-account proxy)
 * - Meta Muse accounts (`meta-muse`) via `runDelegatedMuseTask` (brand-new `session.start` per
 *   task, no prior session/history reads, Sentinel approvals fail closed, fail-closed proxy)
 * - Local collaboration rooms (`{ kind: 'room', roomId }`) via the renderer room orchestration path
 *
 * Every other platform fails closed. `fo` (Fo by Wajo) and `gemini-web` are additionally refused
 * as room members (`DISPATCH_EXCLUDED_ROOM_MEMBER_PLATFORMS`).
 */
import {
  canonicalDispatchTargetId,
  dispatchBotPlatform,
  isDispatchDelegatableBotPlatform,
  isDispatchRoomTarget,
  isRoomEligibleDispatchTarget,
  type DispatchAgentTarget,
  type DispatchBotTarget,
  type DispatchDelegatableBotPlatform,
  type DispatchMuseAccountSnapshot,
  type DispatchRoomSnapshot,
  type DispatchTargetOption
} from '@shared/dispatchMcp'
import { PLATFORMS } from '../../adapters/platforms'
import { listGrokAgentsForAccounts, runDelegatedGrokTask } from './dispatchGrok'
import { runDelegatedMuseTask } from './dispatchMuse'
import { cleanDispatchRoomName } from './dispatchRooms'
import { listRendererMuseAccounts, listRendererRooms, runRendererRoomTask } from './dispatchRuntimeBridge'

export type StatelessBotPlatform = Exclude<DispatchDelegatableBotPlatform, 'grok' | 'meta-muse'>

export interface DispatchTargetDeps {
  listGrokAgents?: typeof listGrokAgentsForAccounts
  listStatelessAccounts?: (platform: StatelessBotPlatform) => Promise<readonly string[]>
  completeStateless?: (platform: StatelessBotPlatform, accountId: string, task: string, signal: AbortSignal) => Promise<string>
  listMuseAccounts?: () => Promise<readonly DispatchMuseAccountSnapshot[]>
  runMuseTask?: (accountId: string, task: string, signal: AbortSignal) => Promise<string>
  listRooms?: () => Promise<DispatchRoomSnapshot[]>
  runRoomTask?: (roomId: string, task: string, signal: AbortSignal) => Promise<string>
}

function platformDisplayName(platformId: string): string {
  return PLATFORMS.find((platform) => platform.id === platformId)?.name ?? platformId
}

async function defaultListStatelessAccounts(platform: StatelessBotPlatform): Promise<readonly string[]> {
  if (platform === 'gemini') return (await import('../gemini/geminiStore')).listAccounts()
  if (platform === 'qwen') return (await import('../qwen/qwenStore')).listAccounts()
  return (await import('../doubao/doubaoStore')).listAccounts()
}

async function defaultCompleteStateless(
  platform: StatelessBotPlatform,
  accountId: string,
  task: string,
  signal: AbortSignal
): Promise<string> {
  if (platform === 'gemini') {
    return (await import('../gemini/geminiClient')).isolatedGeminiComplete(accountId, task, signal)
  }
  if (platform === 'qwen') {
    return (await import('../qwen/qwenClient')).isolatedQwenComplete(accountId, task, signal)
  }
  return (await import('../doubao/doubaoClient')).isolatedDoubaoComplete(accountId, task, signal)
}

const STATELESS_PLATFORMS: readonly StatelessBotPlatform[] = ['gemini', 'qwen', 'doubao']

function roomOption(room: DispatchRoomSnapshot): DispatchTargetOption {
  const target: DispatchAgentTarget = { kind: 'room', roomId: room.roomId }
  const name = cleanDispatchRoomName(room.name)
  const mode = room.mode === 'manual' ? 'manual' : 'auto'
  const memberCount = room.members.length
  return {
    id: canonicalDispatchTargetId(target),
    kind: 'room',
    platformId: 'room',
    name,
    description: `Collaboration room (${mode}) · ${memberCount} bot${memberCount === 1 ? '' : 's'}`,
    accountLabel: `${memberCount} member${memberCount === 1 ? '' : 's'}`,
    target,
    memberCount,
    roomMode: mode
  }
}

function statelessOption(platform: StatelessBotPlatform, accountId: string): DispatchTargetOption {
  const target: DispatchBotTarget = { kind: 'bot', platformId: platform, accountId }
  const platformName = platformDisplayName(platform)
  return {
    id: canonicalDispatchTargetId(target),
    kind: 'bot',
    platformId: platform,
    name: platformName,
    description: `Stateless ${platformName} completion (fresh isolated task, no tools or chat history)`,
    accountLabel: accountId,
    target
  }
}

function museOption(account: DispatchMuseAccountSnapshot): DispatchTargetOption {
  const target: DispatchBotTarget = { kind: 'bot', platformId: 'meta-muse', accountId: account.accountId }
  const platformName = platformDisplayName('meta-muse')
  const label = account.label.trim() || account.accountId
  return {
    id: canonicalDispatchTargetId(target),
    kind: 'bot',
    platformId: 'meta-muse',
    name: platformName,
    description: `Fresh ${platformName} session per task (no BotArk chat history; Sentinel approvals fail closed)`,
    accountLabel: label,
    target
  }
}

/** List every delegatable target option for Settings and MCP `list_agents`. */
export async function listAllDispatchTargetOptions(deps: DispatchTargetDeps = {}): Promise<DispatchTargetOption[]> {
  const listGrok = deps.listGrokAgents ?? listGrokAgentsForAccounts
  const listAccounts = deps.listStatelessAccounts ?? defaultListStatelessAccounts
  const listMuse = deps.listMuseAccounts ?? listRendererMuseAccounts
  const listRooms = deps.listRooms ?? listRendererRooms

  const [grokAgents, statelessLists, museAccounts, rooms] = await Promise.all([
    listGrok().catch(() => []),
    Promise.all(
      STATELESS_PLATFORMS.map(async (platform) => ({
        platform,
        accounts: await listAccounts(platform).catch(() => [] as readonly string[])
      }))
    ),
    listMuse().catch(() => [] as readonly DispatchMuseAccountSnapshot[]),
    listRooms().catch(() => [] as DispatchRoomSnapshot[])
  ])

  const options: DispatchTargetOption[] = grokAgents.map((agent) => ({
    id: agent.id,
    kind: 'bot',
    platformId: 'grok',
    name: agent.name,
    description: agent.description,
    accountLabel: agent.accountLabel,
    target: { accountId: agent.accountId, agentId: agent.agentId }
  }))
  for (const { platform, accounts } of statelessLists) {
    for (const accountId of accounts) {
      if (typeof accountId !== 'string' || !accountId.trim()) continue
      options.push(statelessOption(platform, accountId.trim()))
    }
  }
  for (const account of museAccounts) {
    if (typeof account?.accountId !== 'string' || !account.accountId.trim()) continue
    options.push(museOption({ accountId: account.accountId.trim(), label: account.label ?? '' }))
  }
  for (const room of rooms) {
    if (!isRoomEligibleDispatchTarget(room)) continue
    options.push(roomOption(room))
  }
  return options
}

/**
 * Resolve only the allowlisted targets, querying strictly the backends those targets need
 * (so a Grok-only allowlist never waits on the renderer room bridge or API-key vaults).
 */
export async function listAllowedDispatchTargets(
  targets: readonly DispatchAgentTarget[],
  deps: DispatchTargetDeps = {}
): Promise<DispatchTargetOption[]> {
  if (targets.length === 0) return []
  const grokTargets: Array<{ accountId: string; agentId: string }> = []
  const statelessTargets: Array<{ platform: StatelessBotPlatform; accountId: string }> = []
  const museAccountIds = new Set<string>()
  const roomIds = new Set<string>()
  for (const target of targets) {
    if (isDispatchRoomTarget(target)) {
      roomIds.add(target.roomId)
      continue
    }
    const platform = dispatchBotPlatform(target)
    if (platform === 'grok') {
      const agentId = target.agentId?.trim()
      if (agentId) grokTargets.push({ accountId: target.accountId, agentId })
    } else if (platform === 'meta-muse') {
      museAccountIds.add(target.accountId)
    } else if (isDispatchDelegatableBotPlatform(platform)) {
      statelessTargets.push({ platform, accountId: target.accountId })
    }
  }

  const listGrok = deps.listGrokAgents ?? listGrokAgentsForAccounts
  const listAccounts = deps.listStatelessAccounts ?? defaultListStatelessAccounts
  const listMuse = deps.listMuseAccounts ?? listRendererMuseAccounts
  const listRooms = deps.listRooms ?? listRendererRooms
  const neededPlatforms = [...new Set(statelessTargets.map((item) => item.platform))]

  const [grokAgents, statelessLists, museAccounts, rooms] = await Promise.all([
    grokTargets.length > 0
      ? listGrok([...new Set(grokTargets.map((item) => item.accountId))]).catch(() => [])
      : Promise.resolve([]),
    Promise.all(
      neededPlatforms.map(async (platform) => ({
        platform,
        accounts: await listAccounts(platform).catch(() => [] as readonly string[])
      }))
    ),
    museAccountIds.size > 0
      ? listMuse().catch(() => [] as readonly DispatchMuseAccountSnapshot[])
      : Promise.resolve([] as readonly DispatchMuseAccountSnapshot[]),
    roomIds.size > 0 ? listRooms().catch(() => [] as DispatchRoomSnapshot[]) : Promise.resolve([] as DispatchRoomSnapshot[])
  ])

  const allowedKeys = new Set(targets.map(canonicalDispatchTargetId))
  const seen = new Set<string>()
  const options: DispatchTargetOption[] = []
  const push = (option: DispatchTargetOption): void => {
    if (!allowedKeys.has(option.id) || seen.has(option.id)) return
    seen.add(option.id)
    options.push(option)
  }
  for (const agent of grokAgents) {
    if (!allowedKeys.has(agent.id) || seen.has(agent.id)) continue
    seen.add(agent.id)
    options.push({
      id: agent.id,
      kind: 'bot',
      platformId: 'grok',
      name: agent.name,
      description: agent.description,
      accountLabel: agent.accountLabel,
      target: { accountId: agent.accountId, agentId: agent.agentId }
    })
  }
  if (statelessTargets.length > 0) {
    const statelessIdsByPlatform = new Map<StatelessBotPlatform, string[]>()
    for (const item of statelessTargets) {
      const ids = statelessIdsByPlatform.get(item.platform)
      if (ids) ids.push(item.accountId)
      else statelessIdsByPlatform.set(item.platform, [item.accountId])
    }
    for (const { platform, accounts } of statelessLists) {
      const wanted = statelessIdsByPlatform.get(platform)
      if (!wanted) continue
      const available = new Set(accounts)
      for (const accountId of wanted) {
        if (!available.has(accountId)) continue
        push(statelessOption(platform, accountId))
      }
    }
  }
  for (const account of museAccounts) {
    if (!museAccountIds.has(account.accountId)) continue
    push(museOption(account))
  }
  for (const room of rooms) {
    if (!roomIds.has(room.roomId) || !isRoomEligibleDispatchTarget(room)) continue
    push(roomOption(room))
  }
  return options
}

/**
 * Execute one delegated task against a validated, allowlisted target.
 * Excluded or unknown platforms throw before any network or room activity occurs.
 */
export async function runDelegatedDispatchTask(
  target: DispatchAgentTarget,
  task: string,
  signal: AbortSignal,
  deps: DispatchTargetDeps = {}
): Promise<string> {
  signal.throwIfAborted()
  if (isDispatchRoomTarget(target)) {
    const runRoom = deps.runRoomTask ?? runRendererRoomTask
    return runRoom(target.roomId, task, signal)
  }
  const platform = dispatchBotPlatform(target)
  if (!isDispatchDelegatableBotPlatform(platform)) {
    throw new Error(`Platform "${String(platform)}" is not supported for external dispatch delegation.`)
  }
  if (platform === 'grok') {
    const agentId = target.agentId?.trim()
    if (!agentId) throw new Error('Grok dispatch target is missing agentId.')
    return runDelegatedGrokTask({ accountId: target.accountId, agentId }, task, signal)
  }
  if (platform === 'meta-muse') {
    const listMuse = deps.listMuseAccounts ?? listRendererMuseAccounts
    const runMuse = deps.runMuseTask ?? runDelegatedMuseTask
    // Re-verify the Muse account still exists at execution time so a removed account never runs.
    const accounts = await listMuse()
    signal.throwIfAborted()
    if (!accounts.some((account) => account.accountId === target.accountId)) {
      throw new Error(`No ${platformDisplayName(platform)} account matches this dispatch target.`)
    }
    const reply = await runMuse(target.accountId, task, signal)
    if (!reply.trim()) throw new Error(`The ${platformDisplayName(platform)} bot did not return a text reply.`)
    return reply
  }
  const listAccounts = deps.listStatelessAccounts ?? defaultListStatelessAccounts
  const complete = deps.completeStateless ?? defaultCompleteStateless
  // Re-verify account ownership at execution time so a removed account never runs.
  const accounts = await listAccounts(platform)
  signal.throwIfAborted()
  if (!accounts.includes(target.accountId)) {
    throw new Error(`No ${platformDisplayName(platform)} account matches this dispatch target.`)
  }
  const reply = await complete(platform, target.accountId, task, signal)
  if (!reply.trim()) throw new Error(`The ${platformDisplayName(platform)} bot did not return a text reply.`)
  return reply
}
