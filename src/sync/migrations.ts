import type { Patient, PatientCaseProfile, Visit } from '../db/types'
import { formatDate } from '../lib/format'
import type { SyncTableName } from './types'

// Single source of truth for the backup & Drive sync schema version.
// Increment CURRENT_SCHEMA and append a MigrationStep to MIGRATIONS for every
// future breaking/structural schema change.
export const CURRENT_SCHEMA = 2

export type TableDataset = Partial<Record<SyncTableName, unknown[]>>

export interface ConflictOption {
  id: string
  label: string
  meta?: string
  value: string
}

export interface MigrationConflict {
  id: string
  step: string // e.g. "1->2"
  entityId: string
  entityLabel: string
  field: string
  fieldLabel: string
  description: string
  options: ConflictOption[]
  recommendedOptionId: string
  combineOptionId?: string
}

export interface MigrationResolution {
  optionId?: string
  customValue?: string
}

export type ResolutionMap = Record<string, MigrationResolution>

export interface MigrationStats {
  patientsUpdated: number
  visitsCleaned: number
  autoMigratedFields: number
}

export interface MigrationPlan {
  fromSchema: number
  toSchema: number
  steps: { from: number; to: number; title: string; summary: string }[]
  conflicts: MigrationConflict[]
  stats: MigrationStats
}

export interface MigrationStep {
  from: number
  to: number
  title: string
  summary: string
  analyze(tables: TableDataset): { conflicts: MigrationConflict[]; stats: MigrationStats }
  apply(tables: TableDataset, resolutions: ResolutionMap, now: number): TableDataset
}

export class MigrationConflictError extends Error {
  readonly plan: MigrationPlan
  readonly source: 'local' | 'backup' | 'drive'
  readonly safetyBackup?: { fileName: string; json: string }
  constructor(
    plan: MigrationPlan,
    source: 'local' | 'backup' | 'drive',
    safetyBackup?: { fileName: string; json: string },
  ) {
    super(`Migration from v${plan.fromSchema} to v${plan.toSchema} has ${plan.conflicts.length} conflict(s) that need your input.`)
    this.name = 'MigrationConflictError'
    this.plan = plan
    this.source = source
    this.safetyBackup = safetyBackup
  }
}

// ---- Migration 1 -> 2: Move History, Family History, Mentals & Constitution to Patient.caseProfile ----

type CaseField = keyof PatientCaseProfile

const CASE_FIELDS: { key: CaseField; label: string }[] = [
  { key: 'history', label: 'Past history' },
  { key: 'familyHistory', label: 'Family history' },
  { key: 'mentals', label: 'Mentals' },
  { key: 'constitution', label: 'Constitution' },
]

interface Candidate {
  id: string
  label: string
  date?: string
  value: string
}

function conflictId(patientId: string, field: CaseField): string {
  return `v1-v2:${patientId}:${field}`
}

function byVisitChronology(a: Visit, b: Visit): number {
  return (a.date ?? '').localeCompare(b.date ?? '') || (a.createdAt ?? 0) - (b.createdAt ?? 0)
}

function gatherFieldCandidates(patient: Patient, visits: Visit[], field: CaseField): Candidate[] {
  const raw: Candidate[] = []
  const existing = patient.caseProfile?.[field]?.trim()
  if (existing) {
    raw.push({ id: 'existing', label: 'Existing patient case profile', value: existing })
  }
  for (const v of visits) {
    const val = v.caseNotes?.[field]?.trim()
    if (!val) continue
    raw.push({
      id: `visit:${v.id}`,
      label: v.date ? `Visit on ${formatDate(v.date)}` : 'Undated visit',
      date: v.date,
      value: val,
    })
  }
  // Deduplicate identical trimmed texts (keeping the latest occurrence so labels stay intuitive).
  const byText = new Map<string, Candidate>()
  for (const c of raw) byText.set(c.value, c)
  return [...byText.values()]
}

function combineValues(candidates: Candidate[]): string {
  return candidates.map((c) => `[${c.date ? formatDate(c.date) : c.label}]\n${c.value}`).join('\n\n')
}

