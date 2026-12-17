// SettingsPage.test.tsx — "Företagsinställningar", against a faked API.
//
// fetch is faked; the page, api.ts and React Query are real. useAuth is
// replaced by an admin, because the page is only reachable by one and the
// sign-in flow has tests of its own (LoginPage.test.tsx).

import { describe, test, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SettingsPage, changesBetween, isStale } from './SettingsPage.tsx'
import { ORGANIZATION_KEY } from '../../lib/organization.ts'
import type { Organization } from '../../lib/types.ts'

vi.mock('../../lib/auth.tsx', () => ({
  useAuth: () => ({ user: { id: 'admin-1', email: 'admin@foretaget.se', role: 'ADMIN' } })
}))

const ORGANIZATION: Organization = {
  id: 'org-1',
  name: 'Företaget AB',
  orgNumber: '559123-4561',
  vatNumber: 'SE559123456101',
  address: 'Storgatan 1, 111 22 Stockholm',
  email: 'faktura@foretaget.se',
  bankgiro: '5050-1055',
  fSkatt: true,
  paymentTermsDays: 30,
  updatedAt: '2026-12-01T10:00:00.000Z'
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const apiError = (status: number, code: string, message: string, details?: unknown) =>
  json(status, { error: { code, message, requestId: 'req-1', ...(details ? { details } : {}) } })

type Patch = (body: Record<string, unknown>) => Response

/**
 * Fakes the three calls the page makes. `demo` decides what /demo answers.
 * `serve` changes what GET /organization answers from then on — another
 * admin's save, seen at the next refetch.
 */
function renderSettings({ demo = false, patch }: { demo?: boolean; patch?: Patch } = {}) {
  const patches: Array<Record<string, unknown>> = []
  let live = ORGANIZATION
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/demo')) {
        return demo
          ? json(200, { accounts: [], resetsNightly: true })
          : apiError(404, 'NOT_FOUND', 'Hittades inte')
      }
      if (url.endsWith('/organization') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        patches.push(body)
        if (patch) return patch(body)
        live = { ...live, ...body, updatedAt: 'later' } as Organization
        return json(200, { organization: live })
      }
      if (url.endsWith('/organization')) return json(200, { organization: live })
      throw new Error(`unexpected request ${url}`)
    })
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SettingsPage />
    </QueryClientProvider>
  )
  const serve = (organization: Organization) => {
    live = organization
  }
  return { patches, client, serve }
}

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('SettingsPage', () => {
  test('name and organisationsnummer are shown, not editable — with who to ask', async () => {
    renderSettings()
    expect(await screen.findByText('Företaget AB')).toBeInTheDocument()
    expect(screen.getByText('559123-4561')).toBeInTheDocument()
    expect(screen.getByText('Kontakta Fakturly för att ändra företagsnamnet.')).toBeInTheDocument()
    // No input for either: the API refuses both, so the page offers neither.
    expect(screen.queryByDisplayValue('Företaget AB')).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue('559123-4561')).not.toBeInTheDocument()
  })

  test('saves only what changed — an emptied bankgiro as null — and confirms', async () => {
    const { patches } = renderSettings()
    const bankgiro = await screen.findByLabelText('Bankgiro')
    await waitFor(() => expect(bankgiro).toBeEnabled())

    // Nothing changed yet: nothing to save.
    expect(screen.getByRole('button', { name: 'Spara ändringar' })).toBeDisabled()

    await userEvent.clear(bankgiro)
    await userEvent.clear(screen.getByLabelText('Betalningsvillkor (dagar)'))
    await userEvent.type(screen.getByLabelText('Betalningsvillkor (dagar)'), '15')
    await userEvent.click(screen.getByRole('button', { name: 'Spara ändringar' }))

    await waitFor(() => expect(patches).toEqual([{ bankgiro: null, paymentTermsDays: 15 }]))
    expect(await screen.findByText('Sparat.')).toBeInTheDocument()
  })

  test('a wrong bankgiro check digit: the API\'s Swedish message, under the bankgiro field', async () => {
    const message = 'Ogiltigt bankgironummer — kontrollsiffran stämmer inte'
    renderSettings({
      patch: () => apiError(400, 'VALIDATION_ERROR', 'Ogiltiga uppgifter', [{ field: 'bankgiro', message }])
    })
    const bankgiro = await screen.findByLabelText('Bankgiro')
    await waitFor(() => expect(bankgiro).toBeEnabled())
    await userEvent.clear(bankgiro)
    await userEvent.type(bankgiro, '5050-1056')
    await userEvent.click(screen.getByRole('button', { name: 'Spara ändringar' }))

    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(bankgiro).toHaveAttribute('aria-invalid', 'true')
    expect(bankgiro).toHaveAccessibleDescription(message)
  })

  test.each([
    [400, 'VALIDATION_ERROR', 'Okänt fält — bara adress, e-post, momsregistreringsnummer, bankgiro, F-skatt och betalningsvillkor kan ändras'],
    [403, 'FORBIDDEN', 'Företagsuppgifterna kan inte ändras i demon'],
    [429, 'RATE_LIMITED', 'För många förfrågningar. Försök igen om en stund.']
  ])('a %i with no field of its own is shown as the API wrote it', async (status, code, message) => {
    renderSettings({ patch: () => apiError(status, code, message) })
    const email = await screen.findByLabelText('E-post')
    await waitFor(() => expect(email).toBeEnabled())
    await userEvent.type(email, 'x')
    await userEvent.click(screen.getByRole('button', { name: 'Spara ändringar' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(message)
  })

  test('another admin\'s change, seen at a refetch, is never written back — only this admin\'s edit is sent', async () => {
    const { patches, client, serve } = renderSettings()
    const address = await screen.findByLabelText('Adress')
    await waitFor(() => expect(address).toBeEnabled())

    // Another admin switches the bankgiro; this page refetches (a
    // reconnect, another page mounting the query after its staleTime).
    serve({ ...ORGANIZATION, bankgiro: '5402-9681', updatedAt: '2026-12-10T09:00:00.000Z' })
    await client.refetchQueries({ queryKey: ORGANIZATION_KEY })

    expect(
      await screen.findByText('Uppgifterna har ändrats sedan du öppnade sidan – ladda om sidan för att se dem.')
    ).toBeInTheDocument()
    // The form still shows what it was filled from: no silent swap under
    // the admin's cursor.
    expect(screen.getByLabelText('Bankgiro')).toHaveValue('5050-1055')

    await userEvent.clear(address)
    await userEvent.type(address, 'Lilla torget 3, 411 18 Göteborg')
    await userEvent.click(screen.getByRole('button', { name: 'Spara ändringar' }))

    // The address only. Diffed against the live query, the bankgiro would
    // have counted as "changed" and gone back to 5050-1055.
    await waitFor(() => expect(patches).toEqual([{ address: 'Lilla torget 3, 411 18 Göteborg' }]))

    // After the save the form starts again from the stored row, which
    // includes the other admin's bankgiro: nothing is stale any more.
    expect(await screen.findByText('Sparat.')).toBeInTheDocument()
    expect(screen.getByLabelText('Bankgiro')).toHaveValue('5402-9681')
    expect(screen.queryByText(/Uppgifterna har ändrats sedan du öppnade sidan/)).not.toBeInTheDocument()
  })

  test('a refetch that brings nothing new shows no note', async () => {
    const { client } = renderSettings()
    const address = await screen.findByLabelText('Adress')
    await waitFor(() => expect(address).toBeEnabled())
    await client.refetchQueries({ queryKey: ORGANIZATION_KEY })
    expect(screen.queryByText(/Uppgifterna har ändrats sedan du öppnade sidan/)).not.toBeInTheDocument()
  })

  test('a failed save keeps the baseline AND the draft — the next try sends the same change', async () => {
    // The first PATCH fails (the server is down a moment); the second works.
    let calls = 0
    const { patches } = renderSettings({
      patch: (body) =>
        ++calls === 1
          ? apiError(503, 'SERVICE_UNAVAILABLE', 'Tjänsten är inte tillgänglig just nu')
          : json(200, { organization: { ...ORGANIZATION, ...body, updatedAt: 'later' } })
    })
    const address = await screen.findByLabelText('Adress')
    await waitFor(() => expect(address).toBeEnabled())
    await userEvent.clear(address)
    await userEvent.type(address, 'Lilla torget 3, 411 18 Göteborg')
    await userEvent.click(screen.getByRole('button', { name: 'Spara ändringar' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Tjänsten är inte tillgänglig just nu')
    // The edit is still there, and still counts as an edit: nothing was
    // stored, so the baseline must not have moved to it.
    expect(address).toHaveValue('Lilla torget 3, 411 18 Göteborg')
    expect(screen.getByRole('button', { name: 'Spara ändringar' })).toBeEnabled()

    await userEvent.click(screen.getByRole('button', { name: 'Spara ändringar' }))
    await waitFor(() =>
      expect(patches).toEqual([{ address: 'Lilla torget 3, 411 18 Göteborg' }, { address: 'Lilla torget 3, 411 18 Göteborg' }])
    )
    expect(await screen.findByText('Sparat.')).toBeInTheDocument()
  })

  test('the stale note clears when the live data returns to what the form was filled from', async () => {
    const { client, serve } = renderSettings()
    const address = await screen.findByLabelText('Adress')
    await waitFor(() => expect(address).toBeEnabled())
    const note = /Uppgifterna har ändrats sedan du öppnade sidan/

    serve({ ...ORGANIZATION, bankgiro: '5402-9681', updatedAt: '2026-12-10T09:00:00.000Z' })
    await client.refetchQueries({ queryKey: ORGANIZATION_KEY })
    expect(await screen.findByText(note)).toBeInTheDocument()

    // The other admin changes it back: same fields as the baseline again
    // (a newer updatedAt, which the form does not show).
    serve({ ...ORGANIZATION, updatedAt: '2026-12-10T09:05:00.000Z' })
    await client.refetchQueries({ queryKey: ORGANIZATION_KEY })
    await waitFor(() => expect(screen.queryByText(note)).not.toBeInTheDocument())
  })

  test('🔒 in the demo the whole page is read-only, says why, and never sends a PATCH', async () => {
    const { patches } = renderSettings({ demo: true })
    expect(await screen.findByText(/I demon kan företagsuppgifterna inte ändras/)).toBeInTheDocument()

    for (const label of ['Adress', 'E-post', 'Momsregistreringsnummer', 'Bankgiro', 'Betalningsvillkor (dagar)']) {
      expect(screen.getByLabelText(label)).toBeDisabled()
    }
    expect(screen.getByLabelText('Godkänd för F-skatt')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Spara ändringar' })).toBeDisabled()
    expect(patches).toEqual([])
  })
})

describe('changesBetween', () => {
  const draft = {
    address: ORGANIZATION.address,
    email: ORGANIZATION.email,
    vatNumber: ORGANIZATION.vatNumber ?? '',
    bankgiro: ORGANIZATION.bankgiro ?? '',
    fSkatt: ORGANIZATION.fSkatt,
    paymentTermsDays: String(ORGANIZATION.paymentTermsDays)
  }

  test('nothing typed, nothing sent — an unchanged bankgiro must not trigger the change notice', () => {
    expect(changesBetween(ORGANIZATION, draft)).toEqual({})
  })

  test('payment terms that are not a whole number go as typed, for the API to answer in Swedish', () => {
    expect(changesBetween(ORGANIZATION, { ...draft, paymentTermsDays: '14,5' })).toEqual({ paymentTermsDays: '14,5' })
  })

  test('an emptied VAT number means "not VAT-registered": null', () => {
    expect(changesBetween(ORGANIZATION, { ...draft, vatNumber: '  ' })).toEqual({ vatNumber: null })
  })
})

describe('isStale', () => {
  test('a field the form shows moved: stale', () => {
    expect(isStale({ ...ORGANIZATION, bankgiro: null }, ORGANIZATION)).toBe(true)
  })

  test('only updatedAt or the (read-only, shown live) name moved: not stale', () => {
    expect(isStale({ ...ORGANIZATION, updatedAt: 'later', name: 'Nytt Namn AB' }, ORGANIZATION)).toBe(false)
  })
})
