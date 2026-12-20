import { db as appDb, type ClinicDB } from '../db/db'
import type { Patient, Visit } from '../db/types'
import { toISODate } from '../lib/format'
import { ALL_TABLES } from './engine'
import {
  CURRENT_SCHEMA,
  planMigration,
  runMigration,
  type MigrationPlan,
  type ResolutionMap,
  type TableDataset,
} from './migrations'
import { SYNCED_KV_KEYS } from './tracking'

export const DB_SCHEMA_KEY = 'db:schemaVersion'
export const SAFETY_BACKUPS_KEY = 'backup:pre-migration'
const MAX_SAFETY_BACKUPS = 5

export interface SafetyBackupRecord {
  id: string
  createdAt: number
  fromSchema: number
  toSchema: number
  source: 'local' | 'backup' | 'drive'
  fileName: string
  recordCount: number
  json: string
}

export async function listSafetyBackups(d: ClinicDB = appDb): Promise<SafetyBackupRecord[]> {
  return ((await d.kv.get(SAFETY_BACKUPS_KEY))?.value as SafetyBackupRecord[] | undefined) ?? []
}

export async function saveSafetyBackup(record: SafetyBackupRecord, d: ClinicDB = appDb): Promise<void> {
  await d.transaction('rw', d.kv, async () => {
    const existing = ((await d.kv.get(SAFETY_BACKUPS_KEY))?.value as SafetyBackupRecord[] | undefined) ?? []
    const next = [record, ...existing.filter((b) => b.id !== record.id)].slice(0, MAX_SAFETY_BACKUPS)
    await d.kv.put({ key: SAFETY_BACKUPS_KEY, value: next, updatedAt: Date.now() })
  })
}

export async function deleteSafetyBackup(id: string, d: ClinicDB = appDb): Promise<boolean> {
  return d.transaction('rw', d.kv, async () => {
    const existing = ((await d.kv.get(SAFETY_BACKUPS_KEY))?.value as SafetyBackupRecord[] | undefined) ?? []
    const next = existing.filter((b) => b.id !== id)
    if (next.length === existing.length) return false
    if (next.length === 0) await d.kv.delete(SAFETY_BACKUPS_KEY)
    else await d.kv.put({ key: SAFETY_BACKUPS_KEY, value: next, updatedAt: Date.now() })
    return true
  })
}

export async function clearSafetyBackups(d: ClinicDB = appDb): Promise<number> {
  return d.transaction('rw', d.kv, async () => {
    const existing = ((await d.kv.get(SAFETY_BACKUPS_KEY))?.value as SafetyBackupRecord[] | undefined) ?? []
    await d.kv.delete(SAFETY_BACKUPS_KEY)
    return existing.length
  })
}

export function safetyFileName(prefix: string, fromSchema: number, toSchema: number, now = new Date()): string {
  const stamp = `${toISODate(now)}-${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`
  return `clinic-register-${prefix}-pre-v${fromSchema}-to-v${toSchema}-${stamp}.json`
}

async function dumpLocalDataset(d: ClinicDB): Promise<{ tables: TableDataset; recordCount: number }> {
  const tables: TableDataset = {}
  let recordCount = 0
  for (const t of ALL_TABLES) {
    const rows = t === 'kv' ? (await d.kv.bulkGet(SYNCED_KV_KEYS)).filter(Boolean) : await d.table(t).toArray()
    tables[t] = rows
    recordCount += rows.length
  }
  return { tables, recordCount }
}

export interface LocalMigrationCheck {
  needed: boolean
  fromSchema: number
  plan?: MigrationPlan
  safetyBackup?: SafetyBackupRecord
}

/**
 * Checks whether local IndexedDB records need a schema migration.
 * - On an empty fresh DB, stamps CURRENT_SCHEMA and returns `{ needed: false }`.
 * - On a DB with legacy records, creates a safety snapshot ("backup of the backup")
 *   and returns the MigrationPlan (including any conflicts requiring user input).
 */