function buildConflict(patient: Patient, field: CaseField, label: string, candidates: Candidate[]): MigrationConflict {
  const options: ConflictOption[] = candidates.map((c, idx) => ({
    id: c.id,
    label: c.label,
    meta: idx === candidates.length - 1 ? 'Latest' : idx === 0 ? 'Earliest' : undefined,
    value: c.value,
  }))
  const combineId = 'combine'
  options.push({
    id: combineId,
    label: 'Combine all entries (chronological)',
    meta: 'Keeps everything',
    value: combineValues(candidates),
  })
  const latest = candidates[candidates.length - 1]
  return {
    id: conflictId(patient.id, field),
    step: '1->2',
    entityId: patient.id,
    entityLabel: `${patient.name} (${patient.opNo})`,
    field,
    fieldLabel: label,
    description: `Multiple visits for ${patient.name} have different "${label}" notes. Choose which version to keep on the patient's shared case profile.`,
    options,
    recommendedOptionId: latest.id,
    combineOptionId: combineId,
  }
}

function resolveOptionValue(conflict: MigrationConflict, res: MigrationResolution | undefined): string {
  if (res?.customValue !== undefined) return res.customValue.trim()
  const chosenId = res?.optionId ?? conflict.recommendedOptionId
  const found = conflict.options.find((o) => o.id === chosenId) ?? conflict.options.find((o) => o.id === conflict.recommendedOptionId)
  return found?.value ?? ''
}

function hasAnyLegacyCaseField(v: Visit): boolean {
  const cn = v.caseNotes
  if (!cn) return false
  return Boolean(cn.history !== undefined || cn.familyHistory !== undefined || cn.mentals !== undefined || cn.constitution !== undefined)
}

const migrateV1ToV2: MigrationStep = {
  from: 1,
  to: 2,
  title: 'Shared Patient Case Profile',
  summary: 'Moves Past history, Family history, Mentals, and Constitution from individual visits to the patient record so they stay common across all visits.',

  analyze(tables) {
    const patients = (tables.patients ?? []) as Patient[]
    const visits = (tables.visits ?? []) as Visit[]
    const liveVisitsByPatient = new Map<string, Visit[]>()
    let visitsCleaned = 0

    for (const v of visits) {
      if (hasAnyLegacyCaseField(v)) visitsCleaned++
      if (v.deleted) continue
      const list = liveVisitsByPatient.get(v.patientId) ?? []
      list.push(v)
      liveVisitsByPatient.set(v.patientId, list)
    }
    for (const list of liveVisitsByPatient.values()) list.sort(byVisitChronology)

    const conflicts: MigrationConflict[] = []
    let patientsUpdated = 0
    let autoMigratedFields = 0

    for (const p of patients) {
      if (p.deleted) continue
      const pVisits = liveVisitsByPatient.get(p.id) ?? []
      if (!pVisits.length) continue
      let touched = false
      for (const { key, label } of CASE_FIELDS) {
        const candidates = gatherFieldCandidates(p, pVisits, key)
        if (candidates.length === 0) continue
        if (candidates.length === 1) {
          if (p.caseProfile?.[key]?.trim() !== candidates[0].value) {
            autoMigratedFields++
            touched = true
          }
        } else {
          conflicts.push(buildConflict(p, key, label, candidates))
          touched = true
        }
      }
      if (touched) patientsUpdated++
    }

    return { conflicts, stats: { patientsUpdated, visitsCleaned, autoMigratedFields } }
  },

  apply(tables, resolutions, now) {
    const patients = ((tables.patients ?? []) as Patient[]).map((p) => ({ ...p, ...(p.caseProfile ? { caseProfile: { ...p.caseProfile } } : {}) }))
    const visits = ((tables.visits ?? []) as Visit[]).map((v) => ({ ...v, caseNotes: { ...(v.caseNotes ?? {}) } }))

    const liveVisitsByPatient = new Map<string, Visit[]>()
    for (const v of visits) {
      if (v.deleted) continue
      const list = liveVisitsByPatient.get(v.patientId) ?? []
      list.push(v)
      liveVisitsByPatient.set(v.patientId, list)
    }
    for (const list of liveVisitsByPatient.values()) list.sort(byVisitChronology)

    for (const p of patients) {
      if (p.deleted) continue
      const pVisits = liveVisitsByPatient.get(p.id) ?? []
      if (!pVisits.length) continue
      const nextProfile: PatientCaseProfile = { ...(p.caseProfile ?? {}) }
      let changed = false
      for (const { key, label } of CASE_FIELDS) {
        const candidates = gatherFieldCandidates(p, pVisits, key)
        if (candidates.length === 0) continue
        let chosen = candidates[0].value
        if (candidates.length > 1) {
          const conflict = buildConflict(p, key, label, candidates)
          chosen = resolveOptionValue(conflict, resolutions[conflict.id])
        }
        if (chosen && nextProfile[key] !== chosen) {
          nextProfile[key] = chosen
          changed = true
        } else if (!chosen && nextProfile[key] !== undefined) {
          delete nextProfile[key]
          changed = true
        }
      }
      if (changed) {
        if (Object.keys(nextProfile).length) p.caseProfile = nextProfile
        else delete p.caseProfile
        p.updatedAt = Math.max(now, (p.updatedAt ?? 0) + 1)
      }
    }

    for (const v of visits) {
      if (!hasAnyLegacyCaseField(v)) continue
      delete v.caseNotes.history
      delete v.caseNotes.familyHistory
      delete v.caseNotes.mentals
      delete v.caseNotes.constitution
      v.updatedAt = Math.max(now, (v.updatedAt ?? 0) + 1)
    }

    return { ...tables, patients, visits }
  },
}

