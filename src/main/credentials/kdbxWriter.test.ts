import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { computeKdbxCompositeKey, decryptKdbx4Document, extractKdbxEntries } from './kdbx4Codec'
import { computeKdbxFileIdentity } from './kdbxProvider'
import { buildKdbx4Fixture, type KdbxFixtureOptions } from './kdbxTestFixture'
import {
  KDBX_BACKUP_RETENTION,
  KdbxWriteRollbackError,
  listKdbxBackups,
  writeKdbx4WithVerification
} from './kdbxWriter'
import { firstChild, type KdbxXmlElement } from './kdbxXml'
import { zeroizeEntries } from './localVaultProvider'

const MASTER = 'Kdbx-Write-Master!42'
const NEW_SECRET = 'Brand-New-Account-Secret!2026'
const ROTATED_SECRET = 'Rotated-Account-Secret!2027'
const FIXED_NOW = Date.UTC(2026, 11, 26, 10, 15, 30, 123)

interface CanonicalNode {
  name: string
  attributes: Record<string, string>
  text?: string
  protectedHex?: string
  children?: CanonicalNode[]
}

function canonicalize(el: KdbxXmlElement, protectedValues: ReadonlyMap<KdbxXmlElement, Buffer>): CanonicalNode {
  const node: CanonicalNode = { name: el.name, attributes: { ...el.attributes } }
  const protectedBuf = protectedValues.get(el)
  if (protectedBuf) node.protectedHex = protectedBuf.toString('hex')
  else if (el.children.length === 0) node.text = el.text
  if (el.children.length > 0) node.children = el.children.map((child) => canonicalize(child, protectedValues))
  return node
}

interface DocumentSnapshot {
  versionRaw: number
  cipherHex: string
  compression: number
  innerStreamId: number
  kdfUuid: string
  kdfParamsWithoutSalt: Record<string, string>
  extraHeaderFields: Array<{ id: number; hex: string }>
  meta: CanonicalNode | null
  deletedObjects: CanonicalNode | null
  /** Flattened map of entry UUID -> canonical node (including History). */
  entriesByUuid: Record<string, CanonicalNode>
  /** Flattened map of group UUID -> { name, childGroupUuids, childEntryUuids }. */
  groupsByUuid: Record<string, { name: string; groups: string[]; entries: string[]; raw: CanonicalNode }>
}

async function snapshotDatabase(bytes: Buffer, masterPassword = MASTER): Promise<DocumentSnapshot> {
  const doc = await decryptKdbx4Document(bytes, { masterPassword })
  try {
    const entriesByUuid: Record<string, CanonicalNode> = {}
    const groupsByUuid: DocumentSnapshot['groupsByUuid'] = {}
    const walk = (group: KdbxXmlElement): void => {
      const uuid = firstChild(group, 'UUID')?.text ?? ''
      const childGroups: string[] = []
      const childEntries: string[] = []
      for (const child of group.children) {
        if (child.name === 'Group') {
          childGroups.push(firstChild(child, 'UUID')?.text ?? '')
          walk(child)
        } else if (child.name === 'Entry') {
          const entryUuid = firstChild(child, 'UUID')?.text ?? ''
          childEntries.push(entryUuid)
          entriesByUuid[entryUuid] = canonicalize(child, doc.protectedValues)
        }
      }
      // Group shell without child groups/entries so adding an entry doesn't flag untouched metadata.
      const shell: KdbxXmlElement = {
        name: group.name,
        attributes: { ...group.attributes },
        text: group.text,
        children: group.children.filter((c) => c.name !== 'Group' && c.name !== 'Entry')
      }
      groupsByUuid[uuid] = {
        name: firstChild(group, 'Name')?.text ?? '',
        groups: childGroups,
        entries: childEntries,
        raw: canonicalize(shell, doc.protectedValues)
      }
    }
    const rootEl = firstChild(doc.root, 'Root')!
    walk(firstChild(rootEl, 'Group')!)
    const kdfParamsWithoutSalt: Record<string, string> = {}
    for (const [key, value] of doc.kdfDict) {
      if (key === 'S') continue
      kdfParamsWithoutSalt[key] = `${value.type}:${value.bytes.toString('hex')}`
    }
    const meta = firstChild(doc.root, 'Meta')
    const deleted = firstChild(rootEl, 'DeletedObjects')
    return {
      versionRaw: doc.versionRaw,
      cipherHex: doc.cipherHex,
      compression: doc.compression,
      innerStreamId: doc.innerStreamId,
      kdfUuid: kdfParamsWithoutSalt['$UUID'] ?? '',
      kdfParamsWithoutSalt,
      extraHeaderFields: doc.headerFields
        .filter((f) => f.id !== 0 && f.id !== 2 && f.id !== 3 && f.id !== 4 && f.id !== 7 && f.id !== 11)
        .map((f) => ({ id: f.id, hex: f.data.toString('hex') })),
      meta: meta ? canonicalize(meta, doc.protectedValues) : null,
      deletedObjects: deleted ? canonicalize(deleted, doc.protectedValues) : null,
      entriesByUuid,
      groupsByUuid
    }
  } finally {
    doc.dispose()
  }
}

