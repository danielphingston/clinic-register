import { describe, expect, it } from 'vitest'
import { ClinicDB, db } from '../db/db'
import type { Patient, Visit } from '../db/types'
import { exportBackup, importBackup } from './backup'
import { MANIFEST, PRE_MIGRATION_PREFIX, SCHEMA, SyncEngine } from './engine'
import { FakeDrive } from './fakeDrive'
import { applyLocalMigration, checkLocalMigration, clearSafetyBackups, DB_SCHEMA_KEY, deleteSafetyBackup, listSafetyBackups, SAFETY_BACKUPS_KEY, saveSafetyBackup } from './localMigration'
import {
  buildBulkResolutions,
  CURRENT_SCHEMA,
  MigrationConflictError,
  planMigration,
  runMigration,
  stepsFor,
} from './migrations'

function makePatient(id: string, name: string, opNo: string): Patient {
  return { id, opNo, name, createdAt: 1000, updatedAt: 1000, deleted: 0 }
}

function makeVisit(id: string, patientId: string, date: string, caseNotes: Visit['caseNotes'], createdAt = 2000): Visit {
  return { id, patientId, date, caseNotes, createdAt, updatedAt: createdAt, deleted: 0 }
}

describe('schema migrations (v1 -> v2)', () => {
  it('auto-migrates History, Family history, Mentals and Constitution when unambiguous', () => {
    const p = makePatient('p1', 'Darwin', 'OP-2026-0001')
    const v1 = makeVisit('v1', 'p1', '2026-01-10', {
      complaint: 'Throat pain',
      history: 'Asthma in childhood',
      familyHistory: 'Father: hypertension',
      mentals: 'Anxious before exams',
      generals: 'Chilly',
      constitution: 'Lean build',
    })
    const v2 = makeVisit('v2', 'p1', '2026-02-15', {
      complaint: 'Mild cough',
      history: 'Asthma in childhood', // identical -> not a conflict
      generals: 'Normal appetite',
    })

    const plan = planMigration(1, { patients: [p], visits: [v1, v2] })
    expect(plan.fromSchema).toBe(1)
    expect(plan.toSchema).toBe(CURRENT_SCHEMA)
    expect(plan.conflicts).toHaveLength(0)
    expect(plan.stats).toEqual({ patientsUpdated: 1, visitsCleaned: 2, autoMigratedFields: 4 })

    const { schema, tables } = runMigration(1, { patients: [p], visits: [v1, v2] }, {}, 9999)
    expect(schema).toBe(2)
    const mp = (tables.patients as Patient[])[0]
    expect(mp.caseProfile).toEqual({
      history: 'Asthma in childhood',
      familyHistory: 'Father: hypertension',
      mentals: 'Anxious before exams',
      constitution: 'Lean build',
    })
    const [mv1, mv2] = tables.visits as Visit[]
    expect(mv1.caseNotes).toEqual({ complaint: 'Throat pain', generals: 'Chilly' })
    expect(mv2.caseNotes).toEqual({ complaint: 'Mild cough', generals: 'Normal appetite' })
  })

  it('detects conflicts when two visits have different values and applies user resolutions (pick, combine, custom)', () => {
    const p = makePatient('p1', 'Darwin', 'OP-2026-0001')
    const v1 = makeVisit('v1', 'p1', '2026-01-10', {
      complaint: 'Cough',
      history: 'Typhoid in 2012',
      mentals: 'Reserved',
      constitution: 'Thin, chilly',
    }, 1000)
    const v2 = makeVisit('v2', 'p1', '2026-03-20', {
      complaint: 'Headache',
      history: 'Typhoid in 2012; Appendectomy 2024',
      mentals: 'Irritable under stress',
      constitution: 'Lean, sensitive to cold',
    }, 2000)

    const plan = planMigration(1, { patients: [p], visits: [v1, v2] })
    expect(plan.conflicts).toHaveLength(3)
    const [cHist, cMent, cConst] = plan.conflicts
    expect(cHist.field).toBe('history')
    expect(cHist.options.map((o) => o.id)).toEqual(['visit:v1', 'visit:v2', 'combine'])
    expect(cHist.recommendedOptionId).toBe('visit:v2')

    const { tables } = runMigration(
      1,
      { patients: [p], visits: [v1, v2] },
      {
        [cHist.id]: { optionId: 'combine' },
        [cMent.id]: { optionId: 'visit:v1' },
        [cConst.id]: { customValue: 'Custom merged constitution' },
      },
      5000,
    )
    const mp = (tables.patients as Patient[])[0]
    expect(mp.caseProfile?.history).toContain('Typhoid in 2012')
    expect(mp.caseProfile?.history).toContain('Appendectomy 2024')
    expect(mp.caseProfile?.mentals).toBe('Reserved')
    expect(mp.caseProfile?.constitution).toBe('Custom merged constitution')
  })

  it('builds bulk resolutions and validates step chains', () => {
    expect(stepsFor(1, 2)).toHaveLength(1)
    expect(stepsFor(2, 2)).toHaveLength(0)
    const p = makePatient('p1', 'Asha', 'OP-2026-0002')
    const v1 = makeVisit('v1', 'p1', '2026-01-01', { mentals: 'Calm' }, 1000)
    const v2 = makeVisit('v2', 'p1', '2026-02-01', { mentals: 'Anxious' }, 2000)
    const plan = planMigration(1, { patients: [p], visits: [v1, v2] })
    const bulk = buildBulkResolutions(plan.conflicts, 'combine')
    expect(bulk[plan.conflicts[0].id]).toEqual({ optionId: 'combine' })
  })
})

