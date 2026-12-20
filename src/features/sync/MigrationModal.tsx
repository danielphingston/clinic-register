import { useState } from 'react'
import {
  buildBulkResolutions,
  type MigrationConflict,
  type MigrationPlan,
  type ResolutionMap,
} from '../../sync/migrations'

function downloadJson(fileName: string, json: string) {
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

export interface MigrationModalProps {
  plan: MigrationPlan
  sourceLabel: string
  safetyBackup?: { fileName: string; json: string }
  busy?: boolean
  error?: string
  onApply: (resolutions: ResolutionMap) => void | Promise<void>
  onCancel?: () => void
}

export function MigrationModal({
  plan,
  sourceLabel,
  safetyBackup,
  busy = false,
  error,
  onApply,
  onCancel,
}: MigrationModalProps) {
  const [resolutions, setResolutions] = useState<ResolutionMap>(() =>
    buildBulkResolutions(plan.conflicts, 'recommended'),
  )
  const [customOpen, setCustomOpen] = useState<Record<string, boolean>>({})
  const [downloaded, setDownloaded] = useState(false)

  function pickOption(conflict: MigrationConflict, optionId: string) {
    setCustomOpen((c) => ({ ...c, [conflict.id]: false }))
    setResolutions((r) => ({ ...r, [conflict.id]: { optionId } }))
  }

  function openCustom(conflict: MigrationConflict) {
    const cur = resolutions[conflict.id]
    const initial =
      cur?.customValue ??
      conflict.options.find((o) => o.id === (cur?.optionId ?? conflict.recommendedOptionId))?.value ??
      ''
    setCustomOpen((c) => ({ ...c, [conflict.id]: true }))
    setResolutions((r) => ({ ...r, [conflict.id]: { customValue: initial } }))
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-3 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="migration-title"
      data-testid="migration-modal"
    >
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col rounded-xl bg-white shadow-xl">
        <div className="border-b border-slate-200 px-5 py-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full bg-brand-100 px-2.5 py-0.5 font-mono text-xs font-semibold text-brand-800">
              Schema v{plan.fromSchema} → v{plan.toSchema}
            </span>
            <span className="text-xs text-slate-500">{sourceLabel}</span>
          </div>
          <h2 id="migration-title" className="mt-1 text-lg font-semibold text-slate-900">
            Update clinic data format
          </h2>
          {plan.steps.map((s) => (
            <p key={`${s.from}-${s.to}`} className="mt-1 text-sm text-slate-600">
              {s.summary}
            </p>
          ))}
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {safetyBackup && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">
              <div className="min-w-0 flex-1">
                <p className="font-medium">Pre-migration safety backup ready</p>
                <p className="text-xs text-emerald-800">
                  A copy of your v{plan.fromSchema} data is saved automatically before any changes are applied.
                </p>
              </div>
              <button
                type="button"
                className="btn-ghost shrink-0 border border-emerald-400 bg-white px-3 py-1 text-xs font-medium text-emerald-900"
                onClick={() => {
                  downloadJson(safetyBackup.fileName, safetyBackup.json)
                  setDownloaded(true)
                }}
              >
                {downloaded ? 'Downloaded ✓' : `Download v${plan.fromSchema} backup`}
              </button>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-600">
            <span>
              <strong>{plan.conflicts.length}</strong> conflict{plan.conflicts.length === 1 ? '' : 's'} need your choice ·{' '}
              <strong>{plan.stats.autoMigratedFields}</strong> field{plan.stats.autoMigratedFields === 1 ? '' : 's'} auto-migrated
            </span>
            {plan.conflicts.length > 1 && (
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  className="rounded border border-slate-300 bg-white px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                  onClick={() => {
                    setCustomOpen({})
                    setResolutions(buildBulkResolutions(plan.conflicts, 'recommended'))
                  }}
                >
                  Use latest for all
                </button>
                <button
                  type="button"
                  className="rounded border border-slate-300 bg-white px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                  onClick={() => {
                    setCustomOpen({})
                    setResolutions(buildBulkResolutions(plan.conflicts, 'combine'))
                  }}
                >
                  Combine all
                </button>
              </div>
            )}
          </div>

          {plan.conflicts.map((conflict, idx) => {
            const cur = resolutions[conflict.id]
            const isCustom = !!customOpen[conflict.id]
            return (
              <fieldset
                key={conflict.id}
                className="space-y-2 rounded-lg border border-slate-200 p-3.5"
                data-testid={`migration-conflict-${idx}`}
              >
                <legend className="px-1 text-sm font-semibold text-slate-900">
                  {conflict.entityLabel} · <span className="text-brand-700">{conflict.fieldLabel}</span>
                </legend>
                <p className="text-xs text-slate-600">{conflict.description}</p>
                <div className="space-y-2">
                  {conflict.options.map((opt) => {
                    const checked = !isCustom && (cur?.optionId ?? conflict.recommendedOptionId) === opt.id
                    return (
                      <label
                        key={opt.id}
                        className={`block cursor-pointer rounded-md border p-2.5 text-sm transition ${
                          checked ? 'border-brand-600 bg-brand-50/50' : 'border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <input
                            type="radio"
                            name={conflict.id}
                            checked={checked}
                            onChange={() => pickOption(conflict, opt.id)}
                          />
                          <span className="font-medium text-slate-900">{opt.label}</span>
                          {opt.meta && (
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
                              {opt.meta}
                            </span>
                          )}
                        </div>
                        <p className="mt-1.5 whitespace-pre-line pl-6 text-xs text-slate-700">{opt.value}</p>
                      </label>
                    )
                  })}
                  <div
                    className={`rounded-md border p-2.5 text-sm ${
                      isCustom ? 'border-brand-600 bg-brand-50/50' : 'border-slate-200'
                    }`}
                  >
                    <label className="flex cursor-pointer items-center gap-2">
                      <input
                        type="radio"
                        name={conflict.id}
                        checked={isCustom}
                        onChange={() => openCustom(conflict)}
                      />
                      <span className="font-medium text-slate-900">Write custom merged text</span>
                    </label>
                    {isCustom && (
                      <textarea
                        className="input mt-2 text-xs"
                        rows={3}
                        aria-label={`Custom ${conflict.fieldLabel} for ${conflict.entityLabel}`}
                        value={cur?.customValue ?? ''}
                        onChange={(e) =>
                          setResolutions((r) => ({ ...r, [conflict.id]: { customValue: e.target.value } }))
                        }
                      />
                    )}
                  </div>
                </div>
              </fieldset>
            )
          })}

          {error && (
            <p role="alert" className="text-sm text-red-700">
              {error}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-200 px-5 py-3">
          {onCancel && (
            <button type="button" className="btn-ghost" disabled={busy} onClick={onCancel}>
              Cancel
            </button>
          )}
          <button
            type="button"
            className="btn-primary"
            disabled={busy}
            onClick={() => void onApply(resolutions)}
          >
            {busy ? 'Migrating…' : `Save backup & migrate to v${plan.toSchema}`}
          </button>
        </div>
      </div>
    </div>
  )
}
