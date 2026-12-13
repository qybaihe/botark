/**
 * Account store for native Orca bots.
 *
 * Persists `orca-accounts.json` in `userData` with `0600` atomic writes.
 * Unlike Hermes/DS Bot there are no secrets to encrypt: an account is just
 * which `orca` binary to run, an optional paired host (`--environment`),
 * and the Orca bot name. Authentication is the user's own Orca login,
 * handled by the CLI/runtime outside BotArk.
 */
import { join } from 'node:path'
import { app } from 'electron'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'

const STORE_FILE = 'orca-accounts.json'

export interface StoredOrcaAccount {
  accountId: string
  binaryPath?: string
  environment?: string
  botName: string
  displayName?: string
  updatedAtMs: number
}

type StoredOrcaAccountMap = Record<string, Omit<StoredOrcaAccount, 'accountId'>>

function storePath(): string {
  return join(app.getPath('userData'), STORE_FILE)
}

function readRawStore(): StoredOrcaAccountMap {
  return readJsonFile<StoredOrcaAccountMap>(
    storePath(),
    {},
    (raw) => Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
  )
}

function writeRawStore(data: StoredOrcaAccountMap): void {
  writeJsonAtomic(storePath(), data, 0o600)
}

export function orcaHandle(account: Pick<StoredOrcaAccount, 'botName' | 'environment'>): string {
  return account.environment ? `${account.botName} @ ${account.environment}` : `${account.botName} @ local`
}

export function getOrcaAccount(accountId: string): StoredOrcaAccount | undefined {
  const record = readRawStore()[accountId]
  if (!record || typeof record.botName !== 'string' || !record.botName.trim()) return undefined
  return { accountId, ...record }
}

export function listOrcaAccounts(): StoredOrcaAccount[] {
  return Object.keys(readRawStore())
    .map((accountId) => getOrcaAccount(accountId))
    .filter((account): account is StoredOrcaAccount => Boolean(account))
}

export function saveOrcaAccount(account: StoredOrcaAccount): StoredOrcaAccount {
  const store = readRawStore()
  const { accountId, ...record } = account
  store[accountId] = { ...record, updatedAtMs: Date.now() }
  writeRawStore(store)
  return { accountId, ...store[accountId] }
}

export function clearOrcaAccount(accountId: string): void {
  if (accountId === '*') {
    writeRawStore({})
    return
  }
  const store = readRawStore()
  if (!(accountId in store)) return
  delete store[accountId]
  writeRawStore(store)
}