// Ordered registry of schema migrations. Add future steps (2->3, 3->4, ...) here.
export const MIGRATIONS: readonly MigrationStep[] = [migrateV1ToV2]

export function stepsFor(fromSchema: number, toSchema = CURRENT_SCHEMA): MigrationStep[] {
  if (fromSchema >= toSchema) return []
  const chain: MigrationStep[] = []
  let cur = fromSchema
  while (cur < toSchema) {
    const next = MIGRATIONS.find((m) => m.from === cur)
    if (!next) throw new Error(`No migration registered from schema v${cur} to v${toSchema}`)
    chain.push(next)
    cur = next.to
  }
  return chain
}

export function planMigration(fromSchema: number, tables: TableDataset, toSchema = CURRENT_SCHEMA): MigrationPlan {
  const chain = stepsFor(fromSchema, toSchema)
  const conflicts: MigrationConflict[] = []
  const stats: MigrationStats = { patientsUpdated: 0, visitsCleaned: 0, autoMigratedFields: 0 }
  let working = tables
  for (const step of chain) {
    const res = step.analyze(working)
    conflicts.push(...res.conflicts)
    stats.patientsUpdated += res.stats.patientsUpdated
    stats.visitsCleaned += res.stats.visitsCleaned
    stats.autoMigratedFields += res.stats.autoMigratedFields
    // Advance working dataset using recommended defaults so multi-hop plans can analyze later steps.
    if (chain.length > 1) working = step.apply(working, {}, Date.now())
  }
  return {
    fromSchema,
    toSchema,
    steps: chain.map((s) => ({ from: s.from, to: s.to, title: s.title, summary: s.summary })),
    conflicts,
    stats,
  }
}

export function runMigration(
  fromSchema: number,
  tables: TableDataset,
  resolutions: ResolutionMap = {},
  now = Date.now(),
  toSchema = CURRENT_SCHEMA,
): { schema: number; tables: TableDataset } {
  const chain = stepsFor(fromSchema, toSchema)
  let current = tables
  for (const step of chain) {
    current = step.apply(current, resolutions, now)
  }
  return { schema: toSchema, tables: current }
}

// Convenience helper for bulk actions in the conflict UI.
export function buildBulkResolutions(conflicts: MigrationConflict[], mode: 'recommended' | 'combine'): ResolutionMap {
  const out: ResolutionMap = {}
  for (const c of conflicts) {
    out[c.id] = { optionId: mode === 'combine' && c.combineOptionId ? c.combineOptionId : c.recommendedOptionId }
  }
  return out
}
