import { db as appDb, type ClinicDB } from '../db/db'
import { sha256Hex } from '../lib/compress/hash'
import { getDeviceId } from './device'
import { addNotices, applyRecords, bumpCounters, newTouched, recomputeDerived } from './apply'
import { fromBase64, toBase64 } from './crypto'
import { ALL_TABLES } from './engine'
import { safetyFileName, saveSafetyBackup, type SafetyBackupRecord } from './localMigration'
import {
  CURRENT_SCHEMA,
  MigrationConflictError,
  planMigration,
  runMigration,
  type ResolutionMap,
  type TableDataset,
} from './migrations'
import { SYNCED_KV_KEYS } from './tracking'
import type { RenumberNotice, SyncTableName } from './types'

// A versioned JSON backup file: the same record sets that sync to Drive,
// optionally with attachment files base64-encoded. Importing older schema
// versions takes a safety copy ("backup of the backup"), migrates the records
// through the versioned migration chain (asking the user on conflicts), and
// merges (never overwrites).

export const BACKUP_FORMAT = 'clinic-register-backup'

export interface BackupFile {
  format: typeof BACKUP_FORMAT
  schema: number
  exportedAt: string
  tables: Partial<Record<SyncTableName, unknown[]>>
  blobs?: Record<string, { mime: string; data: string }>
}

export class BackupError extends Error {}

export interface ExportResult {
  json: string
  schema: number
  records: number
  files: number
  // Live attachments whose file isn't on this device (not downloaded yet).
  missingFiles: number
}

export async function exportBackup(opts: { includeAttachments: boolean }, d: ClinicDB = appDb): Promise<ExportResult> {
  const tables: BackupFile['tables'] = {}
  let records = 0
  for (const t of ALL_TABLES) {
    const rows = t === 'kv' ? (await d.kv.bulkGet(SYNCED_KV_KEYS)).filter(Boolean) : await d.table(t).toArray()
    tables[t] = rows
    records += rows.length
  }
  const out: BackupFile = { format: BACKUP_FORMAT, schema: CURRENT_SCHEMA, exportedAt: new Date().toISOString(), tables }
  let files = 0
  let missingFiles = 0
  if (opts.includeAttachments) {
    out.blobs = {}
    const live = await d.attachments.where('deleted').equals(0).toArray()
    for (const a of live) {
      if (out.blobs[a.blobHash]) continue
      const row = await d.blobs.get(a.blobHash)
      if (!row) {
        missingFiles++
        continue
      }
      out.blobs[a.blobHash] = { mime: a.mime, data: toBase64(new Uint8Array(await row.blob.arrayBuffer())) }
      files++
    }
  }
  return { json: JSON.stringify(out), schema: CURRENT_SCHEMA, records, files, missingFiles }
}

export interface ImportOptions {
  resolutions?: ResolutionMap
}

export interface ImportResult {
  written: number
  files: number
  renumbered: RenumberNotice[]
  migratedFrom?: number
  safetyBackup?: SafetyBackupRecord
}

export async function importBackup(text: string, d: ClinicDB = appDb, opts: ImportOptions = {}): Promise<ImportResult> {
  let parsed: BackupFile
  try {
    parsed = JSON.parse(text) as BackupFile
  } catch {
    throw new BackupError('This is not a backup file (it is not valid JSON).')
  }
  if (parsed?.format !== BACKUP_FORMAT || typeof parsed.tables !== 'object') {
    throw new BackupError('This is not a Clinic Register backup file.')
  }
  const schema = typeof parsed.schema === 'number' ? parsed.schema : 1
  if (schema > CURRENT_SCHEMA) throw new BackupError('This backup was made by a newer version of the app.')

  const now = Date.now()
  let tables: TableDataset = parsed.tables
  let migratedFrom: number | undefined
  let safetyBackup: SafetyBackupRecord | undefined

  if (schema < CURRENT_SCHEMA) {
    const plan = planMigration(schema, parsed.tables, CURRENT_SCHEMA)
    const fileName = safetyFileName('imported-backup', schema, CURRENT_SCHEMA, new Date(now))
    if (plan.conflicts.length > 0 && !opts.resolutions) {
      throw new MigrationConflictError(plan, 'backup', { fileName, json: text })
    }
    const recordCount = Object.values(parsed.tables).reduce((n, rows) => n + (Array.isArray(rows) ? rows.length : 0), 0)
    safetyBackup = {
      id: `backup-v${schema}-v${CURRENT_SCHEMA}-${now}`,
      createdAt: now,
      fromSchema: schema,
      toSchema: CURRENT_SCHEMA,
      source: 'backup',
      fileName,
      recordCount,
      json: text,
    }
    await saveSafetyBackup(safetyBackup, d)
    tables = runMigration(schema, parsed.tables, opts.resolutions ?? {}, now, CURRENT_SCHEMA).tables
    migratedFrom = schema
  }

  const touched = newTouched()
  const notices: RenumberNotice[] = []
  let written = 0
  for (const t of ALL_TABLES) {
    const rows = tables[t]
    if (!Array.isArray(rows) || !rows.length) continue
    // Untagged: imported records are local changes and get pushed to Drive.
    const r = await applyRecords(d, t, rows, { tag: false, now, touched, notices, deviceId: getDeviceId() })
    written += r.written
  }
  await recomputeDerived(d, touched)
  await bumpCounters(d)
  await addNotices(d, notices)

  let files = 0
  for (const [hash, b] of Object.entries(parsed.blobs ?? {})) {
    if (await d.blobs.get(hash)) continue
    let blob: Blob
    try {
      blob = new Blob([fromBase64(b.data)], { type: b.mime })
    } catch {
      continue
    }
    // A corrupt entry (hash mismatch) is skipped; the rest still import.
    if ((await sha256Hex(blob)) !== hash) continue
    // synced: 0 so the next Drive sync uploads it.
    await d.blobs.put({ hash, blob, synced: 0 })
    files++
  }
  return { written, files, renumbered: notices, migratedFrom, safetyBackup }
}
