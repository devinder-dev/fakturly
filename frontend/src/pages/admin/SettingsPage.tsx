// SettingsPage.tsx — "Företagsinställningar": the admin's own company, the
// seller on every invoice.
//
// Three rules come from the API and the page only mirrors them (ADR 56):
//
//   1. Name and organisationsnummer are shown, never edited. A different
//      number is a different company; a name is changed by Fakturly on
//      request, because a name on an invoice is what customers trust.
//   2. In the public demo the whole page is read-only. Every visitor shares
//      the demo company, and its PDFs are downloaded by strangers: one
//      visitor's real bankgiro there would take the next visitor's money.
//      The API refuses the PATCH with 403 anyway — this only saves a click.
//   3. The API's Swedish messages are shown as they come: a wrong bankgiro
//      check digit under the bankgiro field, a 403 or a 429 as a whole.
//      The page does not re-validate; the API is the one rule.
//
// And one rule of its own: the form diffs against what it was FILLED FROM
// (a baseline taken at mount and after each save), never against the live
// query. A refetch can bring another admin's change; diffed against live
// data, every field they changed would look changed here and the PATCH
// would write the old value back.

import { useState, type FormEvent } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api, ApiError } from '../../lib/api.ts'
import { useOrganization, ORGANIZATION_KEY } from '../../lib/organization.ts'
import { useDemoAccounts } from '../../components/DemoLogins.tsx'
import type { Organization, OrganizationChanges } from '../../lib/types.ts'
import { Button, Card, Field, PageHeader, Spinner, ErrorMessage } from '../../components/ui.tsx'

export function SettingsPage() {
  const organization = useOrganization()
  const demo = useDemoAccounts()

  if (organization.isLoading) return <Spinner />
  if (organization.error) return <ErrorMessage error={organization.error} />
  if (!organization.data) return null

  // Read-only in the demo, and until we know whether this IS the demo. A
  // failed /demo look-up (not a 404) leaves the form editable: the API's
  // 403 is the real guard.
  const readOnly = demo.isPending || demo.data != null

  return (
    <>
      <PageHeader title="Företagsinställningar" subtitle="Uppgifterna som står på dina fakturor som säljare." />

      {demo.data != null && (
        <div className="mb-6 rounded-md border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900" role="status">
          I demon kan företagsuppgifterna inte ändras. Demoföretaget delas av alla besökare, och dess fakturor
          laddas ner av andra.
        </div>
      )}

      <Identity organization={organization.data} />
      <SettingsForm organization={organization.data} readOnly={readOnly} />
    </>
  )
}

function Identity({ organization }: { organization: Organization }) {
  return (
    <Card className="mb-6 p-6">
      <dl className="grid gap-4 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-slate-500">Företagsnamn</dt>
          <dd className="mt-1 font-medium text-slate-900">{organization.name}</dd>
        </div>
        <div>
          <dt className="text-slate-500">Organisationsnummer</dt>
          <dd className="tabular mt-1 font-medium text-slate-900">{organization.orgNumber}</dd>
        </div>
      </dl>
      <p className="mt-4 text-sm text-slate-600">Kontakta Fakturly för att ändra företagsnamnet.</p>
    </Card>
  )
}

/** The form's own state: every field as typed, a string or a checkbox. */
type Draft = {
  address: string
  email: string
  vatNumber: string
  bankgiro: string
  fSkatt: boolean
  paymentTermsDays: string
}

const draftOf = (organization: Organization): Draft => ({
  address: organization.address,
  email: organization.email,
  vatNumber: organization.vatNumber ?? '',
  bankgiro: organization.bankgiro ?? '',
  fSkatt: organization.fSkatt,
  paymentTermsDays: String(organization.paymentTermsDays)
})

/**
 * Only what the admin changed — a PATCH, not a PUT. Sending every field
 * would re-send an unchanged bankgiro, and the API emails every admin when
 * the bankgiro "changes".
 *
 * An emptied VAT number or bankgiro is sent as null: "no longer
 * VAT-registered", "card payments only". Payment terms that are not a whole
 * number are sent as typed, so the API answers in its own words.
 */
export function changesBetween(organization: Organization, draft: Draft): OrganizationChanges {
  const changes: Record<string, unknown> = {}
  const optional = (value: string) => (value.trim() === '' ? null : value.trim())

  if (draft.address !== organization.address) changes.address = draft.address
  if (draft.email !== organization.email) changes.email = draft.email
  if (optional(draft.vatNumber) !== organization.vatNumber) changes.vatNumber = optional(draft.vatNumber)
  if (optional(draft.bankgiro) !== organization.bankgiro) changes.bankgiro = optional(draft.bankgiro)
  if (draft.fSkatt !== organization.fSkatt) changes.fSkatt = draft.fSkatt
  if (draft.paymentTermsDays.trim() !== String(organization.paymentTermsDays)) {
    const days = draft.paymentTermsDays.trim()
    changes.paymentTermsDays = /^\d+$/.test(days) ? Number(days) : days
  }
  return changes as OrganizationChanges
}

const FIELDS = ['address', 'email', 'vatNumber', 'bankgiro', 'fSkatt', 'paymentTermsDays'] as const