const ROOT_UUID = Buffer.alloc(16, 1).toString('base64')
const ACCOUNTS_UUID = Buffer.alloc(16, 2).toString('base64')
const WEB_UUID = Buffer.alloc(16, 3).toString('base64')
const ENTRY1_UUID = Buffer.from('11111111222243338444555555555555', 'hex').toString('base64')
const ENTRY2_UUID = Buffer.from('22222222333344448555666666666666', 'hex').toString('base64')
const RECYCLE_UUID = Buffer.from('99999999999949998999999999999999', 'hex').toString('base64')
const DELETED_UUID = Buffer.alloc(16, 8).toString('base64')

const RICH_META_XML =
  '<DatabaseName>Personal Vault</DatabaseName>' +
  '<DatabaseDescription>Line1&#xD;\nLine2 &amp; &lt;tags&gt;</DatabaseDescription>' +
  '<MaintenanceHistoryDays>365</MaintenanceHistoryDays>' +
  `<Binaries><Binary ID="0" Compressed="False">${Buffer.from('attachment-bytes-0').toString('base64')}</Binary>` +
  `<Binary ID="1" Compressed="True">${gzipSync(Buffer.from('attachment-bytes-1')).toString('base64')}</Binary></Binaries>` +
  '<CustomData><Item><Key>kpexPlugin</Key><Value>{"meta":true}</Value><LastModificationTime>2025-01-02T03:04:05Z</LastModificationTime></Item></CustomData>' +
  '<UnknownMetaPlugin Foo="bar"><Nested>keep-me</Nested></UnknownMetaPlugin>'

