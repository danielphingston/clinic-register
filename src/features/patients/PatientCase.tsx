import { useState } from 'react'
import type { Patient, PatientCaseProfile } from '../../db/types'
import { updatePatientCase } from './patientRepo'

const CASE_SECTIONS: { key: keyof PatientCaseProfile; label: string; placeholder: string }[] = [
  { key: 'history', label: 'Past history', placeholder: 'Previous illnesses, surgeries, hospitalisations…' },
  { key: 'familyHistory', label: 'Family history', placeholder: 'Conditions running in the family (e.g. diabetes, asthma)…' },
  { key: 'mentals', label: 'Mentals', placeholder: 'Emotional state, temperament, fears, disposition…' },
  { key: 'constitution', label: 'Constitution', placeholder: 'Build, thermal reaction, cravings, aversions…' },
]

export function PatientCase({ patient }: { patient: Patient }) {
  const profile = patient.caseProfile
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<PatientCaseProfile>({})
  const [saving, setSaving] = useState(false)

  const filled = CASE_SECTIONS.filter((s) => profile?.[s.key]?.trim())

  function startEdit() {
    setDraft({
      history: profile?.history ?? '',
      familyHistory: profile?.familyHistory ?? '',
      mentals: profile?.mentals ?? '',
      constitution: profile?.constitution ?? '',
    })
    setEditing(true)
  }

  async function save() {
    setSaving(true)
    try {
      await updatePatientCase(patient.id, draft)
      setEditing(false)
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="card space-y-3" aria-label="Patient case profile" data-testid="patient-case">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-semibold">Case profile</h2>
          <p className="text-xs text-slate-500">History, mentals and constitution — shared across all visits.</p>
        </div>
        {!editing && (
          <button type="button" className="btn-ghost border border-slate-300 px-3 py-1 text-sm" onClick={startEdit}>
            {filled.length ? 'Edit case' : 'Add case notes'}
          </button>
        )}
      </div>

      {editing ? (
        <div className="space-y-3">
          {CASE_SECTIONS.map((s) => (
            <div key={s.key}>
              <label className="label" htmlFor={`case-${s.key}`}>
                {s.label}
              </label>
              <textarea
                id={`case-${s.key}`}
                className="input"
                rows={3}
                placeholder={s.placeholder}
                value={draft[s.key] ?? ''}
                onChange={(e) => setDraft((d) => ({ ...d, [s.key]: e.target.value }))}
              />
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-primary" disabled={saving} onClick={() => void save()}>
              {saving ? 'Saving…' : 'Save case'}
            </button>
            <button type="button" className="btn-ghost" disabled={saving} onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : filled.length === 0 ? (
        <p className="text-sm text-slate-500">No case history, mentals or constitution recorded yet.</p>
      ) : (
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          {filled.map((s) => (
            <div key={s.key} className="rounded-md border border-slate-100 bg-slate-50 p-2.5">
              <dt className="text-xs font-medium uppercase tracking-wide text-slate-500">{s.label}</dt>
              <dd className="mt-1 whitespace-pre-line text-slate-800">{profile?.[s.key]}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  )
}