/**
 * Has the live organization moved away from the baseline, in a field this
 * form shows? Asked with the same rule as the PATCH (`changesBetween`), so
 * "different" means one thing on this page. Fields, not `updatedAt`: a
 * change made and then undone, or an operator's rename (the name is shown
 * live above the form), leaves nothing stale in the form.
 */
export function isStale(live: Organization, baseline: Organization): boolean {
  return Object.keys(changesBetween(live, draftOf(baseline))).length > 0
}

function SettingsForm({ organization, readOnly }: { organization: Organization; readOnly: boolean }) {
  const queryClient = useQueryClient()
  // What the draft was filled from. Not the `organization` prop: that is
  // the live query, and a refetch would move it under the admin's feet.
  const [baseline, setBaseline] = useState<Organization>(organization)
  const [draft, setDraft] = useState<Draft>(() => draftOf(organization))
  const [saved, setSaved] = useState(false)
  const changes = changesBetween(baseline, draft)
  const hasChanges = Object.keys(changes).length > 0
  const stale = isStale(organization, baseline)

  const save = useMutation({
    mutationFn: () => api.patch<{ organization: Organization }>('/organization', changes),
    onSuccess: (result) => {
      // The sidebar and the new-invoice form read the same query.
      queryClient.setQueryData(ORGANIZATION_KEY, result.organization)
      // Start again from what the API stored — its spelling of a bankgiro
      // ("5050-1055"), not what was typed ("50501055"), and another
      // admin's change if there was one: the response is the whole row.
      setBaseline(result.organization)
      setDraft(draftOf(result.organization))
      setSaved(true)
    }
  })

  const fieldError = (name: string) =>
    save.error instanceof ApiError ? save.error.fieldErrors.find((issue) => issue.field === name)?.message : undefined
  const shownAtAField = FIELDS.some((name) => fieldError(name) !== undefined)

  function edit<K extends keyof Draft>(name: K, value: Draft[K]) {
    setDraft((current) => ({ ...current, [name]: value }))
    setSaved(false)
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (!readOnly && hasChanges) save.mutate()
  }

  return (
    <Card className="p-6">
      <form onSubmit={handleSubmit} noValidate>
        {/* A disabled fieldset disables every input in it, natively. */}
        <fieldset disabled={readOnly} className="space-y-4">
          <legend className="mb-2 text-lg font-medium text-slate-900">Uppgifter på fakturan</legend>

          {/* Someone else saved since this form was filled. The form keeps
              what it shows — a save sends only this admin's own edits — but
              says that what it shows is no longer the whole truth. */}
          {stale && (
            <p className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900" role="status">
              Uppgifterna har ändrats sedan du öppnade sidan – ladda om sidan för att se dem.
            </p>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Adress"
              name="address"
              value={draft.address}
              onChange={(event) => edit('address', event.target.value)}
              error={fieldError('address')}
              hint="Står på varje faktura."
            />
            <Field
              label="E-post"
              name="email"
              type="email"
              value={draft.email}
              onChange={(event) => edit('email', event.target.value)}
              error={fieldError('email')}
              hint="Kundernas svar på fakturamejl går hit."
            />
            <Field
              label="Momsregistreringsnummer"
              name="vatNumber"
              value={draft.vatNumber}
              onChange={(event) => edit('vatNumber', event.target.value)}
              error={fieldError('vatNumber')}
              hint="SE, organisationsnumret och 01. Lämna tomt om företaget inte är momsregistrerat."
            />
            <Field
              label="Bankgiro"
              name="bankgiro"
              value={draft.bankgiro}
              onChange={(event) => edit('bankgiro', event.target.value)}
              error={fieldError('bankgiro')}
              hint="Lämna tomt om kunderna bara betalar med kort."
            />
            <Field
              label="Betalningsvillkor (dagar)"
              name="paymentTermsDays"
              inputMode="numeric"
              value={draft.paymentTermsDays}
              onChange={(event) => edit('paymentTermsDays', event.target.value)}
              error={fieldError('paymentTermsDays')}
              hint="Förvalt förfallodatum på nya fakturor."
            />
            <div className="space-y-1.5">
              <label className="flex items-center gap-2 pt-7 text-sm font-medium text-slate-700">
                <input
                  type="checkbox"
                  name="fSkatt"
                  checked={draft.fSkatt}
                  onChange={(event) => edit('fSkatt', event.target.checked)}
                  className="h-4 w-4 rounded border-slate-300"
                />
                Godkänd för F-skatt
              </label>
              {fieldError('fSkatt') && <p className="text-sm text-red-600">{fieldError('fSkatt')}</p>}
            </div>
          </div>

          <p className="text-sm text-slate-500">
            Ändringar gäller utkast och fakturor som skickas från och med nu. En skickad faktura behåller
            uppgifterna den skickades med. Ändras e-post eller bankgiro får alla administratörer och
            företagets tidigare e-postadress ett meddelande.
          </p>

          {/* A 403 (the demo), a 429, an unknown field, a mismatch the API
              found: shown in the API's own words when no field shows it. */}
          {save.error && !shownAtAField && <ErrorMessage error={save.error} />}
          {saved && (
            <p className="text-sm font-medium text-emerald-800" role="status">
              Sparat.
            </p>
          )}

          <Button type="submit" isLoading={save.isPending} disabled={readOnly || !hasChanges}>
            Spara ändringar
          </Button>
        </fieldset>
      </form>
    </Card>
  )
}