export async function checkLocalMigration(d: ClinicDB = appDb): Promise<LocalMigrationCheck> {
  const stored = (await d.kv.get(DB_SCHEMA_KEY))?.value as number | undefined
  const visits = await d.visits.toArray()
  const hasLegacyVisitFields = visits.some((v) => {
    const cn = v.caseNotes
    return Boolean(cn && (cn.history !== undefined || cn.familyHistory !== undefined || cn.mentals !== undefined || cn.constitution !== undefined))
  })

  if (stored !== undefined && stored >= CURRENT_SCHEMA && !hasLegacyVisitFields) {
    return { needed: false, fromSchema: stored }
  }

  const patientCount = await d.patients.count()
  if (stored === undefined && patientCount === 0 && visits.length === 0) {
    await d.kv.put({ key: DB_SCHEMA_KEY, value: CURRENT_SCHEMA, updatedAt: Date.now() })
    return { needed: false, fromSchema: CURRENT_SCHEMA }
  }

  const fromSchema = stored && stored < CURRENT_SCHEMA ? stored : 1
  const { tables, recordCount } = await dumpLocalDataset(d)
  const plan = planMigration(fromSchema, tables, CURRENT_SCHEMA)

  if (plan.conflicts.length === 0 && plan.stats.patientsUpdated === 0 && plan.stats.visitsCleaned === 0) {
    await d.kv.put({ key: DB_SCHEMA_KEY, value: CURRENT_SCHEMA, updatedAt: Date.now() })
    return { needed: false, fromSchema: CURRENT_SCHEMA }
  }

  const now = Date.now()
  const fileName = safetyFileName('local-backup', fromSchema, CURRENT_SCHEMA, new Date(now))
  const json = JSON.stringify({
    format: 'clinic-register-backup',
    schema: fromSchema,
    exportedAt: new Date(now).toISOString(),
    safetyBackupFor: { fromSchema, toSchema: CURRENT_SCHEMA, source: 'local' },
    tables,
  })
  const safetyBackup: SafetyBackupRecord = {
    id: `local-v${fromSchema}-v${CURRENT_SCHEMA}-${now}`,
    createdAt: now,
    fromSchema,
    toSchema: CURRENT_SCHEMA,
    source: 'local',
    fileName,
    recordCount,
    json,
  }

  return { needed: true, fromSchema, plan, safetyBackup }
}

/**
 * Saves the pre-migration safety backup, applies the schema migration to IndexedDB
 * inside a single atomic transaction, and bumps `db:schemaVersion`.
 */
export async function applyLocalMigration(
  check: LocalMigrationCheck,
  resolutions: ResolutionMap = {},
  d: ClinicDB = appDb,
): Promise<{ patientsUpdated: number; visitsCleaned: number; safetyBackup?: SafetyBackupRecord }> {
  if (!check.needed || !check.plan) return { patientsUpdated: 0, visitsCleaned: 0 }

  if (check.safetyBackup) {
    await saveSafetyBackup(check.safetyBackup, d)
  }

  const now = Date.now()
  const { tables } = await dumpLocalDataset(d)
  const { tables: migrated } = runMigration(check.fromSchema, tables, resolutions, now, CURRENT_SCHEMA)

  await d.transaction('rw', [d.patients, d.visits, d.kv], async () => {
    const patients = ((migrated.patients ?? []) as Patient[]).filter((p) => p.updatedAt === now)
    const visits = ((migrated.visits ?? []) as Visit[]).filter((v) => v.updatedAt === now)
    if (patients.length) await d.patients.bulkPut(patients)
    if (visits.length) await d.visits.bulkPut(visits)
    await d.kv.put({ key: DB_SCHEMA_KEY, value: CURRENT_SCHEMA, updatedAt: now })
  })

  return {
    patientsUpdated: check.plan.stats.patientsUpdated,
    visitsCleaned: check.plan.stats.visitsCleaned,
    safetyBackup: check.safetyBackup,
  }
}