function richFixtureOptions(combo: Pick<KdbxFixtureOptions, 'cipher' | 'kdf' | 'innerStream' | 'compression'>): KdbxFixtureOptions {
  return {
    password: MASTER,
    ...combo,
    blockSize: 256,
    extraMetaXml: RICH_META_XML,
    extraHeaderFields: [{ id: 9, data: Buffer.from('header comment preserved', 'utf8') }],
    rootXml: ({ fieldXml }) => {
      // Protected values MUST be produced in exact XML document order.
      const entry1 =
        `<Entry><UUID>${ENTRY1_UUID}</UUID><IconID>7</IconID><ForegroundColor>#FF0000</ForegroundColor><Tags>work,sso</Tags>` +
        '<Times><CreationTime>2025-02-03T04:05:06Z</CreationTime><LastModificationTime>2025-02-03T04:05:06Z</LastModificationTime><Expires>False</Expires><UsageCount>4</UsageCount></Times>' +
        fieldXml('Title', 'KeePass Portal & <SSO>') +
        fieldXml('UserName', 'kdbx.user@example.com') +
        fieldXml('Password', 'Kdbx-Fixture-Secret!987', true) +
        fieldXml('URL', 'https://portal.example.com/login?next=/home') +
        fieldXml('Notes', 'Multi-line\nnote with\rcarriage return & <xml>') +
        fieldXml('otp', 'otpauth://totp/Example:kdbx.user?secret=JBSWY3DPEHPK3PXP', true) +
        fieldXml('CustomPublic', 'custom-value-123') +
        fieldXml('CustomSecret', 'Protected-Custom-Secret!321', true) +
        '<Binary><Key>attachment.txt</Key><Value Ref="0"/></Binary>' +
        '<AutoType><Enabled>True</Enabled><DataTransferObfuscation>1</DataTransferObfuscation><Association><Window>Portal*</Window><KeystrokeSequence>{USERNAME}{TAB}{PASSWORD}{ENTER}</KeystrokeSequence></Association></AutoType>' +
        '<CustomData><Item><Key>entryPlugin</Key><Value>entry-plugin-value</Value></Item></CustomData>' +
        '<History>' +
        `<Entry><UUID>${ENTRY1_UUID}</UUID><IconID>3</IconID><Tags>legacy</Tags>` +
        '<Times><CreationTime>2024-01-01T00:00:00Z</CreationTime><LastModificationTime>2024-01-01T00:00:00Z</LastModificationTime></Times>' +
        fieldXml('Title', 'Portal Old') +
        fieldXml('UserName', 'old@example.com') +
        fieldXml('Password', 'Old-History-Password!000', true) +
        '</Entry>' +
        '</History>' +
        '</Entry>'
      const entry2 =
        `<Entry><UUID>${ENTRY2_UUID}</UUID><IconID>0</IconID>` +
        '<Times><CreationTime>2025-03-04T05:06:07Z</CreationTime><Expires>False</Expires></Times>' +
        fieldXml('Title', 'Nested Web Login') +
        fieldXml('UserName', 'nested@example.com') +
        fieldXml('Password', 'Nested-Secret!555', true) +
        fieldXml('URL', 'https://web.example.com/signin') +
        '</Entry>'
      const recycled =
        `<Entry><UUID>${Buffer.alloc(16, 9).toString('base64')}</UUID>` +
        fieldXml('Title', 'Deleted') +
        fieldXml('UserName', 'del@example.com') +
        fieldXml('Password', 'Deleted-Secret!000', true) +
        '</Entry>'
      return (
        `<Root><Group><UUID>${ROOT_UUID}</UUID><Name>Root</Name><Notes>Root notes</Notes><IsExpanded>True</IsExpanded>` +
        entry1 +
        `<Group><UUID>${ACCOUNTS_UUID}</UUID><Name>Accounts</Name>` +
        `<Group><UUID>${WEB_UUID}</UUID><Name>Web</Name><CustomData><Item><Key>grp</Key><Value>gv</Value></Item></CustomData>${entry2}</Group>` +
        '</Group>' +
        `<Group><UUID>${RECYCLE_UUID}</UUID><Name>Recycle Bin</Name>${recycled}</Group>` +
        `</Group><DeletedObjects><DeletedObject><UUID>${DELETED_UUID}</UUID><DeletionTime>2025-05-05T05:05:05Z</DeletionTime></DeletedObject></DeletedObjects></Root>`
      )
    }
  }
}