describe('versioned backups and safety backup before migration', () => {
  it('exports schema v2 backups and saves a backup of v1 backups before migrating on import', async () => {
    const exp = await exportBackup({ includeAttachments: false })
    expect(exp.schema).toBe(CURRENT_SCHEMA)
    expect(JSON.parse(exp.json).schema).toBe(2)

    const p = makePatient('p1', 'Darwin', 'OP-2026-0001')
    const v1 = makeVisit('v1', 'p1', '2026-01-10', { complaint: 'Fever', history: 'Old A' }, 1000)
    const v2 = makeVisit('v2', 'p1', '2026-02-10', { complaint: 'Cold', history: 'Old B' }, 2000)
    const v1Backup = JSON.stringify({
      format: 'clinic-register-backup',
      schema: 1,
      exportedAt: '2026-02-10T10:00:00.000Z',
      tables: { patients: [p], visits: [v1, v2] },
    })

    // First attempt without resolutions throws MigrationConflictError with a safetyBackup payload.
    let err: unknown
    try {
      await importBackup(v1Backup)
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(MigrationConflictError)
    const conflictErr = err as MigrationConflictError
    expect(conflictErr.plan.conflicts).toHaveLength(1)
    expect(conflictErr.safetyBackup?.json).toBe(v1Backup)

    // Retry with user resolution: saves the v1 safety backup and migrates into IndexedDB.
    const res = await importBackup(v1Backup, db, {
      resolutions: { [conflictErr.plan.conflicts[0].id]: { optionId: 'combine' } },
    })
    expect(res.migratedFrom).toBe(1)
    expect(res.safetyBackup?.json).toBe(v1Backup)

    const savedBackups = await listSafetyBackups(db)
    expect(savedBackups).toHaveLength(1)
    expect(savedBackups[0].fromSchema).toBe(1)
    expect(savedBackups[0].json).toBe(v1Backup)

    const migratedPatient = await db.patients.get('p1')
    expect(migratedPatient?.caseProfile?.history).toContain('Old A')
    expect(migratedPatient?.caseProfile?.history).toContain('Old B')
    const migratedVisit = await db.visits.get('v1')
    expect(migratedVisit?.caseNotes.history).toBeUndefined()
  })

  it('migrates local IndexedDB v1 records with a pre-migration safety backup', async () => {
    const p = makePatient('p1', 'Meera', 'OP-2026-0003')
    const v1 = makeVisit('v1', 'p1', '2026-01-05', { complaint: 'Migraine', mentals: 'Sensitive' }, 1000)
    await db.patients.add(p)
    await db.visits.add(v1)

    const check = await checkLocalMigration(db)
    expect(check.needed).toBe(true)
    expect(check.plan?.conflicts).toHaveLength(0)
    expect(check.safetyBackup).toBeDefined()

    const applied = await applyLocalMigration(check, {}, db)
    expect(applied.patientsUpdated).toBe(1)
    expect(applied.visitsCleaned).toBe(1)
    expect((await db.kv.get(DB_SCHEMA_KEY))?.value).toBe(CURRENT_SCHEMA)
    expect((await db.patients.get('p1'))?.caseProfile?.mentals).toBe('Sensitive')
    expect((await db.visits.get('v1'))?.caseNotes.mentals).toBeUndefined()
    expect(await listSafetyBackups(db)).toHaveLength(1)
  })

  it('backs up a v1 Drive backup before migrating it to v2 and handles conflicts', async () => {
    const drive = new FakeDrive()
    const p = makePatient('p1', 'Darwin', 'OP-2026-0001')
    const v1 = makeVisit('v1', 'p1', '2026-01-01', { complaint: 'A', constitution: 'Hot' }, 1000)
    const v2 = makeVisit('v2', 'p1', '2026-02-01', { complaint: 'B', constitution: 'Chilly' }, 2000)

    const pf = await drive.create('data-patients.json', new TextEncoder().encode(JSON.stringify({ schema: 1, table: 'patients', records: [p] })))
    const vf = await drive.create('data-visits.json', new TextEncoder().encode(JSON.stringify({ schema: 1, table: 'visits', records: [v1, v2] })))
    await drive.create(
      MANIFEST,
      new TextEncoder().encode(
        JSON.stringify({
          schema: 1,
          appVersion: '0.6.0',
          encrypted: false,
          gen: 0,
          tables: {
            patients: { rev: 1, updatedAt: 2000, fileId: pf.id },
            visits: { rev: 1, updatedAt: 2000, fileId: vf.id },
          },
          lastWriter: { deviceId: 'old', deviceName: 'Old PC', at: 2000 },
        }),
      ),
    )

    const localDb = new ClinicDB(`mig-drive-${crypto.randomUUID()}`)
    await localDb.open()
    const eng = new SyncEngine({ db: localDb, drive, deviceId: 'dev-a', now: () => 10_000 })

    // Conflict pauses sync before touching Drive.
    let err: unknown
    try {
      await eng.sync()
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(MigrationConflictError)
    const ce = err as MigrationConflictError
    expect(ce.plan.conflicts).toHaveLength(1)

    // User resolves conflict -> engine writes backup-pre-v2-* to Drive, migrates, and upgrades manifest to schema 2.
    eng.setMigrationResolutions({ [ce.plan.conflicts[0].id]: { optionId: 'visit:v2' } })
    const result = await eng.sync()
    expect(result.manifest.schema).toBe(SCHEMA)
    const preBackups = [...drive.files.values()].filter((f) => f.name.startsWith(PRE_MIGRATION_PREFIX))
    expect(preBackups).toHaveLength(1)
    expect(JSON.parse(new TextDecoder().decode(preBackups[0].data)).schema).toBe(1)
    expect((await localDb.patients.get('p1'))?.caseProfile?.constitution).toBe('Chilly')
    expect((await localDb.visits.get('v1'))?.caseNotes.constitution).toBeUndefined()

    await eng.dispose()
    await localDb.delete()
  })

  it('deletes individual or all local pre-migration safety backups', async () => {
    await saveSafetyBackup(
      { id: 'sb-1', createdAt: 1000, fromSchema: 1, toSchema: 2, source: 'local', fileName: 'a.json', recordCount: 2, json: '{}' },
      db,
    )
    await saveSafetyBackup(
      { id: 'sb-2', createdAt: 2000, fromSchema: 1, toSchema: 2, source: 'backup', fileName: 'b.json', recordCount: 3, json: '{}' },
      db,
    )
    expect(await listSafetyBackups(db)).toHaveLength(2)
    expect(await deleteSafetyBackup('missing-id', db)).toBe(false)
    expect(await deleteSafetyBackup('sb-1', db)).toBe(true)
    expect((await listSafetyBackups(db)).map((b) => b.id)).toEqual(['sb-2'])

    expect(await clearSafetyBackups(db)).toBe(1)
    expect(await listSafetyBackups(db)).toEqual([])
    expect(await db.kv.get(SAFETY_BACKUPS_KEY)).toBeUndefined()
  })

  it('lists and deletes old Drive pre-migration backups while refusing to delete active sync files', async () => {
    const drive = new FakeDrive()
    const m = await drive.create(MANIFEST, new TextEncoder().encode('{}'))
    const dFile = await drive.create('data-patients.json', new TextEncoder().encode('{}'))
    const pre1 = await drive.create(`${PRE_MIGRATION_PREFIX}2-from-v1-2026-01-01.json`, new TextEncoder().encode('{"schema":1}'))
    const pre2 = await drive.create(`${PRE_MIGRATION_PREFIX}2-from-v1-2026-02-01.json`, new TextEncoder().encode('{"schema":1}'))

    const localDb = new ClinicDB(`mig-del-${crypto.randomUUID()}`)
    await localDb.open()
    const eng = new SyncEngine({ db: localDb, drive, deviceId: 'dev-a' })

    const listed = await eng.listPreMigrationBackups()
    expect(listed.map((f) => f.id).sort()).toEqual([pre1.id, pre2.id].sort())

    // Deleting a pre-migration backup succeeds.
    await eng.deletePreMigrationBackup(pre1.id)
    expect((await eng.listPreMigrationBackups()).map((f) => f.id)).toEqual([pre2.id])

    // Refuses to delete manifest.json or data-patients.json.
    await expect(eng.deletePreMigrationBackup(m.id)).rejects.toThrow(/Refusing to delete/)
    await expect(eng.deletePreMigrationBackup(dFile.id)).rejects.toThrow(/Refusing to delete/)
    expect(drive.files.has(m.id)).toBe(true)
    expect(drive.files.has(dFile.id)).toBe(true)

    await eng.dispose()
    await localDb.delete()
  })
})