describe('KDBX4 authorized writer (round-trip fidelity & data safety)', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-kdbx-write-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function writeDb(name: string, opts: KdbxFixtureOptions): string {
    const dbPath = join(dir, name)
    writeFileSync(dbPath, buildKdbx4Fixture(opts).bytes)
    return dbPath
  }

  function composite(masterPassword = MASTER): Buffer {
    return computeKdbxCompositeKey({ masterPassword })
  }

  it.each([
    { label: 'AES-256-CBC + Argon2id (gzip, ChaCha20 inner)', cipher: 'aes256', kdf: 'argon2id', innerStream: 'chacha20', compression: 'gzip' },
    { label: 'ChaCha20 + AES-KDF (no compression, Salsa20 inner)', cipher: 'chacha20', kdf: 'aes', innerStream: 'salsa20', compression: 'none' },
    { label: 'AES-256-CBC + Argon2d (no compression, no inner stream)', cipher: 'aes256', kdf: 'argon2d', innerStream: 'none', compression: 'none' }
  ] as const)(
    'adds and updates entries with byte-preserved untouched data for $label',
    async ({ cipher, kdf, innerStream, compression }) => {
      const dbPath = writeDb('Rich.kdbx', richFixtureOptions({ cipher, kdf, innerStream, compression }))
      const originalBytes = readFileSync(dbPath)
      const before = await snapshotDatabase(originalBytes)
      const key = composite()
      try {
        // 1. Create a new entry inside Root/Accounts/Web.
        const created = await writeKdbx4WithVerification({
          databasePath: dbPath,
          expectedIdentity: computeKdbxFileIdentity(dbPath),
          compositeKey: key,
          mutation: {
            mode: 'create',
            groupPath: 'Accounts/Web',
            title: 'New SaaS Account',
            username: 'agent@example.com',
            url: 'https://saas.example.com/login',
            password: Buffer.from(NEW_SECRET, 'utf8'),
            nowMs: FIXED_NOW
          }
        })
        expect(created.plan).toEqual({
          mode: 'create',
          groupPath: 'Root/Accounts/Web',
          changedFields: ['Title', 'UserName', 'Password', 'URL'],
          passwordChanged: true
        })
        const createdUuidB64 = Buffer.from(created.entryId.replace('kdbx:', '').replace(/-/g, ''), 'hex').toString('base64')
        const createdEntry = created.entries.find((e) => e.id === created.entryId)
        expect(createdEntry?.password.toString('utf8')).toBe(NEW_SECRET)
        zeroizeEntries(created.entries)

        const afterCreateBytes = readFileSync(dbPath)
        expect(afterCreateBytes.equals(originalBytes)).toBe(false)
        const afterCreate = await snapshotDatabase(afterCreateBytes)

        // Header / crypto parameters preserved; unknown header field preserved.
        expect(afterCreate.versionRaw).toBe(before.versionRaw)
        expect(afterCreate.cipherHex).toBe(before.cipherHex)
        expect(afterCreate.compression).toBe(before.compression)
        expect(afterCreate.innerStreamId).toBe(before.innerStreamId)
        expect(afterCreate.kdfParamsWithoutSalt).toEqual(before.kdfParamsWithoutSalt)
        expect(afterCreate.extraHeaderFields).toEqual(before.extraHeaderFields)

        // Meta (Binaries, CustomData, unknown elements, CR/LF entities) & DeletedObjects byte-preserved.
        expect(afterCreate.meta).toEqual(before.meta)
        expect(afterCreate.deletedObjects).toEqual(before.deletedObjects)

        // Every pre-existing entry (incl. custom fields, protected custom fields, attachments, AutoType, History) byte-preserved.
        for (const uuid of Object.keys(before.entriesByUuid)) {
          expect(afterCreate.entriesByUuid[uuid], `entry ${uuid}`).toEqual(before.entriesByUuid[uuid])
        }
        // Every pre-existing group shell preserved; new entry attached only to Web.
        for (const uuid of Object.keys(before.groupsByUuid)) {
          expect(afterCreate.groupsByUuid[uuid]!.raw, `group ${uuid}`).toEqual(before.groupsByUuid[uuid]!.raw)
        }
        expect(afterCreate.groupsByUuid[WEB_UUID]!.entries).toEqual([...before.groupsByUuid[WEB_UUID]!.entries, createdUuidB64])
        expect(afterCreate.groupsByUuid[ROOT_UUID]!.entries).toEqual(before.groupsByUuid[ROOT_UUID]!.entries)

        // 2. Update the new entry (rotate password, change username), preserving its other fields.
        const updated = await writeKdbx4WithVerification({
          databasePath: dbPath,
          expectedIdentity: computeKdbxFileIdentity(dbPath),
          compositeKey: key,
          mutation: {
            mode: 'update',
            entryId: created.entryId,
            username: 'rotated@example.com',
            password: Buffer.from(ROTATED_SECRET, 'utf8'),
            nowMs: FIXED_NOW + 60_000
          }
        })
        expect(updated.plan).toEqual({
          mode: 'update',
          groupPath: 'Root/Accounts/Web',
          changedFields: ['UserName', 'Password'],
          passwordChanged: true
        })
        const updatedEntry = updated.entries.find((e) => e.id === created.entryId)
        expect(updatedEntry?.username).toBe('rotated@example.com')
        expect(updatedEntry?.password.toString('utf8')).toBe(ROTATED_SECRET)
        zeroizeEntries(updated.entries)

        const afterUpdate = await snapshotDatabase(readFileSync(dbPath))
        expect(afterUpdate.meta).toEqual(before.meta)
        expect(afterUpdate.deletedObjects).toEqual(before.deletedObjects)
        for (const uuid of Object.keys(before.entriesByUuid)) {
          expect(afterUpdate.entriesByUuid[uuid], `entry ${uuid} after update`).toEqual(before.entriesByUuid[uuid])
        }
        const updatedNode = afterUpdate.entriesByUuid[createdUuidB64]!
        const history = updatedNode.children?.find((c) => c.name === 'History')
        expect(history?.children).toHaveLength(1)
        const historyStrings = history!.children![0]!.children!.filter((c) => c.name === 'String')
        const historyPassword = historyStrings.find((s) => s.children?.[0]?.text === 'Password')?.children?.[1]
        expect(Buffer.from(historyPassword?.protectedHex ?? '', 'hex').toString('utf8')).toBe(NEW_SECRET)

        // Independent reader sees the rotated secret and untouched entry count (2 active + 1 created = 3).
        const doc = await decryptKdbx4Document(readFileSync(dbPath), { masterPassword: MASTER })
        const entries = extractKdbxEntries(doc)
        doc.dispose()
        expect(entries).toHaveLength(3)
        expect(entries.find((e) => e.id === created.entryId)?.password.toString('utf8')).toBe(ROTATED_SECRET)
        expect(entries.find((e) => e.name === 'KeePass Portal & <SSO>')?.password.toString('utf8')).toBe('Kdbx-Fixture-Secret!987')
        zeroizeEntries(entries)
      } finally {
        key.fill(0)
      }
    }
  )

  it('refuses wrong master password, tampered files, and unsupported ciphers without touching the original', async () => {
    const dbPath = writeDb('Plain.kdbx', { password: MASTER })
    const originalBytes = readFileSync(dbPath)
    const identity = computeKdbxFileIdentity(dbPath)
    const wrongKey = composite('Wrong-Master-Password!00')
    try {
      await expect(
        writeKdbx4WithVerification({
          databasePath: dbPath,
          expectedIdentity: identity,
          compositeKey: wrongKey,
          mutation: { mode: 'create', title: 'X', password: Buffer.from(NEW_SECRET), nowMs: FIXED_NOW }
        })
      ).rejects.toMatchObject({ code: 'invalid_master_password' })
      expect(readFileSync(dbPath)).toEqual(originalBytes)
    } finally {
      wrongKey.fill(0)
    }

    const tamperedPath = writeDb('Tampered.kdbx', { password: MASTER, tamper: 'blockHmac' })
    const tamperedBytes = readFileSync(tamperedPath)
    const goodKey = composite()
    try {
      await expect(
        writeKdbx4WithVerification({
          databasePath: tamperedPath,
          expectedIdentity: computeKdbxFileIdentity(tamperedPath),
          compositeKey: goodKey,
          mutation: { mode: 'create', title: 'X', password: Buffer.from(NEW_SECRET), nowMs: FIXED_NOW }
        })
      ).rejects.toMatchObject({ code: 'kdbx_corrupt' })
      expect(readFileSync(tamperedPath)).toEqual(tamperedBytes)
    } finally {
      goodKey.fill(0)
    }

    const twofishPath = writeDb('Twofish.kdbx', { password: MASTER, cipher: 'twofish' })
    const twofishBytes = readFileSync(twofishPath)
    const twofishKey = composite()
    try {
      await expect(
        writeKdbx4WithVerification({
          databasePath: twofishPath,
          expectedIdentity: computeKdbxFileIdentity(twofishPath),
          compositeKey: twofishKey,
          mutation: { mode: 'create', title: 'X', password: Buffer.from(NEW_SECRET), nowMs: FIXED_NOW }
        })
      ).rejects.toMatchObject({ code: 'kdbx_unsupported' })
      expect(readFileSync(twofishPath)).toEqual(twofishBytes)
    } finally {
      twofishKey.fill(0)
    }
    expect(listKdbxBackups(dbPath)).toEqual([])
  })

  it('aborts on concurrent on-disk modification without clobbering the external edit', async () => {
    const dbPath = writeDb('Concurrent.kdbx', { password: MASTER })
    const staleIdentity = computeKdbxFileIdentity(dbPath)
    const externalBytes = buildKdbx4Fixture({
      password: MASTER,
      entries: [{ uuid: '44444444-5555-4666-8777-888888888888', title: 'Edited In KeePassXC', username: 'u', password: 'p', url: 'https://x.example.com' }]
    }).bytes
    writeFileSync(dbPath, externalBytes)

    const key = composite()
    try {
      await expect(
        writeKdbx4WithVerification({
          databasePath: dbPath,
          expectedIdentity: staleIdentity,
          compositeKey: key,
          mutation: { mode: 'create', title: 'Should Not Land', password: Buffer.from(NEW_SECRET), nowMs: FIXED_NOW }
        })
      ).rejects.toMatchObject({ code: 'kdbx_conflict' })
      expect(readFileSync(dbPath)).toEqual(externalBytes)
      expect(readdirSync(dir).filter((name) => name.includes('.botark-tmp-'))).toEqual([])
      expect(listKdbxBackups(dbPath)).toEqual([])
    } finally {
      key.fill(0)
    }
  })

  it('detects an external edit that happens during verification (right before rename)', async () => {
    const dbPath = writeDb('RaceEdit.kdbx', { password: MASTER })
    const originalBytes = readFileSync(dbPath)
    const externalBytes = buildKdbx4Fixture({ password: MASTER, entries: [] }).bytes
    const key = composite()
    try {
      await expect(
        writeKdbx4WithVerification({
          databasePath: dbPath,
          expectedIdentity: computeKdbxFileIdentity(dbPath),
          compositeKey: key,
          mutation: { mode: 'create', title: 'Racy', password: Buffer.from(NEW_SECRET), nowMs: FIXED_NOW },
          hooks: {
            afterTempWritten: () => {
              writeFileSync(dbPath, externalBytes)
            }
          }
        })
      ).rejects.toMatchObject({ code: 'kdbx_conflict' })
      expect(readFileSync(dbPath)).toEqual(externalBytes)
      expect(readFileSync(dbPath).equals(originalBytes)).toBe(false)
      expect(readdirSync(dir).filter((name) => name.includes('.botark-tmp-'))).toEqual([])
    } finally {
      key.fill(0)
    }
  })

  it('creates 0600 backups of the pre-write file and retains only the 5 most recent', async () => {
    const dbPath = writeDb('BackedUp.kdbx', { password: MASTER, kdf: 'aes', kdfOverrides: { rounds: 100 } })
    const key = composite()
    const snapshots: Buffer[] = []
    try {
      for (let i = 0; i < KDBX_BACKUP_RETENTION + 2; i++) {
        snapshots.push(readFileSync(dbPath))
        const outcome = await writeKdbx4WithVerification({
          databasePath: dbPath,
          expectedIdentity: computeKdbxFileIdentity(dbPath),
          compositeKey: key,
          mutation: {
            mode: 'create',
            title: `Entry ${i}`,
            username: `user${i}@example.com`,
            password: Buffer.from(`${NEW_SECRET}-${i}`),
            nowMs: FIXED_NOW + i * 1_000
          }
        })
        zeroizeEntries(outcome.entries)
        expect(basename(outcome.backupPath)).toMatch(/^BackedUp\.kdbx\.botark-backup-\d{8}-\d{6}-\d{3}\.kdbx$/)
        if (i === 0 && process.platform !== 'win32') {
          expect(statSync(outcome.backupPath).mode & 0o777).toBe(0o600)
        }
      }
      const backups = listKdbxBackups(dbPath)
      expect(backups).toHaveLength(KDBX_BACKUP_RETENTION)
      // Newest backup equals the file as it stood right before the last write; oldest two were pruned.
      expect(readFileSync(backups[0]!)).toEqual(snapshots[snapshots.length - 1]!)
      const remainingHashes = new Set(backups.map((p) => createHash('sha256').update(readFileSync(p)).digest('hex')))
      expect(remainingHashes.has(createHash('sha256').update(snapshots[0]!).digest('hex'))).toBe(false)
      expect(remainingHashes.has(createHash('sha256').update(snapshots[1]!).digest('hex'))).toBe(false)
    } finally {
      key.fill(0)
    }
  })

  it('leaves the original untouched when post-write verification fails', async () => {
    const dbPath = writeDb('VerifyFail.kdbx', { password: MASTER })
    const originalBytes = readFileSync(dbPath)
    const key = composite()
    try {
      await expect(
        writeKdbx4WithVerification({
          databasePath: dbPath,
          expectedIdentity: computeKdbxFileIdentity(dbPath),
          compositeKey: key,
          mutation: { mode: 'create', title: 'Corrupted Temp', password: Buffer.from(NEW_SECRET), nowMs: FIXED_NOW },
          hooks: {
            afterTempWritten: (tempPath) => {
              const bytes = readFileSync(tempPath)
              bytes[bytes.length - 10] = bytes[bytes.length - 10]! ^ 0xff
              writeFileSync(tempPath, bytes)
            }
          }
        })
      ).rejects.toMatchObject({ code: 'kdbx_corrupt' })
      expect(readFileSync(dbPath)).toEqual(originalBytes)
      expect(readdirSync(dir).filter((name) => name.includes('.botark-tmp-'))).toEqual([])
    } finally {
      key.fill(0)
    }
  })

  it('rolls back from the backup if a failure occurs after rename', async () => {
    const dbPath = writeDb('Rollback.kdbx', { password: MASTER })
    const originalBytes = readFileSync(dbPath)
    const key = composite()
    try {
      let caught: unknown
      try {
        await writeKdbx4WithVerification({
          databasePath: dbPath,
          expectedIdentity: computeKdbxFileIdentity(dbPath),
          compositeKey: key,
          mutation: { mode: 'create', title: 'Will Roll Back', password: Buffer.from(NEW_SECRET), nowMs: FIXED_NOW },
          hooks: {
            afterRename: () => {
              throw new Error('simulated post-rename crash')
            }
          }
        })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(KdbxWriteRollbackError)
      expect((caught as KdbxWriteRollbackError).rolledBack).toBe(true)
      expect(readFileSync(dbPath)).toEqual(originalBytes)
      expect(existsSync(listKdbxBackups(dbPath)[0]!)).toBe(true)
      expect(readdirSync(dir).filter((name) => name.includes('.botark-tmp-') || name.includes('.botark-restore-'))).toEqual([])
    } finally {
      key.fill(0)
    }
  })

  it('refuses unknown groups, the Recycle Bin, and XML with comments', async () => {
    const dbPath = writeDb('Groups.kdbx', richFixtureOptions({ cipher: 'aes256', kdf: 'aes', innerStream: 'salsa20', compression: 'gzip' }))
    const originalBytes = readFileSync(dbPath)
    const key = composite()
    try {
      await expect(
        writeKdbx4WithVerification({
          databasePath: dbPath,
          expectedIdentity: computeKdbxFileIdentity(dbPath),
          compositeKey: key,
          mutation: { mode: 'create', groupPath: 'Does/Not/Exist', title: 'X', password: Buffer.from(NEW_SECRET), nowMs: FIXED_NOW }
        })
      ).rejects.toMatchObject({ code: 'kdbx_group_not_found' })
      await expect(
        writeKdbx4WithVerification({
          databasePath: dbPath,
          expectedIdentity: computeKdbxFileIdentity(dbPath),
          compositeKey: key,
          mutation: { mode: 'create', groupPath: 'Recycle Bin', title: 'X', password: Buffer.from(NEW_SECRET), nowMs: FIXED_NOW }
        })
      ).rejects.toMatchObject({ code: 'invalid_request' })
      expect(readFileSync(dbPath)).toEqual(originalBytes)
    } finally {
      key.fill(0)
    }

    const commentedPath = writeDb('Commented.kdbx', { password: MASTER, extraXml: '<!-- KeePass plugin comment -->' })
    const commentedBytes = readFileSync(commentedPath)
    const key2 = composite()
    try {
      await expect(
        writeKdbx4WithVerification({
          databasePath: commentedPath,
          expectedIdentity: computeKdbxFileIdentity(commentedPath),
          compositeKey: key2,
          mutation: { mode: 'create', title: 'X', password: Buffer.from(NEW_SECRET), nowMs: FIXED_NOW }
        })
      ).rejects.toMatchObject({ code: 'kdbx_unsupported' })
      expect(readFileSync(commentedPath)).toEqual(commentedBytes)
    } finally {
      key2.fill(0)
    }
  })
})
